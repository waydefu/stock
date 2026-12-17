import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {parseBoolFlag,parsePositiveIntFlag,parseStrictIsoTimestamp} from "../research/data-lake/cli.js";
import {
  buildSingleEntryZip,
  extractSingleFileZip,
  verifyChecksum
} from "../research/data-lake/zip.js";
import {
  INTERVAL_MS,
  normalizeVisionTimestamp,
  parseFundingCsv,
  parseKlinesCsv,
  parseMetricsCsv
} from "../research/data-lake/csv.js";
import {
  assertAllowedOriginUrl,
  buildVisionArtifactSpec,
  discoverSpotUsdtSymbols,
  fetchDataLake,
  validateSymbol
} from "../research/data-lake/fetch.js";
import {
  computeUniverseMembership,
  generateQualityReport,
  ingestDataLake,
  resolveDuckdbBin,
  runDuckdbSql,
  verifySplitGuard
} from "../research/data-lake/lake.js";

const CONFIG=JSON.parse(readFileSync(new URL("../research/data-lake/config.json",import.meta.url),"utf8"));
const SPLITS_LOCK=JSON.parse(readFileSync(new URL("../research/data-lake/splits.lock.json",import.meta.url),"utf8"));

let hasDuckdb=true;
try{
  resolveDuckdbBin();
}catch{
  hasDuckdb=false;
}

test("1. ZIP + .CHECKSUM SHA-256 pass, tamper INVALID_CHECKSUM, and CORRUPT_ARCHIVE",()=>{
  const csv="1704067200000,100,105,99,104,10,1704081599999,1020,50,5,510,0\n";
  const zip=buildSingleEntryZip("BTCUSDT-4h-2024-01.csv",csv);
  const sha=createHash("sha256").update(zip).digest("hex");
  const checksumText=`${sha}  BTCUSDT-4h-2024-01.zip\n`;

  assert.equal(verifyChecksum(zip,checksumText,"BTCUSDT-4h-2024-01.zip"),sha);
  const extracted=extractSingleFileZip(zip);
  assert.equal(extracted.filename,"BTCUSDT-4h-2024-01.csv");
  assert.equal(extracted.content.toString("utf8"),csv);

  // Tamper ZIP payload -> INVALID_CHECKSUM
  const tampered=Buffer.from(zip);
  tampered[tampered.length-1]^=0xff;
  assert.throws(()=>verifyChecksum(tampered,checksumText,"BTCUSDT-4h-2024-01.zip"),err=>err.code==="INVALID_CHECKSUM");

  // Corrupt ZIP -> CORRUPT_ARCHIVE
  assert.throws(()=>extractSingleFileZip(Buffer.from("not a zip")),err=>err.code==="CORRUPT_ARCHIVE");
  const badCrc=Buffer.from(zip);
  const cdOffset=badCrc.readUInt32LE(badCrc.length-22+16);
  badCrc.writeUInt32LE(0xdeadbeef,cdOffset+16);
  assert.throws(()=>extractSingleFileZip(badCrc),err=>err.code==="CORRUPT_ARCHIVE");

  // Path traversal rejected during build or extract
  assert.throws(()=>buildSingleEntryZip("../evil.csv",csv),err=>err.code==="CORRUPT_ARCHIVE");
});

test("2. Spot 2025-01+ ms and us timestamp normalization + invalid timestamp rejection",()=>{
  // 13-digit ms
  const msNorm=normalizeVisionTimestamp("1704067200000","1704081599999",INTERVAL_MS["4h"]);
  assert.deepEqual(msNorm,{openTimeMs:1704067200000,closeTimeMs:1704081599999});

  // 16-digit us (2025-01+)
  const usNorm=normalizeVisionTimestamp("1793491200000000","1793505599999999",INTERVAL_MS["4h"]);
  assert.deepEqual(usNorm,{openTimeMs:1793491200000,closeTimeMs:1793505599999});

  // 10-digit sec, 19-digit ns, misaligned us, mismatched lengths, off-grid UTC open_time
  assert.throws(()=>normalizeVisionTimestamp("1704067200","1704081599",INTERVAL_MS["4h"]),err=>err.code==="INVALID_TIMESTAMP");
  assert.throws(()=>normalizeVisionTimestamp("1704067200000000000","1704081599999999999",INTERVAL_MS["4h"]),err=>err.code==="INVALID_TIMESTAMP");
  assert.throws(()=>normalizeVisionTimestamp("1793491200000001","1793505599999999",INTERVAL_MS["4h"]),err=>err.code==="INVALID_TIMESTAMP");
  assert.throws(()=>normalizeVisionTimestamp("1793491200000000","1793505599999998",INTERVAL_MS["4h"]),err=>err.code==="INVALID_TIMESTAMP");
  assert.throws(()=>normalizeVisionTimestamp("1704067200000","1793505599999999",INTERVAL_MS["4h"]),err=>err.code==="INVALID_TIMESTAMP");
  const offGridOpen=Date.UTC(2024,0,1,1,0,0);
  assert.throws(
    ()=>normalizeVisionTimestamp(String(offGridOpen),String(offGridOpen+INTERVAL_MS["4h"]-1),INTERVAL_MS["4h"]),
    err=>err.code==="INVALID_TIMESTAMP"
  );
});

test("3. Header vs headerless parsing (including 2022 headerless perp) + UNEXPECTED_HEADER",()=>{
  const spotHeader="open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore\n";
  const row="1704067200000,100,105,99,104,10,1704081599999,1020,50,5,510,0\n";

  // Spot must be headerless
  assert.throws(()=>parseKlinesCsv({kind:"spot",symbol:"BTCUSDT",interval:"4h",csvText:spotHeader+row}),err=>err.code==="UNEXPECTED_HEADER");
  const spotOk=parseKlinesCsv({kind:"spot",symbol:"BTCUSDT",interval:"4h",csvText:row});
  assert.equal(spotOk.rows.length,1);

  // Perp accepts 2023+ exact header OR 2022 headerless numeric rows, rejects unknown headers
  const perpHeaderOk=parseKlinesCsv({kind:"perp",symbol:"BTCUSDT",interval:"4h",csvText:spotHeader+row});
  assert.equal(perpHeaderOk.rows.length,1);
  const perpHeaderlessOk=parseKlinesCsv({kind:"perp",symbol:"BTCUSDT",interval:"4h",csvText:row});
  assert.equal(perpHeaderlessOk.rows.length,1);
  assert.throws(()=>parseKlinesCsv({kind:"perp",symbol:"BTCUSDT",interval:"4h",csvText:"wrong_col,open\n"+row}),err=>err.code==="UNEXPECTED_HEADER");

  // Funding and metrics headers enforced
  assert.throws(()=>parseFundingCsv({symbol:"BTCUSDT",csvText:"1704067200000,8,0.0001\n"}),err=>err.code==="UNEXPECTED_HEADER");
  assert.throws(()=>parseMetricsCsv({symbol:"BTCUSDT",csvText:"2024-01-01 00:00:00,BTCUSDT,1,2,3,4,5,6\n"}),err=>err.code==="UNEXPECTED_HEADER");
});

test("4. Decimal / OHLC invariants + negative funding rate + nullable metrics",()=>{
  // low > open violated
  const badOhlc="1704067200000,100,105,101,104,10,1704081599999,1020,50,5,510,0\n";
  assert.throws(()=>parseKlinesCsv({kind:"spot",symbol:"BTCUSDT",interval:"4h",csvText:badOhlc}),err=>err.code==="INVALID_OHLC");

  // taker_buy > total volume: throws in strictTakerVolume mode, logs anomaly & nulls corrupted taker field in archive mode
  const badVol="1704067200000,100,105,99,104,10,1704081599999,1020,50,11,510,0\n";
  assert.throws(()=>parseKlinesCsv({kind:"spot",symbol:"BTCUSDT",interval:"4h",csvText:badVol,strictTakerVolume:true}),err=>err.code==="INVALID_VOLUME");
  const archiveVol=parseKlinesCsv({kind:"spot",symbol:"ARBUSDT",interval:"4h",csvText:badVol});
  assert.equal(archiveVol.rows[0].taker_buy_volume,null);
  assert.equal(archiveVol.rows[0].taker_buy_quote_volume,510);
  assert.equal(archiveVol.anomalies[0].code,"TAKER_VOLUME_EXCEEDS_TOTAL");

  // Real Binance trading halt / delisting partial bar (including 2025 EOSUSDT .999000 us truncation)
  const partialEos="1748217600000000,0.78,0.80,0.77,0.79,1000,1748228399999000,790,500,400,316,0\n";
  const parsedPartial=parseKlinesCsv({kind:"spot",symbol:"EOSUSDT",interval:"4h",csvText:partialEos});
  assert.equal(parsedPartial.rows.length,1);
  assert.equal(parsedPartial.rows[0].close_time_ms,1748228399999);
  assert.equal(parsedPartial.anomalies[0].code,"PARTIAL_BAR_HALT");

  // Negative funding rate allowed
  const fundingCsv="calc_time,funding_interval_hours,last_funding_rate\n1704096000003,8,-0.000125\n";
  const parsedFunding=parseFundingCsv({symbol:"BTCUSDT",csvText:fundingCsv});
  assert.equal(parsedFunding.rows[0].last_funding_rate,-0.000125);

  // Metrics blank & quoted empty ("") ratios preserved as null + strict UTC parsing
  const metricsCsv=[
    "create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio",
    '2024-01-01 03:55:00,BTCUSDT,12345.6,500000000,"",,NULL,1.12'
  ].join("\n");
  const parsedMetrics=parseMetricsCsv({symbol:"BTCUSDT",csvText:metricsCsv});
  assert.equal(parsedMetrics.rows[0].create_time_ms,Date.UTC(2024,0,1,3,55,0));
  assert.equal(parsedMetrics.rows[0].count_toptrader_long_short_ratio,null);
  assert.equal(parsedMetrics.rows[0].sum_taker_long_short_vol_ratio,1.12);
});

test("5. Duplicate, conflicting kline, and gap detection with zero synthetic forward-fill",()=>{
  const t0=Date.UTC(2024,0,1,0,0,0);
  const t1=t0+INTERVAL_MS["4h"];
  const t3=t0+3*INTERVAL_MS["4h"]; // skips t2 -> KLINE_GAP

  const csv=[
    `${t0},100,105,99,104,10,${t0+INTERVAL_MS["4h"]-1},1020,50,5,510,0`,
    `${t0},100,105,99,104,10,${t0+INTERVAL_MS["4h"]-1},1020,50,5,510,0`, // duplicate
    `${t1},104,106,103,105,12,${t1+INTERVAL_MS["4h"]-1},1248,60,6,624,0`,
    `${t1},104,107,103,106,12,${t1+INTERVAL_MS["4h"]-1},1248,60,6,624,0`, // conflict
    `${t3},106,108,105,107,8,${t3+INTERVAL_MS["4h"]-1},850,40,4,425,0`
  ].join("\n");

  const res=parseKlinesCsv({kind:"spot",symbol:"BTCUSDT",interval:"4h",csvText:csv});
  assert.equal(res.rows.length,3,"Must NOT insert synthetic forward-fill row for missing t2");
  assert.deepEqual(res.anomalies.map(a=>a.code),["DUPLICATE_KLINE","CONFLICTING_KLINE","KLINE_GAP"]);
  assert.equal(res.anomalies[2].event_time_ms,t1+INTERVAL_MS["4h"]);
});

test("6. Funding +3ms jitter settlement_slot_ms alignment & zero lookahead",()=>{
  const t08=Date.UTC(2024,0,1,8,0,0);
  const fundingCsv=[
    "calc_time,funding_interval_hours,last_funding_rate",
    `${t08+3},8,0.0001`,
    `${t08+8*3600000+2},8,0.0009`
  ].join("\n");
  const parsed=parseFundingCsv({symbol:"BTCUSDT",csvText:fundingCsv});
  assert.equal(parsed.rows[0].calc_time_ms,t08+3);
  assert.equal(parsed.rows[0].settlement_slot_ms,t08);
  assert.equal(parsed.rows[1].settlement_slot_ms,t08+8*3600000);

  // Jitter > 60s rejected
  assert.throws(
    ()=>parseFundingCsv({symbol:"BTCUSDT",csvText:`calc_time,funding_interval_hours,last_funding_rate\n${t08+60001},8,0.0001\n`}),
    err=>err.code==="INVALID_TIMESTAMP"
  );
});

