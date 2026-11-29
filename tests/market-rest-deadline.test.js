import test from "node:test";
import assert from "node:assert/strict";
import {createBinanceRest} from "../server/market/binance-rest.js";

const at=1700000000000;
const never=()=>new Promise(()=>{});
const pending=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}};
const turn=()=>new Promise(resolve=>setImmediate(resolve));
async function watchdog(promise){
  let timer;
  try{return await Promise.race([promise,new Promise(resolve=>{timer=setTimeout(()=>resolve({code:"WATCHDOG"}),500)})])}
  finally{clearTimeout(timer)}
}

test("REST deadline is hard even for an unsettled transport; same adapter never starts another request",async()=>{
  let calls=0,signal;
  const market=createBinanceRest({now:()=>at,monotonicNow:()=>0,timeoutMs:10,transport:(_url,options)=>{calls++;signal=options.signal;return never()}});
  const request=market.serverTime();
  assert.equal((await market.latestTrade("BTCUSDT")).code,"BUSY");
  assert.equal((await watchdog(request)).code,"TIMEOUT");
  assert.equal(signal.aborted,true);
  assert.equal((await market.serverTime()).code,"ADAPTER_UNAVAILABLE");
  assert.equal((await market.exchangeInfo("BTCUSDT")).code,"ADAPTER_UNAVAILABLE");
  assert.equal((await market.historicalKlines({symbol:"BTCUSDT",interval:"1m",startTime:1699999800000,endTime:1699999860000})).code,"ADAPTER_UNAVAILABLE");
  assert.equal(calls,1);
});

test("a response arriving after the deadline is canceled without reading or publishing data",async()=>{
  const deferred=pending();let canceled=0,read=0,calls=0;
  const market=createBinanceRest({now:()=>at,monotonicNow:()=>0,timeoutMs:10,transport:()=>{calls++;return deferred.promise}});
  assert.equal((await watchdog(market.serverTime())).code,"TIMEOUT");
  deferred.resolve({ok:true,status:200,body:{cancel(){canceled++;return Promise.reject(new Error("late cleanup"))},getReader(){read++;throw new Error("unexpected read")}}});
  await turn();
  assert.equal(canceled,1);assert.equal(read,0);
  assert.equal((await market.serverTime()).code,"ADAPTER_UNAVAILABLE");assert.equal(calls,1);
});

test("the deadline covers a locked and non-cooperative body reader, even when cancellation also never settles",async()=>{
  const deferred=pending();let canceled=0,read=0,released=0,calls=0,signal;
  const reader={read(){read++;return deferred.promise},cancel(){canceled++;return never()},releaseLock(){released++}};
  const market=createBinanceRest({now:()=>at,monotonicNow:()=>0,timeoutMs:10,transport:async(_url,opts)=>{
    calls++;signal=opts.signal;return {ok:true,status:200,body:{getReader:()=>reader,cancel:()=>Promise.reject(new Error("locked"))}};
  }});
  assert.equal((await watchdog(market.serverTime())).code,"TIMEOUT");
  assert.equal(signal.aborted,true);assert.equal(canceled,1);assert.equal(read,1);
  assert.equal((await market.latestTrade("BTCUSDT")).code,"ADAPTER_UNAVAILABLE");assert.equal(calls,1);
  deferred.resolve({done:false,value:new TextEncoder().encode('{"serverTime":0}')});
  await turn();
  assert.equal(read,1);assert.equal(released,1);
});

test("a transport rejection after the deadline is observed and cannot reopen the failed adapter",async()=>{
  const deferred=pending();let calls=0;
  const market=createBinanceRest({now:()=>at,monotonicNow:()=>0,timeoutMs:10,transport:()=>{calls++;return deferred.promise}});
  assert.equal((await watchdog(market.serverTime())).code,"TIMEOUT");
  deferred.reject(new Error("late network failure"));await turn();
  assert.equal((await market.serverTime()).code,"ADAPTER_UNAVAILABLE");assert.equal(calls,1);
});

