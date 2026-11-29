// Bounded, all-or-nothing public historical evidence. No execution, interpolation, or persistence.
import {SOURCE,checkClock,failure,validSymbol,validTimestamp} from "./contract.js";
import {MAX_KLINES,klineIntervalMs,validateKlineRequest,readHistoricalKlines} from "./klines.js";
import {createRestClock,checkRestClock} from "./rest-clock.js";

export const MAX_HISTORY_PAGES=10;
export const MAX_HISTORY_BARS=MAX_KLINES*MAX_HISTORY_PAGES;

/** Plan every inclusive-adapter page before any I/O; caller cannot raise the fixed ceiling. */
export function planHistoricalRange(input){
  if(!input||typeof input!=="object"||Array.isArray(input))return failure("INVALID_KLINE_RANGE");
  const {symbol,interval,startTime,endTime}=input;
  if(!validSymbol(symbol))return failure("UNSUPPORTED_SYMBOL");
  const duration=klineIntervalMs(interval);
  if(duration===null)return failure("UNSUPPORTED_INTERVAL");
  if(!validTimestamp(startTime)||!validTimestamp(endTime)||endTime<=startTime||startTime%duration!==0||endTime%duration!==0)return failure("INVALID_KLINE_RANGE");
  const limit=(endTime-startTime)/duration;
  if(limit>MAX_HISTORY_BARS)return failure("KLINE_RANGE_TOO_LARGE");
  const pages=[];
  for(let cursor=startTime;cursor<endTime;){
    const next=cursor+Math.min(endTime-cursor,MAX_KLINES*duration);
    const checked=validateKlineRequest({symbol,interval,startTime:cursor,endTime:next});
    if(!checked.ok)return checked;
    pages.push(checked.query);
    cursor=next;
  }
  if(pages.length<1||pages.length>MAX_HISTORY_PAGES)return failure("INVALID_KLINE_RANGE");
  return {ok:true,query:{symbol,interval,startTime,endTime,limit},pages};
}

function portFailure(response){
  if(typeof response?.code!=="string"||!/^[A-Z][A-Z_0-9]{0,63}$/.test(response.code)||
    (response.retryAfterMs!=null&&!validTimestamp(response.retryAfterMs)))return failure("INVALID_RESPONSE");
  return failure(response.code,response.retryAfterMs);
}
function sameQuery(a,b){
  return a&&a.symbol===b.symbol&&a.interval===b.interval&&a.startTime===b.startTime&&a.endTime===b.endTime&&a.limit===b.limit;
}
function validPageClock(clock,endTime,uncertaintyMs){
  if(!clock||clock.serverTime<endTime||clock.uncertaintyMs!==uncertaintyMs)return false;
  const checked=checkClock(clock.serverTime,clock.startedAt,clock.finishedAt);
  return checked.ok&&checked.uncertaintyMs===uncertaintyMs;
}

/** At most one preflight plus two requests per page. Every page independently proves closure. */
export async function readHistoricalRange({market,now,monotonicNow,symbol,interval,startTime,endTime}={}){
  const plan=planHistoricalRange({symbol,interval,startTime,endTime});
  if(!plan.ok)return plan;
  if(typeof market?.serverTime!=="function"||typeof market?.historicalKlines!=="function")return failure("INVALID_PORT");
  const clock=createRestClock({now,monotonicNow});
  if(!clock)return failure("INVALID_PORT");
  const before=clock.sample();
  if(!before)return failure("INVALID_CLOCK");
  // Prove the complete requested range is closed before admitting the first page.
  let sample;
  try{sample=await market.serverTime();}catch{return failure("NETWORK_ERROR")}
  const after=clock.sample();
  if(!after)return failure("INVALID_CLOCK");
  if(!sample||typeof sample.ok!=="boolean")return failure("INVALID_RESPONSE");
  if(!sample.ok)return portFailure(sample);
  if(!validTimestamp(sample.fetchedAt)||sample.fetchedAt<before.wall||sample.fetchedAt>after.wall)return failure("INVALID_CLOCK");
  const checked=checkRestClock(sample.data?.serverTime,before,after);
  if(!checked.ok)return checked;
  if(endTime>sample.data.serverTime||endTime>after.lower-checked.uncertaintyMs)return failure("UNCLOSED_KLINE");
  const preflight={serverTime:sample.data.serverTime,startedAt:before.lower,finishedAt:after.upper,uncertaintyMs:checked.uncertaintyMs,fetchedAt:sample.fetchedAt};

  const duration=klineIntervalMs(interval),evidence=[],pages=[];
  let lastVenueTime=preflight.serverTime;
  for(const [index,query] of plan.pages.entries()){
    const started=clock.sample();
    if(!started)return failure("INVALID_CLOCK");
    let page;
    try{page=await readHistoricalKlines({market,now,monotonicNow,...query});}catch{return failure("NETWORK_ERROR")}
    const finished=clock.sample();
    if(!finished)return failure("INVALID_CLOCK");
    if(!page||typeof page.ok!=="boolean")return failure("INVALID_RESPONSE");
    if(!page.ok)return portFailure(page);
    if(!validTimestamp(page.fetchedAt)||page.fetchedAt<started.wall||page.fetchedAt>finished.wall||
      !validPageClock(page.clockEvidence,query.endTime,page.clockUncertaintyMs)||page.clockEvidence.serverTime<lastVenueTime)return failure("INVALID_CLOCK");
    lastVenueTime=page.clockEvidence.serverTime;
    if(page.kind!=="HISTORICAL_KLINES"||page.mode!=="PUBLIC_READ_ONLY"||!sameQuery(page.query,query)||
      !Array.isArray(page.evidence)||page.evidence.length!==query.limit)return failure("INVALID_RESPONSE");
    // Recheck the joined sequence at every page boundary; never sort or silently deduplicate.
    for(const row of page.evidence){
      const expected=startTime+evidence.length*duration;
      if(!row||row.openTime!==expected||row.closeTime!==expected+duration-1)return failure("KLINE_GAP");
      if(row.schemaVersion!==1||row.venue!=="BINANCE"||row.marketType!=="SPOT"||row.source!==SOURCE||row.kind!=="HISTORICAL_KLINE"||
        row.symbol!==symbol||row.interval!==interval||row.sequence!==String(expected)||row.eventAt!==expected+duration||
        row.closed!==true||row.quality!=="HISTORICAL_CLOSED"||row.expiresAt!==null||row.fetchedAt!==page.fetchedAt||row.observedAt!==page.fetchedAt)return failure("INVALID_RESPONSE");
      evidence.push(row);
    }
    pages.push({index,...query,fetchedAt:page.fetchedAt,clockUncertaintyMs:page.clockUncertaintyMs,clockEvidence:page.clockEvidence});
  }
  if(evidence.length!==plan.query.limit||evidence.at(-1)?.closeTime!==endTime-1)return failure("KLINE_GAP");
  const coverage={expectedBars:plan.query.limit,receivedBars:evidence.length,pageCount:pages.length,complete:true,startTime,endTime,firstOpenTime:evidence[0].openTime,lastCloseTime:evidence.at(-1).closeTime};
  return {ok:true,schemaVersion:1,mode:"PUBLIC_READ_ONLY",kind:"HISTORICAL_RANGE",query:plan.query,preflight,pages,fetchedAt:pages.at(-1).fetchedAt,coverage,evidence};
}
