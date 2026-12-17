import {createHash} from "node:crypto";
import {appendFileSync,existsSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from "node:fs";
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

function parseCalendarMonth(value){
  if(typeof value!=="string"||!MONTH_RE.test(value)){
    throw codedError("INVALID_DATE",`Invalid month: ${value}`);
  }
  const [y,m]=value.split("-").map(Number);
  if(!Number.isInteger(y)||!Number.isInteger(m)||y<1970||m<1||m>12){
    throw codedError("INVALID_DATE",`Invalid calendar month: ${value}`);
  }
  return [y,m];
}

function parseCalendarDay(value){
  if(typeof value!=="string"||!DAY_RE.test(value)){
    throw codedError("INVALID_DATE",`Invalid date: ${value}`);
  }
  const [y,m,d]=value.split("-").map(Number);
  if(!Number.isInteger(y)||!Number.isInteger(m)||!Number.isInteger(d)||y<1970||m<1||m>12||d<1||d>31){
    throw codedError("INVALID_DATE",`Invalid calendar date: ${value}`);
  }
  const ms=Date.UTC(y,m-1,d);
  if(Number.isNaN(ms)||new Date(ms).toISOString().slice(0,10)!==value){
    throw codedError("INVALID_DATE",`Invalid calendar date: ${value}`);
  }
  return ms;
}

export function enumerateMonths(startMonth,endMonth){
  const [sy,sm]=parseCalendarMonth(startMonth);
  const [ey,em]=parseCalendarMonth(endMonth);
  if(sy>ey||(sy===ey&&sm>em)){
    throw codedError("INVALID_DATE",`Invalid month bounds: ${startMonth}..${endMonth}`);
  }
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
  const startMs=parseCalendarDay(startDate);
  const endMs=parseCalendarDay(endDate);
  if(startMs>endMs){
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
    parseCalendarMonth(period);
    relPath=`data/spot/monthly/klines/${sym}/${interval}/${sym}-${interval}-${period}.zip`;
  }else if(dataset==="perp_klines"){
    if(interval!=="4h"&&interval!=="1d")throw codedError("INVALID_INTERVAL",`Invalid interval: ${interval}`);
    parseCalendarMonth(period);
    relPath=`data/futures/um/monthly/klines/${sym}/${interval}/${sym}-${interval}-${period}.zip`;
  }else if(dataset==="funding_rates"){
    parseCalendarMonth(period);
    relPath=`data/futures/um/monthly/fundingRate/${sym}/${sym}-fundingRate-${period}.zip`;
  }else if(dataset==="oi_metrics"){
    parseCalendarDay(period);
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

async function runPool(items,concurrency,worker,onResult=null){
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>64){
    throw codedError("INVALID_ARG",`Invalid concurrency (expected integer 1..64): ${concurrency}`);
  }
  const results=new Array(items.length);
  let nextIndex=0;
  let firstError=null;
  async function runner(){
    while(firstError===null&&nextIndex<items.length){
      const idx=nextIndex++;
      try{
        const res=await worker(items[idx],idx);
        results[idx]=res;
        if(onResult)onResult(res,idx);
      }catch(err){
        if(firstError===null)firstError=err;
        return;
      }
    }
  }
  const count=Math.min(concurrency,Math.max(1,items.length));
  await Promise.all(Array.from({length:count},()=>runner()));
  if(firstError!==null)throw firstError;
  return results;
}

export async function discoverSpotUsdtSymbols({
  config,
  s3Origin="https://s3-ap-northeast-1.amazonaws.com/data.binance.vision",
  fetchImpl=globalThis.fetch,
  timeoutMs=30000
}){
  assertAllowedOriginUrl(s3Origin,config.allowed_origins);
  const excluded=new Set(config.excluded_symbols||[]);
  const base=s3Origin.replace(/\/+$/,"");
  const syms=[];
  let token="";
  let pages=0;
  do{
    const url=`${base}?list-type=2&delimiter=/&prefix=data/spot/monthly/klines/${token?`&continuation-token=${encodeURIComponent(token)}`:""}`;
    const res=await fetchImpl(url,{redirect:"error",signal:AbortSignal.timeout(timeoutMs)});
    if(!res.ok){
      throw codedError("HTTP_ERROR",`Failed S3 symbol discovery (${res.status}) at ${base}`);
    }
    const xml=await res.text();
    pages+=1;
    for(const m of xml.matchAll(/<Prefix>data\/spot\/monthly\/klines\/([A-Z0-9]+)\/<\/Prefix>/g)){
      const s=m[1];
      if(!SYMBOL_RE.test(s))continue;
      if(excluded.has(s))continue;
      syms.push(s);
    }
    const next=xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
    token=next?next[1]:"";
  }while(token&&pages<50);
  return [...new Set(syms)].sort();
}

async function fetchOneArtifact(spec,{rawDir,journalPath=null,fetchImpl,timeoutMs=30000}){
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

  const record={
    dataset:spec.dataset,
    symbol:spec.symbol,
    interval:spec.interval,
    period:spec.period,
    status:"VERIFIED",
    sha256,
    bytes:zipBuffer.length,
    rel_path:spec.relPath
  };

  mkdirSync(dirname(zipPath),{recursive:true});
  const tmpZip=`${zipPath}.tmp`;
  const tmpSum=`${checksumPath}.tmp`;
  try{
    writeFileSync(tmpSum,checksumText,"utf8");
    writeFileSync(tmpZip,zipBuffer);
    // Write-Ahead Log BEFORE publishing .zip into rawDir so even SIGKILL right after rename is 100% recoverable.
    if(journalPath){
      appendFileSync(journalPath,JSON.stringify(record)+"\n","utf8");
    }
    renameSync(tmpSum,checksumPath);
    renameSync(tmpZip,zipPath);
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

export function resolvePerpSymbolsForRange(symbol,periodStartMs,periodEndMs,config){
  const aliases=(config?.perp_symbol_aliases||[]).filter(a=>a.spot_symbol===symbol);
  if(aliases.length===0)return [symbol];
  const out=new Set();
  for(const alias of aliases){
    const fromMs=alias.effective_from_iso?Date.parse(alias.effective_from_iso):0;
    const toMs=alias.effective_to_iso?Date.parse(alias.effective_to_iso):Number.MAX_SAFE_INTEGER;
    if(periodEndMs>fromMs&&periodStartMs<toMs){
      out.add(validateSymbol(alias.perp_symbol));
    }
    if(alias.keep_native_perp&&(periodStartMs<fromMs||periodEndMs>toMs)){
      out.add(symbol);
    }
  }
  return out.size>0?[...out]:[symbol];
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
  const validSymbols=[...new Set(symbols.map(validateSymbol))];
  const validIntervals=[...new Set(intervals)];
  const months=enumerateMonths(fromMonth,toMonth);
  const rawDir=join(dataDir,"raw");
  mkdirSync(rawDir,{recursive:true});

  const specs=[];
  const seenRelPaths=new Set();
  const pushSpec=spec=>{
    if(seenRelPaths.has(spec.relPath))return;
    seenRelPaths.add(spec.relPath);
    specs.push(spec);
  };
  const warmupStart=config.date_window?.warmup_start_month??null;
  if(warmupStart&&fromMonth===config.date_window?.start_month&&warmupStart<fromMonth&&validIntervals.includes("1d")){
    const allWarmup=enumerateMonths(warmupStart,fromMonth).filter(m=>m<fromMonth);
    for(const symbol of validSymbols){
      for(const month of allWarmup){
        pushSpec(buildVisionArtifactSpec({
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
  const monthBounds=month=>{
    const [y,m]=month.split("-").map(Number);
    return [Date.UTC(y,m-1,1),Date.UTC(y,m,1)];
  };
  for(const symbol of validSymbols){
    for(const interval of validIntervals){
      for(const month of months){
        const [mStart,mEnd]=monthBounds(month);
        pushSpec(buildVisionArtifactSpec({
          dataset:"spot_klines",
          symbol,
          interval,
          period:month,
          baseOrigin,
          allowedOrigins:config.allowed_origins
        }));
        for(const perpSym of resolvePerpSymbolsForRange(symbol,mStart,mEnd,config)){
          pushSpec(buildVisionArtifactSpec({
            dataset:"perp_klines",
            symbol:perpSym,
            interval,
            period:month,
            baseOrigin,
            allowedOrigins:config.allowed_origins
          }));
        }
      }
    }
    for(const month of months){
      const [mStart,mEnd]=monthBounds(month);
      for(const perpSym of resolvePerpSymbolsForRange(symbol,mStart,mEnd,config)){
        pushSpec(buildVisionArtifactSpec({
          dataset:"funding_rates",
          symbol:perpSym,
          period:month,
          baseOrigin,
          allowedOrigins:config.allowed_origins
        }));
      }
    }
  }

  if(!skipMetrics){
    const mSymbols=[...new Set((metricsSymbols.length>0?metricsSymbols:validSymbols).map(validateSymbol))];
    const defaultStart=`${fromMonth}-01`;
    const [ey,em]=toMonth.split("-").map(Number);
    const lastDay=new Date(Date.UTC(ey,em,0)).toISOString().slice(0,10);
    let days=enumerateDays(metricsFrom||defaultStart,metricsTo||lastDay);
    if(Number.isInteger(metricsDays)&&metricsDays>0&&days.length>metricsDays){
      days=days.slice(-metricsDays);
    }
    for(const symbol of mSymbols){
      for(const day of days){
        const dStart=parseCalendarDay(day);
        const dEnd=dStart+86400000;
        for(const perpSym of resolvePerpSymbolsForRange(symbol,dStart,dEnd,config)){
          pushSpec(buildVisionArtifactSpec({
            dataset:"oi_metrics",
            symbol:perpSym,
            period:day,
            baseOrigin,
            allowedOrigins:config.allowed_origins
          }));
        }
      }
    }
  }

  const manifestPath=join(dataDir,"manifest.json");
  const journalPath=join(dataDir,".manifest.journal.ndjson");

  const recoverWalJournal=()=>{
    const recovered=new Map();
    if(!existsSync(journalPath))return recovered;
    const journalByPath=new Map();
    const lines=readFileSync(journalPath,"utf8").split(/\r?\n/).filter(Boolean);
    for(const line of lines){
      try{
        const item=JSON.parse(line);
        if(item&&typeof item.rel_path==="string"&&item.status==="VERIFIED"&&typeof item.sha256==="string"){
          journalByPath.set(item.rel_path,item);
        }
      }catch{
        // Ignore partially written trailing journal line from hard crash
      }
    }
    for(const item of journalByPath.values()){
      const jZip=safeJoinRaw(rawDir,item.rel_path);
      const jSum=`${jZip}.CHECKSUM`;
      const jTmpZip=`${jZip}.tmp`;
      const jTmpSum=`${jSum}.tmp`;
      const filename=item.rel_path.split("/").at(-1);

      let matchedOnDisk=false;
      if(existsSync(jZip)&&existsSync(jSum)){
        try{
          const actual=verifyChecksum(readFileSync(jZip),readFileSync(jSum,"utf8"),filename);
          if(actual===item.sha256)matchedOnDisk=true;
        }catch{
          // Stale zip left behind by interrupted re-download; check WAL redo from .tmp below.
        }
      }
      if(!matchedOnDisk&&existsSync(jTmpZip)&&(existsSync(jTmpSum)||existsSync(jSum))){
        const sumSource=existsSync(jTmpSum)?jTmpSum:jSum;
        try{
          const tmpSha=verifyChecksum(readFileSync(jTmpZip),readFileSync(sumSource,"utf8"),filename);
          if(tmpSha===item.sha256){
            if(existsSync(jTmpSum))renameSync(jTmpSum,jSum);
            renameSync(jTmpZip,jZip);
            matchedOnDisk=true;
          }
        }catch{
          // Corrupted temp archive cannot complete redo commit.
        }
      }
      if(matchedOnDisk){
        recovered.set(item.rel_path,item);
      }else if(existsSync(jZip)&&existsSync(jSum)){
        throw codedError(
          "INVALID_CHECKSUM",
          `Interrupted WAL recovery failed: on-disk archive ${item.rel_path} does not match checksum/journal SHA-256 ${item.sha256}`
        );
      }
    }
    return recovered;
  };

  // Run WAL redo recovery BEFORE starting downloads so re-running the interrupted month immediately hits verified local cache.
  const startupRecovered=recoverWalJournal();

  const flushManifest=(completedEntries,{clearJournal=false}={})=>{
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

    for(const [rel,item] of startupRecovered.entries()){
      mergedByPath.set(rel,item);
    }
    for(const [rel,item] of recoverWalJournal().entries()){
      mergedByPath.set(rel,item);
    }

    for(const e of completedEntries){
      if(!e)continue;
      if(e.status==="NOT_AVAILABLE"&&mergedByPath.get(e.relPath)?.status==="VERIFIED"){
        const existingZip=safeJoinRaw(rawDir,e.relPath);
        if(existsSync(existingZip))continue;
      }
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
    const periods=allArtifacts.map(a=>String(a.period||"").slice(0,7)).filter(p=>MONTH_RE.test(p)).sort();
    const manifestWindow=periods.length>0
      ?{from_month:periods[0],to_month:periods[periods.length-1]}
      :{from_month:fromMonth,to_month:toMonth};
    const counts={
      total:allArtifacts.length,
      verified:allArtifacts.filter(e=>e.status==="VERIFIED").length,
      not_available:allArtifacts.filter(e=>e.status==="NOT_AVAILABLE").length
    };
    const runStats={
      fetched:completedEntries.filter(e=>e?.status==="VERIFIED"&&!e.cached).length,
      cached:completedEntries.filter(e=>e?.cached).length,
      not_available:completedEntries.filter(e=>e?.status==="NOT_AVAILABLE").length
    };

    const manifest={
      schema_version:1,
      source_origin:baseOrigin,
      window:manifestWindow,
      counts,
      artifacts:allArtifacts
    };

    const manifestJson=JSON.stringify(manifest,null,2)+"\n";
    const tmpManifest=`${manifestPath}.tmp`;
    try{
      writeFileSync(tmpManifest,manifestJson,"utf8");
      renameSync(tmpManifest,manifestPath);
    }catch(err){
      rmSync(tmpManifest,{force:true});
      throw err;
    }
    if(clearJournal){
      rmSync(journalPath,{force:true});
    }
    const manifestSha256=createHash("sha256").update(manifestJson).digest("hex");
    return {manifestPath,manifestSha256,manifest,runStats};
  };

  // Persist any WAL-recovered archives immediately before launching new network requests so an abort/503 never strands recovered zips outside manifest.json.
  if(startupRecovered.size>0){
    flushManifest([],{clearJournal:true});
    startupRecovered.clear();
  }

  const completedEntries=[];
  let entries;
  try{
    entries=await runPool(
      specs,
      concurrency,
      spec=>fetchOneArtifact(spec,{rawDir,journalPath,fetchImpl}),
      res=>{completedEntries.push(res);}
    );
  }catch(err){
    const remainingRecovered=recoverWalJournal();
    if(completedEntries.some(e=>e.status==="VERIFIED")||remainingRecovered.size>0){
      flushManifest(completedEntries,{clearJournal:true});
    }
    throw err;
  }

  return flushManifest(entries,{clearJournal:true});
}
