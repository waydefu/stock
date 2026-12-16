const HOUR_MS=3600000;
const MAX_FUNDING_JITTER_MS=60000;

export const INTERVAL_MS=Object.freeze({
  "4h":4*HOUR_MS,
  "1d":24*HOUR_MS
});

const PERP_HEADER="open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore";
const FUNDING_HEADER="calc_time,funding_interval_hours,last_funding_rate";
const METRICS_HEADER="create_time,symbol,sum_open_interest,sum_open_interest_value,count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,sum_taker_long_short_vol_ratio";

function codedError(code,message){
  const err=new Error(`${code}: ${message}`);
  err.code=code;
  return err;
}

function parseUnsignedDecimal(raw,field){
  const s=String(raw??"").trim();
  if(!/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)){
    throw codedError("INVALID_NUMBER",`Invalid unsigned decimal for ${field}: ${s}`);
  }
  const n=Number(s);
  if(!Number.isFinite(n)||n<0){
    throw codedError("INVALID_NUMBER",`Non-finite or negative value for ${field}: ${s}`);
  }
  return n;
}

function parseSignedDecimal(raw,field){
  const s=String(raw??"").trim();
  if(!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)){
    throw codedError("INVALID_NUMBER",`Invalid signed decimal for ${field}: ${s}`);
  }
  const n=Number(s);
  if(!Number.isFinite(n)){
    throw codedError("INVALID_NUMBER",`Non-finite value for ${field}: ${s}`);
  }
  return n;
}

function parseNullableDecimal(raw,field){
  const s=String(raw??"").trim();
  const unquoted=(s.startsWith('"')&&s.endsWith('"')&&s.length>=2)?s.slice(1,-1).trim():s;
  if(unquoted===""||unquoted.toUpperCase()==="NULL"||unquoted.toUpperCase()==="NAN")return null;
  return parseUnsignedDecimal(unquoted,field);
}

function parseStrictInt(raw,field){
  const s=String(raw??"").trim();
  if(!/^\d+$/.test(s)){
    throw codedError("INVALID_NUMBER",`Invalid integer for ${field}: ${s}`);
  }
  const n=Number(s);
  if(!Number.isSafeInteger(n)){
    throw codedError("INVALID_NUMBER",`Unsafe integer for ${field}: ${s}`);
  }
  return n;
}

export function normalizeVisionTimestamp(rawOpen,rawClose,intervalMs,{allowPartialBar=false}={}){
  const openStr=String(rawOpen??"").trim();
  const closeStr=String(rawClose??"").trim();
  if(!/^\d+$/.test(openStr)||!/^\d+$/.test(closeStr)){
    throw codedError("INVALID_TIMESTAMP",`Non-integer kline timestamps: ${openStr}, ${closeStr}`);
  }
  if(openStr.length!==closeStr.length){
    throw codedError("INVALID_TIMESTAMP",`Mismatched timestamp precision: ${openStr.length} vs ${closeStr.length}`);
  }

  let openTimeMs;
  let closeTimeMs;
  if(openStr.length===13){
    openTimeMs=Number(openStr);
    closeTimeMs=Number(closeStr);
  }else if(openStr.length===16){
    const openBig=BigInt(openStr);
    const closeBig=BigInt(closeStr);
    const closeAligned=(closeBig+1n)%1000n===0n||(closeBig%1000n===0n&&(closeBig/1000n)%1000n===999n);
    if(openBig%1000n!==0n||!closeAligned){
      throw codedError("INVALID_TIMESTAMP",`Misaligned microsecond kline boundary: ${openStr}, ${closeStr}`);
    }
    openTimeMs=Number(openBig/1000n);
    closeTimeMs=Number(closeBig/1000n);
  }else{
    throw codedError("INVALID_TIMESTAMP",`Unsupported timestamp digit length (${openStr.length}): ${openStr}`);
  }

  if(!Number.isSafeInteger(openTimeMs)||!Number.isSafeInteger(closeTimeMs)||openTimeMs<=0){
    throw codedError("INVALID_TIMESTAMP",`Out-of-range epoch ms: ${openTimeMs}, ${closeTimeMs}`);
  }
  let isPartialBar=false;
  if(intervalMs!==undefined&&intervalMs!==null){
    if(openTimeMs%intervalMs!==0){
      throw codedError("INVALID_TIMESTAMP",`Kline open_time_ms is not aligned to ${intervalMs}ms UTC grid: ${openTimeMs}`);
    }
    const durationMs=closeTimeMs-openTimeMs+1;
    if(durationMs<=0||durationMs>intervalMs){
      throw codedError("INVALID_TIMESTAMP",`Kline duration out of range: expected 1..${intervalMs}ms, got ${durationMs}ms`);
    }
    if(durationMs<intervalMs){
      if(!allowPartialBar){
        throw codedError("INVALID_TIMESTAMP",`Kline duration mismatch: expected ${intervalMs}ms, got ${durationMs}ms`);
      }
      isPartialBar=true;
    }
  }
  return allowPartialBar?{openTimeMs,closeTimeMs,isPartialBar}:{openTimeMs,closeTimeMs};
}

