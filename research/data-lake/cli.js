import {readFileSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {fetchDataLake} from "./fetch.js";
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
    const symbols=splitCsvFlag(flags.symbols);
    const intervals=splitCsvFlag(flags.intervals);
    const metricsSymbols=splitCsvFlag(flags["metrics-symbols"]);
    const result=await fetchDataLake({
      config,
      dataDir,
      symbols:symbols.length>0?symbols:config.symbols,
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
      queryEndMs=Date.parse(String(flags["query-end"]));
      if(!Number.isFinite(queryEndMs)){
        throw new Error(`INVALID_DATE: Invalid --query-end timestamp: ${flags["query-end"]}`);
      }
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
