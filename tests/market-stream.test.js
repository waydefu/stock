import test from "node:test";
import assert from "node:assert/strict";
import {normalizeStreamTrade,advanceStreamTrade,createBinanceStream,STREAM_SOURCE} from "../server/market/binance-stream.js";

const at=1700000000000;
const row=(a=123,patch={})=>({e:"aggTrade",s:"BTCUSDT",E:at,T:at,a,p:"63200.00000000",q:"0.00100000",f:a*2,l:a*2+1,m:false,M:true,...patch});
const message=data=>new MessageEvent("message",{data:typeof data==="string"?data:JSON.stringify(data)});
const close=(code=1006)=>Object.assign(new Event("close"),{code});
function harness(actions,{time=()=>at,steady=()=>time()-at,clock,config={}}={}){
  let clockCalls=0;
  const sockets=[],urls=[];
  const market={serverTime:async()=>{clockCalls++;return clock?clock():{ok:true,data:{serverTime:time()},fetchedAt:time()}}};
  const transport=url=>{
    urls.push(url);
    const socket=new EventTarget();socket.url=url;socket.closed=0;
    socket.close=()=>{socket.closed++};
    const action=actions[sockets.length];sockets.push(socket);
    queueMicrotask(()=>action?.(socket));
    return socket;
  };
  const stream=createBinanceStream({transport,now:time,monotonicNow:steady,market,timeoutMs:100,baseDelayMs:1,maxDelayMs:4,...config});
  return {stream,sockets,urls,clockCalls:()=>clockCalls};
}
const open=s=>s.dispatchEvent(new Event("open"));
const send=(s,data)=>s.dispatchEvent(message(data));
test("WS evidence preserves source, sequence, price, quantity, trade and dispatch times",()=>{
  const result=normalizeStreamTrade("BTCUSDT",row(123,{E:at+1}),at+2);
  assert.equal(result.ok,true);assert.equal(result.evidence.source,STREAM_SOURCE);
  assert.equal(result.evidence.kind,"AGG_TRADE");assert.equal(result.evidence.sequence,"123");
  assert.equal(result.evidence.eventAt,at);assert.equal(result.evidence.observedAt,at+1);
  assert.equal(result.evidence.fetchedAt,at+2);assert.equal(result.evidence.expiresAt,at+15000);
  assert.equal(result.evidence.price,"63200.00000000");assert.equal(result.evidence.quantity,"0.00100000");
  assert.equal(result.evidence.firstTradeId,"246");assert.equal(result.evidence.lastTradeId,"247");
});
test("WS schema, symbol, trade time, publication time, precision and expiry fail closed",()=>{
  for(const [patch,t,uncertainty,expected] of [
    [{e:"trade"},at,0,"INVALID_STREAM_MESSAGE"],[{s:"ETHUSDT"},at,0,"INVALID_STREAM_MESSAGE"],
    [{a:Number.MAX_SAFE_INTEGER+1},at,0,"INVALID_TRADE"],[{p:63200},at,0,"INVALID_TRADE"],
    [{E:at-1},at,0,"INVALID_STREAM_MESSAGE"],[{E:at+1},at,0,"FUTURE_TRADE"],
    [{T:at+1,E:at+1},at,0,"FUTURE_TRADE"],[{},at+15000,0,"STALE_TRADE"],
    [{},at+14999,1,"STALE_TRADE"],[{q:"0"},at,0,"INVALID_TRADE"]
  ])assert.equal(normalizeStreamTrade("BTCUSDT",row(123,patch),t,uncertainty).code,expected);
  assert.equal(normalizeStreamTrade("BTCUSDT",row(123,{E:at+2,T:at+1}),at,2).ok,true);
  assert.equal(normalizeStreamTrade("DOGEUSDT",row(),at).code,"UNSUPPORTED_SYMBOL");
  assert.equal(normalizeStreamTrade("BTCUSDT",row(),at,2001).code,"INVALID_CLOCK");
});
test("pure sequence state rejects gaps, rewind and conflicting duplicates; exact duplicate never extends expiry",()=>{
  const first=advanceStreamTrade(null,"BTCUSDT",row(),at);
  assert.equal(first.transition,"BASELINE");
  const previous=first.evidence;
  const same=advanceStreamTrade(previous,"BTCUSDT",row(),at+1);
  assert.equal(same.transition,"DUPLICATE");assert.equal(same.evidence,previous);
  assert.equal(advanceStreamTrade(previous,"BTCUSDT",row(124),at+1).transition,"NEXT");
  for(const [r,code] of [[row(125),"STREAM_GAP"],[row(122),"STREAM_OUT_OF_ORDER"],[row(123,{p:"1"}),"STREAM_CONFLICT"],[row(123,{f:245}),"STREAM_CONFLICT"]])assert.equal(advanceStreamTrade(previous,"BTCUSDT",r,at+1).code,code);
  assert.equal(advanceStreamTrade({...previous,source:"forged"},"BTCUSDT",row(124),at+1).code,"INVALID_STREAM_SEQUENCE");
  assert.equal(advanceStreamTrade(previous,"BTCUSDT",row(124,{T:at+15000,E:at+15000}),at+15000).code,"STALE_STREAM");
});
test("WS adapter reads fixed public URL only, collects contiguous evidence and closes",async()=>{
  const h=harness([s=>{open(s);send(s,row());send(s,row());send(s,row(124));send(s,row(125))}]);
  assert.equal((await h.stream.read("BTCUSDT&foo")).code,"UNSUPPORTED_SYMBOL");assert.equal(h.urls.length,0);
  const r=await h.stream.read("BTCUSDT",{maxTrades:2});
  assert.equal(r.ok,true);assert.equal(r.mode,"PUBLIC_READ_ONLY");assert.equal(r.connectionAttempts,1);
  assert.deepEqual(r.evidence.map(e=>e.sequence),["123","124"]);
  assert.deepEqual(h.urls,["wss://data-stream.binance.vision/ws/btcusdt@aggTrade"]);assert.equal(h.sockets[0].closed,1);
});
test("disconnect retries with new clock verification, retained sequence and no duplicate refresh",async()=>{
  const h=harness([
    s=>{open(s);send(s,row());s.dispatchEvent(close())},
    s=>{open(s);send(s,row());send(s,row(124))}
  ]);
  const r=await h.stream.read("BTCUSDT");
  assert.equal(r.ok,true);assert.equal(r.connectionAttempts,2);assert.equal(h.clockCalls(),2);
  assert.deepEqual(r.evidence.map(e=>e.sequence),["123","124"]);assert.ok(h.sockets.every(s=>s.closed===1));
});
test("reconnect may not silently reseed a gap",async()=>{
  const h=harness([s=>{open(s);send(s,row());s.dispatchEvent(close())},s=>{open(s);send(s,row(125))}]);
  const r=await h.stream.read("BTCUSDT");assert.equal(r.code,"STREAM_GAP");assert.equal(r.evidence,undefined);
  assert.equal(h.urls.length,2);assert.ok(h.sockets.every(s=>s.closed===1));
});
test("connection retries have a hard bound, pre-open failure is not retried, and malformed payload is terminal",async()=>{
  const h=harness(Array.from({length:4},()=>s=>{open(s);s.dispatchEvent(close())}));
  assert.equal((await h.stream.read("BTCUSDT")).code,"WS_RETRY_EXHAUSTED");assert.equal(h.urls.length,3);
  const pre=harness([s=>s.dispatchEvent(new Event("error"))]);
  assert.equal((await pre.stream.read("BTCUSDT")).code,"WS_CONNECT_ERROR");assert.equal(pre.urls.length,1);
  for(const [data,code] of [["{bad","INVALID_STREAM_MESSAGE"],["x".repeat(16385),"STREAM_MESSAGE_TOO_LARGE"],[{e:"trade"},"INVALID_STREAM_MESSAGE"]]){
    const bad=harness([s=>{open(s);send(s,data)}]);
    assert.equal((await bad.stream.read("BTCUSDT")).code,code);assert.equal(bad.urls.length,1);assert.equal(bad.sockets[0].closed,1);
  }
});
test("untrusted clock, rate limit, canceled signal and URL mismatch never publish evidence",async()=>{
  const h=harness([],{clock:()=>({ok:true,data:{serverTime:at+3000},fetchedAt:at})});
  assert.equal((await h.stream.read("BTCUSDT")).code,"CLOCK_UNCERTAIN");assert.equal(h.urls.length,0);
  const rate=harness([],{clock:()=>({ok:false,code:"RATE_LIMITED",retryAfterMs:60000})});
  assert.deepEqual(await rate.stream.read("BTCUSDT"),{ok:false,code:"RATE_LIMITED",retryAfterMs:60000});
  assert.equal(rate.urls.length,0);
  const abort=new AbortController();abort.abort();
  assert.equal((await h.stream.read("BTCUSDT",{signal:abort.signal})).code,"CANCELED");
  const redirected=harness([s=>{s.url="wss://other.invalid/";open(s);send(s,row());send(s,row(124))}]);
  assert.equal((await redirected.stream.read("BTCUSDT")).code,"WS_ENDPOINT_MISMATCH");assert.equal(redirected.sockets[0].closed,1);
});
test("cancellation ends an open socket, prevents reconnect, and concurrent reads are rejected",async()=>{
  const abort=new AbortController();
  const h=harness([s=>{open(s);send(s,row());abort.abort()}]);
  const pending=h.stream.read("BTCUSDT",{signal:abort.signal});
  assert.equal((await h.stream.read("BTCUSDT")).code,"BUSY");
  assert.equal((await pending).code,"CANCELED");assert.equal(h.sockets[0].closed,1);assert.equal(h.urls.length,1);
});
test("silence times out and open streams retry without exposing partial data",async()=>{
  const h=harness([s=>{open(s);send(s,row())},s=>open(s)],{config:{timeoutMs:10,maxAttempts:2}});
  const r=await h.stream.read("BTCUSDT");
  assert.equal(r.code,"WS_RETRY_EXHAUSTED");assert.equal(r.evidence,undefined);assert.equal(h.urls.length,2);
  assert.ok(h.sockets.every(s=>s.closed===1));
});
test("clock rollback and samples expiring during reconnect are rejected",async()=>{
  let t=at;
  const h=harness([s=>{open(s);send(s,row());t--;send(s,row(124))}],{time:()=>t});
  assert.equal((await h.stream.read("BTCUSDT")).code,"INVALID_CLOCK");
  t=at;
  const stale=harness([s=>{open(s);send(s,row());s.dispatchEvent(close())},s=>{open(s);t+=15000;send(s,row(124,{E:t,T:t}))}],{time:()=>t});
  assert.equal((await stale.stream.read("BTCUSDT")).code,"STALE_STREAM");
});
test("post-open errors suppress messages and policy closes never trigger reconnect",async()=>{
  const h=harness([s=>{open(s);send(s,row());s.dispatchEvent(new Event("error"));s.dispatchEvent(close(1008))}]);
  assert.equal((await h.stream.read("BTCUSDT")).code,"WS_CLOSED");assert.equal(h.urls.length,1);
  const bad=harness([s=>{open(s);send(s,row());s.dispatchEvent(new Event("error"));send(s,row(124))}]);
  assert.equal((await bad.stream.read("BTCUSDT")).code,"WS_PROTOCOL_ERROR");
});
test("server shutdown reconnects only if sequence stays contiguous",async()=>{
  const h=harness([s=>{open(s);send(s,row());send(s,{e:"serverShutdown",E:at})},s=>{open(s);send(s,row(124))}]);
  assert.equal((await h.stream.read("BTCUSDT")).ok,true);
  assert.equal(h.urls.length,2);
  const bad=harness([s=>{open(s);send(s,{e:"serverShutdown",E:at+10000})}]);
  assert.equal((await bad.stream.read("BTCUSDT")).code,"INVALID_STREAM_MESSAGE");
});
test("duplicate message flood is bounded without extending sample expiry",async()=>{
  const h=harness([s=>{open(s);for(let i=0;i<1001;i++)send(s,row())}]);
  assert.equal((await h.stream.read("BTCUSDT")).code,"STREAM_FRAME_LIMIT");
  assert.equal(h.urls.length,1);
});
test("request options, abort during socket creation and pre-open silence are fail closed",async()=>{
  const h=harness([]);
  for(const options of [null,[],{maxTrades:1},{maxTrades:101},{signal:{}}])assert.equal((await h.stream.read("BTCUSDT",options)).code,"INVALID_STREAM_REQUEST");
  assert.equal(h.urls.length,0);
  const abort=new AbortController();let closed=0;
  const stream=createBinanceStream({now:()=>at,market:{serverTime:async()=>({ok:true,data:{serverTime:at},fetchedAt:at})},transport:url=>{
    const socket=new EventTarget();socket.url=url;socket.close=()=>{closed++};abort.abort();return socket;
  }});
  assert.equal((await stream.read("BTCUSDT",{signal:abort.signal})).code,"CANCELED");assert.equal(closed,1);
  const silent=harness([],{config:{timeoutMs:5}});
  assert.equal((await silent.stream.read("BTCUSDT")).code,"WS_CONNECT_TIMEOUT");
  assert.equal(silent.urls.length,1);
});
test("abort and timeout also bound a stalled server clock port",async()=>{
  const stalled=harness([],{clock:()=>new Promise(()=>{}),config:{timeoutMs:5}});
  assert.equal((await stalled.stream.read("BTCUSDT")).code,"CLOCK_TIMEOUT");assert.equal(stalled.urls.length,0);
  const abort=new AbortController();const pending=stalled.stream.read("BTCUSDT",{signal:abort.signal});abort.abort();
  assert.equal((await pending).code,"CANCELED");assert.equal(stalled.urls.length,0);
});
test("wall forward jump or monotonic rollback permanently fails closed",async()=>{
  let wall=at,tick=0;
  const h=harness([s=>{open(s);wall+=60000;send(s,row(123,{E:wall,T:wall}));send(s,row(124,{E:wall,T:wall}))}],{time:()=>wall,steady:()=>tick});
  assert.equal((await h.stream.read("BTCUSDT")).code,"INVALID_CLOCK");
  wall=at+60001;tick=60001;
  assert.equal((await h.stream.read("BTCUSDT")).code,"INVALID_CLOCK");assert.equal(h.urls.length,1);
  wall=at;tick=1;
  const reverted=harness([s=>{open(s);tick=0;send(s,row())}],{time:()=>wall,steady:()=>tick});
  assert.equal((await reverted.stream.read("BTCUSDT")).code,"INVALID_CLOCK");
});
test("small positive wall drift does not expand future tolerance; opposite drift conservatively expires",async()=>{
  let wall=at,tick=0;
  const future=harness([s=>{open(s);wall+=50;send(s,row(123,{E:wall,T:wall}))}],{time:()=>wall,steady:()=>tick});
  assert.equal((await future.stream.read("BTCUSDT")).code,"FUTURE_TRADE");
  wall=at;tick=0;
  const expired=harness([s=>{open(s);wall+=14999;tick+=15000;send(s,row())}],{time:()=>wall,steady:()=>tick});
  assert.equal((await expired.stream.read("BTCUSDT")).code,"STALE_TRADE");
});
test("noncanonical decimal/id/schema whitespace is rejected and binary frames fail closed",async()=>{
  for(const patch of [{p:"63200\n"},{q:"0.001\r"},{s:"BTCUSDT\n"},{e:"aggTrade\n"}])
    assert.equal(normalizeStreamTrade("BTCUSDT",row(123,patch),at).ok,false);
  const first=normalizeStreamTrade("BTCUSDT",row(),at).evidence;
  assert.equal(advanceStreamTrade({...first,firstTradeId:"246\n"},"BTCUSDT",row(124),at).code,"INVALID_STREAM_SEQUENCE");
  assert.equal(advanceStreamTrade({...first,sequence:"123\n"},"BTCUSDT",row(124),at).code,"INVALID_STREAM_SEQUENCE");
  const binary=harness([s=>{open(s);s.dispatchEvent(new MessageEvent("message",{data:new Uint8Array([1,2])}))}]);
  assert.equal((await binary.stream.read("BTCUSDT")).code,"INVALID_STREAM_MESSAGE");
});
test("clock verification never relaxes the 2000ms round-trip limit due to wall drift",async()=>{
  let wall=at,tick=0;
  const h=harness([s=>{open(s);send(s,row(123,{T:wall,E:wall}));send(s,row(124,{T:wall,E:wall}))}],{
    time:()=>wall,steady:()=>tick,clock:()=>{
      wall+=2000;tick+=2095;
      return {ok:true,data:{serverTime:at+1000},fetchedAt:wall};
    }
  });
  assert.equal((await h.stream.read("BTCUSDT")).code,"CLOCK_UNCERTAIN");
  assert.equal(h.urls.length,0);
});
