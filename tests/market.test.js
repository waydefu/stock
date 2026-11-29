import test from "node:test";
import assert from "node:assert/strict";
import {normalizeTrade,checkClock,compareSequence} from "../server/market/contract.js";
import {createBinanceRest} from "../server/market/binance-rest.js";
import {readMarketSnapshot} from "../server/market/application.js";
const at=1700000000000, row={a:123,p:"63200.00000000",q:"0.00100000",f:5,l:6,T:at,m:false};
const json=(data,status=200,headers={})=>new Response(JSON.stringify(data),{status,headers});
test("trade evidence retains exact decimal strings, source, sequence and expiry",()=>{
  const r=normalizeTrade("BTCUSDT",[row],at+1);assert.equal(r.ok,true);
  assert.equal(r.evidence.price,row.p);assert.equal(r.evidence.quantity,row.q);assert.equal(r.evidence.sequence,"123");assert.equal(r.evidence.expiresAt,at+15000);
  assert.equal(r.evidence.kind,"LAST_AGG_TRADE");
});
test("invalid, stale and future data fail closed",()=>{
  for(const [rows,t,code] of [[[],at,"INVALID_RESPONSE"],[[row,row],at,"INVALID_RESPONSE"],[[{...row,p:1}],at,"INVALID_TRADE"],[[{...row,p:"0.0"}],at,"INVALID_TRADE"],[[{...row,a:Number.MAX_SAFE_INTEGER+1}],at,"INVALID_TRADE"],[[row],at-1,"FUTURE_TRADE"],[[row],at+15001,"STALE_TRADE"]])assert.equal(normalizeTrade("BTCUSDT",rows,t).code,code);
  assert.equal(normalizeTrade("DOGEUSDT",[row],at).code,"UNSUPPORTED_SYMBOL");
  assert.equal(checkClock(at,at-3000,at).code,"CLOCK_UNCERTAIN");assert.equal(checkClock(at+3000,at,at).code,"CLOCK_UNCERTAIN");
});
test("sequence anomalies are distinguishable",()=>{
  const a=normalizeTrade("BTCUSDT",[row],at).evidence;
  for(const [seq,code] of [["123","DUPLICATE"],["124","NEXT"],["125","GAP"],["122","OUT_OF_ORDER"]])assert.equal(compareSequence(a,{...a,sequence:seq}),code);
  assert.equal(compareSequence(a,{...a,price:"1"}),"CONFLICT");
});
test("REST adapter exposes fixed public GETs only and never adds credentials",async()=>{
  const calls=[],market=createBinanceRest({now:()=>at,monotonicNow:()=>0,transport:async(url,opts)=>{calls.push([url.href,opts]);return json(url.pathname.endsWith("/time")?{serverTime:at}:[row])}});
  const r=await readMarketSnapshot({market,now:()=>at,monotonicNow:()=>0});
  assert.equal(r.ok,true);assert.equal(r.results.length,3);
  assert.deepEqual(calls.map(c=>c[0]),["https://data-api.binance.vision/api/v3/time",...["BTCUSDT","ETHUSDT","SOLUSDT"].map(s=>"https://data-api.binance.vision/api/v3/aggTrades?symbol="+s+"&limit=1")]);
  for(const [,opts] of calls){assert.equal(opts.method,"GET");assert.equal(opts.redirect,"error");assert.equal(opts.credentials,"omit");assert.equal(opts.cache,"no-store");assert.deepEqual(opts.headers,{accept:"application/json"})}
  assert.equal((await market.latestTrade("BTCUSDT&x=1")).code,"UNSUPPORTED_SYMBOL");assert.equal(calls.length,4);
});
test("rate limit stops remaining calls; no hidden retry",async()=>{
  let calls=0,time=at;
  const market=createBinanceRest({now:()=>time,monotonicNow:()=>time-at,transport:async(url)=>{calls++;return url.pathname.endsWith("/time")?json({serverTime:time}):json({},429,{"retry-after":"10"})}});
  const result=await readMarketSnapshot({market,now:()=>time,monotonicNow:()=>time-at});assert.equal(result.ok,false);assert.equal(calls,2);assert.ok(result.results.every(r=>r.code==="RATE_LIMITED"));
  assert.equal((await market.latestTrade("BTCUSDT")).retryAfterMs,10000);assert.equal(calls,2);
  time+=10000;await market.latestTrade("BTCUSDT");assert.equal(calls,3);
});
test("ban and malformed network responses never fall back",async()=>{
  let calls=0;const market=createBinanceRest({now:()=>at,monotonicNow:()=>0,transport:async()=>{calls++;return json({},418)}});
  assert.equal((await market.latestTrade("BTCUSDT")).code,"IP_BANNED");assert.equal((await market.latestTrade("BTCUSDT")).code,"IP_BANNED");assert.equal(calls,1);
  for(const [transport,code] of [[async()=>{throw new Error("x")},"NETWORK_ERROR"],[async()=>new Response("not JSON"),"INVALID_RESPONSE"],[async()=>new Response("x".repeat(131073)),"RESPONSE_TOO_LARGE"]]){
    const m=createBinanceRest({now:()=>at,monotonicNow:()=>0,transport});assert.equal((await m.latestTrade("BTCUSDT")).code,code);
  }
});
test("untrusted clock stops before market reads",async()=>{
  let trade=0;const result=await readMarketSnapshot({now:()=>at,monotonicNow:()=>0,market:{serverTime:async()=>({ok:true,data:{serverTime:at+5000},fetchedAt:at}),latestTrade:async()=>{trade++}}});
  assert.equal(result.code,"CLOCK_UNCERTAIN");assert.equal(trade,0);
});
test("snapshot does not publish early observations that expire during the batch",async()=>{
  let clock=at;const market={
    serverTime:async()=>({ok:true,data:{serverTime:at},fetchedAt:at}),
    latestTrade:async symbol=>{
      if(symbol!=="BTCUSDT")clock=at+16000;
      return {ok:true,data:[{...row,T:clock}],fetchedAt:clock};
    }
  };
  const result=await readMarketSnapshot({now:()=>clock,monotonicNow:()=>clock-at,market});
  assert.equal(result.ok,false);assert.equal(result.results[0].code,"STALE_AT_SNAPSHOT");
  assert.ok(result.results[1].ok&&result.results[2].ok);
});
test("backward clock changes abort the snapshot",async()=>{
  const result=await readMarketSnapshot({now:()=>at,monotonicNow:()=>0,market:{serverTime:async()=>({ok:true,data:{serverTime:at},fetchedAt:at}),latestTrade:async()=>({ok:true,data:[row],fetchedAt:at-1})}});
  assert.equal(result.code,"INVALID_CLOCK");
});

