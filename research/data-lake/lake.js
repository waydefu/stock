import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {existsSync,mkdirSync,readdirSync,readFileSync,renameSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {
  detectFundingSequenceAnomalies,
  detectKlineSequenceAnomalies,
  INTERVAL_MS,
  parseFundingCsv,
  parseKlinesCsv,
  parseMetricsCsv
} from "./csv.js";
import {enumerateMonths} from "./fetch.js";
import {extractSingleFileZip,verifyChecksum} from "./zip.js";

const DAY_MS=86400000;
const DEFAULT_DUCKDB_PATHS=["/usr/local/bin/duckdb","/usr/bin/duckdb"];

function codedError(code,message){
  const err=new Error(`${code}: ${message}`);
  err.code=code;
  return err;
}

export function resolveDuckdbBin(duckdbBin=null){
  if(duckdbBin){
    if(!existsSync(duckdbBin)){
      throw codedError("DUCKDB_NOT_FOUND",`DuckDB binary not found at ${duckdbBin}`);
    }
    return duckdbBin;
  }
  for(const candidate of DEFAULT_DUCKDB_PATHS){
    if(existsSync(candidate))return candidate;
  }
  throw codedError("DUCKDB_NOT_FOUND","DuckDB binary not found in /usr/local/bin/duckdb or /usr/bin/duckdb");
}

function sqlStr(val){
  if(val===null||val===undefined)return "NULL";
  return `'${String(val).replaceAll("'","''")}'`;
}

export function runDuckdbSql(dbPath,sql,{duckdbBin=null,json=false}={}){
  const bin=resolveDuckdbBin(duckdbBin);
  const args=json?[dbPath,"-json"]:[dbPath];
  const stdout=execFileSync(bin,args,{
    input:sql,
    encoding:"utf8",
    maxBuffer:64*1024*1024
  });
  if(!json)return stdout;
  const trimmed=stdout.trim();
  return trimmed?JSON.parse(trimmed):[];
}

export function verifySplitGuard({splitsLock,queryEndMs,unlockHoldout=false,manifestPath=null}){
  if(!splitsLock||!splitsLock.splits||!splitsLock.splits.LOCKED_HOLDOUT){
    throw codedError("INVALID_SPLIT_LOCK","Malformed splits.lock.json");
  }
  let actualManifestSha256=null;
  if(manifestPath&&existsSync(manifestPath)){
    actualManifestSha256=createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
    if(splitsLock.manifest_sha256&&splitsLock.manifest_sha256!==actualManifestSha256){
      throw codedError(
        "MANIFEST_MISMATCH",
        `manifest.json SHA-256 mismatch: expected ${splitsLock.manifest_sha256}, got ${actualManifestSha256}`
      );
    }
  }else if(splitsLock.manifest_sha256){
    throw codedError("MANIFEST_MISMATCH",`Missing manifest.json at ${manifestPath||"(unspecified)"}`);
  }

  const trainStartMs=splitsLock.splits.TRAIN?.start_ms;
  const holdoutStartMs=splitsLock.splits.LOCKED_HOLDOUT.start_ms;
  const holdoutEndMs=splitsLock.splits.LOCKED_HOLDOUT.end_ms;
  const isUnlocked=Boolean(unlockHoldout||splitsLock.holdout_unlocked);
  if(Number.isFinite(queryEndMs)){
    if(Number.isFinite(trainStartMs)&&queryEndMs<trainStartMs){
      throw codedError(
        "OUT_OF_RANGE",
        `Query end (${new Date(queryEndMs).toISOString()}) precedes TRAIN start (${splitsLock.splits.TRAIN.start_iso})`
      );
    }
    if(Number.isFinite(holdoutEndMs)&&queryEndMs>=holdoutEndMs){
      throw codedError(
        "OUT_OF_RANGE",
        `Query end (${new Date(queryEndMs).toISOString()}) is at or past exclusive LOCKED_HOLDOUT end (${splitsLock.splits.LOCKED_HOLDOUT.end_iso})`
      );
    }
    if(queryEndMs>=holdoutStartMs&&!isUnlocked){
      throw codedError(
        "HOLDOUT_LOCKED",
        `Query end (${new Date(queryEndMs).toISOString()}) touches LOCKED_HOLDOUT (>= ${splitsLock.splits.LOCKED_HOLDOUT.start_iso}); pass --unlock-holdout to override`
      );
    }
  }

  let split="TRAIN";
  if(Number.isFinite(queryEndMs)){
    if(queryEndMs>=holdoutStartMs){
      split="LOCKED_HOLDOUT";
    }else if(queryEndMs>=splitsLock.splits.VALIDATION.start_ms){
      split="VALIDATION";
    }
  }

  return {
    split,
    holdoutUnlocked:isUnlocked,
    manifestSha256:actualManifestSha256
  };
}

export function computeUniverseMembership({dailyKlines,config,months}){
  const rules=config.universe_rules;
  const lifecycle=config.symbol_lifecycle||{};
  const excludedSet=new Set(config.excluded_symbols||[]);
  const isExcludedNonSpotAsset=sym=>excludedSet.has(sym);
  const bySymbol=new Map();

  for(const row of dailyKlines){
    if(row.interval&&row.interval!=="1d")continue;
    if(isExcludedNonSpotAsset(row.symbol))continue;
    if(!bySymbol.has(row.symbol))bySymbol.set(row.symbol,[]);
    bySymbol.get(row.symbol).push(row);
  }
  for(const rows of bySymbol.values()){
    rows.sort((a,b)=>a.open_time_ms-b.open_time_ms);
  }

  const results=[];
  for(const asOfMonth of months){
    const [year,month]=asOfMonth.split("-").map(Number);
    const monthStartMs=Date.UTC(year,month-1,1);
    const nextMonthStartMs=Date.UTC(year,month,1);
    const windowStartMs=monthStartMs-rules.trailing_days*DAY_MS;
    const candidates=[];
    const nonCandidates=[];

    const candidateSymbols=[...new Set([...(config.symbols||[]),...bySymbol.keys()])]
      .filter(s=>!isExcludedNonSpotAsset(s))
      .sort();
    for(const symbol of candidateSymbols){
      const rows=bySymbol.get(symbol)||[];
      // Strict point-in-time: ONLY bars closed strictly before monthStartMs.
      const priorRows=rows.filter(r=>r.close_time_ms<monthStartMs);
      if(priorRows.length===0){
        continue;
      }
      const lc=lifecycle[symbol]||null;
      const aliasOf=lc?.alias_of??null;
      const relaunchedAtMs=lc?.relaunched_at_iso?Date.parse(lc.relaunched_at_iso):NaN;
      const hasMidMonthRelaunch=Number.isFinite(relaunchedAtMs)&&relaunchedAtMs>monthStartMs&&relaunchedAtMs<nextMonthStartMs;
      const isPostRelaunchMonth=Number.isFinite(relaunchedAtMs)&&monthStartMs>=relaunchedAtMs;
      const effectivePriorRows=isPostRelaunchMonth
        ?priorRows.filter(r=>r.open_time_ms>=relaunchedAtMs)
        :priorRows;
      if(effectivePriorRows.length===0){
        continue;
      }

      const relaunchTag=Number.isFinite(relaunchedAtMs)?`${symbol}#relaunch-${lc.relaunched_at_iso.slice(0,10)}`:symbol;
      const assetId=isPostRelaunchMonth?relaunchTag:symbol;
      const migratedAtMs=lc?.migrated_to&&lc?.migrated_at_iso?Date.parse(lc.migrated_at_iso):NaN;
      const hasMidMonthMigration=Number.isFinite(migratedAtMs)&&migratedAtMs>monthStartMs&&migratedAtMs<nextMonthStartMs;
      const delistedAtMs=lc?.delisted_at_iso?Date.parse(lc.delisted_at_iso):NaN;
      const hasMidMonthDelisting=Number.isFinite(delistedAtMs)&&delistedAtMs>monthStartMs&&delistedAtMs<nextMonthStartMs;

      const effectiveFromMs=monthStartMs;
      let effectiveToMs=nextMonthStartMs;
      if(hasMidMonthRelaunch)effectiveToMs=Math.min(effectiveToMs,relaunchedAtMs);
      if(hasMidMonthMigration)effectiveToMs=Math.min(effectiveToMs,migratedAtMs);
      if(hasMidMonthDelisting)effectiveToMs=Math.min(effectiveToMs,delistedAtMs);

      // Mid-month relaunch creates a distinct asset segment starting at relaunchedAtMs with 0 prior days -> EXCLUDED.
      if(hasMidMonthRelaunch){
        nonCandidates.push({
          as_of_month:asOfMonth,
          symbol,
          effective_from_ms:relaunchedAtMs,
          effective_to_ms:nextMonthStartMs,
          asset_id:relaunchTag,
          trailing_30d_quote_vol_usdt:0,
          listed_at_ms:relaunchedAtMs,
          status:"EXCLUDED",
          alias_of:null
        });
      }

      let effectiveListedAtMs=effectivePriorRows[0].open_time_ms;
      if(aliasOf&&lc?.effective_month&&asOfMonth>=lc.effective_month){
        const predRows=(bySymbol.get(aliasOf)||[]).filter(r=>r.close_time_ms<monthStartMs);
        if(predRows.length>0){
          effectiveListedAtMs=Math.min(effectiveListedAtMs,predRows[0].open_time_ms);
        }
      }

      const trailingRows=effectivePriorRows.filter(r=>r.open_time_ms>=windowStartMs);
      let trailingQuoteVol=trailingRows.reduce((acc,r)=>acc+r.quote_volume,0);
      let daysPresent=trailingRows.length;
      if(aliasOf&&lc?.effective_month&&asOfMonth>=lc.effective_month&&daysPresent<rules.trailing_days){
        const successorFirstOpenMs=trailingRows.length>0?trailingRows[0].open_time_ms:monthStartMs;
        const predTrailingRows=(bySymbol.get(aliasOf)||[]).filter(
          r=>r.open_time_ms>=windowStartMs&&r.close_time_ms<monthStartMs&&r.open_time_ms<successorFirstOpenMs
        );
        trailingQuoteVol+=predTrailingRows.reduce((acc,r)=>acc+r.quote_volume,0);
        daysPresent+=predTrailingRows.length;
      }
      const listedDays=(monthStartMs-effectiveListedAtMs)/DAY_MS;

      // Mid-month migration or delisting terminates spot eligibility immediately at the exact UTC halt timestamp.
      if(hasMidMonthMigration){
        nonCandidates.push({
          as_of_month:asOfMonth,
          symbol,
          effective_from_ms:migratedAtMs,
          effective_to_ms:nextMonthStartMs,
          asset_id:assetId,
          trailing_30d_quote_vol_usdt:trailingQuoteVol,
          listed_at_ms:effectiveListedAtMs,
          status:"MIGRATED",
          alias_of:aliasOf
        });
      }else if(hasMidMonthDelisting){
        nonCandidates.push({
          as_of_month:asOfMonth,
          symbol,
          effective_from_ms:delistedAtMs,
          effective_to_ms:nextMonthStartMs,
          asset_id:assetId,
          trailing_30d_quote_vol_usdt:trailingQuoteVol,
          listed_at_ms:effectiveListedAtMs,
          status:"DELISTED",
          alias_of:aliasOf
        });
      }

      const isMigrated=Boolean(
        lc?.migrated_to&&(
          lc.migrated_at_iso
            ?monthStartMs>=Date.parse(lc.migrated_at_iso)
            :(lc.effective_month&&asOfMonth>=lc.effective_month)
        )
      );
      if(isMigrated){
        nonCandidates.push({
          as_of_month:asOfMonth,
          symbol,
          effective_from_ms:effectiveFromMs,
          effective_to_ms:effectiveToMs,
          asset_id:assetId,
          trailing_30d_quote_vol_usdt:trailingQuoteVol,
          listed_at_ms:effectiveListedAtMs,
          status:"MIGRATED",
          alias_of:aliasOf
        });
        continue;
      }
      const isDelisted=Boolean(
        lc?.delisted_at_iso
          ?monthStartMs>=Date.parse(lc.delisted_at_iso)
          :(lc?.delisted_month&&asOfMonth>=lc.delisted_month)
      );
      if(isDelisted){
        nonCandidates.push({
          as_of_month:asOfMonth,
          symbol,
          effective_from_ms:effectiveFromMs,
          effective_to_ms:effectiveToMs,
          asset_id:assetId,
          trailing_30d_quote_vol_usdt:trailingQuoteVol,
          listed_at_ms:effectiveListedAtMs,
          status:"DELISTED",
          alias_of:aliasOf
        });
        continue;
      }

      if(
        listedDays>=rules.min_listed_days&&
        daysPresent>=rules.min_days_present&&
        trailingQuoteVol>=rules.min_trailing_30d_quote_vol_usdt
      ){
        candidates.push({
          as_of_month:asOfMonth,
          symbol,
          effective_from_ms:effectiveFromMs,
          effective_to_ms:effectiveToMs,
          asset_id:assetId,
          trailing_30d_quote_vol_usdt:trailingQuoteVol,
          listed_at_ms:effectiveListedAtMs,
          status:"ELIGIBLE",
          alias_of:aliasOf
        });
      }else{
        nonCandidates.push({
          as_of_month:asOfMonth,
          symbol,
          effective_from_ms:effectiveFromMs,
          effective_to_ms:effectiveToMs,
          asset_id:assetId,
          trailing_30d_quote_vol_usdt:trailingQuoteVol,
          listed_at_ms:effectiveListedAtMs,
          status:"EXCLUDED",
          alias_of:aliasOf
        });
      }
    }

    candidates.sort((a,b)=>(b.trailing_30d_quote_vol_usdt-a.trailing_30d_quote_vol_usdt)||a.symbol.localeCompare(b.symbol));
    for(let i=0;i<candidates.length;i++){
      if(i<rules.top_n){
        candidates[i].status="SELECTED";
      }
    }
    const monthRows=[...candidates,...nonCandidates].sort(
      (a,b)=>a.symbol.localeCompare(b.symbol)||a.effective_from_ms-b.effective_from_ms
    );
    results.push(...monthRows);
  }
  return results;
}

function collectRawZipFiles(rawDir){
  const files=[];
  if(!existsSync(rawDir))return files;
  function walk(dir){
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      const full=join(dir,entry.name);
      if(entry.isDirectory()){
        walk(full);
      }else if(entry.isFile()&&entry.name.endsWith(".zip")){
        files.push(full);
      }
    }
  }
  walk(rawDir);
  return files.sort();
}

