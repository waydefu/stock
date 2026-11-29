import test from "node:test";
import assert from "node:assert/strict";
import {validateKlineRequest,normalizeKlines,readHistoricalKlines} from "../server/market/klines.js";
import {createBinanceRest} from "../server/market/binance-rest.js";

const start=1699999980000, intervalMs=60000, end=start+2*intervalMs;
const query={symbol:"BTCUSDT",interval:"1m",startTime:start,endTime:end};
const bar=(at,overrides={})=>Object.assign([at,"63200.00000000","63201.00000000","63199.00000000","63200.12345678","1.25000000",at+intervalMs-1,"79000.12345678",5,"1.00000000","63200.00000000","0"],overrides);
const bars=()=>[bar(start),bar(start+intervalMs)];
const resultAt=end+1000;

test("historical query is a bounded half-open UTC interval, independent of caller limits",()=>{
  const r=validateKlineRequest({...query,limit:9999});
  assert.deepEqual(r,{ok:true,query:{...query,limit:2}});
  assert.equal(validateKlineRequest({...query,endTime:start+100*intervalMs}).query.limit,100);
  for(const patch of [{interval:"constructor"},{interval:"1M"},{interval:"1m&timeZone=8"},{startTime:start+1},{endTime:end-1},{endTime:start},{endTime:start+101*intervalMs},{startTime:-1},{startTime:String(start)},{endTime:Number.MAX_SAFE_INTEGER}])assert.equal(validateKlineRequest({...query,...patch}).ok,false,JSON.stringify(patch));
  assert.equal(validateKlineRequest({...query,symbol:"BTCUSDT&limit=1"}).code,"UNSUPPORTED_SYMBOL");
  assert.equal(validateKlineRequest(null).ok,false);
});

test("closed historical candles retain decimal strings and explicit historical provenance",()=>{
  const r=normalizeKlines(query,bars(),resultAt);
  assert.equal(r.ok,true);
  assert.equal(r.kind,"HISTORICAL_KLINES");
  assert.equal(r.evidence.length,2);
  const first=r.evidence[0];
  assert.equal(first.open,"63200.00000000");
  assert.equal(first.close,"63200.12345678");
  assert.equal(first.volume,"1.25000000");
  assert.equal(first.source,"binance-spot-public-rest");
  assert.equal(first.marketType,"SPOT");
  assert.equal(first.quality,"HISTORICAL_CLOSED");
  assert.equal(first.openTime,start);
  assert.equal(first.closeTime,start+intervalMs-1);
  assert.equal(first.eventAt,start+intervalMs);
  assert.equal(first.observedAt,resultAt);
  assert.equal(first.fetchedAt,resultAt);
  assert.equal(first.expiresAt,null);
  assert.equal(first.sequence,String(start));
  assert.equal(first.closed,true);
  const zero=bar(start,{5:"0.00000000",7:"0.00000000",8:0,9:"0",10:"0"});
  assert.equal(normalizeKlines(query,[zero,bar(start+intervalMs)],resultAt).ok,true);
});

test("missing, duplicate, reordered, off-grid and unclosed candles never become partial success",()=>{
  for(const [rows,code] of [
    [[], "KLINE_GAP"],[[bar(start)],"KLINE_GAP"],
    [[bar(start),bar(start)],"DUPLICATE_KLINE"],
    [[bar(start+intervalMs),bar(start)],"KLINE_GAP"],
    [[bar(start),bar(start+2*intervalMs)],"KLINE_GAP"],
    [[bar(start),bar(start+intervalMs+1)],"KLINE_GAP"],
    [[bar(start),bar(start+intervalMs,{6:end})],"INVALID_KLINE"],
    [[bar(start),bar(start+intervalMs),bar(end)],"INVALID_RESPONSE"],
    [[bar(start),undefined],"INVALID_KLINE"],
    [null,"INVALID_RESPONSE"]
  ])assert.equal(normalizeKlines(query,rows,resultAt).code,code,JSON.stringify(rows));
  assert.equal(normalizeKlines({...query,endTime:end+intervalMs},[bar(start),bar(start+intervalMs),bar(start-intervalMs)],end+intervalMs).code,"OUT_OF_ORDER_KLINE");
  assert.equal(normalizeKlines(query,bars(),end).ok,true);
  assert.equal(normalizeKlines(query,bars(),end-1).code,"UNCLOSED_KLINE");
  assert.equal(normalizeKlines(query,bars(),end+999,1000).code,"UNCLOSED_KLINE");
  assert.equal(normalizeKlines(query,bars(),end+1000,1000).ok,true);
});