test("trade expiry is exclusive and sequence evidence is canonical",()=>{
  assert.equal(normalizeTrade("BTCUSDT",[row],at+15000).code,"STALE_TRADE");
  const a=normalizeTrade("BTCUSDT",[row],at).evidence;
  for(const patch of [{sequence:"0123"},{sequence:"9999999999999999"},{source:"other"},{symbol:"UNKNOWN"},{price:1},{buyerMaker:null}])assert.equal(compareSequence(a,{...a,...patch}),"INVALID_SEQUENCE");
});
test("sparse or mutable watchlists cannot change the selected symbols",async()=>{
  let calls=0;const market={serverTime:async()=>{calls++;return {ok:true,data:{serverTime:at},fetchedAt:at}},latestTrade:async()=>({ok:true,data:[row],fetchedAt:at})};
  assert.equal((await readMarketSnapshot({market,now:()=>at,monotonicNow:()=>0,symbols:Array(1)})).code,"INVALID_WATCHLIST");assert.equal(calls,0);
  const symbols=["BTCUSDT","ETHUSDT"],seen=[];
  market.latestTrade=async symbol=>{seen.push(symbol);symbols.push("SOLUSDT");return {ok:true,data:[row],fetchedAt:at}};
  const result=await readMarketSnapshot({market,now:()=>at,monotonicNow:()=>0,symbols});assert.equal(result.ok,true);assert.deepEqual(seen,["BTCUSDT","ETHUSDT"]);
});
test("snapshot rejects impossible receipt times and malformed port envelopes",async()=>{
  const market={serverTime:async()=>({ok:true,data:{serverTime:at},fetchedAt:at}),latestTrade:async()=>({ok:true,data:[row],fetchedAt:at+1})};
  assert.equal((await readMarketSnapshot({market,now:()=>at,monotonicNow:()=>0})).code,"INVALID_CLOCK");
  market.latestTrade=async()=>null;
  assert.equal((await readMarketSnapshot({market,now:()=>at,monotonicNow:()=>0})).code,"INVALID_RESPONSE");
});
test("rate limit survives cleanup failure and invalid clock latches closed",async()=>{
  let time=at,calls=0;const market=createBinanceRest({now:()=>time,monotonicNow:()=>time-at,transport:async()=>{calls++;return {status:429,headers:new Headers({"retry-after":"10"}),body:{cancel:()=>Promise.reject(new Error("cleanup"))}}}});
  assert.equal((await market.latestTrade("BTCUSDT")).code,"RATE_LIMITED");
  time-=1;assert.equal((await market.latestTrade("BTCUSDT")).code,"INVALID_CLOCK");
  time=at+20000;assert.equal((await market.latestTrade("BTCUSDT")).code,"INVALID_CLOCK");assert.equal(calls,1);
});
test("trade time tolerates measured clock uncertainty (#85)",async()=>{
  let local=at;const market=createBinanceRest({now:()=>local,monotonicNow:()=>local-at,transport:async(url)=>{local+=100;const server=local+300;const res=json(url.pathname.endsWith("/time")?{serverTime:server}:[{...row,T:server-5}]);local+=100;return res}});
  assert.equal((await readMarketSnapshot({market,now:()=>local,monotonicNow:()=>local-at})).ok,true);
  assert.equal(normalizeTrade("BTCUSDT",[{...row,T:at+401}],at,400).code,"FUTURE_TRADE");
  assert.equal(normalizeTrade("BTCUSDT",[{...row,T:at+400}],at,400).ok,true);
  assert.equal(normalizeTrade("BTCUSDT",[row],at,-1).code,"INVALID_RESPONSE");
});

