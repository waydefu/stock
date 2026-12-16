import {createHash} from "node:crypto";
import {existsSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from "node:fs";
import {dirname,join,resolve} from "node:path";
import {verifyChecksum} from "./zip.js";

const DEFAULT_CONCURRENCY=6;
const SYMBOL_RE=/^[A-Z0-9]{1,20}USDT$/;
const MONTH_RE=/^\d{4}-\d{2}$/;
const DAY_RE=/^\d{4}-\d{2}-\d{2}$/;

function codedError(code,message){
  const err=new Error(`${code}: ${message}`);
  err.code=code;
  return err;
}

export function validateSymbol(symbol){
  const s=String(symbol??"").trim();
  if(!SYMBOL_RE.test(s)){
    throw codedError("INVALID_SYMBOL",`Invalid symbol: ${symbol}`);
  }
  return s;
}

export function assertAllowedOriginUrl(urlString,allowedOrigins){
  if(typeof urlString!=="string"||urlString.includes("..")||/%2e/i.test(urlString)||urlString.includes("\\")){
    throw codedError("FORBIDDEN_ORIGIN",`Path traversal or backslash forbidden in URL: ${urlString}`);
  }
  let parsed;
  try{
    parsed=new URL(urlString);
  }catch{
    throw codedError("FORBIDDEN_ORIGIN",`Malformed URL: ${urlString}`);
  }
  if(parsed.protocol!=="https:"){
    throw codedError("FORBIDDEN_ORIGIN",`HTTPS required: ${urlString}`);
  }
  if(parsed.username||parsed.password||parsed.search||parsed.hash){
    throw codedError("FORBIDDEN_ORIGIN",`Credentials, query, or hash forbidden in URL: ${urlString}`);
  }
  const rawPath=parsed.pathname;
  if(rawPath.includes("..")||rawPath.includes("\\")||rawPath.includes("//")){
    throw codedError("FORBIDDEN_ORIGIN",`Path traversal forbidden in URL: ${urlString}`);
  }
  const normalized=parsed.origin+rawPath;
  const ok=allowedOrigins.some(origin=>{
    const base=origin.replace(/\/+$/,"");
    return normalized===base||normalized.startsWith(`${base}/`);
  });
  if(!ok){
    throw codedError("FORBIDDEN_ORIGIN",`URL outside allowed origins: ${urlString}`);
  }
  return normalized;
}

export function enumerateMonths(startMonth,endMonth){
  if(!MONTH_RE.test(startMonth)||!MONTH_RE.test(endMonth)){
    throw codedError("INVALID_DATE",`Invalid month range: ${startMonth}..${endMonth}`);
  }
  const [sy,sm]=startMonth.split("-").map(Number);
  const [ey,em]=endMonth.split("-").map(Number);
  const out=[];
  let y=sy,m=sm;
  while(y<ey||(y===ey&&m<=em)){
    out.push(`${String(y).padStart(4,"0")}-${String(m).padStart(2,"0")}`);
    m+=1;
    if(m>12){
      m=1;
      y+=1;
    }
  }
  return out;
}

export function enumerateDays(startDate,endDate){
  if(!DAY_RE.test(startDate)||!DAY_RE.test(endDate)){
    throw codedError("INVALID_DATE",`Invalid date range: ${startDate}..${endDate}`);
  }
  const startMs=Date.parse(`${startDate}T00:00:00.000Z`);
  const endMs=Date.parse(`${endDate}T00:00:00.000Z`);
  if(Number.isNaN(startMs)||Number.isNaN(endMs)||startMs>endMs){
    throw codedError("INVALID_DATE",`Invalid date bounds: ${startDate}..${endDate}`);
  }
  const out=[];
  for(let ms=startMs;ms<=endMs;ms+=86400000){
    out.push(new Date(ms).toISOString().slice(0,10));
  }
  return out;
}

export function buildVisionArtifactSpec({dataset,symbol,interval=null,period,baseOrigin="https://data.binance.vision",allowedOrigins}){
  const sym=validateSymbol(symbol);
  const base=baseOrigin.replace(/\/+$/,"");
  let relPath;
  if(dataset==="spot_klines"){
    if(interval!=="4h"&&interval!=="1d")throw codedError("INVALID_INTERVAL",`Invalid interval: ${interval}`);
    if(!MONTH_RE.test(period))throw codedError("INVALID_DATE",`Invalid month: ${period}`);
    relPath=`data/spot/monthly/klines/${sym}/${interval}/${sym}-${interval}-${period}.zip`;
  }else if(dataset==="perp_klines"){
    if(interval!=="4h"&&interval!=="1d")throw codedError("INVALID_INTERVAL",`Invalid interval: ${interval}`);
    if(!MONTH_RE.test(period))throw codedError("INVALID_DATE",`Invalid month: ${period}`);
    relPath=`data/futures/um/monthly/klines/${sym}/${interval}/${sym}-${interval}-${period}.zip`;
  }else if(dataset==="funding_rates"){
    if(!MONTH_RE.test(period))throw codedError("INVALID_DATE",`Invalid month: ${period}`);
    relPath=`data/futures/um/monthly/fundingRate/${sym}/${sym}-fundingRate-${period}.zip`;
  }else if(dataset==="oi_metrics"){
    if(!DAY_RE.test(period))throw codedError("INVALID_DATE",`Invalid date: ${period}`);
    relPath=`data/futures/um/daily/metrics/${sym}/${sym}-metrics-${period}.zip`;
  }else{
    throw codedError("INVALID_DATASET",`Unsupported dataset: ${dataset}`);
  }

  const url=`${base}/${relPath}`;
  const checksumUrl=`${url}.CHECKSUM`;
  if(allowedOrigins){
    assertAllowedOriginUrl(url,allowedOrigins);
    assertAllowedOriginUrl(checksumUrl,allowedOrigins);
  }
  const filename=relPath.split("/").at(-1);
  return {
    dataset,
    symbol:sym,
    interval,
    period,
    filename,
    relPath,
    checksumRelPath:`${relPath}.CHECKSUM`,
    url,
    checksumUrl
  };
}

function safeJoinRaw(rawDir,relPath){
  const root=resolve(rawDir);
  const target=resolve(root,relPath);
  if(target!==root&&!target.startsWith(root+"/")&&!target.startsWith(root+"\\")){
    throw codedError("FORBIDDEN_PATH",`Resolved path escapes rawDir: ${relPath}`);
  }
  return target;
}

async function runPool(items,concurrency,worker){
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>64){
    throw codedError("INVALID_ARG",`Invalid concurrency (expected integer 1..64): ${concurrency}`);
  }
  const results=new Array(items.length);
  let nextIndex=0;
  async function runner(){
    while(nextIndex<items.length){
      const idx=nextIndex++;
      results[idx]=await worker(items[idx],idx);
    }
  }
  const count=Math.min(concurrency,Math.max(1,items.length));
  await Promise.all(Array.from({length:count},()=>runner()));
  return results;
}