test("successful reads clear their deadline; no later abort or adapter latch",async()=>{
  let calls=0;const signals=[];
  const market=createBinanceRest({now:()=>at,monotonicNow:()=>0,timeoutMs:100,transport:async(_url,opts)=>{calls++;signals.push(opts.signal);return new Response('{"serverTime":1700000000000}')}});
  assert.equal((await market.serverTime()).ok,true);
  await new Promise(resolve=>setTimeout(resolve,125));
  assert.equal(signals[0].aborted,false);
  assert.equal((await market.serverTime()).ok,true);assert.equal(calls,2);
});

test("429 cooldown and 418 permanent ban cannot be hidden by non-cooperative cleanup",async()=>{
  let now=at,calls=0,canceled=0;
  const market=createBinanceRest({now:()=>now,monotonicNow:()=>now-at,timeoutMs:10,transport:async()=>({status:++calls===1?429:418,headers:new Headers({"retry-after":"10"}),body:{cancel(){canceled++;return never()}}})});
  assert.deepEqual(await watchdog(market.serverTime()),{ok:false,code:"RATE_LIMITED",retryAfterMs:10000});
  assert.equal((await market.exchangeInfo("BTCUSDT")).code,"RATE_LIMITED");assert.equal(calls,1);
  now+=10000;
  assert.equal((await watchdog(market.serverTime())).code,"IP_BANNED");
  now+=10000;
  assert.equal((await market.latestTrade("BTCUSDT")).code,"IP_BANNED");assert.equal(calls,2);assert.equal(canceled,2);
});

test("malformed rate-limit headers still preserve the rejection and safe cooldown/ban",async()=>{
  let now=at,calls=0;
  const market=createBinanceRest({now:()=>now,monotonicNow:()=>now-at,transport:async()=>({status:++calls===1?429:418,headers:{get(){throw new Error("malformed metadata")}},body:{cancel(){throw new Error("failed cleanup")}}})});
  assert.deepEqual(await market.serverTime(),{ok:false,code:"RATE_LIMITED",retryAfterMs:60000});
  assert.equal((await market.serverTime()).code,"RATE_LIMITED");assert.equal(calls,1);
  now+=60000;
  assert.equal((await market.serverTime()).code,"IP_BANNED");
  assert.equal((await market.serverTime()).code,"IP_BANNED");assert.equal(calls,2);
});

test("a clock provider that throws fails closed and does not authorize another network request",async()=>{
  let valid=false,calls=0;
  const market=createBinanceRest({now:()=>{if(!valid)throw new Error("clock unavailable");return at},monotonicNow:()=>0,transport:async()=>{calls++;return new Response('{}')}});
  assert.equal((await market.serverTime()).code,"INVALID_CLOCK");
  valid=true;
  assert.equal((await market.serverTime()).code,"INVALID_CLOCK");assert.equal(calls,0);
});

test("zero-byte body chunks cannot indefinitely evade the response-size bound",async()=>{
  let reads=0,canceled=0;
  const reader={read:async()=>{reads++;return reads===1?{done:false,value:new Uint8Array(0)}:{done:true}},cancel(){canceled++;return never()},releaseLock(){}};
  const market=createBinanceRest({now:()=>at,monotonicNow:()=>0,transport:async()=>({ok:true,status:200,body:{getReader:()=>reader}})});
  assert.equal((await market.serverTime()).code,"INVALID_RESPONSE");assert.equal(reads,1);assert.equal(canceled,1);
});

test("a forward wall jump cannot unlock Retry-After between operations; excessive drift latches",async()=>{
  let wall=at,steady=0,calls=0;
  const market=createBinanceRest({now:()=>wall,monotonicNow:()=>steady,transport:async()=>{calls++;return new Response('{}',{status:429,headers:{"retry-after":"10"}})}});
  assert.equal((await market.serverTime()).retryAfterMs,10000);
  wall+=20000;
  assert.equal((await market.serverTime()).code,"INVALID_CLOCK");
  steady+=20000;assert.equal((await market.serverTime()).code,"INVALID_CLOCK");assert.equal(calls,1);
});