test("historical and exchange rules use fixed public GETs and share validation",async()=>{
  const calls=[],market=createBinanceRest({now:()=>at,monotonicNow:()=>0,transport:async(url,opts)=>{calls.push([url.href,opts]);return json({})}});
  const startTime=1699999800000,endTime=startTime+120000;
  assert.equal((await market.historicalKlines({symbol:"BTCUSDT",interval:"1m",startTime,endTime})).ok,true);
  assert.equal((await market.exchangeInfo("ETHUSDT")).ok,true);
  assert.deepEqual(calls.map(c=>c[0]),[
    `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&startTime=${startTime}&endTime=${endTime-1}&limit=2`,
    "https://data-api.binance.vision/api/v3/exchangeInfo?symbol=ETHUSDT"
  ]);
  for(const [,opts] of calls){assert.equal(opts.method,"GET");assert.equal(opts.redirect,"error");assert.equal(opts.credentials,"omit");assert.equal(opts.cache,"no-store");assert.deepEqual(opts.headers,{accept:"application/json"})}
  for(const query of [{symbol:"BTCUSDT&x=1",interval:"1m",startTime,endTime},{symbol:"BTCUSDT",interval:"../time",startTime,endTime},{symbol:"BTCUSDT",interval:"1m",startTime,endTime:startTime+101*60000}])assert.equal((await market.historicalKlines(query)).ok,false);
  assert.equal((await market.exchangeInfo("ETHUSDT&x=1")).code,"UNSUPPORTED_SYMBOL");
  assert.equal(calls.length,2);
});
test("historical and rules endpoints honor the same rate limit and ban",async()=>{
  const startTime=1699999800000,query={symbol:"BTCUSDT",interval:"1m",startTime,endTime:startTime+60000};
  let calls=0,time=at;
  const market=createBinanceRest({now:()=>time,monotonicNow:()=>time-at,transport:async()=>{calls++;return calls===1?json({},429,{"retry-after":"10"}):json({},418)}});
  assert.equal((await market.historicalKlines(query)).code,"RATE_LIMITED");
  assert.equal((await market.exchangeInfo("BTCUSDT")).code,"RATE_LIMITED");
  assert.equal(calls,1);time+=10000;
  assert.equal((await market.exchangeInfo("BTCUSDT")).code,"IP_BANNED");
  assert.equal((await market.historicalKlines(query)).code,"IP_BANNED");
  assert.equal(calls,2);
});

test("decimal and sequence evidence must be exact tokens, not newline-terminated",()=>{
  for(const ending of ["\n","\r","\u2028","\u2029"]){
    assert.equal(normalizeTrade("BTCUSDT",[{...row,p:row.p+ending}],at).code,"INVALID_TRADE");
    const evidence=normalizeTrade("BTCUSDT",[row],at).evidence;
    assert.equal(compareSequence(evidence,{...evidence,sequence:evidence.sequence+ending}),"INVALID_SEQUENCE");
  }
});

test("REST snapshot requires both clock ports before any network calls",async()=>{
  let calls=0;
  const market={serverTime:async()=>{calls++;return {ok:true,data:{serverTime:at},fetchedAt:at}},latestTrade:async()=>{calls++;return {ok:true,data:[row],fetchedAt:at}}};
  for(const clocks of [{now:()=>at},{now:()=>at,monotonicNow:null},{now:()=>at,monotonicNow:()=>NaN},{now:()=>at,monotonicNow:()=>-1},{now:()=>at,monotonicNow:()=>{throw Error("clock")}}]){
    const result=await readMarketSnapshot({market,...clocks});
    assert.equal(result.ok,false);
    assert.ok(["INVALID_PORT","INVALID_CLOCK"].includes(result.code));
  }
  assert.equal(calls,0);
});