export function parseUtcDateTime(raw){
  const s=String(raw??"").trim();
  const m=s.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if(!m){
    throw codedError("INVALID_TIMESTAMP",`Invalid UTC datetime format: ${s}`);
  }
  const year=Number(m[1]);
  const month=Number(m[2]);
  const day=Number(m[3]);
  const hour=Number(m[4]);
  const min=Number(m[5]);
  const sec=Number(m[6]);
  const ms=Date.UTC(year,month-1,day,hour,min,sec);
  const d=new Date(ms);
  if(
    Number.isNaN(ms)||
    d.getUTCFullYear()!==year||
    d.getUTCMonth()+1!==month||
    d.getUTCDate()!==day||
    d.getUTCHours()!==hour||
    d.getUTCMinutes()!==min||
    d.getUTCSeconds()!==sec
  ){
    throw codedError("INVALID_TIMESTAMP",`Invalid calendar UTC datetime: ${s}`);
  }
  return ms;
}

function splitCsvLines(csvText){
  return String(csvText??"")
    .replace(/^\uFEFF/,"")
    .split(/\r?\n/)
    .map(l=>l.trim())
    .filter(l=>l.length>0);
}

function parseKlineRow(line,{dataset,symbol,interval,intervalMs,sourceFile,strictTakerVolume=false,maxEndMs=null,rowIndex=0}){
  const cols=line.split(",");
  if(cols.length!==12){
    throw codedError("INVALID_CSV",`Expected 12 kline columns in ${sourceFile||symbol} row ${rowIndex}, got ${cols.length}`);
  }
  const {openTimeMs,closeTimeMs,isPartialBar}=normalizeVisionTimestamp(cols[0],cols[6],intervalMs,{allowPartialBar:true});
  if(Number.isFinite(maxEndMs)&&(openTimeMs>=maxEndMs||closeTimeMs>=maxEndMs)){
    return {skipped:true,row:null,anomalies:[]};
  }
  const open=parseUnsignedDecimal(cols[1],"open");
  const high=parseUnsignedDecimal(cols[2],"high");
  const low=parseUnsignedDecimal(cols[3],"low");
  const close=parseUnsignedDecimal(cols[4],"close");
  const volume=parseUnsignedDecimal(cols[5],"volume");
  const quoteVolume=parseUnsignedDecimal(cols[7],"quote_volume");
  const tradeCount=parseStrictInt(cols[8],"count");
  let takerBuyVolume=parseUnsignedDecimal(cols[9],"taker_buy_volume");
  let takerBuyQuoteVolume=parseUnsignedDecimal(cols[10],"taker_buy_quote_volume");

  if(open<=0||high<=0||low<=0||close<=0){
    throw codedError("INVALID_OHLC",`OHLC prices must be positive (${symbol} ${interval} open_time_ms=${openTimeMs})`);
  }
  if(low>open||open>high||low>close||close>high||low>high){
    throw codedError("INVALID_OHLC",`OHLC invariant violated (low<=open,close<=high) (${symbol} ${interval} open_time_ms=${openTimeMs})`);
  }

  const rowAnomalies=[];
  if(isPartialBar){
    rowAnomalies.push({
      dataset,
      symbol,
      interval,
      event_time_ms:openTimeMs,
      code:"PARTIAL_BAR_HALT",
      detail:`Partial bar closed early (${closeTimeMs-openTimeMs+1}ms < ${intervalMs}ms; trading halt/delisting/migration)`,
      source_file:sourceFile
    });
  }
  if(takerBuyVolume>volume||takerBuyQuoteVolume>quoteVolume){
    if(strictTakerVolume){
      throw codedError("INVALID_VOLUME",`Taker buy volume exceeds total volume (${symbol} ${interval} open_time_ms=${openTimeMs})`);
    }
    rowAnomalies.push({
      dataset,
      symbol,
      interval,
      event_time_ms:openTimeMs,
      code:"TAKER_VOLUME_EXCEEDS_TOTAL",
      detail:`Upstream taker buy exceeds total (base ${takerBuyVolume}>${volume} or quote ${takerBuyQuoteVolume}>${quoteVolume}); nulled corrupted taker field`,
      source_file:sourceFile
    });
    if(takerBuyVolume>volume)takerBuyVolume=null;
    if(takerBuyQuoteVolume>quoteVolume)takerBuyQuoteVolume=null;
  }

  return {
    row:{
      symbol,
      interval,
      open_time_ms:openTimeMs,
      close_time_ms:closeTimeMs,
      open,
      high,
      low,
      close,
      volume,
      quote_volume:quoteVolume,
      trade_count:tradeCount,
      taker_buy_volume:takerBuyVolume,
      taker_buy_quote_volume:takerBuyQuoteVolume,
      source_file:sourceFile
    },
    anomalies:rowAnomalies
  };
}

