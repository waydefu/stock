import {readFileSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {discoverSpotUsdtSymbols,fetchDataLake} from "./fetch.js";
import {generateQualityReport,ingestDataLake,verifySplitGuard} from "./lake.js";

const HERE=fileURLToPath(new URL(".",import.meta.url));
const RESEARCH_ROOT=resolve(HERE,"..");
const DEFAULT_DATA_DIR=join(RESEARCH_ROOT,"data");

function parseArgs(argv){
  const [command,...rest]=argv;
  const flags={};
  for(let i=0;i<rest.length;i++){
    const token=rest[i];
    if(!token.startsWith("--"))continue;
    const eq=token.indexOf("=");
    if(eq!==-1){
      flags[token.slice(2,eq)]=token.slice(eq+1);
      continue;
    }
    const key=token.slice(2);
    const next=rest[i+1];
    if(!next||next.startsWith("--")){
      flags[key]=true;
    }else{
      flags[key]=next;
      i+=1;
    }
  }
  return {command,flags};
}

function splitCsvFlag(value){
  if(!value||value===true)return [];
  return String(value).split(",").map(s=>s.trim()).filter(Boolean);
}

export function parseBoolFlag(value,flagName){
  if(value===undefined)return false;
  if(value===true)return true;
  if(value===false)return false;
  const s=String(value).trim().toLowerCase();
  if(s==="true"||s==="1")return true;
  if(s==="false"||s==="0")return false;
  throw new Error(`INVALID_ARG: Invalid boolean value for --${flagName}: ${value}`);
}

export function parsePositiveIntFlag(value,flagName,defaultValue){
  if(value===undefined)return defaultValue;
  const s=String(value).trim();
  if(!/^\d+$/.test(s)){
    throw new Error(`INVALID_ARG: Expected positive integer for --${flagName}, got: ${value}`);
  }
  const n=Number(s);
  if(!Number.isSafeInteger(n)||n<1){
    throw new Error(`INVALID_ARG: Expected positive integer for --${flagName}, got: ${value}`);
  }
  return n;
}

export function parseStrictIsoTimestamp(value){
  const s=String(value??"").trim();
  const m=s.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2})))?$/
  );
  if(!m){
    throw new Error(`INVALID_DATE: Invalid ISO timestamp: ${value}`);
  }
  const year=Number(m[1]);
  const month=Number(m[2]);
  const day=Number(m[3]);
  const hour=m[4]!==undefined?Number(m[4]):0;
  const min=m[5]!==undefined?Number(m[5]):0;
  const sec=m[6]!==undefined?Number(m[6]):0;
  const frac=m[7]!==undefined?Number(m[7].padEnd(3,"0")):0;
  if(month<1||month>12||day<1||day>31||hour>23||min>59||sec>59){
    throw new Error(`INVALID_DATE: Out-of-range calendar timestamp: ${value}`);
  }
  const checkMs=Date.UTC(year,month-1,day,hour,min,sec,frac);
  const d=new Date(checkMs);
  if(
    Number.isNaN(checkMs)||
    d.getUTCFullYear()!==year||
    d.getUTCMonth()+1!==month||
    d.getUTCDate()!==day||
    d.getUTCHours()!==hour||
    d.getUTCMinutes()!==min||
    d.getUTCSeconds()!==sec
  ){
    throw new Error(`INVALID_DATE: Nonexistent calendar date: ${value}`);
  }
  let offsetMs=0;
  if(m[9]){
    const offH=Number(m[10]);
    const offM=Number(m[11]);
    if(offH>23||offM>59){
      throw new Error(`INVALID_DATE: Invalid timezone offset: ${value}`);
    }
    offsetMs=(offH*60+offM)*60000*(m[9]==="+"?1:-1);
  }
  return checkMs-offsetMs;
}

function loadJson(path){
  return JSON.parse(readFileSync(path,"utf8"));
}

async function main(){
  const {command,flags}=parseArgs(process.argv.slice(2));
  const config=loadJson(join(HERE,"config.json"));
  const splitsPath=join(HERE,"splits.lock.json");
  const splitsLock=loadJson(splitsPath);
  const dataDir=flags["data-dir"]?resolve(flags["data-dir"]):DEFAULT_DATA_DIR;
  const dbPath=flags.db?resolve(flags.db):join(dataDir,"lake.duckdb");

  if(command==="fetch"){
    const discover=parseBoolFlag(flags["discover-symbols"],"discover-symbols");
    const symbols=splitCsvFlag(flags.symbols);
    const intervals=splitCsvFlag(flags.intervals);
    const metricsSymbols=splitCsvFlag(flags["metrics-symbols"]);
    const resolvedSymbols=symbols.length>0
      ?symbols
      :(discover?await discoverSpotUsdtSymbols({config}):config.symbols);
    const result=await fetchDataLake({
      config,
      dataDir,
      symbols:resolvedSymbols,
      intervals:intervals.length>0?intervals:config.intervals,
      fromMonth:flags.from||config.date_window.start_month,
      toMonth:flags.to||config.date_window.end_month,
      skipMetrics:parseBoolFlag(flags["skip-metrics"],"skip-metrics"),
      metricsSymbols,
      metricsFrom:flags["metrics-from"]||null,
      metricsTo:flags["metrics-to"]||null,
      metricsDays:flags["metrics-days"]!==undefined?parsePositiveIntFlag(flags["metrics-days"],"metrics-days",null):null,
      concurrency:parsePositiveIntFlag(flags.concurrency,"concurrency",6)
    });
    console.log(JSON.stringify({
      command:"fetch",
      manifestPath:result.manifestPath,
      manifestSha256:result.manifestSha256,
      counts:result.manifest.counts,
      runStats:result.runStats
    },null,2));
    return;
  }

  if(command==="ingest"){
    const unlockHoldout=parseBoolFlag(flags["unlock-holdout"],"unlock-holdout");
    const result=ingestDataLake({
      config,
      dataDir,
      dbPath,
      splitsLock,
      unlockHoldout
    });
    console.log(JSON.stringify({command:"ingest",...result},null,2));
    return;
  }

  if(command==="verify-split"){
    const manifestPath=join(dataDir,"manifest.json");
    let queryEndMs=NaN;
    if(flags["query-end"]!==undefined){
      queryEndMs=parseStrictIsoTimestamp(flags["query-end"]);
    }
    const res=verifySplitGuard({
      splitsLock,
      queryEndMs,
      unlockHoldout:parseBoolFlag(flags["unlock-holdout"],"unlock-holdout"),
      manifestPath
    });
    if(parseBoolFlag(flags["lock-manifest"],"lock-manifest")){
      if(!res.manifestSha256){
        throw new Error(`MANIFEST_MISMATCH: Cannot lock manifest; missing ${manifestPath}`);
      }
      const updated={...splitsLock,manifest_sha256:res.manifestSha256};
      writeFileSync(splitsPath,JSON.stringify(updated,null,2)+"\n","utf8");
    }
    console.log(JSON.stringify({command:"verify-split",...res},null,2));
    return;
  }

  if(command==="report"){
    const outPath=flags.out?resolve(flags.out):join(HERE,"DATA_QUALITY_REPORT.md");
    const report=generateQualityReport({dbPath,outPath});
    console.log(JSON.stringify({command:"report",outPath,...report},null,2));
    return;
  }

  console.error("Usage: node research/data-lake/cli.js <fetch|ingest|verify-split|report> [options]");
  process.exitCode=1;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().catch(err=>{
    console.error(err.message);
    process.exitCode=1;
  });
}
