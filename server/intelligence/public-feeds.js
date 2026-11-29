import {FEEDS,validSource,validTimestamp,failure} from "./contract.js";
import {MAX_XML_BYTES} from "./xml.js";

const MIN_POLL_MS=5*60*1000,MAX_REQUESTS=12;
function cancelBody(body){
  try{Promise.resolve(body?.cancel()).catch(()=>{});}catch{/* cleanup cannot replace the original result */}
}
async function boundedText(response,signal){
  const type=response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if(!["text/xml","application/xml","application/rss+xml","application/atom+xml"].includes(type)){cancelBody(response.body);return failure("INVALID_CONTENT_TYPE")}
  const length=response.headers.get("content-length");
  if(length&&/^\d+$/.test(length)&&Number(length)>MAX_XML_BYTES){cancelBody(response.body);return failure("RESPONSE_TOO_LARGE")}
  if(!response.body)return failure("INVALID_RESPONSE");
  const reader=response.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});
  let text="",lengthRead=0;
  const abort=()=>cancelBody(reader);
  signal.addEventListener("abort",abort,{once:true});
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(signal.aborted)return failure("TIMEOUT");
      if(done)break;
      lengthRead+=value.byteLength;
      if(lengthRead>MAX_XML_BYTES){cancelBody(reader);return failure("RESPONSE_TOO_LARGE")}
      text+=decoder.decode(value,{stream:true});
    }
    text+=decoder.decode();
    return {ok:true,body:text};
  }catch(e){return failure(e?.name==="TimeoutError"||e?.name==="AbortError"?"TIMEOUT":"INVALID_RESPONSE")}
  finally{signal.removeEventListener("abort",abort);reader.releaseLock()}
}
function retryDelay(value,now){
  // Honor both HTTP Retry-After forms. Invalid values get a conservative cooldown;
  // values beyond the supported clock permanently fail closed rather than being shortened.
  if(typeof value!=="string")return 15*60*1000;
  if(/^\d+$/.test(value)){
    const delay=Number(value)*1000;
    return validTimestamp(delay)?Math.max(MIN_POLL_MS,delay):null;
  }
  const retryAt=Date.parse(value);
  if(validTimestamp(retryAt)&&new Date(retryAt).toUTCString()===value)return Math.max(MIN_POLL_MS,retryAt-now);
  return 15*60*1000;
}
export function createPublicIntelligence({transport,now,timeoutMs=8000,maxRequests=MAX_REQUESTS}){
  if(typeof transport!=="function"||typeof now!=="function"||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000||!Number.isSafeInteger(maxRequests)||maxRequests<1||maxRequests>MAX_REQUESTS)throw new TypeError("Invalid intelligence transport");
  let busy=false,used=0,blockedUntil=0,lastObserved=0,clockInvalid=false,banned=false,deadlineFailed=false;
  const lastRequested=new Map();
  function sampleClock(){
    let value;
    try{value=now();}catch{clockInvalid=true;return null;}
    if(!validTimestamp(value)||value<lastObserved){clockInvalid=true;return null;}
    lastObserved=value;
    return value;
  }
  async function read(source){
    if(!validSource(source))return failure("UNSUPPORTED_SOURCE");
    if(clockInvalid)return failure("INVALID_CLOCK");
    if(deadlineFailed)return failure("ADAPTER_UNAVAILABLE");
    if(banned)return failure("IP_BANNED");
    const startedAt=sampleClock();
    if(startedAt===null)return failure("INVALID_CLOCK");
    if(startedAt<blockedUntil)return failure("RATE_LIMITED",blockedUntil-startedAt);
    if(busy)return failure("BUSY");
    if(used>=maxRequests)return failure("REQUEST_BUDGET_EXHAUSTED");
    const previous=lastRequested.get(source);
    if(previous!==undefined&&startedAt-previous<MIN_POLL_MS)return failure("POLL_INTERVAL",MIN_POLL_MS-(startedAt-previous));
    busy=true;used++;lastRequested.set(source,startedAt);
    const controller=new AbortController(),signal=controller.signal;
    let activeResponse=null;
    let timer;
    const deadline=new Promise(resolve=>{
      timer=setTimeout(()=>{
        // Non-cooperating transports may remain active. Do not authorize another read
        // on this instance after a deadline; cancel both the body and late responses.
        deadlineFailed=true;
        controller.abort();
        cancelBody(activeResponse?.body);
        resolve(failure("TIMEOUT"));
      },timeoutMs);
    });
    const perform=async()=>{
      try{
        const url=new URL(FEEDS[source].url);
        const response=await transport(url,{method:"GET",redirect:"error",credentials:"omit",headers:{accept:"application/atom+xml, application/rss+xml, application/xml, text/xml"},signal});
        if(signal.aborted){cancelBody(response.body);return failure("TIMEOUT")}
        activeResponse=response;
        if(response.url&&response.url!==url.href||response.redirected){cancelBody(response.body);return failure("UNEXPECTED_REDIRECT")}
        if(response.status===429||response.status===418){
          const at=sampleClock(),wait=at===null?null:retryDelay(response.headers.get("retry-after"),at);
          if(at===null||wait===null||!validTimestamp(at+wait))clockInvalid=true;
          else blockedUntil=at+wait;
          if(response.status===418)banned=true;
          cancelBody(response.body);
          return failure(banned?"IP_BANNED":"RATE_LIMITED",wait);
        }
        if(!response.ok){cancelBody(response.body);return failure("HTTP_"+response.status)}
        const result=await boundedText(response,signal);
        if(signal.aborted)return failure("TIMEOUT");
        if(!result.ok)return result;
        const fetchedAt=sampleClock();
        return fetchedAt===null?failure("INVALID_CLOCK"):{...result,source,fetchedAt};
      }catch(e){return failure(signal.aborted||e?.name==="TimeoutError"||e?.name==="AbortError"?"TIMEOUT":"NETWORK_ERROR")}
    };
    try{return await Promise.race([perform(),deadline]);}
    finally{clearTimeout(timer);busy=false;}
  }
  return Object.freeze({read});
}