function periodStartMsFromMonth(yearStr,monthStr){
  return Date.UTC(Number(yearStr),Number(monthStr)-1,1);
}

function periodStartMsFromDay(yearStr,monthStr,dayStr){
  return Date.UTC(Number(yearStr),Number(monthStr)-1,Number(dayStr));
}

function classifyRawFile(relPath){
  const norm=relPath.replaceAll("\\","/");
  let m;
  if((m=norm.match(/^data\/spot\/monthly\/klines\/([A-Z0-9]+)\/(4h|1d)\/\1-\2-(\d{4})-(\d{2})\.zip$/))){
    return {dataset:"spot_klines",symbol:m[1],interval:m[2],periodStartMs:periodStartMsFromMonth(m[3],m[4])};
  }
  if((m=norm.match(/^data\/futures\/um\/monthly\/klines\/([A-Z0-9]+)\/(4h|1d)\/\1-\2-(\d{4})-(\d{2})\.zip$/))){
    return {dataset:"perp_klines",symbol:m[1],interval:m[2],periodStartMs:periodStartMsFromMonth(m[3],m[4])};
  }
  if((m=norm.match(/^data\/futures\/um\/monthly\/fundingRate\/([A-Z0-9]+)\/\1-fundingRate-(\d{4})-(\d{2})\.zip$/))){
    return {dataset:"funding_rates",symbol:m[1],interval:null,periodStartMs:periodStartMsFromMonth(m[2],m[3])};
  }
  if((m=norm.match(/^data\/futures\/um\/daily\/metrics\/([A-Z0-9]+)\/\1-metrics-(\d{4})-(\d{2})-(\d{2})\.zip$/))){
    return {dataset:"oi_metrics_raw",symbol:m[1],interval:null,periodStartMs:periodStartMsFromDay(m[2],m[3],m[4])};
  }
  return null;
}

