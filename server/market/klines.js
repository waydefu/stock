// Historical Spot K-line evidence; never a fresh executable quote.
// Binance Spot /api/v3/klines: UTC timestamps in ms, 12 fields, unique open time.
// https://developers.binance.com/docs/binance-spot-api-docs/rest-api/market-data-endpoints
import {SOURCE,validSymbol,validTimestamp,failure} from "./contract.js";
import {createRestClock,checkRestClock} from "./rest-clock.js";

// Only fixed-length UTC intervals with unambiguous epoch-aligned boundaries.
// Weeks/months and multi-day calendar alignment need a separate policy.
const INTERVAL_MS=Object.freeze({
  "1s":1000,"1m":60000,"3m":180000,"5m":300000,"15m":900000,"30m":1800000,
  "1h":3600000,"2h":7200000,"4h":14400000,"6h":21600000,"8h":28800000,
  "12h":43200000,"1d":86400000
});
export const MAX_KLINES=100;
export function klineIntervalMs(interval){return typeof interval==="string"&&Object.hasOwn(INTERVAL_MS,interval)?INTERVAL_MS[interval]:null}
const validEpochMs=v=>validTimestamp(v)&&v<=9999999999999;
const decimal=v=>typeof v==="string"&&v.length<=64&&/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v);
const positive=v=>decimal(v)&&/[1-9]/.test(v);

// Compare canonical decimal strings without IEEE-754 rounding or conversion to Number.
function compareDecimal(a,b){
  const [aw,af=""]=a.split("."),[bw,bf=""]=b.split(".");
  if(aw.length!==bw.length)return aw.length<bw.length?-1:1;
  if(aw!==bw)return aw<bw?-1:1;
  const scale=Math.max(af.length,bf.length),ap=af.padEnd(scale,"0"),bp=bf.padEnd(scale,"0");
  return ap===bp?0:ap<bp?-1:1;
}

/** The contract uses [startTime,endTime); adapter translates endTime to the inclusive API bound. */
export function validateKlineRequest(input){
  if(!input||typeof input!=="object"||Array.isArray(input))return failure("INVALID_KLINE_RANGE");
  const {symbol,interval,startTime,endTime}=input;
  if(!validSymbol(symbol))return failure("UNSUPPORTED_SYMBOL");
  const duration=klineIntervalMs(interval);
  if(duration===null)return failure("UNSUPPORTED_INTERVAL");
  if(!validEpochMs(startTime)||!validEpochMs(endTime)||endTime<=startTime||startTime%duration!==0||endTime%duration!==0)return failure("INVALID_KLINE_RANGE");
  const limit=(endTime-startTime)/duration;
  if(limit>MAX_KLINES)return failure("KLINE_RANGE_TOO_LARGE");
  return {ok:true,query:{symbol,interval,startTime,endTime,limit}};
}

/** A whole range must be closed and contiguous; no partial result, interpolation, or forward fill. */
export function normalizeKlines(input,rows,fetchedAt,toleranceMs=0){
  const checked=validateKlineRequest(input);
  if(!checked.ok)return checked;
  const {symbol,interval,startTime,endTime,limit}=checked.query,duration=INTERVAL_MS[interval];
  if(!validEpochMs(fetchedAt)||!validTimestamp(toleranceMs)||toleranceMs>fetchedAt||!Array.isArray(rows)||rows.length>limit)return failure("INVALID_RESPONSE");
  if(endTime>fetchedAt-toleranceMs)return failure("UNCLOSED_KLINE");
  const evidence=[];
  for(let i=0;i<rows.length;i++){
    const row=rows[i];
    if(!Array.isArray(row)||row.length!==12)return failure("INVALID_KLINE");
    const [openTime,open,high,low,close,volume,closeTime,quoteVolume,tradeCount,takerBuyBaseVolume,takerBuyQuoteVolume,ignored]=row;
    if(!validEpochMs(openTime)||!validEpochMs(closeTime)||!validTimestamp(tradeCount)||
       ![open,high,low,close].every(positive)||![volume,quoteVolume,takerBuyBaseVolume,takerBuyQuoteVolume].every(decimal)||
       typeof ignored!=="string"||ignored.length>64||
       compareDecimal(low,high)>0||compareDecimal(low,open)>0||compareDecimal(low,close)>0||
       compareDecimal(high,open)<0||compareDecimal(high,close)<0||
       compareDecimal(takerBuyBaseVolume,volume)>0||compareDecimal(takerBuyQuoteVolume,quoteVolume)>0||
       closeTime!==openTime+duration-1)return failure("INVALID_KLINE");
    const previous=evidence[i-1];
    if(previous&&openTime===previous.openTime)return failure("DUPLICATE_KLINE");
    if(previous&&openTime<previous.openTime)return failure("OUT_OF_ORDER_KLINE");
    if(openTime!==startTime+i*duration)return failure("KLINE_GAP");
    evidence.push({
      schemaVersion:1,venue:"BINANCE",marketType:"SPOT",source:SOURCE,kind:"HISTORICAL_KLINE",
      symbol,interval,sequence:String(openTime),eventAt:closeTime+1,observedAt:fetchedAt,fetchedAt,
      expiresAt:null,quality:"HISTORICAL_CLOSED",closed:true,openTime,closeTime,open,high,low,close,
      volume,quoteVolume,tradeCount,takerBuyBaseVolume,takerBuyQuoteVolume
    });
  }
  if(evidence.length!==limit)return failure("KLINE_GAP");
  return {ok:true,mode:"PUBLIC_READ_ONLY",kind:"HISTORICAL_KLINES",query:checked.query,fetchedAt,evidence};
}