test("7. OI strict <= bar_close_time_ms alignment (+1ms excluded) & DuckDB SQL end-to-end",{skip:!hasDuckdb},()=>{
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-e2e-"));
  try{
    const rawDir=join(tmp,"raw");
    const barOpen=Date.UTC(2024,0,1,4,0,0); // 04:00:00Z
    const barClose=barOpen+INTERVAL_MS["4h"]-1; // 07:59:59.999Z
    const bar2Open=Date.UTC(2024,0,1,8,0,0); // 08:00:00Z (no settlement inside (08:00, 12:00])
    const bar2Close=bar2Open+INTERVAL_MS["4h"]-1;
    const dayOpen=Date.UTC(2024,0,1,0,0,0);
    const dayClose=dayOpen+INTERVAL_MS["1d"]-1;
    const t00=Date.UTC(2024,0,1,0,0,0);
    const t08=Date.UTC(2024,0,1,8,0,0); // 08:00:00Z
    const t16=Date.UTC(2024,0,1,16,0,0);
    const t24=Date.UTC(2024,0,2,0,0,0);

    const writeArtifact=(relPath,csvName,csvBody)=>{
      const zip=buildSingleEntryZip(csvName,csvBody);
      const sha=createHash("sha256").update(zip).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(join(full,".."),{recursive:true});
      writeFileSync(full,zip);
      writeFileSync(`${full}.CHECKSUM`,`${sha}  ${relPath.split("/").at(-1)}\n`);
    };

    const btcSpot=`${barOpen},40000,40500,39800,40200,100,${barClose},4020000,500,50,2010000,0\n`;
    const ethSpot=[
      `${barOpen},2000,2050,1980,2000,200,${barClose},400000,400,100,200000,0`,
      `${bar2Open},2000,2020,1990,2010,150,${bar2Close},300000,300,75,150000,0`
    ].join("\n")+"\n";
    const ethPerp=[
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${barOpen},2002,2055,1982,2010,250,${barClose},502500,450,125,251250,0`,
      `${bar2Open},2002,2025,1992,2015,150,${bar2Close},302250,300,75,151125,0`
    ].join("\n");
    const ethSpot1d=`${dayOpen},1990,2060,1980,2020,500,${dayClose},1000000,1000,250,500000,0\n`;
    const ethPerp1d=[
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${dayOpen},1995,2065,1985,2030,500,${dayClose},1010000,1000,250,505000,0`
    ].join("\n");
    const ethFunding=[
      "calc_time,funding_interval_hours,last_funding_rate",
      `${t00+1},8,0.00500`,
      `${t08+3},8,0.00015`,
      `${t16+2},8,0.00025`,
      `${t24+4},8,0.00035`
    ].join("\n");
    // Exact close_time (07:59:59) included; 08:00:00 (> barClose by 1ms) MUST be excluded!
    const ethMetricsDay=`create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio\n2024-01-01 07:59:59,ETHUSDT,50000,100000000,1.2,1.3,1.1,0.95\n2024-01-01 08:00:00,ETHUSDT,99999,199999999,9.9,9.9,9.9,9.9\n`;

    writeArtifact("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip","BTCUSDT-4h-2024-01.csv",btcSpot);
    writeArtifact("data/spot/monthly/klines/ETHUSDT/4h/ETHUSDT-4h-2024-01.zip","ETHUSDT-4h-2024-01.csv",ethSpot);
    writeArtifact("data/futures/um/monthly/klines/ETHUSDT/4h/ETHUSDT-4h-2024-01.zip","ETHUSDT-4h-2024-01.csv",ethPerp);
    writeArtifact("data/spot/monthly/klines/ETHUSDT/1d/ETHUSDT-1d-2024-01.zip","ETHUSDT-1d-2024-01.csv",ethSpot1d);
    writeArtifact("data/futures/um/monthly/klines/ETHUSDT/1d/ETHUSDT-1d-2024-01.zip","ETHUSDT-1d-2024-01.csv",ethPerp1d);
    writeArtifact("data/futures/um/monthly/fundingRate/ETHUSDT/ETHUSDT-fundingRate-2024-01.zip","ETHUSDT-fundingRate-2024-01.csv",ethFunding);
    writeArtifact("data/futures/um/daily/metrics/ETHUSDT/ETHUSDT-metrics-2024-01-01.zip","ETHUSDT-metrics-2024-01-01.csv",ethMetricsDay);

    const dbPath=join(tmp,"lake.duckdb");
    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath});

    const rows4h=runDuckdbSql(
      dbPath,
      `SELECT * FROM aligned_4h_panel WHERE symbol = 'ETHUSDT' ORDER BY open_time_ms;`,
      {json:true}
    );
    assert.equal(rows4h.length,2);
    // 04:00..07:59:59.999 bar carries 00:00 funding strictly <= close_time_ms (08:00:00.003 is NOT leaked early!)
    const r=rows4h[0];
    assert.equal(r.funding_settlement_slot_ms,t00);
    assert.equal(r.funding_calc_time_ms,t00+1);
    assert.equal(r.event_at_ms,r.close_time_ms);
    assert.ok(r.funding_calc_time_ms<=r.close_time_ms&&r.funding_calc_time_ms<=r.event_at_ms);
    assert.equal(r.funding_rate,0.00500);
    assert.equal(r.funding_settled_in_bar,null);
    assert.equal(r.oi_last_create_time_ms,Date.UTC(2024,0,1,7,59,59));
    assert.equal(r.sum_open_interest,50000);
    assert.ok(Math.abs(r.basis-((2010-2000)/2000))<1e-12);
    assert.ok(Math.abs(r.alt_btc_close-(2000/40200))<1e-12);

    // 08:00..11:59:59.999 bar contains 08:00:00.003 settlement strictly inside [open_time_ms, close_time_ms]
    assert.equal(rows4h[1].funding_settlement_slot_ms,t08);
    assert.equal(rows4h[1].funding_calc_time_ms,t08+3);
    assert.ok(rows4h[1].funding_calc_time_ms<=rows4h[1].close_time_ms&&rows4h[1].funding_calc_time_ms<=rows4h[1].event_at_ms);
    assert.equal(rows4h[1].funding_rate,0.00015);
    assert.ok(Math.abs(rows4h[1].funding_settled_in_bar-0.00015)<1e-12);

    // 1d bar sums all 3 settlements strictly inside Jan 1 [00:00, 23:59:59.999] (00:00 + 08:00 + 16:00), excluding Jan 2 00:00
    const rows1d=runDuckdbSql(
      dbPath,
      `SELECT funding_calc_time_ms, close_time_ms, event_at_ms, funding_rate, funding_settled_in_bar FROM aligned_1d_panel WHERE symbol = 'ETHUSDT' AND open_time_ms = ${dayOpen};`,
      {json:true}
    );
    assert.equal(rows1d.length,1);
    assert.ok(rows1d[0].funding_calc_time_ms<=rows1d[0].close_time_ms&&rows1d[0].funding_calc_time_ms<=rows1d[0].event_at_ms);
    assert.equal(rows1d[0].funding_rate,0.00025);
    assert.ok(Math.abs(rows1d[0].funding_settled_in_bar-(0.00500+0.00015+0.00025))<1e-12);

    // Missing .CHECKSUM must fail closed during ingest
    rmSync(join(rawDir,"data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip.CHECKSUM"));
    assert.throws(()=>ingestDataLake({config:CONFIG,dataDir:tmp,dbPath}),err=>err.code==="INVALID_CHECKSUM");

    // Nonexistent / empty dataDir must fail closed (NO_RAW_DATA) and preserve existing lake.duckdb
    assert.throws(
      ()=>ingestDataLake({config:CONFIG,dataDir:join(tmp,"does-not-exist"),dbPath}),
      err=>err.code==="NO_RAW_DATA"
    );
    const preserved=runDuckdbSql(dbPath,"SELECT COUNT(*)::BIGINT AS cnt FROM spot_klines;",{json:true});
    assert.equal(preserved[0].cnt,4);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("7b. DuckDB panel blocks early-halt future price leakage and enforces LOCKED_HOLDOUT in SQL",t=>{
  try{
    resolveDuckdbBin();
  }catch{
    t.skip("duckdb binary not installed in this environment");
    return;
  }

  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-guard-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const t0=Date.UTC(2024,11,31,4,0,0); // 2024-12-31 04:00
    const tEarlyClose=Date.UTC(2024,11,31,5,0,0)-1; // ETH spot halts at 05:00
    const tFullClose=Date.UTC(2024,11,31,8,0,0)-1; // ETH perp & BTC spot close at 08:00
    const tHoldout=Date.UTC(2025,0,1,0,0,0); // 2025-01-01 (LOCKED_HOLDOUT)

    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const sum=`${hex}  ${relPath.split("/").at(-1)}\n`;
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,sum);
    };

    writeArchived("data/spot/monthly/klines/ETHUSDT/4h/ETHUSDT-4h-2024-12.zip","ETHUSDT-4h-2024-12.csv",
      `${t0},1,1,1,1,10,${tEarlyClose},10,5,5,5,0\n`
    );
    writeArchived("data/futures/um/monthly/klines/ETHUSDT/4h/ETHUSDT-4h-2024-12.zip","ETHUSDT-4h-2024-12.csv",
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore\n"+
      `${t0},2,9,2,9,10,${tFullClose},90,5,5,45,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-12.zip","BTCUSDT-4h-2024-12.csv",
      `${t0},4,4,4,4,10,${tFullClose},40,5,5,20,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2025-01.zip","BTCUSDT-4h-2025-01.csv",
      `${tHoldout*1000},900,900,900,900,10,${(tHoldout+INTERVAL_MS["4h"]-1)*1000+999},9000,5,5,4500,0\n`
    );

    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:false});

    // Early-closed 05:00 ETH bar must NOT leak 08:00 perp_close=9 or btc_spot_close=4
    const ethRows=runDuckdbSql(dbPath,
      `SELECT event_at_ms, spot_close, perp_close, btc_spot_close, basis, alt_btc_close FROM aligned_4h_panel WHERE symbol='ETHUSDT' AND event_at_ms<=${tEarlyClose+1};`,
      {json:true}
    );
    assert.equal(ethRows.length,1);
    assert.equal(ethRows[0].spot_close,1);
    assert.equal(ethRows[0].perp_close,null);
    assert.equal(ethRows[0].btc_spot_close,null);
    assert.equal(ethRows[0].basis,null);
    assert.equal(ethRows[0].alt_btc_close,null);

    // Locked holdout rows (>= 2025-01-01) must be hidden in aligned_4h_panel when locked
    const btcLocked=runDuckdbSql(dbPath,
      "SELECT open_time_ms, spot_close FROM aligned_4h_panel WHERE symbol='BTCUSDT' ORDER BY open_time_ms;",
      {json:true}
    );
    assert.deepEqual(btcLocked.map(r=>r.spot_close),[4]);

    // Explicitly unlocked ingest exposes holdout rows
    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:true});
    const btcUnlocked=runDuckdbSql(dbPath,
      "SELECT open_time_ms, spot_close FROM aligned_4h_panel WHERE symbol='BTCUSDT' ORDER BY open_time_ms;",
      {json:true}
    );
    assert.deepEqual(btcUnlocked.map(r=>r.spot_close),[4,900]);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("8. Point-in-time universe_membership anti-survivorship & mid-month migration continuity",()=>{
  const makeDaily=(symbol,startIso,days,dailyQuoteVol)=>{
    const startMs=Date.parse(startIso);
    return Array.from({length:days},(_,i)=>{
      const open=startMs+i*86400000;
      return {symbol,interval:"1d",open_time_ms:open,close_time_ms:open+86400000-1,quote_volume:dailyQuoteVol};
    });
  };

  const baseDaily=[
    ...makeDaily("BTCUSDT","2024-01-01T00:00:00.000Z",300,200_000_000),
    ...makeDaily("MATICUSDT","2024-01-01T00:00:00.000Z",256,20_000_000), // ends 2024-09-12
    ...makeDaily("POLUSDT","2024-09-13T00:00:00.000Z",40,30_000_000), // 18 days (<20) before 2024-10-01!
    ...makeDaily("EOSUSDT","2024-01-01T00:00:00.000Z",510,15_000_000)
  ];

  // Future change after 2024-09-01 must NOT alter 2024-08 or 2024-09 membership
  const alteredFutureDaily=[
    ...baseDaily,
    ...makeDaily("SOLUSDT","2024-09-05T00:00:00.000Z",40,999_000_000)
  ];

  const months=["2024-08","2024-09","2024-10","2025-05","2025-06"];
  const m1=computeUniverseMembership({dailyKlines:baseDaily,config:CONFIG,months});
  const m2=computeUniverseMembership({dailyKlines:alteredFutureDaily,config:CONFIG,months});

  assert.deepEqual(
    m1.filter(r=>r.as_of_month==="2024-08"||r.as_of_month==="2024-09"),
    m2.filter(r=>r.as_of_month==="2024-08"||r.as_of_month==="2024-09")
  );

  // MATICUSDT stays SELECTED on 2024-09-01 (still trading until 2024-09-10!), then MIGRATED on 2024-10-01 while POLUSDT becomes SELECTED via predecessor continuity
  const maticAug=m1.find(r=>r.as_of_month==="2024-08"&&r.symbol==="MATICUSDT");
  const maticSep=m1.find(r=>r.as_of_month==="2024-09"&&r.symbol==="MATICUSDT");
  const maticOct=m1.find(r=>r.as_of_month==="2024-10"&&r.symbol==="MATICUSDT");
  const polSep=m1.find(r=>r.as_of_month==="2024-09"&&r.symbol==="POLUSDT");
  const polOct=m1.find(r=>r.as_of_month==="2024-10"&&r.symbol==="POLUSDT");
  const eosMay=m1.find(r=>r.as_of_month==="2025-05"&&r.symbol==="EOSUSDT");
  const eosJun=m1.find(r=>r.as_of_month==="2025-06"&&r.symbol==="EOSUSDT");

  assert.equal(maticAug.status,"SELECTED");
  assert.equal(maticSep.status,"SELECTED");
  assert.equal(maticOct.status,"MIGRATED");
  assert.equal(polSep,undefined);
  assert.equal(polOct.status,"SELECTED");
  assert.equal(polOct.alias_of,"MATICUSDT");
  assert.equal(polOct.trailing_30d_quote_vol_usdt,18*30_000_000+12*20_000_000);
  assert.equal(eosMay.status,"SELECTED");
  assert.equal(eosJun.status,"MIGRATED");
});

