import {validSymbol,failure,validTimestamp} from "./contract.js";
import {validateKlineRequest} from "./klines.js";
import {createRestClock} from "./rest-clock.js";
const ORIGIN="https://data-api.binance.vision";
const MAX_BYTES=128*1024;
// Cleanup must not mask the original failure or extend the request deadline.
function cancelBody(body){
  try{Promise.resolve(body?.cancel()).catch(()=>{});}catch{/* best-effort cleanup */}
}
function cancelResponse(response){
  try{cancelBody(response?.body);}catch{/* malformed response cleanup */}
}
async function boundedJson(response,signal,expired){
  if(!response.body)return failure("INVALID_RESPONSE");
  const reader=response.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});
  let text="",size=0;
  const abort=()=>cancelBody(reader);
  const timeout=()=>{if(!signal.aborted)cancelBody(reader);return failure("TIMEOUT")};
  signal.addEventListener("abort",abort,{once:true});
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(expired())return timeout();
      if(done)break;
      // No infinite sequence of empty chunks may evade the byte/time bound.
      if(!value||!Number.isSafeInteger(value.byteLength)||value.byteLength<=0){cancelBody(reader);return failure("INVALID_RESPONSE")}
      size+=value.byteLength;
      if(size>MAX_BYTES){cancelBody(reader);return failure("RESPONSE_TOO_LARGE")}
      text+=decoder.decode(value,{stream:true});
    }
    text+=decoder.decode();const data=JSON.parse(text);
    return expired()?timeout():{ok:true,data};
  }catch(e){
    if(expired()||e?.name==="TimeoutError"||e?.name==="AbortError")return timeout();
    cancelBody(reader);return failure("INVALID_RESPONSE");
  }finally{
    signal.removeEventListener("abort",abort);
    try{reader.releaseLock();}catch{/* cleanup cannot mask the result */}
  }
}
export function createBinanceRest({transport,now,monotonicNow,timeoutMs=8000}){
  const clock=createRestClock({now,monotonicNow});
  if(typeof transport!=="function"||!clock||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000)throw new TypeError("Invalid public transport");
  let busy=false,blockedUntil=0,blockedSteadyAt=0,blockedDelay=0,banned=false,clockInvalid=false,deadlineFailed=false;
  function sampleClock(){
    const value=clock.sample();
    if(value===null)clockInvalid=true;
    return value;
  }
  async function request(path,params={}){
    if(banned)return failure("IP_BANNED");
    if(clockInvalid)return failure("INVALID_CLOCK");
    if(deadlineFailed)return failure("ADAPTER_UNAVAILABLE");
    const current=sampleClock();
    if(current===null)return failure("INVALID_CLOCK");
    // A wall-clock jump, even one inside allowed sampling drift, cannot shorten Retry-After.
    const remaining=Math.max(blockedUntil-current.wall,Math.ceil(blockedDelay-(current.steady-blockedSteadyAt)));
    if(remaining>0)return failure("RATE_LIMITED",remaining);
    if(busy)return failure("BUSY");
    busy=true;
    const controller=new AbortController(),signal=controller.signal;
    let timer,activeResponse=null;
    // The host timer and its real monotonic elapsed duration are independent of
    // injected evidence clocks. A stream of immediately fulfilled microtasks
    // must not bypass the deadline by starving the host timer callback.
    const started=performance.now();
    const expired=()=>signal.aborted||performance.now()-started>=timeoutMs;
    function timeout(){
      // We cannot prove that an injected non-cooperating transport has stopped.
      // Return a bounded failure and permanently refuse new requests on this instance.
      if(!deadlineFailed){
        deadlineFailed=true;
        controller.abort();
        cancelResponse(activeResponse);
      }
      return failure("TIMEOUT");
    }
    const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve(timeout()),timeoutMs)});
    const perform=async()=>{
      try{
        const url=new URL(path,ORIGIN);url.search=new URLSearchParams(params).toString();
        const response=await transport(url,{method:"GET",redirect:"error",credentials:"omit",cache:"no-store",headers:{accept:"application/json"},signal});
        if(signal.aborted){cancelResponse(response);return failure("TIMEOUT")}
        activeResponse=response;
        if(response.status===418||response.status===429){
          if(response.status===418)banned=true;
          let header;
          try{header=response.headers.get("retry-after");}catch{/* malformed metadata uses existing conservative default */}
          const wait=typeof header==="string"&&/^\d{1,8}$/.test(header)?Number(header)*1000:60000;
          const retryAfterMs=Math.max(1000,wait),receivedAt=sampleClock();
          if(receivedAt===null||!validTimestamp(receivedAt.wall+retryAfterMs))clockInvalid=true;
          else{
            blockedUntil=receivedAt.wall+retryAfterMs;
            blockedSteadyAt=receivedAt.steady;
            blockedDelay=retryAfterMs;
          }
          cancelResponse(response);
          return failure(banned?"IP_BANNED":"RATE_LIMITED",retryAfterMs);
        }
        if(expired())return timeout();
        if(response.redirected||response.url&&response.url!==url.href){cancelResponse(response);return failure("UNEXPECTED_REDIRECT")}
        if(!response.ok){cancelResponse(response);return failure("HTTP_"+response.status)}
        const result=await boundedJson(response,signal,expired);
        if(expired())return timeout();
        if(!result.ok)return result.code==="TIMEOUT"?timeout():result;
        const fetchedAt=sampleClock();
        if(expired())return timeout();
        return fetchedAt===null?failure("INVALID_CLOCK"):{...result,fetchedAt:fetchedAt.wall};
      }catch(e){
        return expired()||e?.name==="TimeoutError"||e?.name==="AbortError"?timeout():failure("NETWORK_ERROR")
      }
    };
    try{return await Promise.race([perform(),deadline]);}
    finally{clearTimeout(timer);busy=false}
  }
  // Only these fixed public GET endpoints are exposed; no arbitrary URL, API key or order path.
  return Object.freeze({
    serverTime:()=>request("/api/v3/time"),
    latestTrade:symbol=>validSymbol(symbol)?request("/api/v3/aggTrades",{symbol,limit:"1"}):Promise.resolve(failure("UNSUPPORTED_SYMBOL")),
    exchangeInfo:symbol=>validSymbol(symbol)?request("/api/v3/exchangeInfo",{symbol}):Promise.resolve(failure("UNSUPPORTED_SYMBOL")),
    historicalKlines:query=>{
      const checked=validateKlineRequest(query);
      if(!checked.ok)return Promise.resolve(checked);
      const {symbol,interval,startTime,endTime,limit}=checked.query;
      return request("/api/v3/klines",{symbol,interval,startTime:String(startTime),endTime:String(endTime-1),limit:String(limit)});
    }
  });
}