function klineValuesEqual(a,b){
  return (
    a.close_time_ms===b.close_time_ms&&
    a.open===b.open&&
    a.high===b.high&&
    a.low===b.low&&
    a.close===b.close&&
    a.volume===b.volume&&
    a.quote_volume===b.quote_volume&&
    a.trade_count===b.trade_count&&
    a.taker_buy_volume===b.taker_buy_volume&&
    a.taker_buy_quote_volume===b.taker_buy_quote_volume
  );
}

export function detectKlineSequenceAnomalies(rows,intervalMs,{dataset,symbol,interval,sourceFile=""}){
  const anomalies=[];
  const byOpenTime=new Map();

  for(const row of rows){
    const existing=byOpenTime.get(row.open_time_ms);
    if(existing){
      if(klineValuesEqual(existing,row)){
        anomalies.push({
          dataset,
          symbol,
          interval,
          event_time_ms:row.open_time_ms,
          code:"DUPLICATE_KLINE",
          detail:`Duplicate identical kline at open_time_ms=${row.open_time_ms}`,
          source_file:row.source_file||sourceFile
        });
      }else{
        anomalies.push({
          dataset,
          symbol,
          interval,
          event_time_ms:row.open_time_ms,
          code:"CONFLICTING_KLINE",
          detail:`Conflicting kline values at open_time_ms=${row.open_time_ms}`,
          source_file:row.source_file||sourceFile
        });
      }
      continue;
    }
    byOpenTime.set(row.open_time_ms,row);
  }

  const deduped=[...byOpenTime.values()].sort((a,b)=>a.open_time_ms-b.open_time_ms);
  for(let i=1;i<deduped.length;i++){
    const prev=deduped[i-1];
    const curr=deduped[i];
    const diff=curr.open_time_ms-prev.open_time_ms;
    if(diff>intervalMs){
      const missingBars=Math.round(diff/intervalMs)-1;
      anomalies.push({
        dataset,
        symbol,
        interval,
        event_time_ms:prev.open_time_ms+intervalMs,
        code:"KLINE_GAP",
        detail:`Missing ${missingBars} bar(s) between ${prev.open_time_ms} and ${curr.open_time_ms}`,
        source_file:curr.source_file||sourceFile
      });
    }
  }

  return {rows:deduped,anomalies};
}

export function parseKlinesCsv({kind,symbol,interval,csvText,sourceFile="",strictTakerVolume=false,maxEndMs=null}){
  if(kind!=="spot"&&kind!=="perp"){
    throw codedError("INVALID_DATASET",`Unsupported klines kind: ${kind}`);
  }
  const intervalMs=INTERVAL_MS[interval];
  if(!intervalMs){
    throw codedError("INVALID_INTERVAL",`Unsupported interval: ${interval}`);
  }
  const lines=splitCsvLines(csvText);
  if(lines.length===0){
    return {rows:[],anomalies:[],skippedOutOfWindow:0};
  }

  let dataLines;
  if(kind==="spot"){
    if(!/^\d/.test(lines[0])){
      throw codedError("UNEXPECTED_HEADER",`Spot klines must be headerless, found: ${lines[0]}`);
    }
    dataLines=lines;
  }else{
    if(lines[0]===PERP_HEADER){
      dataLines=lines.slice(1);
    }else if(/^\d/.test(lines[0])){
      dataLines=lines;
    }else{
      throw codedError("UNEXPECTED_HEADER",`Expected perp header "${PERP_HEADER}" or headerless numeric row, found: ${lines[0]}`);
    }
  }

  const dataset=kind==="spot"?"spot_klines":"perp_klines";
  const parsedRows=[];
  const rowAnomalies=[];
  let skippedOutOfWindow=0;
  for(let idx=0;idx<dataLines.length;idx++){
    const res=parseKlineRow(dataLines[idx],{dataset,symbol,interval,intervalMs,sourceFile,strictTakerVolume,maxEndMs,rowIndex:idx+1});
    if(res.skipped){
      skippedOutOfWindow+=1;
      continue;
    }
    parsedRows.push(res.row);
    rowAnomalies.push(...res.anomalies);
  }
  const seq=detectKlineSequenceAnomalies(parsedRows,intervalMs,{
    dataset,
    symbol,
    interval,
    sourceFile
  });
  return {rows:seq.rows,anomalies:[...rowAnomalies,...seq.anomalies],skippedOutOfWindow};
}