async function fetchOneArtifact(spec,{rawDir,fetchImpl,timeoutMs=30000}){
  const zipPath=safeJoinRaw(rawDir,spec.relPath);
  const checksumPath=safeJoinRaw(rawDir,spec.checksumRelPath);

  if(existsSync(zipPath)&&existsSync(checksumPath)){
    try{
      const existingZip=readFileSync(zipPath);
      const existingSum=readFileSync(checksumPath,"utf8");
      const sha256=verifyChecksum(existingZip,existingSum,spec.filename);
      return {
        ...spec,
        status:"VERIFIED",
        cached:true,
        sha256,
        bytes:existingZip.length,
        local_path:spec.relPath
      };
    }catch{
      // Re-download corrupted or incomplete local artifact.
    }
  }

  const sumRes=await fetchImpl(spec.checksumUrl,{
    redirect:"error",
    signal:AbortSignal.timeout(timeoutMs)
  });
  if(sumRes.status===404){
    return {
      ...spec,
      status:"NOT_AVAILABLE",
      cached:false,
      sha256:null,
      bytes:0,
      local_path:null
    };
  }
  if(!sumRes.ok){
    throw codedError("HTTP_ERROR",`Failed checksum fetch (${sumRes.status}) for ${spec.checksumUrl}`);
  }
  const checksumText=await sumRes.text();

  const zipRes=await fetchImpl(spec.url,{
    redirect:"error",
    signal:AbortSignal.timeout(timeoutMs)
  });
  if(zipRes.status===404){
    return {
      ...spec,
      status:"NOT_AVAILABLE",
      cached:false,
      sha256:null,
      bytes:0,
      local_path:null
    };
  }
  if(!zipRes.ok){
    throw codedError("HTTP_ERROR",`Failed archive fetch (${zipRes.status}) for ${spec.url}`);
  }
  const zipBuffer=Buffer.from(await zipRes.arrayBuffer());
  const sha256=verifyChecksum(zipBuffer,checksumText,spec.filename);

  mkdirSync(dirname(zipPath),{recursive:true});
  const tmpZip=`${zipPath}.tmp`;
  const tmpSum=`${checksumPath}.tmp`;
  try{
    writeFileSync(tmpZip,zipBuffer);
    writeFileSync(tmpSum,checksumText,"utf8");
    renameSync(tmpZip,zipPath);
    renameSync(tmpSum,checksumPath);
  }catch(err){
    rmSync(tmpZip,{force:true});
    rmSync(tmpSum,{force:true});
    throw err;
  }

  return {
    ...spec,
    status:"VERIFIED",
    cached:false,
    sha256,
    bytes:zipBuffer.length,
    local_path:spec.relPath
  };
}

