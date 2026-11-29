// Binance Spot public raw aggTrade streams only. No subscription messages, credentials, orders or fallback.
// Schema: https://developers.binance.com/docs/binance-spot-api-docs/web-socket-streams
import {SOURCE,MAX_AGE_MS,validSymbol,validTimestamp,failure,normalizeTrade,compareSequence,checkClock} from "./contract.js";

const ORIGIN="wss://data-stream.binance.vision";
const MAX_MESSAGE_BYTES=16*1024,MAX_FRAMES_PER_ATTEMPT=1000,MAX_WALL_DRIFT_MS=100;
export const STREAM_SOURCE="binance-spot-public-ws";
const validUncertainty=v=>validTimestamp(v)&&v<=2000;

export function normalizeStreamTrade(symbol,payload,fetchedAt,uncertaintyMs=0){
  if(!validSymbol(symbol))return failure("UNSUPPORTED_SYMBOL");
  if(!validTimestamp(fetchedAt)||!validUncertainty(uncertaintyMs)||!validTimestamp(fetchedAt+uncertaintyMs))return failure("INVALID_CLOCK");
  if(!payload||typeof payload!=="object"||Array.isArray(payload)||payload.e!=="aggTrade"||payload.s!==symbol||
    !validTimestamp(payload.E)||!validTimestamp(payload.T)||payload.E<payload.T)return failure("INVALID_STREAM_MESSAGE");
  if(payload.E>fetchedAt+uncertaintyMs)return failure("FUTURE_TRADE");
  const trade=normalizeTrade(symbol,[payload],fetchedAt,uncertaintyMs);
  if(!trade.ok)return trade;
  if(fetchedAt+uncertaintyMs>=trade.evidence.expiresAt)return failure("STALE_TRADE");
  return {ok:true,evidence:Object.freeze({...trade.evidence,source:STREAM_SOURCE,kind:"AGG_TRADE",observedAt:payload.E,
    firstTradeId:String(payload.f),lastTradeId:String(payload.l)})};
}

const canonicalId=v=>typeof v==="string"&&/^(?:0|[1-9]\d{0,15})$/.test(v)&&validTimestamp(Number(v));
function validPrevious(r){
  return r?.source===STREAM_SOURCE&&r.kind==="AGG_TRADE"&&r.schemaVersion===1&&r.venue==="BINANCE"&&r.marketType==="SPOT"&&
    r.quality==="FRESH"&&validTimestamp(r.observedAt)&&validTimestamp(r.fetchedAt)&&validTimestamp(r.expiresAt)&&
    validTimestamp(r.eventAt)&&r.observedAt>=r.eventAt&&r.expiresAt===r.eventAt+MAX_AGE_MS&&
    r.observedAt<=r.fetchedAt+2000&&r.fetchedAt<r.expiresAt&&
    canonicalId(r.firstTradeId)&&canonicalId(r.lastTradeId)&&BigInt(r.firstTradeId)<=BigInt(r.lastTradeId);
}

// Retain accepted evidence across reconnect. A missing aggregate ID is not repaired or reset silently.
export function advanceStreamTrade(previous,symbol,payload,fetchedAt,uncertaintyMs=0){
  const next=normalizeStreamTrade(symbol,payload,fetchedAt,uncertaintyMs);
  if(!next.ok)return next;
  const evidence=next.evidence;
  if(previous===null)return {ok:true,transition:"BASELINE",evidence};
  if(!validPrevious(previous))return failure("INVALID_STREAM_SEQUENCE");
  // Reuse the REST comparator only for its identical aggregate-ID/decimal core, not to relabel WS provenance.
  const relation=compareSequence({...previous,source:SOURCE},{...evidence,source:SOURCE});
  if(relation==="INVALID_SEQUENCE")return failure("INVALID_STREAM_SEQUENCE");
  if(fetchedAt<previous.fetchedAt)return failure("INVALID_CLOCK");
  if(fetchedAt+uncertaintyMs>=previous.expiresAt)return failure("STALE_STREAM");
  if(relation==="DUPLICATE"){
    if(previous.observedAt!==evidence.observedAt||previous.firstTradeId!==evidence.firstTradeId||previous.lastTradeId!==evidence.lastTradeId)return failure("STREAM_CONFLICT");
    return {ok:true,transition:"DUPLICATE",evidence:previous};
  }
  if(relation!=="NEXT")return failure("STREAM_"+relation);
  if(evidence.observedAt<previous.observedAt)return failure("STREAM_OUT_OF_ORDER");
  return {ok:true,transition:relation,evidence};
}