test("both clocks must reach Retry-After even within admissible drift; fractional remaining is rounded up",async()=>{
  for(const [wallOffset,steadyOffset,remaining] of [[10000,9950.25,50],[9950,10000,50]]){
    let wall=at,steady=0,calls=0;
    const market=createBinanceRest({now:()=>wall,monotonicNow:()=>steady,transport:async()=>new Response('{}',{status:++calls===1?429:200,headers:{"retry-after":"10"}})});
    assert.equal((await market.serverTime()).retryAfterMs,10000);
    wall+=wallOffset;steady+=steadyOffset;
    assert.deepEqual(await market.latestTrade("ETHUSDT"),{ok:false,code:"RATE_LIMITED",retryAfterMs:remaining});assert.equal(calls,1);
    wall=at+10000;steady=10000;assert.equal((await market.serverTime()).ok,true);assert.equal(calls,2);
  }
});

test("the adapter requires the monotonic clock and latches if it rolls back or becomes invalid",async()=>{
  assert.throws(()=>createBinanceRest({now:()=>at,transport:never}),TypeError);
  for(const next of [0,NaN,Infinity,-1,Number.MAX_SAFE_INTEGER+1,()=>{throw new Error("clock unavailable")} ]){
    let value=1,calls=0;
    const market=createBinanceRest({now:()=>at,monotonicNow:()=>typeof value==="function"?value():value,transport:async()=>{calls++;return new Response('{}')}});
    assert.equal((await market.serverTime()).ok,true);
    value=next;assert.equal((await market.serverTime()).code,"INVALID_CLOCK");
    value=1;assert.equal((await market.serverTime()).code,"INVALID_CLOCK");assert.equal(calls,1);
  }
});

test("a transport or reader that signals an early timeout also latches the adapter",async()=>{
  for(const transport of [
    async()=>{throw new DOMException("interrupted","AbortError")},
    async()=>({ok:true,status:200,body:{getReader:()=>({read:async()=>{throw new DOMException("deadline","TimeoutError")},cancel(){},releaseLock(){}}),cancel(){}}})
  ]){
    let calls=0;
    const market=createBinanceRest({now:()=>at,monotonicNow:()=>0,transport:(...args)=>{calls++;return transport(...args)}});
    assert.equal((await market.serverTime()).code,"TIMEOUT");
    assert.equal((await market.serverTime()).code,"ADAPTER_UNAVAILABLE");assert.equal(calls,1);
  }
});

test("a redirected or mismatched response URL is not accepted as Binance evidence",async()=>{
  for(const metadata of [{redirected:true},{url:"https://other.example/api/v3/time"}]){
    let canceled=0;
    const market=createBinanceRest({now:()=>at,monotonicNow:()=>0,transport:async()=>({
      ok:true,status:200,...metadata,body:{getReader(){throw new Error("must not read")},cancel(){canceled++}}
    })});
    assert.equal((await market.serverTime()).code,"UNEXPECTED_REDIRECT");assert.equal(canceled,1);
  }
});

test("immediately fulfilled one-byte reads cannot starve the hard deadline",async()=>{
  let reads=0,canceled=0;
  const reader={read:async()=>++reads<=131000?{done:false,value:new Uint8Array([32])}:{done:true},cancel(){canceled++},releaseLock(){}};
  const market=createBinanceRest({now:()=>at,monotonicNow:()=>0,timeoutMs:1,transport:async()=>({ok:true,status:200,body:{getReader:()=>reader,cancel(){canceled++}}})});
  assert.equal((await watchdog(market.serverTime())).code,"TIMEOUT");
  assert.ok(reads<131000);assert.ok(canceled>0);
  assert.equal((await market.serverTime()).code,"ADAPTER_UNAVAILABLE");
});
