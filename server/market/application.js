import {SYMBOLS,validSymbol,normalizeTrade,failure,validTimestamp} from "./contract.js";
import {createRestClock,checkRestClock} from "./rest-clock.js";

const portFailure=r=>typeof r.code==="string"&&/^[A-Z][A-Z_0-9]{0,63}$/.test(r.code)&&
  (r.retryAfterMs==null||validTimestamp(r.retryAfterMs))?failure(r.code,r.retryAfterMs):failure("INVALID_RESPONSE");

// A snapshot owns its watchlist and publishes only observations within its clock bounds.
export async function readMarketSnapshot({market,now,monotonicNow,symbols=SYMBOLS}={}){
  if(!Array.isArray(symbols)||symbols.length<1||symbols.length>SYMBOLS.length)return failure("INVALID_WATCHLIST");
  const watchlist=[...symbols];
  if(new Set(watchlist).size!==watchlist.length||!watchlist.every(validSymbol))return failure("INVALID_WATCHLIST");
  const guard=createRestClock({now,monotonicNow});
  if(!guard||typeof market?.serverTime!=="function"||typeof market?.latestTrade!=="function")return failure("INVALID_PORT");
  const startedAt=guard.sample();
  if(startedAt===null)return failure("INVALID_CLOCK");
  let clock;
  try{clock=await market.serverTime()}catch{return failure("NETWORK_ERROR")}
  const clockReceivedAt=guard.sample();
  if(clockReceivedAt===null)return failure("INVALID_CLOCK");
  if(!clock||typeof clock.ok!=="boolean")return failure("INVALID_RESPONSE");
  if(!clock.ok)return portFailure(clock);
  if(!validTimestamp(clock.fetchedAt)||clock.fetchedAt<startedAt.wall||clock.fetchedAt>clockReceivedAt.wall)return failure("INVALID_CLOCK");
  const checked=checkRestClock(clock.data?.serverTime,startedAt,clockReceivedAt);
  if(!checked.ok)return checked;

  const results=[];
  for(const symbol of watchlist){
    const requestedAt=guard.sample();
    if(requestedAt===null)return failure("INVALID_CLOCK");
    let r;
    try{r=await market.latestTrade(symbol)}catch{return failure("NETWORK_ERROR")}
    const receivedAt=guard.sample();
    if(receivedAt===null)return failure("INVALID_CLOCK");
    if(!r||typeof r.ok!=="boolean")return failure("INVALID_RESPONSE");
    if(r.ok&&(!validTimestamp(r.fetchedAt)||r.fetchedAt<requestedAt.wall||r.fetchedAt>receivedAt.wall))return failure("INVALID_CLOCK");
    let result=r.ok?normalizeTrade(symbol,r.data,r.fetchedAt,checked.uncertaintyMs):portFailure(r);
    if(result.ok){
      const futureLimit=Math.min(r.fetchedAt,receivedAt.lower)+checked.uncertaintyMs;
      const expiryTime=receivedAt.upper+checked.uncertaintyMs;
      if(!validTimestamp(futureLimit)||!validTimestamp(expiryTime))return failure("INVALID_CLOCK");
      // Neither admissible clock drift nor measured uncertainty extends validity.
      if(result.evidence.eventAt>futureLimit)result=failure("FUTURE_TRADE");
      else if(expiryTime>=result.evidence.expiresAt)result=failure("STALE_TRADE");
    }
    results.push({symbol,...result});
    if(!r.ok&&["RATE_LIMITED","IP_BANNED","TIMEOUT","ADAPTER_UNAVAILABLE"].includes(result.code)){
      for(const remaining of watchlist.slice(results.length))results.push({symbol:remaining,...result});
      break;
    }
  }
  const evaluated=guard.sample();
  if(evaluated===null||!validTimestamp(evaluated.upper+checked.uncertaintyMs))return failure("INVALID_CLOCK");
  const conservativeNow=evaluated.upper+checked.uncertaintyMs;
  const finalResults=results.map(r=>r.ok&&conservativeNow>=r.evidence.expiresAt?{symbol:r.symbol,...failure("STALE_AT_SNAPSHOT")}:r);
  return {ok:finalResults.every(r=>r.ok),mode:"PUBLIC_READ_ONLY",evaluatedAt:evaluated.wall,clockUncertaintyMs:checked.uncertaintyMs,results:finalResults};
}