test("exact decimal comparisons reject rounded-away inequalities and malformed numbers",()=>{
  for(const patch of [
    {1:63200}, {1:"0.0"}, {2:"1e10"}, {5:"-1"}, {8:-1}, {8:1.5}, {8:Number.MAX_SAFE_INTEGER+1},
    {3:"63200.12345679"}, {2:"63200.12345677"},
    {9:"1.25000000000000000000000000001"}, {10:"79000.12345678000000000000000001"},
    {1:"0".repeat(64)+"1"}, {11:0}, {0:String(start)}, {6:NaN}
  ])assert.equal(normalizeKlines(query,[bar(start,patch),bar(start+intervalMs)],resultAt).code,"INVALID_KLINE",JSON.stringify(patch));
  const huge=bar(start,{1:"9007199254740992.000000000000001",2:"9007199254740992.000000000000001",3:"9007199254740992",4:"9007199254740992.000000000000002"});
  assert.equal(normalizeKlines(query,[huge,bar(start+intervalMs)],resultAt).code,"INVALID_KLINE");
});

test("read use case validates server clock and closure before requesting historical data",async()=>{
  let requests=0;
  const market={
    serverTime:async()=>({ok:true,data:{serverTime:resultAt},fetchedAt:resultAt}),
    historicalKlines:async q=>{requests++;assert.deepEqual(q,{...query,limit:2});return {ok:true,data:bars(),fetchedAt:resultAt}}
  };
  assert.equal((await readHistoricalKlines({market,now:()=>resultAt,monotonicNow:()=>0,...query})).ok,true);
  assert.equal(requests,1);
  market.serverTime=async()=>({ok:true,data:{serverTime:end-1},fetchedAt:end-1});
  assert.equal((await readHistoricalKlines({market,now:()=>end-1,monotonicNow:()=>0,...query})).code,"UNCLOSED_KLINE");
  assert.equal(requests,1);
  market.serverTime=async()=>({ok:true,data:{serverTime:resultAt+2001},fetchedAt:resultAt});
  assert.equal((await readHistoricalKlines({market,now:()=>resultAt,monotonicNow:()=>0,...query})).code,"CLOCK_UNCERTAIN");
  assert.equal(requests,1);
});

test("read use case refuses impossible port timestamps, backwards clock and failures",async()=>{
  let now=resultAt;
  const market={
    serverTime:async()=>({ok:true,data:{serverTime:resultAt},fetchedAt:resultAt}),
    historicalKlines:async()=>({ok:true,data:bars(),fetchedAt:resultAt+1})
  };
  const read=()=>readHistoricalKlines({market,now:()=>now,monotonicNow:()=>0,...query});
  assert.equal((await read()).code,"INVALID_CLOCK");
  market.historicalKlines=async()=>({ok:false,code:"RATE_LIMITED",retryAfterMs:10000});
  assert.deepEqual(await read(),{ok:false,code:"RATE_LIMITED",retryAfterMs:10000});
  market.historicalKlines=async()=>({ok:true,data:bars(),fetchedAt:resultAt-1});
  assert.equal((await read()).code,"INVALID_CLOCK");
  market.historicalKlines=async()=>{now--;return {ok:true,data:bars(),fetchedAt:now}};
  assert.equal((await read()).code,"INVALID_CLOCK");
  now=resultAt;
  market.historicalKlines=async()=>null;
  assert.equal((await read()).code,"INVALID_RESPONSE");
  market.historicalKlines=async()=>{throw new Error("network")};
  assert.equal((await read()).code,"NETWORK_ERROR");
});


test("wall time jumping forward after server sampling cannot certify an open historical window",async()=>{
  const sampled=[end-1,end-1,end+60000,end+60000,end+60000];
  let requests=0;
  const market={
    serverTime:async()=>({ok:true,data:{serverTime:end-1},fetchedAt:end-1}),
    historicalKlines:async()=>{requests++;return {ok:true,data:bars(),fetchedAt:end+60000}}
  };
  assert.equal((await readHistoricalKlines({market,now:()=>sampled.shift(),monotonicNow:()=>0,...query})).code,"INVALID_CLOCK");
  assert.equal(requests,0);
});

test("historical use case integrates with the bounded public REST adapter and refuses partial results",async()=>{
  const calls=[];
  let data=bars();
  const market=createBinanceRest({now:()=>resultAt,monotonicNow:()=>0,transport:async(url,opts)=>{
    calls.push([url,opts]);
    return new Response(JSON.stringify(url.pathname==="/api/v3/time"?{serverTime:resultAt}:data));
  }});
  const read=()=>readHistoricalKlines({market,now:()=>resultAt,monotonicNow:()=>0,...query});
  assert.equal((await read()).ok,true);
  assert.equal(calls[1][0].searchParams.get("endTime"),String(end-1));
  assert.equal(calls[1][0].searchParams.get("limit"),"2");
  for(const [url,opts] of calls){
    assert.equal(url.origin,"https://data-api.binance.vision");
    assert.equal(opts.method,"GET");
    assert.equal(opts.credentials,"omit");
  }
  data=[bar(start)];
  const incomplete=await read();
  assert.deepEqual(incomplete,{ok:false,code:"KLINE_GAP",retryAfterMs:null});
});