function deadline(operation,signal,timeoutMs){
  return new Promise(resolve=>{
    let settled=false,timer;
    const cancel=()=>finish(failure("CANCELED"));
    function finish(result){
      if(settled)return;settled=true;
      clearTimeout(timer);signal?.removeEventListener("abort",cancel);resolve(result);
    }
    if(signal?.aborted){cancel();return;}
    signal?.addEventListener("abort",cancel,{once:true});
    timer=setTimeout(()=>finish(failure("CLOCK_TIMEOUT")),timeoutMs);
    Promise.resolve().then(()=>signal?.aborted?failure("CANCELED"):operation()).then(finish,()=>finish(failure("CLOCK_UNAVAILABLE")));
  });
}
function waitRetry(delay,signal){
  return new Promise(resolve=>{
    let timer;
    const cancel=()=>finish(false);
    function finish(ready){
      clearTimeout(timer);signal?.removeEventListener("abort",cancel);resolve(ready);
    }
    if(signal?.aborted){cancel();return;}
    signal?.addEventListener("abort",cancel,{once:true});
    timer=setTimeout(()=>finish(true),delay);
  });
}
const boundedInt=(value,min,max)=>Number.isSafeInteger(value)&&value>=min&&value<=max;

// A manually initiated, bounded sample; not a background service or execution authority.
// transport(url) must implement the standard WebSocket EventTarget interface. The runtime responds to ping frames.
export function createBinanceStream({transport,now,monotonicNow=()=>performance.now(),market,timeoutMs=8000,maxAttempts=3,baseDelayMs=1000,maxDelayMs=8000}){
  if(typeof transport!=="function"||typeof now!=="function"||typeof monotonicNow!=="function"||typeof market?.serverTime!=="function"||
    !boundedInt(timeoutMs,1,10000)||!boundedInt(maxAttempts,1,5)||
    !boundedInt(baseDelayMs,1,10000)||!boundedInt(maxDelayMs,baseDelayMs,30000))throw new TypeError("Invalid public stream transport");
  let busy=false,clockInvalid=false,lastObserved=0,lastMonotonic=0,anchor=null,clockBounds=null;
  function sampleClock(){
    if(clockInvalid)return null;
    let value,steady;
    try{value=now();steady=monotonicNow();}catch{clockInvalid=true;return null;}
    if(!validTimestamp(value)||value<lastObserved||!Number.isFinite(steady)||steady<lastMonotonic||steady>Number.MAX_SAFE_INTEGER){
      clockInvalid=true;return null;
    }
    if(anchor===null)anchor={wall:value,steady};
    const expected=anchor.wall+(steady-anchor.steady);
    // A forward wall-clock jump is unsafe just like a rollback. For small sampling drift,
    // tighten future and expiry bounds rather than granting extra tolerance.
    const lower=Math.floor(Math.min(value,expected)),upper=Math.ceil(Math.max(value,expected));
    if(!validTimestamp(lower)||!validTimestamp(upper)||Math.abs(value-expected)>MAX_WALL_DRIFT_MS){
      clockInvalid=true;return null;
    }
    clockBounds={lower,upper};
    lastObserved=value;lastMonotonic=steady;return value;
  }
  async function verifyClock(signal){
    const startedAt=sampleClock();
    if(startedAt===null)return failure("INVALID_CLOCK");
    const conservativeStartedAt=clockBounds.lower;
    const clock=await deadline(()=>market.serverTime(),signal,timeoutMs);
    if(signal?.aborted)return failure("CANCELED");
    const finishedAt=sampleClock();
    if(finishedAt===null)return failure("INVALID_CLOCK");
    if(!clock||typeof clock.ok!=="boolean")return failure("INVALID_RESPONSE");
    if(!clock.ok)return typeof clock.code==="string"&&/^[A-Z_0-9]+$/.test(clock.code)&&
      (clock.retryAfterMs==null||validTimestamp(clock.retryAfterMs))?failure(clock.code,clock.retryAfterMs??null):failure("INVALID_RESPONSE");
    if(!validTimestamp(clock.fetchedAt)||clock.fetchedAt<startedAt||clock.fetchedAt>finishedAt)return failure("INVALID_CLOCK");
    // Bound the complete RTT by both wall and monotonic endpoints, not merely wall time.
    return checkClock(clock.data?.serverTime,conservativeStartedAt,clockBounds.upper);
  }

  function readAttempt(url,symbol,evidence,maxTrades,uncertaintyMs,signal){
    return new Promise(resolve=>{
      let socket,timer,settled=false,opened=false,errored=false,frames=0;
      const listeners=[["open",onOpen],["message",onMessage],["error",onError],["close",onClose]];
      const cancel=()=>finish(failure("CANCELED"));
      function cleanupSocket(){
        if(!socket)return;
        for(const [event,listener] of listeners){try{socket.removeEventListener(event,listener)}catch{/* cleanup */}}
        try{socket.close()}catch{/* best effort; no further data accepted */}
        socket=null;
      }
      function finish(result,retryable=false){
        if(settled)return;settled=true;
        clearTimeout(timer);signal?.removeEventListener("abort",cancel);
        cleanupSocket();
        resolve({result,retryable});
      }
      function onOpen(){
        if(settled)return;
        if(opened){finish(failure("WS_PROTOCOL_ERROR"));return;}
        if(socket.url!==url){finish(failure("WS_ENDPOINT_MISMATCH"));return;}
        if(sampleClock()===null){finish(failure("INVALID_CLOCK"));return;}
        opened=true;
      }
      function onMessage(event){
        if(settled)return;
        if(!opened||errored){finish(failure("WS_PROTOCOL_ERROR"));return;}
        if(++frames>MAX_FRAMES_PER_ATTEMPT){finish(failure("STREAM_FRAME_LIMIT"));return;}
        const fetchedAt=sampleClock();
        if(fetchedAt===null){finish(failure("INVALID_CLOCK"));return;}
        if(typeof event.data!=="string"){finish(failure("INVALID_STREAM_MESSAGE"));return;}
        if(event.data.length>MAX_MESSAGE_BYTES||new TextEncoder().encode(event.data).byteLength>MAX_MESSAGE_BYTES){
          finish(failure("STREAM_MESSAGE_TOO_LARGE"));return;
        }
        let payload;
        try{payload=JSON.parse(event.data)}catch{finish(failure("INVALID_STREAM_MESSAGE"));return;}
        const futureLimit=clockBounds.lower+uncertaintyMs,expiryTime=clockBounds.upper+uncertaintyMs;
        if(!validTimestamp(futureLimit)||!validTimestamp(expiryTime)){finish(failure("INVALID_CLOCK"));return;}
        if(payload?.e==="serverShutdown"){
          if(!validTimestamp(payload.E)||payload.E>futureLimit||expiryTime-payload.E>=MAX_AGE_MS){
            finish(failure("INVALID_STREAM_MESSAGE"));return;
          }
          finish(failure("WS_SERVER_SHUTDOWN"),true);return;
        }
        if(payload?.e==="aggTrade"){
          if((validTimestamp(payload.E)&&payload.E>futureLimit)||(validTimestamp(payload.T)&&payload.T>futureLimit)){
            finish(failure("FUTURE_TRADE"));return;
          }
          if(validTimestamp(payload.T)&&expiryTime-payload.T>=MAX_AGE_MS){finish(failure("STALE_TRADE"));return;}
          if(evidence.length&&expiryTime>=evidence.at(-1).expiresAt){finish(failure("STALE_STREAM"));return;}
        }
        const next=advanceStreamTrade(evidence.at(-1)??null,symbol,payload,fetchedAt,uncertaintyMs);
        if(!next.ok){finish(next);return;}
        if(next.transition!=="DUPLICATE")evidence.push(next.evidence);
        if(evidence.length===maxTrades)finish({ok:true});
      }
      function onError(){
        // A failed upgrade can hide HTTP 418/429, permissions or TLS errors; do not retry it.
        // After opening, suppress data while waiting for a close code or deadline; a subsequent
        // policy close must not be mistaken for a retryable network fault.
        if(!opened){finish(failure("WS_CONNECT_ERROR"));return;}
        errored=true;
      }
      function onClose(event){
        // Policy/protocol/overload closes are terminal, not a reason to evade server limits.
        const retryable=opened&&[1000,1001,1006,1012].includes(event.code);
        finish(failure(retryable?"WS_DISCONNECTED":"WS_CLOSED"),retryable);
      }
      if(signal?.aborted){cancel();return;}
      signal?.addEventListener("abort",cancel,{once:true});
      timer=setTimeout(()=>finish(failure(opened?"WS_TIMEOUT":"WS_CONNECT_TIMEOUT"),opened),timeoutMs);
      try{
        socket=transport(url);
        if(settled){cleanupSocket();return;}
        if(!socket||typeof socket.addEventListener!=="function"||typeof socket.removeEventListener!=="function"||typeof socket.close!=="function"){
          finish(failure("WS_CONNECT_ERROR"));return;
        }
        if(signal?.aborted){cancel();return;}
        for(const [event,listener] of listeners)socket.addEventListener(event,listener);
      }catch{finish(failure("WS_CONNECT_ERROR"));}
    });
  }

  async function read(symbol,options={}){
    if(!validSymbol(symbol))return failure("UNSUPPORTED_SYMBOL");
    if(!options||typeof options!=="object"||Array.isArray(options))return failure("INVALID_STREAM_REQUEST");
    const {signal,maxTrades=2}=options;
    if(!boundedInt(maxTrades,2,100)||signal!=null&&!(signal instanceof AbortSignal))return failure("INVALID_STREAM_REQUEST");
    if(signal?.aborted)return failure("CANCELED");
    if(busy)return failure("BUSY");
    busy=true;anchor=null;clockBounds=null;
    const evidence=[];
    let clockUncertaintyMs=0;
    const url=ORIGIN+"/ws/"+symbol.toLowerCase()+"@aggTrade";
    try{
      for(let attempt=1;attempt<=maxAttempts;attempt++){
        const clock=await verifyClock(signal);
        if(!clock.ok)return clock;
        clockUncertaintyMs=Math.max(clockUncertaintyMs,clock.uncertaintyMs);
        const {result,retryable}=await readAttempt(url,symbol,evidence,maxTrades,clockUncertaintyMs,signal);
        if(signal?.aborted)return failure("CANCELED");
        if(result.ok){
          const evaluatedAt=sampleClock();
          if(evaluatedAt===null||!validTimestamp(clockBounds.upper+clockUncertaintyMs))return failure("INVALID_CLOCK");
          if(evidence.some(e=>clockBounds.upper+clockUncertaintyMs>=e.expiresAt))return failure("STALE_STREAM");
          return {ok:true,mode:"PUBLIC_READ_ONLY",symbol,source:STREAM_SOURCE,evaluatedAt,clockUncertaintyMs,
            connectionAttempts:attempt,evidence:Object.freeze([...evidence])};
        }
        if(!retryable)return result;
        if(attempt===maxAttempts)return failure("WS_RETRY_EXHAUSTED");
        if(!await waitRetry(Math.min(baseDelayMs*2**(attempt-1),maxDelayMs),signal))return failure("CANCELED");
      }
      return failure("WS_RETRY_EXHAUSTED");
    }finally{busy=false}
  }
  return Object.freeze({read});
}