export function parseFundingRow(line,{symbol,sourceFile="",maxEndMs=null}){
  const cols=line.split(",");
  if(cols.length!==3){
    throw codedError("INVALID_CSV",`Expected 3 funding columns, got ${cols.length}`);
  }
  const calcRaw=cols[0].trim();
  if(!/^\d{13}$/.test(calcRaw)){
    throw codedError("INVALID_TIMESTAMP",`Funding calc_time must be 13-digit ms, got: ${calcRaw}`);
  }
  const calcTimeMs=Number(calcRaw);
  const settlementSlotMs=Math.round(calcTimeMs/HOUR_MS)*HOUR_MS;
  if(Math.abs(calcTimeMs-settlementSlotMs)>MAX_FUNDING_JITTER_MS){
    throw codedError("INVALID_TIMESTAMP",`Funding calc_time jitter exceeds ${MAX_FUNDING_JITTER_MS}ms: ${calcTimeMs} vs ${settlementSlotMs}`);
  }
  if(Number.isFinite(maxEndMs)&&(settlementSlotMs>=maxEndMs||calcTimeMs>=maxEndMs)){
    return null;
  }
  const fundingIntervalHours=parseStrictInt(cols[1],"funding_interval_hours");
  if(fundingIntervalHours<=0||fundingIntervalHours>24){
    throw codedError("INVALID_NUMBER",`Out-of-range funding_interval_hours: ${fundingIntervalHours}`);
  }
  const lastFundingRate=parseSignedDecimal(cols[2],"last_funding_rate");

  return {
    symbol,
    calc_time_ms:calcTimeMs,
    settlement_slot_ms:settlementSlotMs,
    funding_interval_hours:fundingIntervalHours,
    last_funding_rate:lastFundingRate,
    source_file:sourceFile
  };
}

export function detectFundingSequenceAnomalies(rows,{symbol,sourceFile=""}={}){
  const anomalies=[];
  const bySlot=new Map();

  for(const row of rows){
    const existing=bySlot.get(row.settlement_slot_ms);
    if(existing){
      const same=existing.last_funding_rate===row.last_funding_rate
        &&existing.funding_interval_hours===row.funding_interval_hours;
      anomalies.push({
        dataset:"funding_rates",
        symbol:row.symbol||symbol,
        interval:null,
        event_time_ms:row.settlement_slot_ms,
        code:same?"DUPLICATE_FUNDING":"CONFLICTING_FUNDING",
        detail:`${same?"Duplicate":"Conflicting"} funding settlement at slot=${row.settlement_slot_ms} (calc_time_ms=${row.calc_time_ms})`,
        source_file:row.source_file||sourceFile
      });
      continue;
    }
    bySlot.set(row.settlement_slot_ms,row);
  }

  const deduped=[...bySlot.values()].sort(
    (a,b)=>a.settlement_slot_ms-b.settlement_slot_ms||a.calc_time_ms-b.calc_time_ms
  );
  for(let i=1;i<deduped.length;i++){
    const prev=deduped[i-1];
    const curr=deduped[i];
    // Allow exchange funding-interval transitions (e.g., 8h -> 4h or 4h -> 2h) without false-positive gaps.
    const maxStepMs=Math.max(prev.funding_interval_hours,curr.funding_interval_hours)*HOUR_MS;
    const diff=curr.settlement_slot_ms-prev.settlement_slot_ms;
    if(maxStepMs>0&&diff>maxStepMs){
      const missingSlots=Math.round(diff/maxStepMs)-1;
      anomalies.push({
        dataset:"funding_rates",
        symbol:curr.symbol||symbol,
        interval:null,
        event_time_ms:prev.settlement_slot_ms+maxStepMs,
        code:"FUNDING_GAP",
        detail:`Missing ${missingSlots} funding settlement(s) between ${prev.settlement_slot_ms} and ${curr.settlement_slot_ms} (interval=${curr.funding_interval_hours}h)`,
        source_file:curr.source_file||sourceFile
      });
    }
  }

  return {rows:deduped,anomalies};
}