test("9. 3-way split lockfile guard rejects HOLDOUT_LOCKED, OUT_OF_RANGE, CLI false flag, and manifest mismatch",()=>{
  // CLI boolean & positive-int flag parsing
  assert.equal(parseBoolFlag("false","unlock-holdout"),false);
  assert.equal(parseBoolFlag("0","unlock-holdout"),false);
  assert.equal(parseBoolFlag("true","unlock-holdout"),true);
  assert.throws(()=>parseBoolFlag("maybe","unlock-holdout"),/INVALID_ARG/);
  assert.throws(()=>parsePositiveIntFlag("oops","concurrency",6),/INVALID_ARG/);
  assert.throws(()=>parsePositiveIntFlag("0","concurrency",6),/INVALID_ARG/);

  // Out-of-range dates before TRAIN start or at/after LOCKED_HOLDOUT exclusive end rejected
  assert.throws(
    ()=>verifySplitGuard({splitsLock:SPLITS_LOCK,queryEndMs:Date.parse("2000-01-01T00:00:00.000Z")}),
    err=>err.code==="OUT_OF_RANGE"
  );
  assert.throws(
    ()=>verifySplitGuard({splitsLock:SPLITS_LOCK,queryEndMs:Date.parse("2026-12-01T00:00:00.000Z"),unlockHoldout:true}),
    err=>err.code==="OUT_OF_RANGE"
  );
  // VALIDATION allowed
  const valRes=verifySplitGuard({
    splitsLock:SPLITS_LOCK,
    queryEndMs:Date.parse("2024-12-31T23:59:59.999Z")
  });
  assert.equal(valRes.split,"VALIDATION");
  assert.equal(valRes.holdoutUnlocked,false);

  // LOCKED_HOLDOUT blocked by default
  assert.throws(
    ()=>verifySplitGuard({splitsLock:SPLITS_LOCK,queryEndMs:Date.parse("2025-01-01T00:00:00.000Z")}),
    err=>err.code==="HOLDOUT_LOCKED"
  );

  // Explicit unlock allows holdout
  const unlocked=verifySplitGuard({
    splitsLock:SPLITS_LOCK,
    queryEndMs:Date.parse("2025-06-01T00:00:00.000Z"),
    unlockHoldout:true
  });
  assert.equal(unlocked.split,"LOCKED_HOLDOUT");
  assert.equal(unlocked.holdoutUnlocked,true);

  // Manifest SHA mismatch rejected
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-manifest-"));
  try{
    const manifestPath=join(tmp,"manifest.json");
    writeFileSync(manifestPath,"{\"ok\":true}\n");
    const goodSha=createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
    assert.equal(
      verifySplitGuard({
        splitsLock:{...SPLITS_LOCK,manifest_sha256:goodSha},
        queryEndMs:Date.parse("2024-06-01T00:00:00.000Z"),
        manifestPath
      }).manifestSha256,
      goodSha
    );
    assert.throws(
      ()=>verifySplitGuard({
        splitsLock:{...SPLITS_LOCK,manifest_sha256:"0".repeat(64)},
        queryEndMs:Date.parse("2024-06-01T00:00:00.000Z"),
        manifestPath
      }),
      err=>err.code==="MANIFEST_MISMATCH"
    );
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("10. URL & symbol allowlist rejects path traversal and non-Binance hosts",()=>{
  assert.equal(validateSymbol("BTCUSDT"),"BTCUSDT");
  assert.equal(validateSymbol("SUSDT"),"SUSDT");
  for(const badSym of ["../BTCUSDT","BTC/USDT","BTCUSDT?x=1","btcusdt","USDT","A"]){
    assert.throws(()=>validateSymbol(badSym),err=>err.code==="INVALID_SYMBOL");
  }

  const okUrl="https://data.binance.vision/data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip";
  assert.equal(assertAllowedOriginUrl(okUrl,CONFIG.allowed_origins),okUrl);

  for(const badUrl of [
    "https://evil.example.com/data/spot/monthly/klines/BTCUSDT/4h/x.zip",
    "http://data.binance.vision/data/spot/monthly/klines/BTCUSDT/4h/x.zip",
    "https://data.binance.vision/data/../secret.zip",
    "https://data.binance.vision/data/spot?token=abc"
  ]){
    assert.throws(()=>assertAllowedOriginUrl(badUrl,CONFIG.allowed_origins),err=>err.code==="FORBIDDEN_ORIGIN");
  }

  assert.throws(
    ()=>buildVisionArtifactSpec({
      dataset:"spot_klines",
      symbol:"BTCUSDT",
      interval:"4h",
      period:"2024-01",
      baseOrigin:"https://evil.com",
      allowedOrigins:CONFIG.allowed_origins
    }),
    err=>err.code==="FORBIDDEN_ORIGIN"
  );
});

test("11. fetchDataLake includes 2021-10..2021-12 warmup ONLY for spot 1d when starting at 2022-01",async()=>{
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-warmup-"));
  try{
    const requested=[];
    const res=await fetchDataLake({
      config:CONFIG,
      dataDir:tmp,
      symbols:["BTCUSDT"],
      intervals:["4h","1d"],
      fromMonth:"2022-01",
      toMonth:"2022-01",
      skipMetrics:true,
      fetchImpl:async url=>{
        requested.push(url);
        return {status:404,ok:false};
      }
    });
    assert.equal(res.manifest.counts.total,8);
    const paths=res.manifest.artifacts.map(a=>`${a.dataset}:${a.interval}:${a.period}`);
    assert.deepEqual(new Set(paths),new Set([
      "perp_klines:1d:2022-01",
      "perp_klines:4h:2022-01",
      "funding_rates:null:2022-01",
      "spot_klines:1d:2021-10",
      "spot_klines:1d:2021-11",
      "spot_klines:1d:2021-12",
      "spot_klines:1d:2022-01",
      "spot_klines:4h:2022-01"
    ]));
    assert.ok(!paths.some(p=>p.startsWith("spot_klines:4h:2021-")));
    assert.ok(!paths.some(p=>p.startsWith("perp_klines:1d:2021-")));
    assert.equal(requested.length,8);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("12. Incremental fetch merges manifest.json, rejects bad concurrency, and ingest rejects unlisted zips",async()=>{
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-manifest-merge-"));
  try{
    const makeZip=(name,row)=>{
      const z=buildSingleEntryZip(name,row);
      const hex=createHash("sha256").update(z).digest("hex");
      return {z,sum:`${hex}  ${name.replace(".csv",".zip")}\n`};
    };
    const r1=makeZip("BTCUSDT-4h-2024-01.csv",`${Date.UTC(2024,0,1,0,0,0)},100,105,99,104,10,${Date.UTC(2024,0,1,4,0,0)-1},1020,50,5,510,0\n`);
    const r2=makeZip("BTCUSDT-4h-2024-02.csv",`${Date.UTC(2024,1,1,0,0,0)},104,108,103,107,10,${Date.UTC(2024,1,1,4,0,0)-1},1050,50,5,525,0\n`);
    const mockFetch=async url=>{
      const target=url.includes("2024-01")?r1:(url.includes("2024-02")?r2:null);
      if(!target||!url.includes("/spot/"))return new Response("Not Found",{status:404});
      return new Response(url.endsWith(".CHECKSUM")?target.sum:target.z,{status:200});
    };

    // Invalid concurrency (NaN / 0) rejected
    await assert.rejects(
      ()=>fetchDataLake({config:CONFIG,dataDir:tmp,symbols:["BTCUSDT"],intervals:["4h"],fromMonth:"2024-01",toMonth:"2024-01",skipMetrics:true,concurrency:Number.NaN,fetchImpl:mockFetch}),
      err=>err.code==="INVALID_ARG"
    );

    // Fetch 2024-01, then incrementally fetch 2024-02 -> manifest MUST retain BOTH verified artifacts
    await fetchDataLake({config:CONFIG,dataDir:tmp,symbols:["BTCUSDT"],intervals:["4h"],fromMonth:"2024-01",toMonth:"2024-01",skipMetrics:true,fetchImpl:mockFetch});
    const res2=await fetchDataLake({config:CONFIG,dataDir:tmp,symbols:["BTCUSDT"],intervals:["4h"],fromMonth:"2024-02",toMonth:"2024-02",skipMetrics:true,fetchImpl:mockFetch});
    const verifiedPaths=res2.manifest.artifacts.filter(a=>a.status==="VERIFIED").map(a=>a.rel_path);
    assert.deepEqual(verifiedPaths,[
      "data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip",
      "data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-02.zip"
    ]);

    // Dropping an unlisted zip into rawDir must fail ingestDataLake with MANIFEST_MISMATCH
    const rogue=join(tmp,"raw/data/spot/monthly/klines/ETHUSDT/4h/ETHUSDT-4h-2024-01.zip");
    mkdirSync(dirname(rogue),{recursive:true});
    writeFileSync(rogue,r1.z);
    writeFileSync(`${rogue}.CHECKSUM`,r1.sum);
    assert.throws(
      ()=>ingestDataLake({config:CONFIG,dataDir:tmp,dbPath:join(tmp,"lake.duckdb"),splitsLock:SPLITS_LOCK}),
      err=>err.code==="MANIFEST_MISMATCH"
    );
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("13. Strictly causal funding alignment blocks +27ms future jitter and 2025-01-01 holdout leakage",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-funding-lock-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
    };

    const bar12=Date.UTC(2024,11,31,12,0,0);
    const bar16=Date.UTC(2024,11,31,16,0,0);
    const bar20=Date.UTC(2024,11,31,20,0,0);
    const dayOpen=Date.UTC(2024,11,31,0,0,0);
    const t00=Date.UTC(2024,11,31,0,0,0);
    const t08=Date.UTC(2024,11,31,8,0,0);
    const t16=Date.UTC(2024,11,31,16,0,0);
    const tHoldout=Date.UTC(2025,0,1,0,0,0); // 1735689600000

    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-12.zip","BTCUSDT-4h-2024-12.csv",[
      `${bar12},92800,93200,92400,93000,100,${bar12+INTERVAL_MS["4h"]-1},9300000,500,50,4650000,0`,
      `${bar16},93000,93500,92500,93200,100,${bar16+INTERVAL_MS["4h"]-1},9320000,500,50,4660000,0`,
      `${bar20},93200,94000,93000,93500,100,${bar20+INTERVAL_MS["4h"]-1},9350000,500,50,4675000,0`
    ].join("\n")+"\n");
    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2025-01.zip","BTCUSDT-4h-2025-01.csv",
      `${tHoldout*1000},93500,94500,93400,94000,100,${(tHoldout+INTERVAL_MS["4h"]-1)*1000+999},9400000,500,50,4700000,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2024-12.zip","BTCUSDT-1d-2024-12.csv",
      `${dayOpen},92000,94000,91500,93500,500,${dayOpen+INTERVAL_MS["1d"]-1},46500000,2000,250,23250000,0\n`
    );
    writeArchived("data/futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-2024-12.zip","BTCUSDT-fundingRate-2024-12.csv",[
      "calc_time,funding_interval_hours,last_funding_rate",
      `${t00+2},8,0.00005`,
      `${t08+3},8,0.00010`,
      `${t16+27},8,0.00020`
    ].join("\n")+"\n");
    writeArchived("data/futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-2025-01.zip","BTCUSDT-fundingRate-2025-01.csv",[
      "calc_time,funding_interval_hours,last_funding_rate",
      `${tHoldout+15},8,0.00999`
    ].join("\n")+"\n");

    // Locked holdout: EVERY bar satisfies funding_calc_time_ms <= close_time_ms === event_at_ms AND zero 2025-01-01 leak
    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:false});
    const rows4h=runDuckdbSql(
      dbPath,
      "SELECT open_time_ms, close_time_ms, event_at_ms, funding_calc_time_ms, funding_rate, funding_settled_in_bar FROM aligned_4h_panel WHERE symbol='BTCUSDT' ORDER BY open_time_ms;",
      {json:true}
    );
    assert.equal(rows4h.length,3);
    // 12:00..15:59:59.999 bar MUST NOT receive 16:00:00.027 (+27ms after bar close)!
    assert.equal(rows4h[0].funding_calc_time_ms,t08+3);
    assert.equal(rows4h[0].funding_rate,0.00010);
    assert.equal(rows4h[0].funding_settled_in_bar,null);
    // 16:00..19:59:59.999 bar receives 16:00:00.027 strictly inside its interval
    assert.equal(rows4h[1].funding_calc_time_ms,t16+27);
    assert.equal(rows4h[1].funding_rate,0.00020);
    assert.ok(Math.abs(rows4h[1].funding_settled_in_bar-0.00020)<1e-12);
    // 20:00..23:59:59.999 bar carries 16:00:00.027 and NEVER leaks 2025-01-01 00:00:00.015
    assert.equal(rows4h[2].funding_calc_time_ms,t16+27);
    assert.equal(rows4h[2].funding_rate,0.00020);
    assert.equal(rows4h[2].funding_settled_in_bar,null);
    for(const r of rows4h){
      assert.equal(r.event_at_ms,r.close_time_ms);
      assert.ok(r.funding_calc_time_ms<=r.close_time_ms&&r.funding_calc_time_ms<=r.event_at_ms);
    }

    const rows1d=runDuckdbSql(
      dbPath,
      "SELECT close_time_ms, event_at_ms, funding_calc_time_ms, funding_rate, funding_settled_in_bar FROM aligned_1d_panel WHERE symbol='BTCUSDT';",
      {json:true}
    );
    assert.equal(rows1d.length,1);
    assert.equal(rows1d[0].funding_calc_time_ms,t16+27);
    assert.ok(rows1d[0].funding_calc_time_ms<=rows1d[0].close_time_ms&&rows1d[0].funding_calc_time_ms<=rows1d[0].event_at_ms);
    assert.equal(rows1d[0].funding_rate,0.00020);
    assert.ok(Math.abs(rows1d[0].funding_settled_in_bar-0.00035)<1e-12);

    // Unlocked holdout: 2025-01-01 00:00:00.015 funding appears ONLY on the 2025-01-01 00:00 bar (never earlier)
    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:true});
    const rows4hUnlocked=runDuckdbSql(
      dbPath,
      "SELECT open_time_ms, close_time_ms, event_at_ms, funding_calc_time_ms, funding_rate, funding_settled_in_bar FROM aligned_4h_panel WHERE symbol='BTCUSDT' ORDER BY open_time_ms;",
      {json:true}
    );
    assert.equal(rows4hUnlocked.length,4);
    assert.equal(rows4hUnlocked[2].funding_calc_time_ms,t16+27);
    assert.equal(rows4hUnlocked[3].funding_calc_time_ms,tHoldout+15);
    assert.equal(rows4hUnlocked[3].funding_rate,0.00999);
    assert.ok(Math.abs(rows4hUnlocked[3].funding_settled_in_bar-0.00999)<1e-12);
    for(const r of rows4hUnlocked){
      assert.equal(r.event_at_ms,r.close_time_ms);
      assert.ok(r.funding_calc_time_ms<=r.close_time_ms&&r.funding_calc_time_ms<=r.event_at_ms);
    }
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("14. Pinned manifest_sha256 fails closed when manifest.json is missing during ingest or verifySplitGuard",()=>{
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-pinned-missing-"));
  try{
    const rawDir=join(tmp,"raw");
    const rel="data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip";
    const zip=buildSingleEntryZip("BTCUSDT-4h-2024-01.csv",`${Date.UTC(2024,0,1,0,0,0)},40,42,39,40,10,${Date.UTC(2024,0,1,4,0,0)-1},400,50,5,200,0\n`);
    const sha=createHash("sha256").update(zip).digest("hex");
    const full=join(rawDir,rel);
    mkdirSync(dirname(full),{recursive:true});
    writeFileSync(full,zip);
    writeFileSync(`${full}.CHECKSUM`,`${sha}  BTCUSDT-4h-2024-01.zip\n`);

    const pinnedLock={...SPLITS_LOCK,manifest_sha256:"a".repeat(64)};
    assert.throws(
      ()=>ingestDataLake({config:CONFIG,dataDir:tmp,dbPath:join(tmp,"lake.duckdb"),splitsLock:pinnedLock}),
      err=>err.code==="MANIFEST_MISMATCH"
    );
    assert.throws(
      ()=>verifySplitGuard({splitsLock:pinnedLock,queryEndMs:Date.parse("2024-06-01T00:00:00.000Z")}),
      err=>err.code==="MANIFEST_MISMATCH"
    );
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("15. Relaunched LUNAUSDT (and relisted FTTUSDT) reset listing age & trailing volume on relaunch",()=>{
  const makeDaily=(symbol,startIso,days,dailyQuoteVol)=>{
    const startMs=Date.parse(startIso);
    return Array.from({length:days},(_,i)=>{
      const open=startMs+i*86400000;
      return {symbol,interval:"1d",open_time_ms:open,close_time_ms:open+86400000-1,quote_volume:dailyQuoteVol};
    });
  };

  const daily=[
    ...makeDaily("BTCUSDT","2022-01-01T00:00:00.000Z",280,200_000_000),
    ...makeDaily("LUNAUSDT","2022-01-01T00:00:00.000Z",133,50_000_000), // 2022-01-01..2022-05-13
    ...makeDaily("LUNAUSDT","2022-05-31T00:00:00.000Z",125,30_000_000)  // 2022-05-31..2022-10-02 (LUNA 2.0)
  ];

  const months=["2022-05","2022-06","2022-07","2022-08","2022-09"];
  const m=computeUniverseMembership({dailyKlines:daily,config:CONFIG,months});
  const get=(month,sym)=>m.find(r=>r.as_of_month===month&&r.symbol===sym);

  // Pre-collapse 2022-05: old LUNA Classic is >90d old -> SELECTED
  assert.equal(get("2022-05","LUNAUSDT").status,"SELECTED");
  assert.equal(get("2022-05","LUNAUSDT").listed_at_ms,Date.parse("2022-01-01T00:00:00.000Z"));

  // Post-relaunch 2022-06 & 2022-07 & 2022-08: new LUNA 2.0 listed 2022-05-31 (< 90d) -> EXCLUDED
  assert.equal(get("2022-06","LUNAUSDT").status,"EXCLUDED");
  assert.equal(get("2022-06","LUNAUSDT").listed_at_ms,Date.parse("2022-05-31T00:00:00.000Z"));
  assert.equal(get("2022-06","LUNAUSDT").trailing_30d_quote_vol_usdt,30_000_000);
  assert.equal(get("2022-07","LUNAUSDT").status,"EXCLUDED");
  assert.equal(get("2022-07","LUNAUSDT").listed_at_ms,Date.parse("2022-05-31T00:00:00.000Z"));
  assert.equal(get("2022-08","LUNAUSDT").status,"EXCLUDED");

  // 2022-09: 93 days since 2022-05-31 (>= 90d) -> eligible & SELECTED
  assert.equal(get("2022-09","LUNAUSDT").status,"SELECTED");
  assert.equal(get("2022-07","BTCUSDT").status,"SELECTED");
});

test("16. Aborted fetch persists already-verified artifacts to manifest.json & invalid calendar months/dates fail with INVALID_DATE",async()=>{
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-partial-fetch-"));
  try{
    // Invalid calendar months & rolled-over dates rejected with INVALID_DATE
    await assert.rejects(
      ()=>fetchDataLake({
        config:CONFIG,
        dataDir:tmp,
        symbols:["BTCUSDT"],
        intervals:["4h"],
        fromMonth:"2024-13",
        toMonth:"2024-13",
        skipMetrics:true,
        fetchImpl:async()=>{throw new Error("should not fetch");}
      }),
      err=>err.code==="INVALID_DATE"
    );
    await assert.rejects(
      ()=>fetchDataLake({
        config:CONFIG,
        dataDir:tmp,
        symbols:["BTCUSDT"],
        intervals:["4h"],
        fromMonth:"2024-02",
        toMonth:"2024-01",
        skipMetrics:true,
        fetchImpl:async()=>{throw new Error("should not fetch");}
      }),
      err=>err.code==="INVALID_DATE"
    );
    assert.throws(
      ()=>buildVisionArtifactSpec({dataset:"spot_klines",symbol:"BTCUSDT",interval:"4h",period:"2024-00"}),
      err=>err.code==="INVALID_DATE"
    );
    assert.throws(
      ()=>buildVisionArtifactSpec({dataset:"oi_metrics",symbol:"BTCUSDT",period:"2024-02-30"}),
      err=>err.code==="INVALID_DATE"
    );

    // Partial batch: Jan spot succeeds, Jan perp returns 503 -> manifest still records Jan spot so Feb batch + ingest succeeds
    const makeZip=(name,row)=>{
      const z=buildSingleEntryZip(name,row);
      const hex=createHash("sha256").update(z).digest("hex");
      return {z,sum:`${hex}  ${name.replace(".csv",".zip")}\n`};
    };
    const r1=makeZip("BTCUSDT-4h-2024-01.csv",`${Date.UTC(2024,0,1,0,0,0)},100,105,99,104,10,${Date.UTC(2024,0,1,4,0,0)-1},1020,50,5,510,0\n`);
    const r2=makeZip("BTCUSDT-4h-2024-02.csv",`${Date.UTC(2024,1,1,0,0,0)},104,108,103,107,10,${Date.UTC(2024,1,1,4,0,0)-1},1050,50,5,525,0\n`);

    await assert.rejects(
      ()=>fetchDataLake({
        config:CONFIG,
        dataDir:tmp,
        symbols:["BTCUSDT"],
        intervals:["4h"],
        fromMonth:"2024-01",
        toMonth:"2024-01",
        skipMetrics:true,
        concurrency:1,
        fetchImpl:async url=>{
          if(url.includes("/spot/")){
            return new Response(url.endsWith(".CHECKSUM")?r1.sum:r1.z,{status:200});
          }
          return new Response("Service Unavailable",{status:503});
        }
      }),
      err=>err.code==="HTTP_ERROR"
    );

    // Batch 2 (2024-02) succeeds and merges with persisted Jan spot manifest entry
    const res2=await fetchDataLake({
      config:CONFIG,
      dataDir:tmp,
      symbols:["BTCUSDT"],
      intervals:["4h"],
      fromMonth:"2024-02",
      toMonth:"2024-02",
      skipMetrics:true,
      concurrency:1,
      fetchImpl:async url=>{
        if(url.includes("/spot/")){
          return new Response(url.endsWith(".CHECKSUM")?r2.sum:r2.z,{status:200});
        }
        return new Response("Not Found",{status:404});
      }
    });
    assert.deepEqual(
      res2.manifest.artifacts.filter(a=>a.status==="VERIFIED").map(a=>a.rel_path),
      [
        "data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip",
        "data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-02.zip"
      ]
    );
    if(hasDuckdb){
      const ing=ingestDataLake({config:CONFIG,dataDir:tmp,dbPath:join(tmp,"lake.duckdb"),splitsLock:SPLITS_LOCK});
      assert.equal(ing.counts.spot_klines,2);
    }
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("17. Locked holdout seals universe_membership AND unlocked holdout enforces LOCKED_HOLDOUT.end_ms ceiling",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-bounds-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
    };

    // 4h bars across VALIDATION, LOCKED_HOLDOUT start, LOCKED_HOLDOUT last bar, and post-holdout 2026-12-01
    const tVal=Date.UTC(2024,11,31,20,0,0);
    const tHoldStart=Date.UTC(2025,0,1,0,0,0);
    const tHoldLast=Date.UTC(2026,10,30,20,0,0);
    const tPastEnd=Date.UTC(2026,11,1,0,0,0);
    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-12.zip","BTCUSDT-4h-2024-12.csv",
      `${tVal},1,1,1,1,10,${tVal+INTERVAL_MS["4h"]-1},10,5,5,5,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2025-01.zip","BTCUSDT-4h-2025-01.csv",
      `${tHoldStart*1000},2,2,2,2,10,${(tHoldStart+INTERVAL_MS["4h"]-1)*1000+999},20,5,5,10,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2026-11.zip","BTCUSDT-4h-2026-11.csv",
      `${tHoldLast*1000},3,3,3,3,10,${(tHoldLast+INTERVAL_MS["4h"]-1)*1000+999},30,5,5,15,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2026-12.zip","BTCUSDT-4h-2026-12.csv",
      `${tPastEnd*1000},4,4,4,4,10,${(tPastEnd+INTERVAL_MS["4h"]-1)*1000+999},40,5,5,20,0\n`
    );

    // 1d bars across 2024-08..2025-01 so 2024-12 is eligible and 2025-02 would use 2025-01 holdout data
    const makeMonthDailyCsv=(year,month,usFormat)=>{
      const days=new Date(Date.UTC(year,month,0)).getUTCDate();
      const lines=[];
      for(let d=1;d<=days;d++){
        const open=Date.UTC(year,month-1,d,0,0,0);
        const close=open+INTERVAL_MS["1d"]-1;
        const oStr=usFormat?String(open*1000):String(open);
        const cStr=usFormat?String(close*1000+999):String(close);
        lines.push(`${oStr},50000,51000,49000,50500,1000,${cStr},50000000,1000,500,25000000,0`);
      }
      return lines.join("\n")+"\n";
    };
    for(const [y,m,us] of [[2024,8,false],[2024,9,false],[2024,10,false],[2024,11,false],[2024,12,false],[2025,1,true]]){
      const ym=`${y}-${String(m).padStart(2,"0")}`;
      writeArchived(`data/spot/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-${ym}.zip`,`BTCUSDT-1d-${ym}.csv`,makeMonthDailyCsv(y,m,us));
    }

    // Locked holdout: 4h panel returns [1] ONLY, universe_membership hides 2025-01 & 2025-02 while keeping 2024-12
    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:false});
    const locked4h=runDuckdbSql(dbPath,"SELECT spot_close FROM aligned_4h_panel WHERE symbol='BTCUSDT' ORDER BY open_time_ms;",{json:true});
    assert.deepEqual(locked4h.map(r=>r.spot_close),[1]);

    const lockedUniDec=runDuckdbSql(dbPath,"SELECT status FROM universe_membership WHERE symbol='BTCUSDT' AND as_of_month='2024-12';",{json:true});
    const lockedUniHold=runDuckdbSql(dbPath,"SELECT as_of_month FROM universe_membership WHERE as_of_month >= '2025-01';",{json:true});
    assert.equal(lockedUniDec[0]?.status,"SELECTED");
    assert.equal(lockedUniHold.length,0);

    // Unlocked holdout: 4h panel returns [1,2,3] ONLY (2026-12-01 close=4 MUST remain excluded!), and 2025-02 universe appears
    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:true});
    const unlocked4h=runDuckdbSql(dbPath,"SELECT spot_close FROM aligned_4h_panel WHERE symbol='BTCUSDT' ORDER BY open_time_ms;",{json:true});
    assert.deepEqual(unlocked4h.map(r=>r.spot_close),[1,2,3]);

    const unlockedUniFeb=runDuckdbSql(dbPath,"SELECT status FROM universe_membership WHERE symbol='BTCUSDT' AND as_of_month='2025-02';",{json:true});
    assert.equal(unlockedUniFeb[0]?.status,"SELECTED");
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("18. Unrecognized zip in wrong dataDir fails closed with NO_RAW_DATA without overwriting existing lake.duckdb",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-empty-protect-"));
  try{
    const goodDir=join(tmp,"good");
    const wrongDir=join(tmp,"wrong");
    const dbPath=join(tmp,"lake.duckdb");

    const csv=`${Date.UTC(2024,0,1,0,0,0)},100,105,99,104,10,${Date.UTC(2024,0,1,4,0,0)-1},1020,50,5,510,0\n`;
    const zip=buildSingleEntryZip("BTCUSDT-4h-2024-01.csv",csv);
    const sha=createHash("sha256").update(zip).digest("hex");

    const goodFile=join(goodDir,"raw/data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip");
    mkdirSync(dirname(goodFile),{recursive:true});
    writeFileSync(goodFile,zip);
    writeFileSync(`${goodFile}.CHECKSUM`,`${sha}  BTCUSDT-4h-2024-01.zip\n`);

    ingestDataLake({config:CONFIG,dataDir:goodDir,dbPath,splitsLock:SPLITS_LOCK});
    assert.equal(runDuckdbSql(dbPath,"SELECT COUNT(*)::BIGINT AS cnt FROM spot_klines;",{json:true})[0].cnt,1);

    // wrongDir has only an unrecognized backup.zip + matching .CHECKSUM
    const wrongFile=join(wrongDir,"raw/backup.zip");
    mkdirSync(dirname(wrongFile),{recursive:true});
    writeFileSync(wrongFile,zip);
    writeFileSync(`${wrongFile}.CHECKSUM`,`${sha}  backup.zip\n`);

    assert.throws(
      ()=>ingestDataLake({config:CONFIG,dataDir:wrongDir,dbPath,splitsLock:SPLITS_LOCK}),
      err=>err.code==="NO_RAW_DATA"
    );
    // Original database preserved untouched!
    assert.equal(runDuckdbSql(dbPath,"SELECT COUNT(*)::BIGINT AS cnt FROM spot_klines;",{json:true})[0].cnt,1);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("19. Re-running identical fetch keeps manifest_sha256 byte-identical AND computeUniverseMembership ranks non-config symbols",async()=>{
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-idempotent-"));
  try{
    const csv=`${Date.UTC(2024,0,1,0,0,0)},100,105,99,104,10,${Date.UTC(2024,0,1,4,0,0)-1},1020,50,5,510,0\n`;
    const z=buildSingleEntryZip("BTCUSDT-4h-2024-01.csv",csv);
    const hex=createHash("sha256").update(z).digest("hex");
    const sum=`${hex}  BTCUSDT-4h-2024-01.zip\n`;
    const mockFetch=async url=>{
      if(!url.includes("/spot/"))return new Response("Not Found",{status:404});
      return new Response(url.endsWith(".CHECKSUM")?sum:z,{status:200});
    };

    const run1=await fetchDataLake({
      config:CONFIG,dataDir:tmp,symbols:["BTCUSDT"],intervals:["4h"],
      fromMonth:"2024-01",toMonth:"2024-01",skipMetrics:true,fetchImpl:mockFetch
    });
    const run2=await fetchDataLake({
      config:CONFIG,dataDir:tmp,symbols:["BTCUSDT"],intervals:["4h"],
      fromMonth:"2024-01",toMonth:"2024-01",skipMetrics:true,fetchImpl:mockFetch
    });
    assert.equal(run1.runStats.cached,0);
    assert.equal(run2.runStats.cached,1);
    assert.equal(run1.manifestSha256,run2.manifestSha256);

    const pinnedLock={...SPLITS_LOCK,manifest_sha256:run1.manifestSha256};
    assert.equal(
      verifySplitGuard({splitsLock:pinnedLock,queryEndMs:Date.parse("2024-06-01T00:00:00.000Z"),manifestPath:run2.manifestPath}).manifestSha256,
      run1.manifestSha256
    );
    if(hasDuckdb){
      const ing=ingestDataLake({config:CONFIG,dataDir:tmp,dbPath:join(tmp,"lake.duckdb"),splitsLock:pinnedLock});
      assert.equal(ing.counts.spot_klines,1);
    }

    // Dynamic symbol outside config.symbols (e.g. INJUSDT) competes fairly in point-in-time ranking
    const makeDaily=(symbol,startIso,days,dailyQuoteVol)=>{
      const startMs=Date.parse(startIso);
      return Array.from({length:days},(_,i)=>{
        const open=startMs+i*86400000;
        return {symbol,interval:"1d",open_time_ms:open,close_time_ms:open+86400000-1,quote_volume:dailyQuoteVol};
      });
    };
    const daily=[
      ...makeDaily("BTCUSDT","2023-09-01T00:00:00.000Z",130,300_000_000),
      ...makeDaily("INJUSDT","2023-09-01T00:00:00.000Z",130,100_000_000)
    ];
    const uni=computeUniverseMembership({dailyKlines:daily,config:CONFIG,months:["2024-01"]});
    const inj=uni.find(r=>r.as_of_month==="2024-01"&&r.symbol==="INJUSDT");
    assert.equal(inj?.status,"SELECTED");
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("20. Locked holdout seals base tables physically, panel MAX(event_at_ms) matches verifySplitGuard, and strict ISO rejects 2024-02-30",t=>{
  // Strict calendar ISO validation for verify-split --query-end
  assert.equal(parseStrictIsoTimestamp("2024-02-29T00:00:00Z"),Date.UTC(2024,1,29,0,0,0));
  assert.throws(()=>parseStrictIsoTimestamp("2024-02-30T00:00:00Z"),/INVALID_DATE/);
  assert.throws(()=>parseStrictIsoTimestamp("2023-02-29T00:00:00Z"),/INVALID_DATE/);
  assert.throws(()=>parseStrictIsoTimestamp("2024-13-01T00:00:00Z"),/INVALID_DATE/);

  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-base-seal-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
    };

    const tDec31=Date.UTC(2024,11,31,0,0,0);
    const tJan01=Date.UTC(2025,0,1,0,0,0);
    const tNov30=Date.UTC(2026,10,30,0,0,0);
    writeArchived("data/spot/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2024-12.zip","BTCUSDT-1d-2024-12.csv",
      `${tDec31},93000,94000,92000,93500,100,${tDec31+INTERVAL_MS["1d"]-1},9350000,1000,50,4675000,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2025-01.zip","BTCUSDT-1d-2025-01.csv",
      `${tJan01*1000},93500,95000,93000,94591.79,100,${(tJan01+INTERVAL_MS["1d"]-1)*1000+999},9459179,1000,50,4729589,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2026-11.zip","BTCUSDT-1d-2026-11.csv",
      `${tNov30*1000},98000,99000,97000,98500,100,${(tNov30+INTERVAL_MS["1d"]-1)*1000+999},9850000,1000,50,4925000,0\n`
    );

    // Locked ingest: base table spot_klines MUST contain ZERO 2025+ rows!
    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:false});
    const holdoutBase=runDuckdbSql(dbPath,`SELECT COUNT(*)::BIGINT AS cnt FROM spot_klines WHERE open_time_ms >= ${tJan01};`,{json:true});
    assert.equal(holdoutBase[0].cnt,0);

    // Panel MAX(event_at_ms) passes verifySplitGuard cleanly as VALIDATION
    const maxLocked=runDuckdbSql(dbPath,"SELECT MAX(event_at_ms) AS max_ev FROM aligned_1d_panel;",{json:true})[0].max_ev;
    assert.equal(maxLocked,Date.parse("2024-12-31T23:59:59.999Z"));
    assert.equal(verifySplitGuard({splitsLock:SPLITS_LOCK,queryEndMs:maxLocked}).split,"VALIDATION");

    // Unlocked ingest: MAX(event_at_ms) passes verifySplitGuard cleanly as LOCKED_HOLDOUT
    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:true});
    const maxUnlocked=runDuckdbSql(dbPath,"SELECT MAX(event_at_ms) AS max_ev FROM aligned_1d_panel;",{json:true})[0].max_ev;
    assert.equal(maxUnlocked,Date.parse("2026-11-30T23:59:59.999Z"));
    assert.equal(verifySplitGuard({splitsLock:SPLITS_LOCK,queryEndMs:maxUnlocked,unlockHoldout:true}).split,"LOCKED_HOLDOUT");
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("21. Mid-month LUNAUSDT relaunch (2022-05-31) isolates new LUNA 2.0 from old LUNA Classic inside aligned_4h_panel",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-luna-midmonth-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
    };

    // 2022-01..2022-04 daily LUNAUSDT so old LUNA Classic is >90d & SELECTED on 2022-05-01
    for(const [y,m] of [[2022,1],[2022,2],[2022,3],[2022,4]]){
      const days=new Date(Date.UTC(y,m,0)).getUTCDate();
      const lines=[];
      for(let d=1;d<=days;d++){
        const open=Date.UTC(y,m-1,d,0,0,0);
        lines.push(`${open},80,82,78,80,100000,${open+INTERVAL_MS["1d"]-1},8000000,1000,50000,4000000,0`);
      }
      const ym=`${y}-${String(m).padStart(2,"0")}`;
      writeArchived(`data/spot/monthly/klines/LUNAUSDT/1d/LUNAUSDT-1d-${ym}.zip`,`LUNAUSDT-1d-${ym}.csv`,lines.join("\n")+"\n");
    }

    // 2022-05 4h bars: May 13 old LUNA Classic (close=0.00005) AND May 31 04:00 new LUNA 2.0 (open=1, close=8.6063)
    const tOld=Date.UTC(2022,4,13,0,0,0);
    const tNew=Date.UTC(2022,4,31,4,0,0);
    writeArchived("data/spot/monthly/klines/LUNAUSDT/4h/LUNAUSDT-4h-2022-05.zip","LUNAUSDT-4h-2022-05.csv",[
      `${tOld},0.0001,0.0001,0.00004,0.00005,1000000,${tOld+INTERVAL_MS["4h"]-1},50,1000,500000,25,0`,
      `${tNew},1,10,1,8.6063,1000000,${tNew+INTERVAL_MS["4h"]-1},8606300,1000,500000,4303150,0`
    ].join("\n")+"\n");

    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:false});
    const rows=runDuckdbSql(
      dbPath,
      "SELECT open_time_ms, spot_close, asset_id, universe_status, listed_at_ms FROM aligned_4h_panel WHERE symbol='LUNAUSDT' ORDER BY open_time_ms;",
      {json:true}
    );
    assert.equal(rows.length,2);
    // Old LUNA Classic on May 13: SELECTED with original listing date
    assert.equal(rows[0].spot_close,0.00005);
    assert.equal(rows[0].asset_id,"LUNAUSDT");
    assert.equal(rows[0].universe_status,"SELECTED");
    assert.equal(rows[0].listed_at_ms,Date.UTC(2022,0,1,0,0,0));
    // New LUNA 2.0 on May 31: EXCLUDED with relaunched asset_id & listing date 2022-05-31!
    assert.equal(rows[1].spot_close,8.6063);
    assert.equal(rows[1].asset_id,"LUNAUSDT#relaunch-2022-05-31");
    assert.equal(rows[1].universe_status,"EXCLUDED");
    assert.equal(rows[1].listed_at_ms,Date.UTC(2022,4,31,0,0,0));
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("22. Missing funding settlement yields NULL daily funding_settled_in_bar and logs FUNDING_GAP anomaly",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-funding-gap-"));
  try{
    const dayOpen=Date.UTC(2024,0,1,0,0,0);
    const t00=Date.UTC(2024,0,1,0,0,0);
    const t08=Date.UTC(2024,0,1,8,0,0);
    const t16=Date.UTC(2024,0,1,16,0,0);

    const runCase=(dirName,fundingRows)=>{
      const dir=join(tmp,dirName);
      const rawDir=join(dir,"raw");
      const dbPath=join(dir,"lake.duckdb");
      const writeArchived=(relPath,csvName,csvText)=>{
        const z=buildSingleEntryZip(csvName,csvText);
        const hex=createHash("sha256").update(z).digest("hex");
        const full=join(rawDir,relPath);
        mkdirSync(dirname(full),{recursive:true});
        writeFileSync(full,z);
        writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
      };
      writeArchived("data/spot/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2024-01.zip","BTCUSDT-1d-2024-01.csv",
        `${dayOpen},42000,43000,41500,42500,100,${dayOpen+INTERVAL_MS["1d"]-1},4250000,1000,50,2125000,0\n`
      );
      writeArchived("data/futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-2024-01.zip","BTCUSDT-fundingRate-2024-01.csv",
        ["calc_time,funding_interval_hours,last_funding_rate",...fundingRows].join("\n")+"\n"
      );
      ingestDataLake({config:CONFIG,dataDir:dir,dbPath,splitsLock:SPLITS_LOCK});
      const panel=runDuckdbSql(dbPath,"SELECT funding_settled_in_bar FROM aligned_1d_panel WHERE symbol='BTCUSDT';",{json:true});
      const report=generateQualityReport({dbPath});
      return {settled:panel[0].funding_settled_in_bar,anomalies:report.anomalies};
    };

    const full=runCase("full",[`${t00},8,0.001`,`${t08},8,0.001`,`${t16},8,0.001`]);
    assert.ok(Math.abs(full.settled-0.003)<1e-12);
    assert.deepEqual(full.anomalies,[]);

    const gapped=runCase("gap",[`${t00},8,0.001`,`${t16},8,0.001`]);
    assert.equal(gapped.settled,null);
    assert.ok(gapped.anomalies.some(a=>a.code==="FUNDING_GAP"&&Number(a.cnt)>=1));
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("23. WAL journal recovers hard crash before next batch, duplicate symbols deduplicated, and historical pool + S3 discovery exclude stables/leveraged",async()=>{
  // Default config includes major 2021-2024 historical cycle volume leaders
  for(const sym of ["SANDUSDT","SHIBUSDT","GALAUSDT","MANAUSDT","PEPEUSDT","INJUSDT","WIFUSDT","WAVESUSDT"]){
    assert.ok(CONFIG.symbols.includes(sym),`Expected ${sym} in default historical candidate pool`);
  }

  // S3 discovery parses XML and excludes stablecoins & leveraged tokens
  const mockXml=`<ListBucketResult>
    <CommonPrefixes><Prefix>data/spot/monthly/klines/BTCUSDT/</Prefix></CommonPrefixes>
    <CommonPrefixes><Prefix>data/spot/monthly/klines/SANDUSDT/</Prefix></CommonPrefixes>
    <CommonPrefixes><Prefix>data/spot/monthly/klines/USDCUSDT/</Prefix></CommonPrefixes>
    <CommonPrefixes><Prefix>data/spot/monthly/klines/BTCUPUSDT/</Prefix></CommonPrefixes>
    <CommonPrefixes><Prefix>data/spot/monthly/klines/ETHBTC/</Prefix></CommonPrefixes>
  </ListBucketResult>`;
  const discovered=await discoverSpotUsdtSymbols({
    config:CONFIG,
    fetchImpl:async()=>new Response(mockXml,{status:200})
  });
  assert.deepEqual(discovered,["BTCUSDT","SANDUSDT"]);

  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-wal-dedup-"));
  try{
    const makeZip=(name,row)=>{
      const z=buildSingleEntryZip(name,row);
      const hex=createHash("sha256").update(z).digest("hex");
      return {z,sum:`${hex}  ${name.replace(".csv",".zip")}\n`};
    };
    const r1=makeZip("BTCUSDT-4h-2024-01.csv",`${Date.UTC(2024,0,1,0,0,0)},100,105,99,104,10,${Date.UTC(2024,0,1,4,0,0)-1},1020,50,5,510,0\n`);
    const r2=makeZip("BTCUSDT-4h-2024-02.csv",`${Date.UTC(2024,1,1,0,0,0)},104,108,103,107,10,${Date.UTC(2024,1,1,4,0,0)-1},1050,50,5,525,0\n`);

    // Duplicate symbols ["BTCUSDT", "BTCUSDT"] must NOT double-fetch or double-count
    const dedupDir=join(tmp,"dedup");
    let reqCount=0;
    const dedupRes=await fetchDataLake({
      config:CONFIG,
      dataDir:dedupDir,
      symbols:["BTCUSDT","BTCUSDT"],
      intervals:["4h","4h"],
      fromMonth:"2024-01",
      toMonth:"2024-01",
      skipMetrics:true,
      fetchImpl:async url=>{
        reqCount+=1;
        if(!url.includes("/spot/"))return new Response("Not Found",{status:404});
        return new Response(url.endsWith(".CHECKSUM")?r1.sum:r1.z,{status:200});
      }
    });
    assert.equal(reqCount,4);
    assert.equal(dedupRes.runStats.fetched,1);
    assert.equal(dedupRes.manifest.counts.verified,1);

    // Simulate hard process kill right after Jan spot ZIP + WAL journal line landed (manifest.json never created)
    const crashDir=join(tmp,"crash");
    const rel1="data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip";
    const full1=join(crashDir,"raw",rel1);
    mkdirSync(dirname(full1),{recursive:true});
    writeFileSync(full1,r1.z);
    writeFileSync(`${full1}.CHECKSUM`,r1.sum);
    writeFileSync(join(crashDir,".manifest.journal.ndjson"),JSON.stringify({
      dataset:"spot_klines",
      symbol:"BTCUSDT",
      interval:"4h",
      period:"2024-01",
      status:"VERIFIED",
      sha256:createHash("sha256").update(r1.z).digest("hex"),
      bytes:r1.z.length,
      rel_path:rel1
    })+"\n");

    // Batch 2 (2024-02) reconciles journal into manifest.json so ingest reads BOTH Jan & Feb cleanly!
    const res2=await fetchDataLake({
      config:CONFIG,
      dataDir:crashDir,
      symbols:["BTCUSDT"],
      intervals:["4h"],
      fromMonth:"2024-02",
      toMonth:"2024-02",
      skipMetrics:true,
      fetchImpl:async url=>{
        if(!url.includes("/spot/"))return new Response("Not Found",{status:404});
        return new Response(url.endsWith(".CHECKSUM")?r2.sum:r2.z,{status:200});
      }
    });
    assert.deepEqual(
      res2.manifest.artifacts.filter(a=>a.status==="VERIFIED").map(a=>a.rel_path),
      [
        "data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip",
        "data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-02.zip"
      ]
    );
    if(hasDuckdb){
      const ing=ingestDataLake({config:CONFIG,dataDir:crashDir,dbPath:join(crashDir,"lake.duckdb"),splitsLock:SPLITS_LOCK});
      assert.equal(ing.counts.spot_klines,2);
    }
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("24. Locked holdout leaves zero ingest_anomalies trace AND aligned_1d_panel matches TRAIN start while warmup stays in aligned_1d_warmup_panel",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-anom-warmup-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
    };

    const tDec31_12=Date.UTC(2024,11,31,12,0,0);
    const tJan01_00=Date.UTC(2025,0,1,0,0,0);
    const tWarmup=Date.UTC(2021,11,31,0,0,0);
    const tTrain=Date.UTC(2022,0,1,0,0,0);

    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-12.zip","BTCUSDT-4h-2024-12.csv",
      `${tDec31_12},93000,93500,92500,93200,100,${tDec31_12+INTERVAL_MS["4h"]-1},9320000,500,50,4660000,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2025-01.zip","BTCUSDT-4h-2025-01.csv",
      `${tJan01_00*1000},93500,94500,93000,94000,100,${(tJan01_00+INTERVAL_MS["4h"]-1)*1000+999},9400000,500,50,4700000,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2021-12.zip","BTCUSDT-1d-2021-12.csv",
      `${tWarmup},46000,47000,45500,46200,500,${tWarmup+INTERVAL_MS["1d"]-1},23100000,1000,250,11550000,0\n`
    );
    writeArchived("data/spot/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2022-01.zip","BTCUSDT-1d-2022-01.csv",
      `${tTrain},46200,47900,46200,47700,500,${tTrain+INTERVAL_MS["1d"]-1},23850000,1000,250,11925000,0\n`
    );

    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:false});
    // Zero KLINE_GAP referencing 2025-01 holdout file or timestamp!
    const anoms=runDuckdbSql(dbPath,"SELECT code, detail, source_file FROM ingest_anomalies;",{json:true});
    assert.deepEqual(anoms,[]);

    // aligned_1d_panel strictly excludes 2021-12-31 warmup; its event_at_ms passes verifySplitGuard as TRAIN
    const panel1d=runDuckdbSql(dbPath,"SELECT open_time_ms, event_at_ms, split_name FROM aligned_1d_panel ORDER BY open_time_ms;",{json:true});
    assert.equal(panel1d.length,1);
    assert.equal(panel1d[0].open_time_ms,tTrain);
    assert.equal(panel1d[0].split_name,"TRAIN");
    assert.equal(verifySplitGuard({splitsLock:SPLITS_LOCK,queryEndMs:panel1d[0].event_at_ms}).split,"TRAIN");

    // aligned_1d_warmup_panel retains 2021-12-31 explicitly tagged WARMUP for indicator warmup
    const warmup1d=runDuckdbSql(dbPath,"SELECT open_time_ms, split_name FROM aligned_1d_warmup_panel ORDER BY open_time_ms;",{json:true});
    assert.deepEqual(warmup1d.map(r=>r.split_name),["WARMUP","TRAIN"]);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("25. Afternoon missing funding never poisons morning 4h bar, and duplicate same-slot funding cannot mask a missing settlement",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-funding-slot-"));
  try{
    const dayOpen=Date.UTC(2024,0,1,0,0,0);
    const t00=Date.UTC(2024,0,1,0,0,0);
    const t08=Date.UTC(2024,0,1,8,0,0);
    const t16=Date.UTC(2024,0,1,16,0,0);

    const runCase=(dirName,fundingRows)=>{
      const dir=join(tmp,dirName);
      const rawDir=join(dir,"raw");
      const dbPath=join(dir,"lake.duckdb");
      const writeArchived=(relPath,csvName,csvText)=>{
        const z=buildSingleEntryZip(csvName,csvText);
        const hex=createHash("sha256").update(z).digest("hex");
        const full=join(rawDir,relPath);
        mkdirSync(dirname(full),{recursive:true});
        writeFileSync(full,z);
        writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
      };
      writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip","BTCUSDT-4h-2024-01.csv",
        `${dayOpen},42000,42500,41800,42200,50,${dayOpen+INTERVAL_MS["4h"]-1},2110000,500,25,1055000,0\n`
      );
      writeArchived("data/spot/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2024-01.zip","BTCUSDT-1d-2024-01.csv",
        `${dayOpen},42000,43000,41500,42500,100,${dayOpen+INTERVAL_MS["1d"]-1},4250000,1000,50,2125000,0\n`
      );
      writeArchived("data/futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-2024-01.zip","BTCUSDT-fundingRate-2024-01.csv",
        ["calc_time,funding_interval_hours,last_funding_rate",...fundingRows].join("\n")+"\n"
      );
      ingestDataLake({config:CONFIG,dataDir:dir,dbPath,splitsLock:SPLITS_LOCK});
      const r4h=runDuckdbSql(dbPath,"SELECT funding_settled_in_bar FROM aligned_4h_panel WHERE symbol='BTCUSDT';",{json:true})[0];
      const r1d=runDuckdbSql(dbPath,"SELECT funding_settled_in_bar FROM aligned_1d_panel WHERE symbol='BTCUSDT';",{json:true})[0];
      const anoms=runDuckdbSql(dbPath,"SELECT code FROM ingest_anomalies ORDER BY code;",{json:true}).map(r=>r.code);
      return {h4:r4h.funding_settled_in_bar,d1:r1d.funding_settled_in_bar,anoms};
    };

    // Control: 00:00, 08:00, 16:00 all present
    const full=runCase("full",[`${t00},8,0.001`,`${t08},8,0.001`,`${t16},8,0.001`]);
    assert.ok(Math.abs(full.h4-0.001)<1e-12);
    assert.ok(Math.abs(full.d1-0.003)<1e-12);
    assert.deepEqual(full.anoms,[]);

    // Missing afternoon 16:00: morning 00:00-04:00 4h bar STILL equals 0.001 (zero lookahead!), 1d bar is NULL + FUNDING_INCOMPLETE_DAY
    const miss16=runCase("miss16",[`${t00},8,0.001`,`${t08},8,0.001`]);
    assert.ok(Math.abs(miss16.h4-0.001)<1e-12);
    assert.equal(miss16.d1,null);
    assert.ok(miss16.anoms.includes("FUNDING_INCOMPLETE_DAY"));

    // Duplicate same-slot 08:00:00.002 & 08:00:00.003 with 16:00 missing: deduplicated by slot, 1d is NULL + DUPLICATE_FUNDING + FUNDING_INCOMPLETE_DAY
    const dupSlot=runCase("dupSlot",[`${t00},8,0.001`,`${t08+2},8,0.001`,`${t08+3},8,0.001`]);
    assert.ok(Math.abs(dupSlot.h4-0.001)<1e-12);
    assert.equal(dupSlot.d1,null);
    assert.ok(dupSlot.anoms.includes("DUPLICATE_FUNDING"));
    assert.ok(dupSlot.anoms.includes("FUNDING_INCOMPLETE_DAY"));
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("26. JUPUSDT & SYRUPUSDT never falsely excluded as leveraged tokens AND 4h-only LUNAUSDT ingest separates relaunched asset_id",async t=>{
  // S3 discovery keeps JUPUSDT & SYRUPUSDT while excluding real leveraged tokens & stables
  const mockXml=`<ListBucketResult>
    <CommonPrefixes><Prefix>data/spot/monthly/klines/JUPUSDT/</Prefix></CommonPrefixes>
    <CommonPrefixes><Prefix>data/spot/monthly/klines/SYRUPUSDT/</Prefix></CommonPrefixes>
    <CommonPrefixes><Prefix>data/spot/monthly/klines/SOLUSDT/</Prefix></CommonPrefixes>
    <CommonPrefixes><Prefix>data/spot/monthly/klines/BTCUPUSDT/</Prefix></CommonPrefixes>
    <CommonPrefixes><Prefix>data/spot/monthly/klines/USDCUSDT/</Prefix></CommonPrefixes>
  </ListBucketResult>`;
  const discovered=await discoverSpotUsdtSymbols({
    config:CONFIG,
    fetchImpl:async()=>new Response(mockXml,{status:200})
  });
  assert.deepEqual(discovered,["JUPUSDT","SOLUSDT","SYRUPUSDT"]);

  // computeUniverseMembership selects JUPUSDT normally when eligible
  const makeDaily=(symbol,startIso,days,dailyQuoteVol)=>{
    const startMs=Date.parse(startIso);
    return Array.from({length:days},(_,i)=>{
      const open=startMs+i*86400000;
      return {symbol,interval:"1d",open_time_ms:open,close_time_ms:open+86400000-1,quote_volume:dailyQuoteVol};
    });
  };
  const jupUni=computeUniverseMembership({
    dailyKlines:makeDaily("JUPUSDT","2024-01-31T00:00:00.000Z",95,60_000_000),
    config:CONFIG,
    months:["2024-05"]
  });
  assert.equal(jupUni.find(r=>r.symbol==="JUPUSDT")?.status,"SELECTED");

  // 4h-only LUNAUSDT ingest (zero 1d klines) MUST still isolate May 31 relaunch via symbol_asset_epochs
  if(!hasDuckdb){
    t.skip("duckdb binary not installed for 4h-only asset_id subcheck");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-luna-4h-only-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const tOld=Date.UTC(2022,4,13,0,0,0);
    const tNew=Date.UTC(2022,4,31,4,0,0);
    const rel="data/spot/monthly/klines/LUNAUSDT/4h/LUNAUSDT-4h-2022-05.zip";
    const z=buildSingleEntryZip("LUNAUSDT-4h-2022-05.csv",[
      `${tOld},0.0001,0.0001,0.00004,0.00005,1000000,${tOld+INTERVAL_MS["4h"]-1},50,1000,500000,25,0`,
      `${tNew},1,10,1,8.6063,1000000,${tNew+INTERVAL_MS["4h"]-1},8606300,1000,500000,4303150,0`
    ].join("\n")+"\n");
    const hex=createHash("sha256").update(z).digest("hex");
    const full=join(rawDir,rel);
    mkdirSync(dirname(full),{recursive:true});
    writeFileSync(full,z);
    writeFileSync(`${full}.CHECKSUM`,`${hex}  LUNAUSDT-4h-2022-05.zip\n`);

    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK});
    const rows=runDuckdbSql(dbPath,"SELECT open_time_ms, asset_id FROM aligned_4h_panel WHERE symbol='LUNAUSDT' ORDER BY open_time_ms;",{json:true});
    assert.deepEqual(rows.map(r=>r.asset_id),["LUNAUSDT","LUNAUSDT#relaunch-2022-05-31"]);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("27. Locked ingest never unzips or leaks prices from corrupted holdout archives",t=>{
  // Even on non-holdout OHLC error, csv.js must not echo raw CSV price payload
  assert.throws(
    ()=>parseKlinesCsv({kind:"spot",symbol:"BTCUSDT",interval:"4h",csvText:`${Date.UTC(2024,0,1,0,0,0)},100,100,100,93871.23,10,${Date.UTC(2024,0,1,4,0,0)-1},1000,5,5,500,0\n`}),
    err=>err.code==="INVALID_OHLC"&&!err.message.includes("93871.23")
  );
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-corrupt-holdout-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
    };

    const tVal=Date.UTC(2024,11,31,0,0,0);
    const tHold=Date.UTC(2025,0,1,0,0,0);
    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-12.zip","BTCUSDT-4h-2024-12.csv",
      `${tVal},93000,94000,92500,93500,100,${tVal+INTERVAL_MS["4h"]-1},9350000,500,50,4675000,0\n`
    );
    // Corrupted holdout bar (close=93871.23 > high=100) with valid ZIP checksum
    writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2025-01.zip","BTCUSDT-4h-2025-01.csv",
      `${tHold},100,100,100,93871.23,10,${tHold+INTERVAL_MS["4h"]-1},1000,5,5,500,0\n`
    );

    // Locked ingest MUST succeed (0 exit), ingest only the 1 validation bar, and never parse or leak holdout prices
    const res=ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:false});
    assert.equal(res.counts.spot_klines,1);
    const rows=runDuckdbSql(dbPath,"SELECT spot_close FROM aligned_4h_panel;",{json:true});
    assert.deepEqual(rows.map(r=>r.spot_close),[93500]);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("28. Future funding settlement or interval transition never rewrites already-closed 4h bar funding_settled_in_bar",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-funding-causal-"));
  try{
    // Part A: SOLUSDT-like interval switch (00:00 at 8h -> 04:00 switches to 2h) must NOT alter 00:00-03:59:59.999 bar!
    const t0=Date.UTC(2022,10,10,0,0,0);
    const t4=Date.UTC(2022,10,10,4,0,0);
    const runSol=(name,fundLines)=>{
      const dir=join(tmp,name);
      const rawDir=join(dir,"raw");
      const dbPath=join(dir,"lake.duckdb");
      const writeArchived=(relPath,csvName,csvText)=>{
        const z=buildSingleEntryZip(csvName,csvText);
        const hex=createHash("sha256").update(z).digest("hex");
        const full=join(rawDir,relPath);
        mkdirSync(dirname(full),{recursive:true});
        writeFileSync(full,z);
        writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
      };
      writeArchived("data/spot/monthly/klines/SOLUSDT/4h/SOLUSDT-4h-2022-11.zip","SOLUSDT-4h-2022-11.csv",
        `${t0},15,16,14,15.5,1000,${t0+INTERVAL_MS["4h"]-1},15500,100,500,7750,0\n`
      );
      writeArchived("data/futures/um/monthly/fundingRate/SOLUSDT/SOLUSDT-fundingRate-2022-11.zip","SOLUSDT-fundingRate-2022-11.csv",
        ["calc_time,funding_interval_hours,last_funding_rate",...fundLines].join("\n")+"\n"
      );
      ingestDataLake({config:CONFIG,dataDir:dir,dbPath,splitsLock:SPLITS_LOCK});
      return runDuckdbSql(dbPath,"SELECT funding_settled_in_bar FROM aligned_4h_panel WHERE symbol='SOLUSDT';",{json:true})[0].funding_settled_in_bar;
    };
    const withoutNext=runSol("sol-a",[`${t0},8,-0.02`]);
    const withNextSwitch=runSol("sol-b",[`${t0},8,-0.02`,`${t4+11},2,-0.01`]);
    assert.ok(Math.abs(withoutNext-(-0.02))<1e-12);
    assert.ok(Math.abs(withNextSwitch-(-0.02))<1e-12);

    // Part B: Cross-holdout hourly funding (20:00..23:59:59.999) is strictly invariant to unlocking 2025-01-01 00:00
    const b20=Date.UTC(2024,11,31,20,0,0);
    const t20=Date.UTC(2024,11,31,20,0,0);
    const t21=Date.UTC(2024,11,31,21,0,0);
    const t22=Date.UTC(2024,11,31,22,0,0);
    const t23=Date.UTC(2024,11,31,23,0,0);
    const tNext=Date.UTC(2025,0,1,0,0,0);
    const runBoundary=(name,decLines,unlock)=>{
      const dir=join(tmp,name);
      const rawDir=join(dir,"raw");
      const dbPath=join(dir,"lake.duckdb");
      const writeArchived=(relPath,csvName,csvText)=>{
        const z=buildSingleEntryZip(csvName,csvText);
        const hex=createHash("sha256").update(z).digest("hex");
        const full=join(rawDir,relPath);
        mkdirSync(dirname(full),{recursive:true});
        writeFileSync(full,z);
        writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
      };
      writeArchived("data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-12.zip","BTCUSDT-4h-2024-12.csv",
        `${b20},93000,94000,92500,93500,100,${b20+INTERVAL_MS["4h"]-1},9350000,500,50,4675000,0\n`
      );
      writeArchived("data/futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-2024-12.zip","BTCUSDT-fundingRate-2024-12.csv",
        ["calc_time,funding_interval_hours,last_funding_rate",...decLines].join("\n")+"\n"
      );
      writeArchived("data/futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-2025-01.zip","BTCUSDT-fundingRate-2025-01.csv",
        ["calc_time,funding_interval_hours,last_funding_rate",`${tNext},1,0.001`].join("\n")+"\n"
      );
      ingestDataLake({config:CONFIG,dataDir:dir,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:unlock});
      return runDuckdbSql(dbPath,`SELECT funding_settled_in_bar FROM aligned_4h_panel WHERE open_time_ms=${b20};`,{json:true})[0].funding_settled_in_bar;
    };
    const fullLocked=runBoundary("b-full-l",[`${t20},1,0.001`,`${t21},1,0.001`,`${t22},1,0.001`,`${t23},1,0.001`],false);
    const fullUnlocked=runBoundary("b-full-u",[`${t20},1,0.001`,`${t21},1,0.001`,`${t22},1,0.001`,`${t23},1,0.001`],true);
    const missLocked=runBoundary("b-miss-l",[`${t20},1,0.001`,`${t21},1,0.001`,`${t22},1,0.001`],false);
    const missUnlocked=runBoundary("b-miss-u",[`${t20},1,0.001`,`${t21},1,0.001`,`${t22},1,0.001`],true);
    assert.ok(Math.abs(fullLocked-0.004)<1e-12);
    assert.ok(Math.abs(fullUnlocked-0.004)<1e-12);
    assert.equal(missLocked,null);
    assert.equal(missUnlocked,null);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("29. Mid-month MATICUSDT migration (2024-09-10T03:00Z) terminates SELECTED status for subsequent perp-only bars",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-matic-midmonth-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
    };

    // 2024-05..2024-08 daily spot so MATICUSDT is SELECTED on 2024-09-01
    for(const [y,m] of [[2024,5],[2024,6],[2024,7],[2024,8]]){
      const days=new Date(Date.UTC(y,m,0)).getUTCDate();
      const lines=[];
      for(let d=1;d<=days;d++){
        const open=Date.UTC(y,m-1,d,0,0,0);
        lines.push(`${open},0.5,0.52,0.48,0.5,20000000,${open+INTERVAL_MS["1d"]-1},10000000,5000,10000000,5000000,0`);
      }
      const ym=`${y}-${String(m).padStart(2,"0")}`;
      writeArchived(`data/spot/monthly/klines/MATICUSDT/1d/MATICUSDT-1d-${ym}.zip`,`MATICUSDT-1d-${ym}.csv`,lines.join("\n")+"\n");
    }

    const tPre=Date.UTC(2024,8,9,20,0,0); // 2024-09-09 20:00..23:59:59.999 (spot + perp)
    const tPost=Date.UTC(2024,8,10,4,0,0); // 2024-09-10 04:00..07:59:59.999 (perp ONLY after 03:00Z migration!)
    writeArchived("data/spot/monthly/klines/MATICUSDT/4h/MATICUSDT-4h-2024-09.zip","MATICUSDT-4h-2024-09.csv",
      `${tPre},0.38,0.39,0.37,0.3822,100000,${tPre+INTERVAL_MS["4h"]-1},38220,500,50000,19110,0\n`
    );
    writeArchived("data/futures/um/monthly/klines/MATICUSDT/4h/MATICUSDT-4h-2024-09.zip","MATICUSDT-4h-2024-09.csv",[
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${tPre},0.38,0.39,0.37,0.3822,100000,${tPre+INTERVAL_MS["4h"]-1},38220,500,50000,19110,0`,
      `${tPost},0.383,0.386,0.381,0.3846,100000,${tPost+INTERVAL_MS["4h"]-1},38460,500,50000,19230,0`
    ].join("\n")+"\n");

    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK});
    const rows=runDuckdbSql(
      dbPath,
      "SELECT open_time_ms, spot_close, perp_close, universe_status FROM aligned_4h_panel WHERE symbol='MATICUSDT' ORDER BY open_time_ms;",
      {json:true}
    );
    assert.equal(rows.length,2);
    assert.equal(rows[0].spot_close,0.3822);
    assert.equal(rows[0].universe_status,"SELECTED");
    assert.equal(rows[1].spot_close,null);
    assert.equal(rows[1].perp_close,0.3846);
    assert.equal(rows[1].universe_status,"MIGRATED");
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("30. SOLUSDT 2022-11-09 8h->4h interval switch: removing 20:00 logs FUNDING_GAP while keeping aligned_1d_panel strictly causal",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-sol-switch-"));
  try{
    const d09=Date.UTC(2022,10,9,0,0,0);
    const d10=Date.UTC(2022,10,10,0,0,0);
    const runCase=(name,fundingRows)=>{
      const dir=join(tmp,name);
      const rawDir=join(dir,"raw");
      const dbPath=join(dir,"lake.duckdb");
      const writeArchived=(relPath,csvName,csvText)=>{
        const z=buildSingleEntryZip(csvName,csvText);
        const hex=createHash("sha256").update(z).digest("hex");
        const full=join(rawDir,relPath);
        mkdirSync(dirname(full),{recursive:true});
        writeFileSync(full,z);
        writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
      };
      writeArchived("data/spot/monthly/klines/SOLUSDT/1d/SOLUSDT-1d-2022-11.zip","SOLUSDT-1d-2022-11.csv",[
        `${d09},20,21,15,16,100000,${d09+INTERVAL_MS["1d"]-1},1600000,1000,50000,800000,0`,
        `${d10},16,18,13,17,100000,${d10+INTERVAL_MS["1d"]-1},1700000,1000,50000,850000,0`
      ].join("\n")+"\n");
      writeArchived("data/futures/um/monthly/fundingRate/SOLUSDT/SOLUSDT-fundingRate-2022-11.zip","SOLUSDT-fundingRate-2022-11.csv",
        ["calc_time,funding_interval_hours,last_funding_rate",...fundingRows].join("\n")+"\n"
      );
      ingestDataLake({config:CONFIG,dataDir:dir,dbPath,splitsLock:SPLITS_LOCK});
      const r09=runDuckdbSql(dbPath,`SELECT funding_settled_in_bar FROM aligned_1d_panel WHERE open_time_ms=${d09};`,{json:true})[0];
      const gaps09=runDuckdbSql(
        dbPath,
        `SELECT code, event_time_ms FROM ingest_anomalies WHERE code='FUNDING_GAP' AND event_time_ms>=${d09} AND event_time_ms<${d10};`,
        {json:true}
      );
      return {settled09:r09.funding_settled_in_bar,gaps09};
    };

    const full=runCase("full",[
      `${Date.UTC(2022,10,9,0,0,0)},8,-0.0075`,
      `${Date.UTC(2022,10,9,8,0,0)+13},8,-0.0075`,
      `${Date.UTC(2022,10,9,16,0,0)+4},8,-0.015`,
      `${Date.UTC(2022,10,9,20,0,0)+18},4,-0.02`,
      `${Date.UTC(2022,10,10,0,0,0)+6},4,-0.02`
    ]);
    assert.ok(Math.abs(full.settled09-(-0.05))<1e-12);
    assert.equal(full.gaps09.length,0);

    // Offline audit logs FUNDING_GAP at 20:00 while causal aligned_1d_panel does not peek at next-day 00:00
    const missing20=runCase("missing20",[
      `${Date.UTC(2022,10,9,0,0,0)},8,-0.0075`,
      `${Date.UTC(2022,10,9,8,0,0)+13},8,-0.0075`,
      `${Date.UTC(2022,10,9,16,0,0)+4},8,-0.015`,
      `${Date.UTC(2022,10,10,0,0,0)+6},4,-0.02`
    ]);
    assert.ok(Math.abs(missing20.settled09-(-0.03))<1e-12);
    assert.equal(missing20.gaps09.length,1);
    assert.equal(missing20.gaps09[0].event_time_ms,Date.UTC(2022,10,9,20,0,0));
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("31. WAL redo recovers interrupted re-download between checksum rename and zip rename (and fails closed if .tmp missing)",async()=>{
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-wal-redo-"));
  try{
    const makeZip=(name,row)=>{
      const z=buildSingleEntryZip(name,row);
      const hex=createHash("sha256").update(z).digest("hex");
      return {z,hex,sum:`${hex}  ${name.replace(".csv",".zip")}\n`};
    };
    const janOld=makeZip("BTCUSDT-4h-2024-01.csv",`${Date.UTC(2024,0,1,0,0,0)},50,55,49,54,10,${Date.UTC(2024,0,1,4,0,0)-1},540,50,5,270,0\n`);
    const janNew=makeZip("BTCUSDT-4h-2024-01.csv",`${Date.UTC(2024,0,1,0,0,0)},100,105,99,104,10,${Date.UTC(2024,0,1,4,0,0)-1},1040,50,5,520,0\n`);
    const feb=makeZip("BTCUSDT-4h-2024-02.csv",`${Date.UTC(2024,1,1,0,0,0)},104,108,103,107,10,${Date.UTC(2024,1,1,4,0,0)-1},1070,50,5,535,0\n`);
    const relJan="data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip";

    // Case A: Crash after renameSync(tmpSum, checksumPath) and BEFORE renameSync(tmpZip, zipPath) -> tmpZip is present -> WAL redo recovers atomically!
    const redoDir=join(tmp,"redo");
    const fullJan=join(redoDir,"raw",relJan);
    mkdirSync(dirname(fullJan),{recursive:true});
    writeFileSync(fullJan,janOld.z);        // stale v1 zip still on disk
    writeFileSync(`${fullJan}.tmp`,janNew.z); // new v2 zip waiting in .tmp
    writeFileSync(`${fullJan}.CHECKSUM`,janNew.sum); // new v2 checksum already renamed
    writeFileSync(join(redoDir,".manifest.journal.ndjson"),JSON.stringify({
      dataset:"spot_klines",symbol:"BTCUSDT",interval:"4h",period:"2024-01",
      status:"VERIFIED",sha256:janNew.hex,bytes:janNew.z.length,rel_path:relJan
    })+"\n");

    const res=await fetchDataLake({
      config:CONFIG,dataDir:redoDir,symbols:["BTCUSDT"],intervals:["4h"],
      fromMonth:"2024-02",toMonth:"2024-02",skipMetrics:true,
      fetchImpl:async url=>{
        if(!url.includes("/spot/"))return new Response("Not Found",{status:404});
        return new Response(url.endsWith(".CHECKSUM")?feb.sum:feb.z,{status:200});
      }
    });
    assert.equal(res.manifest.counts.verified,2);
    if(hasDuckdb){
      const dbPath=join(redoDir,"lake.duckdb");
      const ing=ingestDataLake({config:CONFIG,dataDir:redoDir,dbPath,splitsLock:SPLITS_LOCK});
      assert.equal(ing.counts.spot_klines,2);
      const closes=runDuckdbSql(dbPath,"SELECT spot_close FROM aligned_4h_panel ORDER BY open_time_ms;",{json:true}).map(r=>r.spot_close);
      assert.deepEqual(closes,[104,107]);
    }

    // Case B: Same mismatch WITHOUT .tmp -> MUST fail closed with INVALID_CHECKSUM instead of writing broken manifest
    const corruptDir=join(tmp,"corrupt");
    const corruptJan=join(corruptDir,"raw",relJan);
    mkdirSync(dirname(corruptJan),{recursive:true});
    writeFileSync(corruptJan,janOld.z);
    writeFileSync(`${corruptJan}.CHECKSUM`,janNew.sum);
    writeFileSync(join(corruptDir,".manifest.journal.ndjson"),JSON.stringify({
      dataset:"spot_klines",symbol:"BTCUSDT",interval:"4h",period:"2024-01",
      status:"VERIFIED",sha256:janNew.hex,bytes:janNew.z.length,rel_path:relJan
    })+"\n");

    await assert.rejects(
      ()=>fetchDataLake({
        config:CONFIG,dataDir:corruptDir,symbols:["BTCUSDT"],intervals:["4h"],
        fromMonth:"2024-02",toMonth:"2024-02",skipMetrics:true,
        fetchImpl:async url=>{
          if(!url.includes("/spot/"))return new Response("Not Found",{status:404});
          return new Response(url.endsWith(".CHECKSUM")?feb.sum:feb.z,{status:200});
        }
      }),
      err=>err.code==="INVALID_CHECKSUM"
    );
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("32. Full missing day of funding on perp 1d bar returns NULL and logs FUNDING_INCOMPLETE_DAY in quality report",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-missing-day-fund-"));
  try{
    const d1=Date.UTC(2024,0,1,0,0,0);
    const d2=Date.UTC(2024,0,2,0,0,0);
    const runCase=(name,fundingRows)=>{
      const dir=join(tmp,name);
      const rawDir=join(dir,"raw");
      const dbPath=join(dir,"lake.duckdb");
      const writeArchived=(relPath,csvName,csvText)=>{
        const z=buildSingleEntryZip(csvName,csvText);
        const hex=createHash("sha256").update(z).digest("hex");
        const full=join(rawDir,relPath);
        mkdirSync(dirname(full),{recursive:true});
        writeFileSync(full,z);
        writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
      };
      writeArchived("data/futures/um/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2024-01.zip","BTCUSDT-1d-2024-01.csv",[
        "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
        `${d1},42000,43000,41500,42500,100,${d1+INTERVAL_MS["1d"]-1},4250000,1000,50,2125000,0`,
        `${d2},42500,43500,42000,43000,100,${d2+INTERVAL_MS["1d"]-1},4300000,1000,50,2150000,0`
      ].join("\n")+"\n");
      writeArchived("data/futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-2024-01.zip","BTCUSDT-fundingRate-2024-01.csv",
        ["calc_time,funding_interval_hours,last_funding_rate",...fundingRows].join("\n")+"\n"
      );
      ingestDataLake({config:CONFIG,dataDir:dir,dbPath,splitsLock:SPLITS_LOCK});
      const r2=runDuckdbSql(dbPath,`SELECT funding_settled_in_bar FROM aligned_1d_panel WHERE open_time_ms=${d2};`,{json:true})[0];
      const report=generateQualityReport({dbPath});
      return {settled2:r2.funding_settled_in_bar,anomalies:report.anomalies};
    };

    const full=runCase("full",[
      `${d1},8,0.001`,`${d1+8*3600000},8,0.001`,`${d1+16*3600000},8,0.001`,
      `${d2},8,0.001`,`${d2+8*3600000},8,0.001`,`${d2+16*3600000},8,0.001`
    ]);
    assert.ok(Math.abs(full.settled2-0.003)<1e-12);
    assert.deepEqual(full.anomalies,[]);

    const missDay2=runCase("missDay2",[
      `${d1},8,0.001`,`${d1+8*3600000},8,0.001`,`${d1+16*3600000},8,0.001`
    ]);
    assert.equal(missDay2.settled2,null);
    assert.ok(missDay2.anomalies.some(a=>a.code==="FUNDING_INCOMPLETE_DAY"&&Number(a.cnt)===1));
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("33. Unlocking LOCKED_HOLDOUT (with 4h 2025-01-01 funding) never rewrites closed 2024-12-31 VALIDATION funding_settled_in_bar",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-holdout-invariance-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
    };

    const dDec31=Date.UTC(2024,11,31,0,0,0);
    const tHold00=Date.UTC(2025,0,1,0,0,0);
    writeArchived("data/spot/monthly/klines/SOLUSDT/1d/SOLUSDT-1d-2024-12.zip","SOLUSDT-1d-2024-12.csv",
      `${dDec31},190,200,185,195,1000,${dDec31+INTERVAL_MS["1d"]-1},195000,100,500,97500,0\n`
    );
    writeArchived("data/futures/um/monthly/fundingRate/SOLUSDT/SOLUSDT-fundingRate-2024-12.zip","SOLUSDT-fundingRate-2024-12.csv",[
      "calc_time,funding_interval_hours,last_funding_rate",
      `${dDec31},8,0.001`,
      `${dDec31+8*3600000},8,0.001`,
      `${dDec31+16*3600000},8,0.001`
    ].join("\n")+"\n");
    writeArchived("data/futures/um/monthly/fundingRate/SOLUSDT/SOLUSDT-fundingRate-2025-01.zip","SOLUSDT-fundingRate-2025-01.csv",[
      "calc_time,funding_interval_hours,last_funding_rate",
      `${tHold00+3},4,0.001`
    ].join("\n")+"\n");

    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:false});
    const locked=runDuckdbSql(dbPath,`SELECT split_name, funding_settled_in_bar FROM aligned_1d_panel WHERE open_time_ms=${dDec31};`,{json:true})[0];

    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK,unlockHoldout:true});
    const unlocked=runDuckdbSql(dbPath,`SELECT split_name, funding_settled_in_bar FROM aligned_1d_panel WHERE open_time_ms=${dDec31};`,{json:true})[0];

    assert.equal(locked.split_name,"VALIDATION");
    assert.equal(unlocked.split_name,"VALIDATION");
    assert.ok(Math.abs(locked.funding_settled_in_bar-0.003)<1e-12);
    assert.ok(Math.abs(unlocked.funding_settled_in_bar-0.003)<1e-12);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("34. 4h bar detects causal interior funding gap (00[8h], 01[1h], missing 02[1h], 03[1h]) and returns NULL",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-4h-interior-gap-"));
  try{
    const b0=Date.UTC(2024,0,1,0,0,0);
    const runCase=(name,fundLines)=>{
      const dir=join(tmp,name);
      const rawDir=join(dir,"raw");
      const dbPath=join(dir,"lake.duckdb");
      const writeArchived=(relPath,csvName,csvText)=>{
        const z=buildSingleEntryZip(csvName,csvText);
        const hex=createHash("sha256").update(z).digest("hex");
        const full=join(rawDir,relPath);
        mkdirSync(dirname(full),{recursive:true});
        writeFileSync(full,z);
        writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
      };
      writeArchived("data/futures/um/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip","BTCUSDT-4h-2024-01.csv",[
        "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
        `${b0},42000,42500,41800,42200,50,${b0+INTERVAL_MS["4h"]-1},2110000,500,25,1055000,0`
      ].join("\n")+"\n");
      writeArchived("data/futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-2024-01.zip","BTCUSDT-fundingRate-2024-01.csv",
        ["calc_time,funding_interval_hours,last_funding_rate",...fundLines].join("\n")+"\n"
      );
      ingestDataLake({config:CONFIG,dataDir:dir,dbPath,splitsLock:SPLITS_LOCK});
      return runDuckdbSql(dbPath,"SELECT funding_settled_in_bar FROM aligned_4h_panel;",{json:true})[0].funding_settled_in_bar;
    };

    const full=runCase("full",[
      `${b0},8,0.001`,`${b0+3600000},1,0.001`,`${b0+2*3600000},1,0.001`,`${b0+3*3600000},1,0.001`
    ]);
    const miss02=runCase("miss02",[
      `${b0},8,0.001`,`${b0+3600000},1,0.001`,`${b0+3*3600000},1,0.001`
    ]);
    assert.ok(Math.abs(full-0.004)<1e-12);
    assert.equal(miss02,null);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("35. Re-running fetch on same WAL-recovered month preserves VERIFIED even when network returns 404",async()=>{
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-wal-same-month-"));
  try{
    const row=`${Date.UTC(2024,0,1,0,0,0)},100,105,99,104,10,${Date.UTC(2024,0,1,4,0,0)-1},1040,50,5,520,0\n`;
    const z=buildSingleEntryZip("BTCUSDT-4h-2024-01.csv",row);
    const hex=createHash("sha256").update(z).digest("hex");
    const sum=`${hex}  BTCUSDT-4h-2024-01.zip\n`;
    const rel="data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip";
    const full=join(tmp,"raw",rel);
    mkdirSync(dirname(full),{recursive:true});
    // Simulate crash right after WAL write, before publishing .zip and .CHECKSUM
    writeFileSync(`${full}.tmp`,z);
    writeFileSync(`${full}.CHECKSUM.tmp`,sum);
    writeFileSync(join(tmp,".manifest.journal.ndjson"),JSON.stringify({
      dataset:"spot_klines",symbol:"BTCUSDT",interval:"4h",period:"2024-01",
      status:"VERIFIED",sha256:hex,bytes:z.length,rel_path:rel
    })+"\n");

    const res=await fetchDataLake({
      config:CONFIG,dataDir:tmp,symbols:["BTCUSDT"],intervals:["4h"],
      fromMonth:"2024-01",toMonth:"2024-01",skipMetrics:true,
      fetchImpl:async()=>new Response("Not Found",{status:404})
    });
    const entry=res.manifest.artifacts.find(a=>a.rel_path===rel);
    assert.equal(entry?.status,"VERIFIED");
    assert.equal(entry?.sha256,hex);
    if(hasDuckdb){
      const ing=ingestDataLake({config:CONFIG,dataDir:tmp,dbPath:join(tmp,"lake.duckdb"),splitsLock:SPLITS_LOCK});
      assert.equal(ing.counts.spot_klines,1);
    }
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("36. Early-halted spot bar and full-duration perp bar emit separate causal close events without dropping perp",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-split-close-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
    };

    for(const [y,m] of [[2024,5],[2024,6],[2024,7],[2024,8]]){
      const days=new Date(Date.UTC(y,m,0)).getUTCDate();
      const lines=[];
      for(let d=1;d<=days;d++){
        const open=Date.UTC(y,m-1,d,0,0,0);
        lines.push(`${open},0.5,0.52,0.48,0.5,20000000,${open+INTERVAL_MS["1d"]-1},10000000,5000,10000000,5000000,0`);
      }
      const ym=`${y}-${String(m).padStart(2,"0")}`;
      writeArchived(`data/spot/monthly/klines/MATICUSDT/1d/MATICUSDT-1d-${ym}.zip`,`MATICUSDT-1d-${ym}.csv`,lines.join("\n")+"\n");
    }

    const tOpen=Date.UTC(2024,8,10,0,0,0);
    const tSpotClose=Date.UTC(2024,8,10,3,0,0)-1; // 02:59:59.999Z
    const tPerpClose=Date.UTC(2024,8,10,4,0,0)-1; // 03:59:59.999Z
    writeArchived("data/spot/monthly/klines/MATICUSDT/4h/MATICUSDT-4h-2024-09.zip","MATICUSDT-4h-2024-09.csv",
      `${tOpen},0.38,0.39,0.37,0.3822,100000,${tSpotClose},38220,500,50000,19110,0\n`
    );
    writeArchived("data/futures/um/monthly/klines/MATICUSDT/4h/MATICUSDT-4h-2024-09.zip","MATICUSDT-4h-2024-09.csv",[
      "open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore",
      `${tOpen},0.38,0.39,0.37,0.3846,100000,${tPerpClose},38460,500,50000,19230,0`
    ].join("\n")+"\n");

    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK});
    const rows=runDuckdbSql(
      dbPath,
      "SELECT close_time_ms, event_at_ms, spot_close, perp_close, universe_status FROM aligned_4h_panel WHERE symbol='MATICUSDT' ORDER BY close_time_ms;",
      {json:true}
    );
    assert.equal(rows.length,2);
    // At 02:59:59.999Z: spot halted, perp masked (no lookahead), status still SELECTED
    assert.equal(rows[0].event_at_ms,tSpotClose);
    assert.equal(rows[0].spot_close,0.3822);
    assert.equal(rows[0].perp_close,null);
    assert.equal(rows[0].universe_status,"SELECTED");
    // At 03:59:59.999Z: perp closed at its real timestamp, NOT dropped, status MIGRATED
    assert.equal(rows[1].event_at_ms,tPerpClose);
    assert.equal(rows[1].spot_close,null);
    assert.equal(rows[1].perp_close,0.3846);
    assert.equal(rows[1].universe_status,"MIGRATED");
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("37. Perp symbol aliases (PEPEUSDT<->1000PEPEUSDT, LUNAUSDT->LUNA2USDT) deduplicate fetch and scale-align panel prices/volume/OI/funding",async t=>{
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-perp-alias-"));
  try{
    const requestedUrls=[];
    const tOpen=Date.UTC(2024,10,1,0,0,0);
    const tClose4h=tOpen+INTERVAL_MS["4h"]-1;
    const tClose1d=tOpen+INTERVAL_MS["1d"]-1;
    const makeZip=(name,csv)=>{
      const z=buildSingleEntryZip(name,csv);
      const hex=createHash("sha256").update(z).digest("hex");
      return {z,sum:`${hex}  ${name.replace(".csv",".zip")}\n`};
    };
    const artifacts={
      "data/spot/monthly/klines/PEPEUSDT/4h/PEPEUSDT-4h-2024-11.zip":makeZip(
        "PEPEUSDT-4h-2024-11.csv",
        `${tOpen},0.00000885,0.00000900,0.00000880,0.00000889,10000000,${tClose4h},88.9,100,5000000,44.45,0\n`
      ),
      "data/spot/monthly/klines/PEPEUSDT/1d/PEPEUSDT-1d-2024-11.zip":makeZip(
        "PEPEUSDT-1d-2024-11.csv",
        `${tOpen},0.00000885,0.00000910,0.00000875,0.00000889,20000000,${tClose1d},177.8,200,10000000,88.9,0\n`
      ),
      "data/futures/um/monthly/klines/1000PEPEUSDT/4h/1000PEPEUSDT-4h-2024-11.zip":makeZip(
        "1000PEPEUSDT-4h-2024-11.csv",
        `open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore\n${tOpen},0.00884,0.00899,0.00879,0.0088826,1000,${tClose4h},8.8826,50,500,4.4413,0\n`
      ),
      "data/futures/um/monthly/klines/1000PEPEUSDT/1d/1000PEPEUSDT-1d-2024-11.zip":makeZip(
        "1000PEPEUSDT-1d-2024-11.csv",
        `open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore\n${tOpen},0.00884,0.00905,0.00875,0.0088826,2000,${tClose1d},17.7652,100,1000,8.8826,0\n`
      ),
      "data/futures/um/monthly/fundingRate/1000PEPEUSDT/1000PEPEUSDT-fundingRate-2024-11.zip":makeZip(
        "1000PEPEUSDT-fundingRate-2024-11.csv",
        `calc_time,funding_interval_hours,last_funding_rate\n${tOpen},8,0.0001\n${tOpen+8*3600000},8,0.0001\n${tOpen+16*3600000},8,0.0001\n`
      ),
      "data/futures/um/daily/metrics/1000PEPEUSDT/1000PEPEUSDT-metrics-2024-11-01.zip":makeZip(
        "1000PEPEUSDT-metrics-2024-11-01.csv",
        `create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio\n2024-11-01 03:55:00,1000PEPEUSDT,500,4.4413,1.1,1.1,1.0,1.0\n`
      )
    };
    const mockFetch=async url=>{
      requestedUrls.push(url);
      for(const [rel,art] of Object.entries(artifacts)){
        if(url.endsWith(`/${rel}.CHECKSUM`))return new Response(art.sum,{status:200});
        if(url.endsWith(`/${rel}`))return new Response(art.z,{status:200});
      }
      return new Response("Not Found",{status:404});
    };

    // Passing both PEPEUSDT and 1000PEPEUSDT deduplicates 1000PEPEUSDT perp/funding fetches
    await fetchDataLake({
      config:CONFIG,
      dataDir:tmp,
      symbols:["PEPEUSDT","1000PEPEUSDT"],
      intervals:["4h","1d"],
      fromMonth:"2024-11",
      toMonth:"2024-11",
      metricsSymbols:["PEPEUSDT"],
      metricsFrom:"2024-11-01",
      metricsTo:"2024-11-01",
      concurrency:2,
      fetchImpl:mockFetch
    });
    assert.equal(requestedUrls.filter(u=>u.endsWith("/1000PEPEUSDT-4h-2024-11.zip")).length,1);
    assert.equal(requestedUrls.filter(u=>u.includes("/futures/um/monthly/klines/PEPEUSDT/")).length,0);
    assert.equal(requestedUrls.filter(u=>u.endsWith("/1000PEPEUSDT-metrics-2024-11-01.zip")).length,1);

    // LUNAUSDT routes to LUNAUSDT pre-relaunch and LUNA2USDT post-relaunch
    const lunaUrls=[];
    await fetchDataLake({
      config:CONFIG,
      dataDir:join(tmp,"luna"),
      symbols:["LUNAUSDT"],
      intervals:["1d"],
      fromMonth:"2022-04",
      toMonth:"2022-09",
      skipMetrics:true,
      fetchImpl:async url=>{
        lunaUrls.push(url);
        return new Response("Not Found",{status:404});
      }
    });
    assert.ok(lunaUrls.some(u=>u.includes("/LUNAUSDT-1d-2022-04.zip.CHECKSUM")&&u.includes("/futures/um/")));
    assert.ok(!lunaUrls.some(u=>u.includes("/LUNA2USDT-1d-2022-04.zip.CHECKSUM")));
    assert.ok(lunaUrls.some(u=>u.includes("/LUNA2USDT-1d-2022-09.zip.CHECKSUM")));
    assert.ok(!lunaUrls.some(u=>u.includes("/LUNAUSDT-1d-2022-09.zip.CHECKSUM")&&u.includes("/futures/um/")));

    if(!hasDuckdb){
      t.skip("duckdb binary not installed in this environment");
      return;
    }
    const dbPath=join(tmp,"lake.duckdb");
    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK});

    // Raw perp table preserves Binance contract symbol and unscaled price
    const rawPerp=runDuckdbSql(dbPath,"SELECT symbol, close FROM perp_klines WHERE interval='4h';",{json:true});
    assert.equal(rawPerp.length,1);
    assert.equal(rawPerp[0].symbol,"1000PEPEUSDT");
    assert.ok(Math.abs(rawPerp[0].close-0.0088826)<1e-12);

    // Aligned 4h & 1d panels normalize 1000PEPEUSDT into PEPEUSDT with no stray 1000PEPEUSDT rows
    for(const view of ["aligned_4h_panel","aligned_1d_panel"]){
      const rows=runDuckdbSql(dbPath,`SELECT symbol, spot_close, perp_close, perp_volume, basis, funding_rate, funding_settled_in_bar, sum_open_interest FROM ${view};`,{json:true});
      assert.equal(rows.length,1,view);
      assert.equal(rows[0].symbol,"PEPEUSDT",view);
      assert.ok(Math.abs(rows[0].perp_close-0.0000088826)<1e-14,view);
      assert.ok(Math.abs(rows[0].basis-((0.0000088826-0.00000889)/0.00000889))<1e-12,view);
      assert.equal(rows[0].funding_rate,0.0001,view);
      const expectedSettled=view==="aligned_1d_panel"?0.0003:0.0001;
      assert.ok(Math.abs(rows[0].funding_settled_in_bar-expectedSettled)<1e-12,view);
      assert.ok(Math.abs(rows[0].sum_open_interest-500000)<1e-6,view);
    }
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("38. RNDRUSDT->RENDERUSDT migration continuity and WAVESUSDT/BLZUSDT delistings in universe_membership",()=>{
  const makeDaily=(symbol,startIso,days,dailyQuoteVol)=>{
    const startMs=Date.parse(startIso);
    return Array.from({length:days},(_,i)=>{
      const open=startMs+i*86400000;
      return {symbol,interval:"1d",open_time_ms:open,close_time_ms:open+86400000-1,quote_volume:dailyQuoteVol};
    });
  };
  const daily=[
    ...makeDaily("BTCUSDT","2024-03-01T00:00:00.000Z",320,200_000_000),
    ...makeDaily("RNDRUSDT","2024-03-01T00:00:00.000Z",144,25_000_000), // ends 2024-07-22
    ...makeDaily("RENDERUSDT","2024-07-26T00:00:00.000Z",50,30_000_000),
    ...makeDaily("WAVESUSDT","2024-03-01T00:00:00.000Z",109,20_000_000), // ends 2024-06-17
    ...makeDaily("BLZUSDT","2024-03-01T00:00:00.000Z",300,20_000_000)    // ends 2024-12-25
  ];
  const months=["2024-06","2024-07","2024-08","2024-09","2024-12","2025-01"];
  const uni=computeUniverseMembership({dailyKlines:daily,config:CONFIG,months});
  const rowsFor=(m,s)=>uni.filter(r=>r.as_of_month===m&&r.symbol===s);

  const rndrJul=rowsFor("2024-07","RNDRUSDT");
  assert.equal(rndrJul.length,2);
  assert.equal(rndrJul[0].status,"SELECTED");
  assert.equal(rndrJul[1].status,"MIGRATED");
  assert.equal(rndrJul[1].effective_from_ms,Date.parse("2024-07-22T03:00:00.000Z"));
  assert.equal(rowsFor("2024-08","RNDRUSDT")[0]?.status,"MIGRATED");
  assert.equal(rowsFor("2024-08","RENDERUSDT")[0]?.status,"SELECTED");
  assert.equal(rowsFor("2024-08","RENDERUSDT")[0]?.alias_of,"RNDRUSDT");
  assert.equal(rowsFor("2024-09","RENDERUSDT")[0]?.status,"SELECTED");

  const wavesJun=rowsFor("2024-06","WAVESUSDT");
  assert.equal(wavesJun.length,2);
  assert.equal(wavesJun[1].status,"DELISTED");
  assert.equal(wavesJun[1].effective_from_ms,Date.parse("2024-06-17T03:00:00.000Z"));
  assert.equal(rowsFor("2024-07","WAVESUSDT")[0]?.status,"DELISTED");

  const blzDec=rowsFor("2024-12","BLZUSDT");
  assert.equal(blzDec.length,2);
  assert.equal(blzDec[1].status,"DELISTED");
  assert.equal(rowsFor("2025-01","BLZUSDT")[0]?.status,"DELISTED");
});

test("39. Perp symbol with zero funding archives emits FUNDING_INCOMPLETE_DAY (1d and 4h-only full day) without flagging spot-only symbols",t=>{
  if(!hasDuckdb){
    t.skip("duckdb binary not installed in this environment");
    return;
  }
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-zero-funding-sym-"));
  try{
    const rawDir=join(tmp,"raw");
    const dbPath=join(tmp,"lake.duckdb");
    const writeArchived=(relPath,csvName,csvText)=>{
      const z=buildSingleEntryZip(csvName,csvText);
      const hex=createHash("sha256").update(z).digest("hex");
      const full=join(rawDir,relPath);
      mkdirSync(dirname(full),{recursive:true});
      writeFileSync(full,z);
      writeFileSync(`${full}.CHECKSUM`,`${hex}  ${relPath.split("/").at(-1)}\n`);
    };
    const d1=Date.UTC(2024,0,1,0,0,0);
    const d2=Date.UTC(2024,0,2,0,0,0);
    const hdr="open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore";
    // BTCUSDT: 2 perp 1d days, ZERO funding archives -> 2 anomalies
    writeArchived("data/futures/um/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2024-01.zip","BTCUSDT-1d-2024-01.csv",[
      hdr,
      `${d1},42000,43000,41500,42500,100,${d1+INTERVAL_MS["1d"]-1},4250000,1000,50,2125000,0`,
      `${d2},42500,43500,42000,43000,100,${d2+INTERVAL_MS["1d"]-1},4300000,1000,50,2150000,0`
    ].join("\n")+"\n");
    // ETHUSDT: 4h-only full day (6 bars), ZERO funding archives -> 1 anomaly
    const eth4h=[hdr];
    for(let i=0;i<6;i++){
      const o=d1+i*INTERVAL_MS["4h"];
      eth4h.push(`${o},2200,2250,2180,2220,10,${o+INTERVAL_MS["4h"]-1},22200,100,5,11100,0`);
    }
    writeArchived("data/futures/um/monthly/klines/ETHUSDT/4h/ETHUSDT-4h-2024-01.zip","ETHUSDT-4h-2024-01.csv",eth4h.join("\n")+"\n");
    // SOLUSDT: 1 perp 1d day WITH full funding -> 0 anomalies
    writeArchived("data/futures/um/monthly/klines/SOLUSDT/1d/SOLUSDT-1d-2024-01.zip","SOLUSDT-1d-2024-01.csv",[
      hdr,
      `${d1},100,105,98,103,1000,${d1+INTERVAL_MS["1d"]-1},103000,500,500,51500,0`
    ].join("\n")+"\n");
    writeArchived("data/futures/um/monthly/fundingRate/SOLUSDT/SOLUSDT-fundingRate-2024-01.zip","SOLUSDT-fundingRate-2024-01.csv",[
      "calc_time,funding_interval_hours,last_funding_rate",
      `${d1},8,0.0001`,`${d1+8*3600000},8,0.0001`,`${d1+16*3600000},8,0.0001`
    ].join("\n")+"\n");
    // GXSUSDT: spot-only 1d -> 0 anomalies
    writeArchived("data/spot/monthly/klines/GXSUSDT/1d/GXSUSDT-1d-2024-01.zip","GXSUSDT-1d-2024-01.csv",
      `${d1},1,1.1,0.9,1.05,1000,${d1+INTERVAL_MS["1d"]-1},1050,100,500,525,0\n`
    );

    ingestDataLake({config:CONFIG,dataDir:tmp,dbPath,splitsLock:SPLITS_LOCK});
    const bySym=runDuckdbSql(
      dbPath,
      "SELECT symbol, COUNT(*)::BIGINT AS cnt FROM ingest_anomalies WHERE code='FUNDING_INCOMPLETE_DAY' GROUP BY symbol ORDER BY symbol;",
      {json:true}
    );
    assert.deepEqual(bySym.map(r=>({symbol:r.symbol,cnt:Number(r.cnt)})),[
      {symbol:"BTCUSDT",cnt:2},
      {symbol:"ETHUSDT",cnt:1}
    ]);
    const report=generateQualityReport({dbPath});
    assert.equal(Number(report.anomalies.find(a=>a.code==="FUNDING_INCOMPLETE_DAY")?.cnt),3);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});

test("40. WAL-recovered archive is flushed into manifest.json even when the next batch aborts immediately on HTTP 503",async t=>{
  const tmp=mkdtempSync(join(tmpdir(),"crypto-lake-wal-503-flush-"));
  try{
    const makeZip=(name,openMs,closePx)=>{
      const z=buildSingleEntryZip(name,`${openMs},100,105,99,${closePx},10,${openMs+INTERVAL_MS["4h"]-1},1040,50,5,520,0\n`);
      const hex=createHash("sha256").update(z).digest("hex");
      return {z,hex,sum:`${hex}  ${name.replace(".csv",".zip")}\n`};
    };
    const jan=makeZip("BTCUSDT-4h-2024-01.csv",Date.UTC(2024,0,1,0,0,0),101);
    const feb=makeZip("BTCUSDT-4h-2024-02.csv",Date.UTC(2024,1,1,0,0,0),102);

    // Step 1: Establish 2024-01 manifest cleanly
    await fetchDataLake({
      config:CONFIG,dataDir:tmp,symbols:["BTCUSDT"],intervals:["4h"],
      fromMonth:"2024-01",toMonth:"2024-01",skipMetrics:true,
      fetchImpl:async url=>{
        if(url.includes("/spot/"))return new Response(url.endsWith(".CHECKSUM")?jan.sum:jan.z,{status:200});
        return new Response("Not Found",{status:404});
      }
    });

    // Step 2: Plant pending WAL-journaled 2024-02 archive (.tmp files, not yet renamed)
    const relFeb="data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-02.zip";
    const fullFeb=join(tmp,"raw",relFeb);
    mkdirSync(dirname(fullFeb),{recursive:true});
    writeFileSync(`${fullFeb}.tmp`,feb.z);
    writeFileSync(`${fullFeb}.CHECKSUM.tmp`,feb.sum);
    writeFileSync(join(tmp,".manifest.journal.ndjson"),JSON.stringify({
      dataset:"spot_klines",symbol:"BTCUSDT",interval:"4h",period:"2024-02",
      status:"VERIFIED",sha256:feb.hex,bytes:feb.z.length,rel_path:relFeb
    })+"\n");

    // Step 3: Next batch (2024-03) fails immediately with HTTP 503 (zero VERIFIED entries in new batch)
    await assert.rejects(
      ()=>fetchDataLake({
        config:CONFIG,dataDir:tmp,symbols:["BTCUSDT"],intervals:["4h"],
        fromMonth:"2024-03",toMonth:"2024-03",skipMetrics:true,concurrency:1,
        fetchImpl:async()=>new Response("Service Unavailable",{status:503})
      }),
      err=>err.code==="HTTP_ERROR"
    );

    // Manifest must contain both 2024-01 and recovered 2024-02, so ingest succeeds cleanly
    const manifest=JSON.parse(readFileSync(join(tmp,"manifest.json"),"utf8"));
    assert.deepEqual(
      manifest.artifacts.filter(a=>a.status==="VERIFIED").map(a=>a.rel_path),
      [
        "data/spot/monthly/klines/BTCUSDT/4h/BTCUSDT-4h-2024-01.zip",
        relFeb
      ]
    );
    if(!hasDuckdb){
      t.skip("duckdb binary not installed in this environment");
      return;
    }
    const ing=ingestDataLake({config:CONFIG,dataDir:tmp,dbPath:join(tmp,"lake.duckdb"),splitsLock:SPLITS_LOCK});
    assert.equal(ing.counts.spot_klines,2);
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
});