// The use case receives an explicit public port and clock. A range must already be closed before
// a request starts; receipt after closure alone cannot prove an earlier response was finalized.
export async function readHistoricalKlines({market,now,monotonicNow,symbol,interval,startTime,endTime}={}){
  const checked=validateKlineRequest({symbol,interval,startTime,endTime});
  if(!checked.ok)return checked;
  const guard=createRestClock({now,monotonicNow});
  if(!guard||typeof market?.serverTime!=="function"||typeof market?.historicalKlines!=="function")return failure("INVALID_PORT");
  const sampleClock=()=>{
    const sample=guard.sample();
    return sample&&validEpochMs(sample.lower)&&validEpochMs(sample.upper)?sample:null;
  };
  const call=async method=>{
    const requestedAt=sampleClock();
    if(requestedAt===null)return failure("INVALID_CLOCK");
    let response;
    try{response=await method();}catch{return failure("NETWORK_ERROR")}
    const receivedAt=sampleClock();
    if(receivedAt===null)return failure("INVALID_CLOCK");
    if(!response||typeof response.ok!=="boolean")return failure("INVALID_RESPONSE");
    if(!response.ok){
      if(typeof response.code!=="string"||!(/^[A-Z][A-Z_0-9]{0,63}$/).test(response.code)||
        (response.retryAfterMs!=null&&!validTimestamp(response.retryAfterMs)))return failure("INVALID_RESPONSE");
      return failure(response.code,response.retryAfterMs);
    }
    if(!validEpochMs(response.fetchedAt)||response.fetchedAt<requestedAt.wall||response.fetchedAt>receivedAt.wall)return failure("INVALID_CLOCK");
    return {ok:true,response,requestedAt,receivedAt};
  };
  const clock=await call(()=>market.serverTime());
  if(!clock.ok)return clock;
  const serverTime=clock.response.data?.serverTime;
  const tolerance=checkRestClock(serverTime,clock.requestedAt,clock.receivedAt);
  if(!tolerance.ok)return tolerance;
  const requestedAt=sampleClock();
  if(requestedAt===null)return failure("INVALID_CLOCK");
  // The venue must have reported closure before the historical request. Do not infer
  // additional venue time from a potentially forward-jumping local wall clock.
  if(endTime>serverTime||endTime>requestedAt.lower-tolerance.uncertaintyMs)return failure("UNCLOSED_KLINE");
  const history=await call(()=>market.historicalKlines(Object.freeze(checked.query)));
  if(!history.ok)return history;
  // Ensure a malformed port/clock cannot turn a recent potentially open candle into evidence.
  if(endTime>history.requestedAt.lower-tolerance.uncertaintyMs)return failure("UNCLOSED_KLINE");
  const normalized=normalizeKlines(checked.query,history.response.data,history.response.fetchedAt,tolerance.uncertaintyMs);
  return normalized.ok?{...normalized,clockUncertaintyMs:tolerance.uncertaintyMs,clockEvidence:{
    serverTime,startedAt:clock.requestedAt.lower,finishedAt:clock.receivedAt.upper,
    uncertaintyMs:tolerance.uncertaintyMs
  }}:normalized;
}