test("REST calibration rejects hidden monotonic RTT over two seconds",async()=>{
  let wall=at,steady=0,tradeCalls=0;
  const market={serverTime:async()=>{wall+=1950;steady+=2001;return {ok:true,data:{serverTime:at+1000},fetchedAt:wall}},latestTrade:async()=>{tradeCalls++}};
  const result=await readMarketSnapshot({market,now:()=>wall,monotonicNow:()=>steady});
  assert.equal(result.code,"CLOCK_UNCERTAIN");assert.equal(tradeCalls,0);
});

test("REST clock jumps, rollback and monotonic rollback invalidate the entire batch",async()=>{
  for(const [wallDelta,steadyDelta] of [[101,0],[-1,1],[1,-1]]){
    let wall=at,steady=10,calls=0;
    const market={serverTime:async()=>({ok:true,data:{serverTime:at},fetchedAt:wall}),latestTrade:async()=>{
      calls++;if(calls===2){wall+=wallDelta;steady+=steadyDelta}return {ok:true,data:[row],fetchedAt:wall};
    }};
    const result=await readMarketSnapshot({market,now:()=>wall,monotonicNow:()=>steady});
    assert.deepEqual(result,{ok:false,code:"INVALID_CLOCK",retryAfterMs:null});assert.equal(calls,2);
  }
});

test("REST snapshot uses conservative lower future and upper expiry bounds",async()=>{
  let wall=at,steady=0;
  const market={serverTime:async()=>({ok:true,data:{serverTime:at},fetchedAt:wall}),latestTrade:async()=>{
    wall=at+95;return {ok:true,data:[{...row,T:at+1}],fetchedAt:wall};
  }};
  const read=()=>readMarketSnapshot({market,now:()=>wall,monotonicNow:()=>steady,symbols:["BTCUSDT"]});
  const future=await read();assert.equal(future.ok,false);assert.equal(future.results[0].code,"FUTURE_TRADE");
  wall=at;steady=0;market.latestTrade=async()=>{steady=95;return {ok:true,data:[{...row,T:at-14905}],fetchedAt:wall}};
  const stale=await read();assert.equal(stale.ok,false);assert.equal(stale.results[0].code,"STALE_TRADE");
  // A trade accepted before final evaluation cannot survive reaching expiry there.
  wall=at;let samples=0;market.latestTrade=async()=>({ok:true,data:[{...row,T:at-14905}],fetchedAt:wall});
  const batch=await readMarketSnapshot({market,now:()=>wall,monotonicNow:()=>++samples>=5?95:0,symbols:["BTCUSDT"]});
  assert.equal(batch.ok,false);assert.equal(batch.results[0].code,"STALE_AT_SNAPSHOT");
});

test("unavailable or timed-out REST adapter stops remaining watchlist calls",async()=>{
  for(const code of ["TIMEOUT","ADAPTER_UNAVAILABLE"]){
    const seen=[];
    const market={serverTime:async()=>({ok:true,data:{serverTime:at},fetchedAt:at}),latestTrade:async symbol=>{seen.push(symbol);return {ok:false,code,retryAfterMs:null}}};
    const result=await readMarketSnapshot({market,now:()=>at,monotonicNow:()=>0});
    assert.equal(result.ok,false);
    assert.deepEqual(seen,["BTCUSDT"]);
    assert.ok(result.results.every(r=>r.code===code));
  }
});

test("REST dual-clock calibration accepts the exact limits, not larger bounds",async()=>{
  let wall=at,steady=0;
  const market={serverTime:async()=>{wall=at+1900;steady=2000;return {ok:true,data:{serverTime:at+1000},fetchedAt:wall}},latestTrade:async()=>({ok:true,data:[row],fetchedAt:wall})};
  const read=()=>readMarketSnapshot({market,now:()=>wall,monotonicNow:()=>steady,symbols:["BTCUSDT"]});
  const result=await read();assert.equal(result.ok,true);assert.equal(result.clockUncertaintyMs,1000);
  for(const [wallElapsed,steadyElapsed,code] of [[1899,2000,"INVALID_CLOCK"],[2100,2000,"CLOCK_UNCERTAIN"],[1950,2000.01,"CLOCK_UNCERTAIN"]]){
    wall=at;steady=0;
    market.serverTime=async()=>{wall=at+wallElapsed;steady=steadyElapsed;return {ok:true,data:{serverTime:at+1000},fetchedAt:wall}};
    assert.equal((await read()).code,code);
  }
});