export async function fetchDataLake({
  config,
  dataDir,
  symbols=config.symbols,
  intervals=config.intervals,
  fromMonth=config.date_window.start_month,
  toMonth=config.date_window.end_month,
  skipMetrics=false,
  metricsSymbols=[],
  metricsFrom=null,
  metricsTo=null,
  metricsDays=null,
  concurrency=DEFAULT_CONCURRENCY,
  baseOrigin=config.allowed_origins[0],
  fetchImpl=globalThis.fetch
}){
  assertAllowedOriginUrl(baseOrigin,config.allowed_origins);
  const validSymbols=symbols.map(validateSymbol);
  const months=enumerateMonths(fromMonth,toMonth);
  const rawDir=join(dataDir,"raw");
  mkdirSync(rawDir,{recursive:true});

  const specs=[];
  const warmupStart=config.date_window?.warmup_start_month??null;
  if(warmupStart&&fromMonth===config.date_window?.start_month&&warmupStart<fromMonth&&intervals.includes("1d")){
    const allWarmup=enumerateMonths(warmupStart,fromMonth).filter(m=>m<fromMonth);
    for(const symbol of validSymbols){
      for(const month of allWarmup){
        specs.push(buildVisionArtifactSpec({
          dataset:"spot_klines",
          symbol,
          interval:"1d",
          period:month,
          baseOrigin,
          allowedOrigins:config.allowed_origins
        }));
      }
    }
  }
  for(const symbol of validSymbols){
    for(const interval of intervals){
      for(const month of months){
        specs.push(buildVisionArtifactSpec({
          dataset:"spot_klines",
          symbol,
          interval,
          period:month,
          baseOrigin,
          allowedOrigins:config.allowed_origins
        }));
        specs.push(buildVisionArtifactSpec({
          dataset:"perp_klines",
          symbol,
          interval,
          period:month,
          baseOrigin,
          allowedOrigins:config.allowed_origins
        }));
      }
    }
    for(const month of months){
      specs.push(buildVisionArtifactSpec({
        dataset:"funding_rates",
        symbol,
        period:month,
        baseOrigin,
        allowedOrigins:config.allowed_origins
      }));
    }
  }

  if(!skipMetrics){
    const mSymbols=(metricsSymbols.length>0?metricsSymbols:validSymbols).map(validateSymbol);
    const defaultStart=`${fromMonth}-01`;
    const [ey,em]=toMonth.split("-").map(Number);
    const lastDay=new Date(Date.UTC(ey,em,0)).toISOString().slice(0,10);
    let days=enumerateDays(metricsFrom||defaultStart,metricsTo||lastDay);
    if(Number.isInteger(metricsDays)&&metricsDays>0&&days.length>metricsDays){
      days=days.slice(-metricsDays);
    }
    for(const symbol of mSymbols){
      for(const day of days){
        specs.push(buildVisionArtifactSpec({
          dataset:"oi_metrics",
          symbol,
          period:day,
          baseOrigin,
          allowedOrigins:config.allowed_origins
        }));
      }
    }
  }

  const entries=await runPool(specs,concurrency,spec=>fetchOneArtifact(spec,{rawDir,fetchImpl}));
  const manifestPath=join(dataDir,"manifest.json");
  const mergedByPath=new Map();

  if(existsSync(manifestPath)){
    try{
      const prev=JSON.parse(readFileSync(manifestPath,"utf8"));
      if(Array.isArray(prev.artifacts)){
        for(const item of prev.artifacts){
          if(item&&typeof item.rel_path==="string"){
            if(item.status==="VERIFIED"){
              const prevZip=safeJoinRaw(rawDir,item.rel_path);
              if(!existsSync(prevZip))continue;
            }
            mergedByPath.set(item.rel_path,item);
          }
        }
      }
    }catch{
      // Overwrite corrupted prior manifest with freshly verified set
    }
  }

  for(const e of entries){
    mergedByPath.set(e.relPath,{
      dataset:e.dataset,
      symbol:e.symbol,
      interval:e.interval,
      period:e.period,
      status:e.status,
      sha256:e.sha256,
      bytes:e.bytes,
      rel_path:e.relPath
    });
  }

  const allArtifacts=[...mergedByPath.values()].sort((a,b)=>a.rel_path.localeCompare(b.rel_path));
  const counts={
    total:allArtifacts.length,
    verified:allArtifacts.filter(e=>e.status==="VERIFIED").length,
    cached:entries.filter(e=>e.cached).length,
    not_available:allArtifacts.filter(e=>e.status==="NOT_AVAILABLE").length
  };

  const manifest={
    schema_version:1,
    source_origin:baseOrigin,
    window:{from_month:fromMonth,to_month:toMonth},
    counts,
    artifacts:allArtifacts
  };

  const manifestJson=JSON.stringify(manifest,null,2)+"\n";
  writeFileSync(manifestPath,manifestJson,"utf8");
  const manifestSha256=createHash("sha256").update(manifestJson).digest("hex");

  return {manifestPath,manifestSha256,manifest};
}