export function parseFundingCsv({symbol,csvText,sourceFile="",maxEndMs=null}){
  const lines=splitCsvLines(csvText);
  if(lines.length===0)return {rows:[],anomalies:[],skippedOutOfWindow:0};
  if(lines[0]!==FUNDING_HEADER){
    throw codedError("UNEXPECTED_HEADER",`Expected funding header "${FUNDING_HEADER}", found: ${lines[0]}`);
  }
  const parsed=[];
  let skippedOutOfWindow=0;
  for(const line of lines.slice(1)){
    const row=parseFundingRow(line,{symbol,sourceFile,maxEndMs});
    if(!row){
      skippedOutOfWindow+=1;
      continue;
    }
    parsed.push(row);
  }
  const seq=detectFundingSequenceAnomalies(parsed,{symbol,sourceFile});
  return {...seq,skippedOutOfWindow};
}

export function parseMetricsRow(line,{expectedSymbol=null,sourceFile="",maxEndMs=null}){
  const cols=line.split(",");
  if(cols.length!==8){
    throw codedError("INVALID_CSV",`Expected 8 metrics columns, got ${cols.length}`);
  }
  const createTimeMs=parseUtcDateTime(cols[0]);
  if(Number.isFinite(maxEndMs)&&createTimeMs>=maxEndMs){
    return null;
  }
  const symbol=cols[1].trim();
  if(!/^[A-Z0-9]{1,20}USDT$/.test(symbol)){
    throw codedError("INVALID_SYMBOL",`Invalid metrics symbol: ${symbol}`);
  }
  if(expectedSymbol&&symbol!==expectedSymbol){
    throw codedError("INVALID_SYMBOL",`Expected metrics symbol ${expectedSymbol}, got ${symbol}`);
  }
  return {
    symbol,
    create_time_ms:createTimeMs,
    sum_open_interest:parseNullableDecimal(cols[2],"sum_open_interest"),
    sum_open_interest_value:parseNullableDecimal(cols[3],"sum_open_interest_value"),
    count_toptrader_long_short_ratio:parseNullableDecimal(cols[4],"count_toptrader_long_short_ratio"),
    sum_toptrader_long_short_ratio:parseNullableDecimal(cols[5],"sum_toptrader_long_short_ratio"),
    count_long_short_ratio:parseNullableDecimal(cols[6],"count_long_short_ratio"),
    sum_taker_long_short_vol_ratio:parseNullableDecimal(cols[7],"sum_taker_long_short_vol_ratio"),
    source_file:sourceFile
  };
}

export function parseMetricsCsv({symbol,csvText,sourceFile="",maxEndMs=null}){
  const lines=splitCsvLines(csvText);
  if(lines.length===0)return {rows:[],anomalies:[],skippedOutOfWindow:0};
  if(lines[0]!==METRICS_HEADER){
    throw codedError("UNEXPECTED_HEADER",`Expected metrics header "${METRICS_HEADER}", found: ${lines[0]}`);
  }
  const byTime=new Map();
  const anomalies=[];
  let skippedOutOfWindow=0;
  for(const line of lines.slice(1)){
    const row=parseMetricsRow(line,{expectedSymbol:symbol,sourceFile,maxEndMs});
    if(!row){
      skippedOutOfWindow+=1;
      continue;
    }
    if(byTime.has(row.create_time_ms)){
      anomalies.push({
        dataset:"oi_metrics_raw",
        symbol:row.symbol,
        interval:null,
        event_time_ms:row.create_time_ms,
        code:"DUPLICATE_METRICS",
        detail:`Duplicate metrics create_time_ms=${row.create_time_ms}`,
        source_file:sourceFile
      });
      continue;
    }
    byTime.set(row.create_time_ms,row);
  }
  const rows=[...byTime.values()].sort((a,b)=>a.create_time_ms-b.create_time_ms);
  return {rows,anomalies,skippedOutOfWindow};
}