function csvCell(v){
  if(v===null||v===undefined)return "";
  const s=String(v);
  if(/[",\r\n]/.test(s))return `"${s.replaceAll('"','""')}"`;
  return s;
}

function writeCsvTable(filePath,headers,rows,extractors){
  const lines=[headers.join(",")];
  for(const row of rows){
    lines.push(extractors.map(fn=>csvCell(fn(row))).join(","));
  }
  writeFileSync(filePath,lines.join("\n")+"\n","utf8");
}

export function ingestDataLake({
  config,
  dataDir,
  dbPath=join(dataDir,"lake.duckdb"),
  schemaPath=new URL("./schema.sql",import.meta.url),
  splitsLock=null,
  unlockHoldout=false,
  manifestPath=join(dataDir,"manifest.json"),
  duckdbBin=null
}){
  const rawDir=join(dataDir,"raw");
  const tmpDir=join(dataDir,".tmp");
  if(!existsSync(rawDir)){
    throw codedError("NO_RAW_DATA",`Raw data directory does not exist: ${rawDir}`);
  }
  const zipFiles=collectRawZipFiles(rawDir);
  if(zipFiles.length===0){
    throw codedError("NO_RAW_DATA",`No verified .zip archives found under ${rawDir}`);
  }

  const effectiveSplits=splitsLock||JSON.parse(readFileSync(new URL("./splits.lock.json",import.meta.url),"utf8"));
  const trainStartMs=effectiveSplits.splits.TRAIN.start_ms;
  const validationStartMs=effectiveSplits.splits.VALIDATION.start_ms;
  const holdoutStartMs=effectiveSplits.splits.LOCKED_HOLDOUT.start_ms;
  const holdoutEndMs=effectiveSplits.splits.LOCKED_HOLDOUT.end_ms;
  const holdoutUnlocked=Boolean(unlockHoldout||effectiveSplits.holdout_unlocked);
  const effectiveUpperMs=holdoutUnlocked?holdoutEndMs:holdoutStartMs;

  let manifestSha256=null;
  let expectedManifestByPath=null;
  if(manifestPath&&existsSync(manifestPath)){
    const manifestRaw=readFileSync(manifestPath);
    manifestSha256=createHash("sha256").update(manifestRaw).digest("hex");
    if(effectiveSplits.manifest_sha256&&effectiveSplits.manifest_sha256!==manifestSha256){
      throw codedError(
        "MANIFEST_MISMATCH",
        `manifest.json SHA-256 mismatch: expected ${effectiveSplits.manifest_sha256}, got ${manifestSha256}`
      );
    }
    const parsedManifest=JSON.parse(manifestRaw.toString("utf8"));
    if(!Array.isArray(parsedManifest.artifacts)){
      throw codedError("MANIFEST_MISMATCH","Malformed manifest.json: artifacts array missing");
    }
    expectedManifestByPath=new Map();
    for(const item of parsedManifest.artifacts){
      if(item?.status==="VERIFIED"&&typeof item.rel_path==="string"){
        expectedManifestByPath.set(item.rel_path,item);
      }
    }
    const onDiskRelPaths=new Set(zipFiles.map(z=>z.slice(rawDir.length+1).replaceAll("\\","/")));
    for(const rel of onDiskRelPaths){
      if(!expectedManifestByPath.has(rel)){
        throw codedError("MANIFEST_MISMATCH",`Unlisted archive in rawDir not present in manifest.json: ${rel}`);
      }
    }
    for(const rel of expectedManifestByPath.keys()){
      if(!onDiskRelPaths.has(rel)){
        throw codedError("MANIFEST_MISMATCH",`Archive listed in manifest.json missing from rawDir: ${rel}`);
      }
    }
  }else if(effectiveSplits.manifest_sha256){
    throw codedError(
      "MANIFEST_MISMATCH",
      `Pinned manifest_sha256 (${effectiveSplits.manifest_sha256}) requires manifest.json at ${manifestPath||"(unspecified)"}`
    );
  }

  const spotByKey=new Map();
  const perpByKey=new Map();
  const fundingBySymbol=new Map();
  const oiRawRows=[];
  const anomalies=[];
  let classifiedCount=0;
  let totalRawRows=0;
  let skippedOutOfWindowCount=0;

  for(const zipPath of zipFiles){
    const relPath=zipPath.slice(rawDir.length+1).replaceAll("\\","/");
    const meta=classifyRawFile(relPath);
    if(!meta)continue;
    classifiedCount+=1;

    const zipBuf=readFileSync(zipPath);
    const checksumPath=`${zipPath}.CHECKSUM`;
    if(!existsSync(checksumPath)){
      throw codedError("INVALID_CHECKSUM",`Missing checksum file for ${relPath}`);
    }
    const sumText=readFileSync(checksumPath,"utf8");
    const actualSha=verifyChecksum(zipBuf,sumText,relPath.split("/").at(-1));
    if(expectedManifestByPath){
      const expected=expectedManifestByPath.get(relPath);
      if(!expected||typeof expected.sha256!=="string"||expected.sha256!==actualSha){
        throw codedError("MANIFEST_MISMATCH",`Archive SHA-256 differs from manifest.json for ${relPath}`);
      }
    }

    // Never unzip or parse archives whose period starts at or past effectiveUpperMs (sealed holdout / post-window).
    if(Number.isFinite(meta.periodStartMs)&&meta.periodStartMs>=effectiveUpperMs){
      skippedOutOfWindowCount+=1;
      continue;
    }

    const {content}=extractSingleFileZip(zipBuf);
    const csvText=content.toString("utf8");

    if(meta.dataset==="spot_klines"||meta.dataset==="perp_klines"){
      const kind=meta.dataset==="spot_klines"?"spot":"perp";
      const parsed=parseKlinesCsv({
        kind,
        symbol:meta.symbol,
        interval:meta.interval,
        csvText,
        sourceFile:relPath,
        maxEndMs:effectiveUpperMs
      });
      totalRawRows+=parsed.rows.length+(parsed.skippedOutOfWindow||0);
      skippedOutOfWindowCount+=parsed.skippedOutOfWindow||0;
      const target=meta.dataset==="spot_klines"?spotByKey:perpByKey;
      const key=`${meta.symbol}|${meta.interval}`;
      if(parsed.rows.length>0){
        if(!target.has(key))target.set(key,[]);
        target.get(key).push(...parsed.rows);
      }
      for(const a of parsed.anomalies){
        if(a.code!=="KLINE_GAP"&&(a.event_time_ms===null||a.event_time_ms===undefined||a.event_time_ms<effectiveUpperMs)){
          anomalies.push(a);
        }
      }
    }else if(meta.dataset==="funding_rates"){
      const parsed=parseFundingCsv({
        symbol:meta.symbol,
        csvText,
        sourceFile:relPath,
        maxEndMs:effectiveUpperMs
      });
      totalRawRows+=parsed.rows.length+(parsed.skippedOutOfWindow||0);
      skippedOutOfWindowCount+=parsed.skippedOutOfWindow||0;
      if(parsed.rows.length>0){
        if(!fundingBySymbol.has(meta.symbol))fundingBySymbol.set(meta.symbol,[]);
        fundingBySymbol.get(meta.symbol).push(...parsed.rows);
      }
      for(const a of parsed.anomalies){
        if(a.code!=="FUNDING_GAP"&&(a.event_time_ms===null||a.event_time_ms===undefined||a.event_time_ms<effectiveUpperMs)){
          anomalies.push(a);
        }
      }
    }else if(meta.dataset==="oi_metrics_raw"){
      const parsed=parseMetricsCsv({
        symbol:meta.symbol,
        csvText,
        sourceFile:relPath,
        maxEndMs:effectiveUpperMs
      });
      totalRawRows+=parsed.rows.length+(parsed.skippedOutOfWindow||0);
      skippedOutOfWindowCount+=parsed.skippedOutOfWindow||0;
      oiRawRows.push(...parsed.rows);
      for(const a of parsed.anomalies){
        if(a.event_time_ms===null||a.event_time_ms===undefined||a.event_time_ms<effectiveUpperMs){
          anomalies.push(a);
        }
      }
    }
  }

  if(classifiedCount===0||(totalRawRows===0&&skippedOutOfWindowCount===0)){
    throw codedError(
      "NO_RAW_DATA",
      `No recognized Binance Vision records parsed from ${rawDir} (zips=${zipFiles.length}, classified=${classifiedCount}, rows=${totalRawRows})`
    );
  }

  // Sequence & gap detection runs strictly on pre-ceiling rows so locked holdout files leave ZERO trace in ingest_anomalies.
  const spotRows=[];
  for(const [key,rows] of spotByKey.entries()){
    const [symbol,interval]=key.split("|");
    const checked=detectKlineSequenceAnomalies(rows,INTERVAL_MS[interval],{
      dataset:"spot_klines",
      symbol,
      interval
    });
    spotRows.push(...checked.rows);
    anomalies.push(...checked.anomalies);
  }

  const perpRows=[];
  for(const [key,rows] of perpByKey.entries()){
    const [symbol,interval]=key.split("|");
    const checked=detectKlineSequenceAnomalies(rows,INTERVAL_MS[interval],{
      dataset:"perp_klines",
      symbol,
      interval
    });
    perpRows.push(...checked.rows);
    anomalies.push(...checked.anomalies);
  }

  const finalFunding=[];
  for(const [symbol,rows] of [...fundingBySymbol.entries()].sort((a,b)=>a[0].localeCompare(b[0]))){
    const checked=detectFundingSequenceAnomalies(rows,{symbol});
    finalFunding.push(...checked.rows);
    anomalies.push(...checked.anomalies);
  }

  const dedupOi=new Map();
  for(const r of oiRawRows){
    const k=`${r.symbol}|${r.create_time_ms}`;
    if(!dedupOi.has(k))dedupOi.set(k,r);
  }
  const finalOiRaw=[...dedupOi.values()].sort((a,b)=>a.symbol.localeCompare(b.symbol)||a.create_time_ms-b.create_time_ms);

  // Flag any 1d bar (or full 24h of 4h-only perp bars) whose in-bar funding settlements are incomplete OR completely missing on a perp day, even when a perp symbol has zero funding archives ingested.
  const fundingBySymDay=new Map();
  for(const f of finalFunding){
    const dayOpen=Math.floor(f.settlement_slot_ms/DAY_MS)*DAY_MS;
    const k=`${f.symbol}|${dayOpen}`;
    if(!fundingBySymDay.has(k))fundingBySymDay.set(k,{hours:0,sourceFile:f.source_file});
    fundingBySymDay.get(k).hours+=f.funding_interval_hours;
  }
  const perpDays=new Set(
    perpRows.filter(b=>b.interval==="1d").map(b=>`${b.symbol}|${b.open_time_ms}`)
  );
  const seenDailyFundingDays=new Set();
  const flaggedIncompleteDays=new Set();
  for(const bar of [...perpRows,...spotRows]){
    if(bar.interval!=="1d")continue;
    const k=`${bar.symbol}|${bar.open_time_ms}`;
    if(seenDailyFundingDays.has(k))continue;
    seenDailyFundingDays.add(k);
    const info=fundingBySymDay.get(k);
    const expectedHours=(bar.close_time_ms-bar.open_time_ms+1)/3600000;
    if(!info){
      if(perpDays.has(k)){
        flaggedIncompleteDays.add(k);
        anomalies.push({
          dataset:"funding_rates",
          symbol:bar.symbol,
          interval:"1d",
          event_time_ms:bar.close_time_ms,
          code:"FUNDING_INCOMPLETE_DAY",
          detail:`Missing all daily funding settlements (0h covered < ${expectedHours}h expected)`,
          source_file:bar.source_file
        });
      }
      continue;
    }
    if(info.hours<expectedHours){
      flaggedIncompleteDays.add(k);
      anomalies.push({
        dataset:"funding_rates",
        symbol:bar.symbol,
        interval:"1d",
        event_time_ms:bar.close_time_ms,
        code:"FUNDING_INCOMPLETE_DAY",
        detail:`Incomplete daily funding settlements (${info.hours}h covered < ${expectedHours}h expected)`,
        source_file:info.sourceFile||bar.source_file
      });
    }
  }
  const perp4hDays=new Map();
  for(const bar of perpRows){
    if(bar.interval!=="4h")continue;
    const dayOpen=Math.floor(bar.open_time_ms/DAY_MS)*DAY_MS;
    const k=`${bar.symbol}|${dayOpen}`;
    if(perpDays.has(k)||flaggedIncompleteDays.has(k))continue;
    const coveredHours=(bar.close_time_ms-bar.open_time_ms+1)/3600000;
    const cur=perp4hDays.get(k)||{symbol:bar.symbol,hours:0,maxClose:bar.close_time_ms,sourceFile:bar.source_file};
    cur.hours+=coveredHours;
    if(bar.close_time_ms>cur.maxClose)cur.maxClose=bar.close_time_ms;
    perp4hDays.set(k,cur);
  }
  for(const [k,dayInfo] of perp4hDays.entries()){
    if(dayInfo.hours<24)continue;
    const info=fundingBySymDay.get(k);
    if(!info){
      anomalies.push({
        dataset:"funding_rates",
        symbol:dayInfo.symbol,
        interval:"4h",
        event_time_ms:dayInfo.maxClose,
        code:"FUNDING_INCOMPLETE_DAY",
        detail:"Missing all daily funding settlements on 4h-only perp day (0h covered < 24h expected)",
        source_file:dayInfo.sourceFile
      });
    }else if(info.hours<24){
      anomalies.push({
        dataset:"funding_rates",
        symbol:dayInfo.symbol,
        interval:"4h",
        event_time_ms:dayInfo.maxClose,
        code:"FUNDING_INCOMPLETE_DAY",
        detail:`Incomplete daily funding settlements on 4h-only perp day (${info.hours}h covered < 24h expected)`,
        source_file:info.sourceFile||dayInfo.sourceFile
      });
    }
  }

  const visibleAnomalies=anomalies.filter(
    a=>a.event_time_ms===null||a.event_time_ms===undefined||a.event_time_ms<effectiveUpperMs
  );

  const totalVisibleRows=spotRows.length+perpRows.length+finalFunding.length+finalOiRaw.length;
  if(totalVisibleRows===0){
    throw codedError(
      "HOLDOUT_LOCKED",
      `All ${totalRawRows+skippedOutOfWindowCount} parsed record(s)/archive(s) fall at or past locked split boundary (${new Date(effectiveUpperMs).toISOString()}); pass --unlock-holdout to ingest LOCKED_HOLDOUT`
    );
  }

  const assetEpochRows=[];
  for(const [sym,lc] of Object.entries(config.symbol_lifecycle||{})){
    const relaunchedAtMs=lc?.relaunched_at_iso?Date.parse(lc.relaunched_at_iso):NaN;
    if(Number.isFinite(relaunchedAtMs)){
      assetEpochRows.push({
        symbol:sym,
        effective_from_ms:0,
        effective_to_ms:relaunchedAtMs,
        asset_id:sym
      });
      assetEpochRows.push({
        symbol:sym,
        effective_from_ms:relaunchedAtMs,
        effective_to_ms:Number.MAX_SAFE_INTEGER,
        asset_id:`${sym}#relaunch-${lc.relaunched_at_iso.slice(0,10)}`
      });
    }
  }
  assetEpochRows.sort((a,b)=>a.symbol.localeCompare(b.symbol)||a.effective_from_ms-b.effective_from_ms);

  const perpMapRows=[];
  for(const entry of config.perp_symbol_aliases||[]){
    const divisor=Number(entry.price_divisor);
    if(!entry.spot_symbol||!entry.perp_symbol||!Number.isFinite(divisor)||!(divisor>0)){
      throw codedError("INVALID_CONFIG",`Invalid perp_symbol_aliases entry: ${JSON.stringify(entry)}`);
    }
    const fromMs=entry.effective_from_iso?Date.parse(entry.effective_from_iso):0;
    const toMs=entry.effective_to_iso?Date.parse(entry.effective_to_iso):Number.MAX_SAFE_INTEGER;
    if(!Number.isFinite(fromMs)||!Number.isFinite(toMs)||fromMs>=toMs){
      throw codedError("INVALID_CONFIG",`Invalid perp_symbol_aliases effective bounds for ${entry.perp_symbol}`);
    }
    perpMapRows.push({
      perp_symbol:entry.perp_symbol,
      effective_from_ms:fromMs,
      effective_to_ms:toMs,
      spot_symbol:entry.spot_symbol,
      price_divisor:divisor
    });
  }
  perpMapRows.sort((a,b)=>a.perp_symbol.localeCompare(b.perp_symbol)||a.effective_from_ms-b.effective_from_ms);

  const allMonths=enumerateMonths(config.date_window.start_month,config.date_window.end_month);
  const allowedMonths=allMonths.filter(m=>{
    const [y,mo]=m.split("-").map(Number);
    return Date.UTC(y,mo-1,1)<effectiveUpperMs;
  });
  const dailySpot=spotRows.filter(r=>r.interval==="1d");
  const universeRows=computeUniverseMembership({
    dailyKlines:dailySpot,
    config,
    months:allowedMonths
  });

  mkdirSync(dataDir,{recursive:true});
  rmSync(tmpDir,{recursive:true,force:true});
  mkdirSync(tmpDir,{recursive:true});

  try{
    const spotCsv=join(tmpDir,"spot_klines.csv");
    const perpCsv=join(tmpDir,"perp_klines.csv");
    const fundingCsv=join(tmpDir,"funding_rates.csv");
    const oiCsv=join(tmpDir,"oi_metrics_raw.csv");
    const universeCsv=join(tmpDir,"universe_membership.csv");
    const epochCsv=join(tmpDir,"symbol_asset_epochs.csv");
    const perpMapCsv=join(tmpDir,"symbol_perp_map.csv");
    const anomalyCsv=join(tmpDir,"ingest_anomalies.csv");

    const klineHeaders=[
      "symbol","interval","open_time_ms","close_time_ms","open","high","low","close",
      "volume","quote_volume","trade_count","taker_buy_volume","taker_buy_quote_volume","source_file"
    ];
    const klineExtractors=[
      r=>r.symbol,r=>r.interval,r=>r.open_time_ms,r=>r.close_time_ms,r=>r.open,r=>r.high,r=>r.low,r=>r.close,
      r=>r.volume,r=>r.quote_volume,r=>r.trade_count,r=>r.taker_buy_volume,r=>r.taker_buy_quote_volume,r=>r.source_file
    ];
    writeCsvTable(spotCsv,klineHeaders,spotRows,klineExtractors);
    writeCsvTable(perpCsv,klineHeaders,perpRows,klineExtractors);

    writeCsvTable(
      fundingCsv,
      ["symbol","calc_time_ms","settlement_slot_ms","funding_interval_hours","last_funding_rate","source_file"],
      finalFunding,
      [r=>r.symbol,r=>r.calc_time_ms,r=>r.settlement_slot_ms,r=>r.funding_interval_hours,r=>r.last_funding_rate,r=>r.source_file]
    );

    writeCsvTable(
      oiCsv,
      [
        "symbol","create_time_ms","sum_open_interest","sum_open_interest_value",
        "count_toptrader_long_short_ratio","sum_toptrader_long_short_ratio",
        "count_long_short_ratio","sum_taker_long_short_vol_ratio","source_file"
      ],
      finalOiRaw,
      [
        r=>r.symbol,r=>r.create_time_ms,r=>r.sum_open_interest,r=>r.sum_open_interest_value,
        r=>r.count_toptrader_long_short_ratio,r=>r.sum_toptrader_long_short_ratio,
        r=>r.count_long_short_ratio,r=>r.sum_taker_long_short_vol_ratio,r=>r.source_file
      ]
    );

    writeCsvTable(
      universeCsv,
      [
        "as_of_month","symbol","effective_from_ms","effective_to_ms","asset_id",
        "trailing_30d_quote_vol_usdt","listed_at_ms","status","alias_of"
      ],
      universeRows,
      [
        r=>r.as_of_month,r=>r.symbol,r=>r.effective_from_ms,r=>r.effective_to_ms,r=>r.asset_id,
        r=>r.trailing_30d_quote_vol_usdt,r=>r.listed_at_ms,r=>r.status,r=>r.alias_of
      ]
    );

    writeCsvTable(
      epochCsv,
      ["symbol","effective_from_ms","effective_to_ms","asset_id"],
      assetEpochRows,
      [r=>r.symbol,r=>r.effective_from_ms,r=>r.effective_to_ms,r=>r.asset_id]
    );

    writeCsvTable(
      perpMapCsv,
      ["perp_symbol","effective_from_ms","effective_to_ms","spot_symbol","price_divisor"],
      perpMapRows,
      [r=>r.perp_symbol,r=>r.effective_from_ms,r=>r.effective_to_ms,r=>r.spot_symbol,r=>r.price_divisor]
    );

    writeCsvTable(
      anomalyCsv,
      ["dataset","symbol","interval","event_time_ms","code","detail","source_file"],
      visibleAnomalies,
      [r=>r.dataset,r=>r.symbol,r=>r.interval,r=>r.event_time_ms,r=>r.code,r=>r.detail,r=>r.source_file]
    );

    const schemaSql=readFileSync(schemaPath,"utf8");
    const loadSql=`
${schemaSql}
DELETE FROM lake_meta;
INSERT INTO lake_meta (id, train_start_ms, validation_start_ms, holdout_start_ms, holdout_end_ms, holdout_unlocked, manifest_sha256)
VALUES (1, ${trainStartMs}, ${validationStartMs}, ${holdoutStartMs}, ${holdoutEndMs}, ${holdoutUnlocked?"TRUE":"FALSE"}, ${sqlStr(manifestSha256)});
DELETE FROM symbol_asset_epochs;
DELETE FROM symbol_perp_map;
DELETE FROM spot_klines;
DELETE FROM perp_klines;
DELETE FROM funding_rates;
DELETE FROM oi_metrics_raw;
DELETE FROM oi_metrics;
DELETE FROM universe_membership;
DELETE FROM ingest_anomalies;

COPY symbol_asset_epochs FROM ${sqlStr(epochCsv)} (HEADER, DELIMITER ',', NULL '');
COPY symbol_perp_map FROM ${sqlStr(perpMapCsv)} (HEADER, DELIMITER ',', NULL '');
COPY spot_klines FROM ${sqlStr(spotCsv)} (HEADER, DELIMITER ',', NULL '');
COPY perp_klines FROM ${sqlStr(perpCsv)} (HEADER, DELIMITER ',', NULL '');
COPY funding_rates FROM ${sqlStr(fundingCsv)} (HEADER, DELIMITER ',', NULL '');
COPY oi_metrics_raw FROM ${sqlStr(oiCsv)} (HEADER, DELIMITER ',', NULL '');
COPY universe_membership FROM ${sqlStr(universeCsv)} (HEADER, DELIMITER ',', NULL '');
COPY ingest_anomalies FROM ${sqlStr(anomalyCsv)} (HEADER, DELIMITER ',', NULL '');

INSERT INTO oi_metrics
WITH all_bars AS (
  SELECT
    COALESCE(pm.perp_symbol, s.symbol) AS symbol,
    s.interval,
    s.open_time_ms,
    s.close_time_ms
  FROM spot_klines s
  LEFT JOIN symbol_perp_map pm
    ON pm.spot_symbol = s.symbol
   AND s.open_time_ms >= pm.effective_from_ms
   AND s.open_time_ms < pm.effective_to_ms
  UNION
  SELECT
    p.symbol,
    p.interval,
    p.open_time_ms,
    p.close_time_ms
  FROM perp_klines p
)
SELECT
  b.symbol,
  b.interval,
  b.open_time_ms,
  b.close_time_ms,
  r.create_time_ms AS oi_last_create_time_ms,
  r.sum_open_interest,
  r.sum_open_interest_value,
  r.count_toptrader_long_short_ratio,
  r.sum_toptrader_long_short_ratio,
  r.count_long_short_ratio,
  r.sum_taker_long_short_vol_ratio
FROM all_bars b
JOIN LATERAL (
  SELECT *
  FROM oi_metrics_raw r
  WHERE r.symbol = b.symbol
    AND r.create_time_ms > b.open_time_ms
    AND r.create_time_ms <= b.close_time_ms
  ORDER BY r.create_time_ms DESC
  LIMIT 1
) r ON TRUE;
`;
    const tmpDbPath=`${dbPath}.tmp`;
    rmSync(tmpDbPath,{force:true});
    rmSync(`${tmpDbPath}.wal`,{force:true});
    runDuckdbSql(tmpDbPath,loadSql,{duckdbBin});
    rmSync(`${dbPath}.wal`,{force:true});
    renameSync(tmpDbPath,dbPath);
  }finally{
    rmSync(tmpDir,{recursive:true,force:true});
  }

  return {
    dbPath,
    counts:{
      spot_klines:spotRows.length,
      perp_klines:perpRows.length,
      funding_rates:finalFunding.length,
      oi_metrics_raw:finalOiRaw.length,
      universe_membership:universeRows.length,
      ingest_anomalies:visibleAnomalies.length
    }
  };
}

export function generateQualityReport({dbPath,duckdbBin=null,outPath=null}){
  const countsRows=runDuckdbSql(dbPath,`
    SELECT 'spot_klines' AS tbl, COUNT(*)::BIGINT AS cnt, MIN(open_time_ms) AS min_ms, MAX(close_time_ms) AS max_ms FROM spot_klines
    UNION ALL
    SELECT 'perp_klines', COUNT(*)::BIGINT, MIN(open_time_ms), MAX(close_time_ms) FROM perp_klines
    UNION ALL
    SELECT 'funding_rates', COUNT(*)::BIGINT, MIN(calc_time_ms), MAX(calc_time_ms) FROM funding_rates
    UNION ALL
    SELECT 'oi_metrics_raw', COUNT(*)::BIGINT, MIN(create_time_ms), MAX(create_time_ms) FROM oi_metrics_raw
    UNION ALL
    SELECT 'oi_metrics', COUNT(*)::BIGINT, MIN(open_time_ms), MAX(close_time_ms) FROM oi_metrics
    UNION ALL
    SELECT 'universe_membership', COUNT(*)::BIGINT, NULL, NULL FROM universe_membership
    UNION ALL
    SELECT 'ingest_anomalies', COUNT(*)::BIGINT, MIN(event_time_ms), MAX(event_time_ms) FROM ingest_anomalies;
  `,{duckdbBin,json:true});

  const anomalySummary=runDuckdbSql(dbPath,`
    SELECT code, COUNT(*)::BIGINT AS cnt
    FROM ingest_anomalies
    GROUP BY code
    ORDER BY code;
  `,{duckdbBin,json:true});

  const universeSummary=runDuckdbSql(dbPath,`
    SELECT
      as_of_month,
      SUM(CASE WHEN status = 'SELECTED' THEN 1 ELSE 0 END)::BIGINT AS selected_count,
      SUM(CASE WHEN status = 'ELIGIBLE' THEN 1 ELSE 0 END)::BIGINT AS eligible_count,
      SUM(CASE WHEN status = 'MIGRATED' THEN 1 ELSE 0 END)::BIGINT AS migrated_count,
      SUM(CASE WHEN status = 'DELISTED' THEN 1 ELSE 0 END)::BIGINT AS delisted_count
    FROM universe_membership
    GROUP BY as_of_month
    ORDER BY as_of_month;
  `,{duckdbBin,json:true});

  const report={counts:countsRows,anomalies:anomalySummary,universe:universeSummary};

  if(outPath){
    const fmtDate=ms=>ms===null||ms===undefined?"—":new Date(Number(ms)).toISOString();
    const lines=[
      "# Binance Vision 歷史資料湖品質報告",
      "",
      "## 資料表筆數與時間涵蓋",
      "| 資料表 | 筆數 | 起始 (UTC) | 結束 (UTC) |",
      "|---|---|---|---|",
      ...countsRows.map(r=>`| \`${r.tbl}\` | ${r.cnt} | ${fmtDate(r.min_ms)} | ${fmtDate(r.max_ms)} |`),
      "",
      "## 異常統計（無合成補值）",
      anomalySummary.length===0
        ?"- 無異常記錄。"
        :anomalySummary.map(r=>`- \`${r.code}\`: ${r.cnt}`).join("\n"),
      "",
      "## 月度 Universe 統計（Point-in-Time）",
      universeSummary.length===0
        ?"- 尚無月度 universe 記錄。"
        :[
          "| 月份 | SELECTED | ELIGIBLE | MIGRATED | DELISTED |",
          "|---|---|---|---|---|",
          ...universeSummary.map(r=>`| ${r.as_of_month} | ${r.selected_count} | ${r.eligible_count} | ${r.migrated_count} | ${r.delisted_count} |`)
        ].join("\n"),
      ""
    ];
    writeFileSync(outPath,lines.join("\n"),"utf8");
  }

  return report;
}