test("K-line decimal evidence rejects trailing line terminators",()=>{
  for(const ending of ["\n","\r","\u2028","\u2029"]){
    assert.equal(normalizeKlines(query,[bar(start,{1:"63200.00000000"+ending}),bar(start+intervalMs)],resultAt).code,"INVALID_KLINE");
  }
});

test("historical read requires a monotonic clock and rejects hidden calibration RTT",async()=>{
  let wall=resultAt,steady=0,clockCalls=0,historyCalls=0;
  const market={serverTime:async()=>{clockCalls++;wall+=1950;steady+=2001;return {ok:true,data:{serverTime:resultAt+1000},fetchedAt:wall}},historicalKlines:async()=>{historyCalls++}};
  assert.equal((await readHistoricalKlines({market,now:()=>wall,...query})).code,"INVALID_PORT");
  assert.equal(clockCalls,0);
  assert.equal((await readHistoricalKlines({market,now:()=>wall,monotonicNow:()=>steady,...query})).code,"CLOCK_UNCERTAIN");
  assert.equal(clockCalls,1);assert.equal(historyCalls,0);
});

test("historical closure uses lower time and never the faster wall clock",async()=>{
  const walls=[end-100,end,end+100],steady=[0,100,100];let calls=0;
  const market={serverTime:async()=>({ok:true,data:{serverTime:end},fetchedAt:end}),historicalKlines:async()=>{calls++;return {ok:true,data:bars(),fetchedAt:end+100}}};
  assert.equal((await readHistoricalKlines({market,now:()=>walls.shift(),monotonicNow:()=>steady.shift(),...query})).code,"UNCLOSED_KLINE");
  assert.equal(calls,0);
});

test("historical read rejects wall or monotonic discontinuities even after closure",async()=>{
  for(const [wallChange,steadyChange] of [[101,0],[-1,1],[1,-1]]){
    let wall=resultAt,steady=10;
    const market={serverTime:async()=>({ok:true,data:{serverTime:resultAt},fetchedAt:wall}),historicalKlines:async()=>{
      wall+=wallChange;steady+=steadyChange;return {ok:true,data:bars(),fetchedAt:wall}
    }};
    assert.deepEqual(await readHistoricalKlines({market,now:()=>wall,monotonicNow:()=>steady,...query}),{ok:false,code:"INVALID_CLOCK",retryAfterMs:null});
  }
});

test("historical read discloses conservative calibration bounds for page lineage",async()=>{
  let wall=resultAt,steady=0;
  const market={serverTime:async()=>{steady=95;return {ok:true,data:{serverTime:resultAt+10},fetchedAt:wall}},historicalKlines:async()=>({ok:true,data:bars(),fetchedAt:wall})};
  const result=await readHistoricalKlines({market,now:()=>wall,monotonicNow:()=>steady,...query});
  assert.equal(result.ok,true);
  assert.deepEqual(result.clockEvidence,{serverTime:resultAt+10,startedAt:resultAt,finishedAt:resultAt+95,uncertaintyMs:85});
});

test("historical read retains sampled calibration lineage against mutable port responses",async()=>{
  const clockData={serverTime:resultAt};
  const market={
    serverTime:async()=>({ok:true,data:clockData,fetchedAt:resultAt}),
    historicalKlines:async q=>{
      // Lineage records the sampled server time, not an object shared across an await.
      clockData.serverTime=end-1;
      return {ok:true,data:bars(),fetchedAt:resultAt};
    }
  };
  const result=await readHistoricalKlines({market,now:()=>resultAt,monotonicNow:()=>0,...query});
  assert.equal(result.ok,true);
  assert.deepEqual(result.query,{...query,limit:2});
  assert.equal(result.clockEvidence.serverTime,resultAt);
});

test("historical request identity cannot be mutated across the port",async()=>{
  const market={serverTime:async()=>({ok:true,data:{serverTime:resultAt},fetchedAt:resultAt}),
    historicalKlines:async q=>{q.symbol="ETHUSDT";return {ok:true,data:bars(),fetchedAt:resultAt}}};
  assert.equal((await readHistoricalKlines({market,now:()=>resultAt,monotonicNow:()=>0,...query})).ok,false);
});
