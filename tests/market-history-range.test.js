import test from "node:test";
import assert from "node:assert/strict";
import {MAX_HISTORY_BARS,MAX_HISTORY_PAGES,planHistoricalRange,readHistoricalRange} from "../server/market/history-range.js";
import {createBinanceRest} from "../server/market/binance-rest.js";

const start=1699999980000,duration=60000;
const query=(count=250)=>({symbol:"BTCUSDT",interval:"1m",startTime:start,endTime:start+count*duration});
const bar=at=>[at,"100.00000000","102.00000000","99.00000000","101.00000000","2.00000000",at+duration-1,"200.00000000",2,"1.00000000","100.00000000","0"];
const makeRows=q=>Array.from({length:q.limit},(_,i)=>bar(q.startTime+i*duration));
function fixture(count=250){
  const input=query(count),calls=[];
  let wall=input.endTime+10000,steady=0;
  const advance=(delta=5)=>{wall+=delta;steady+=delta};
  const market={
    serverTime:async()=>{calls.push({kind:"clock"});advance();return {ok:true,data:{serverTime:wall},fetchedAt:wall}},
    historicalKlines:async q=>{calls.push({kind:"page",...q});advance();return {ok:true,data:makeRows(q),fetchedAt:wall}}
  };
  return {input,calls,market,now:()=>wall,monotonicNow:()=>steady,advance,jumpWall:delta=>{wall+=delta}};
}
function read(f){return readHistoricalRange({market:f.market,now:f.now,monotonicNow:f.monotonicNow,...f.input})}

const rejectWithoutEvidence=(r,code)=>{
  assert.equal(r.ok,false);
  assert.equal(r.code,code);
  for(const key of ["evidence","pages","coverage"])assert.equal(Object.hasOwn(r,key),false);
};

test("aligned bounded range uses fixed exhaustive pages before any I/O",async()=>{
  assert.equal(MAX_HISTORY_BARS,1000);assert.equal(MAX_HISTORY_PAGES,10);
  const p=planHistoricalRange(query(201));
  assert.equal(p.ok,true);
  assert.deepEqual(p.query,{...query(201),limit:201});
  assert.deepEqual(p.pages,[
    {...query(100),limit:100},
    {...query(200),startTime:start+100*duration,limit:100},
    {...query(201),startTime:start+200*duration,limit:1}
  ]);
  assert.equal(planHistoricalRange(query(1000)).pages.length,10);
  const f=fixture();
  for(const [patch,code] of [
    [{symbol:"BTCUSDT&limit=100"},"UNSUPPORTED_SYMBOL"],
    [{interval:"constructor"},"UNSUPPORTED_INTERVAL"],
    [{interval:"1M"},"UNSUPPORTED_INTERVAL"],
    [{startTime:start+1},"INVALID_KLINE_RANGE"],
    [{endTime:start},"INVALID_KLINE_RANGE"],
    [{endTime:start+1001*duration},"KLINE_RANGE_TOO_LARGE"],
    [{endTime:"1700000000000"},"INVALID_KLINE_RANGE"],
    [{startTime:-1},"INVALID_KLINE_RANGE"]
  ])rejectWithoutEvidence(await readHistoricalRange({market:f.market,now:f.now,monotonicNow:f.monotonicNow,...f.input,...patch}),code);
  assert.equal(f.calls.length,0);
});

test("full range preflight and each page yield exact atomic chronological coverage",async()=>{
  const f=fixture(),r=await read(f);
  assert.equal(r.ok,true);assert.equal(r.kind,"HISTORICAL_RANGE");assert.equal(r.mode,"PUBLIC_READ_ONLY");
  assert.deepEqual(f.calls.map(c=>c.kind),["clock","clock","page","clock","page","clock","page"]);
  assert.deepEqual(f.calls.filter(c=>c.kind==="page").map(c=>c.limit),[100,100,50]);
  assert.deepEqual(r.coverage,{expectedBars:250,receivedBars:250,pageCount:3,complete:true,startTime:f.input.startTime,endTime:f.input.endTime,firstOpenTime:f.input.startTime,lastCloseTime:f.input.endTime-1});
  assert.equal(r.evidence.length,250);assert.equal(r.pages.length,3);
  assert.equal(r.preflight.serverTime>=f.input.endTime,true);
  assert.equal(r.fetchedAt,r.pages.at(-1).fetchedAt);
  for(const [i,e] of r.evidence.entries()){
    assert.equal(e.openTime,start+i*duration);assert.equal(e.closeTime,e.openTime+duration-1);
    assert.equal(e.sequence,String(e.openTime));assert.equal(e.source,"binance-spot-public-rest");
    assert.equal(e.quality,"HISTORICAL_CLOSED");assert.equal(e.expiresAt,null);
    assert.equal(e.fetchedAt,r.pages[Math.floor(i/100)].fetchedAt);
  }
  for(const [i,p] of r.pages.entries()){
    assert.equal(p.index,i);assert.equal(p.clockEvidence.serverTime>=p.endTime,true);
    assert.equal(p.clockEvidence.uncertaintyMs,p.clockUncertaintyMs);
    if(i>0)assert.equal(p.fetchedAt>=r.pages[i-1].fetchedAt,true);
  }
});

test("whole range closure is certified before page one; unknown or uncertain clocks stop",async()=>{
  const f=fixture();
  f.market.serverTime=async()=>{f.calls.push({kind:"clock"});return {ok:true,data:{serverTime:query(250).endTime-1},fetchedAt:f.now()}};
  // Set both sampling clocks just before end; old pages are closed, full requested range isn't.
  f.jumpWall(-10001);
  rejectWithoutEvidence(await read(f),"UNCLOSED_KLINE");assert.deepEqual(f.calls,[{kind:"clock"}]);
  f.calls.length=0;f.market.serverTime=async()=>{f.calls.push({kind:"clock"});f.advance(2001);return {ok:true,data:{serverTime:f.now()},fetchedAt:f.now()}};
  rejectWithoutEvidence(await read(f),"CLOCK_UNCERTAIN");assert.deepEqual(f.calls,[{kind:"clock"}]);
  f.calls.length=0;f.market.serverTime=async()=>null;
  rejectWithoutEvidence(await read(f),"INVALID_RESPONSE");assert.equal(f.calls.length,0);
});

test("second-page gap, duplicate, bad decimal and overlong page never publish partial evidence",async()=>{
  for(const [edit,code] of [
    [(rows)=>rows.slice(1),"KLINE_GAP"],
    [(rows,q)=>[bar(q.startTime-duration),...rows.slice(1)],"KLINE_GAP"],
    [(rows)=>[rows[0],rows[0],...rows.slice(2)],"DUPLICATE_KLINE"],
    [(rows)=>{rows[0][1]="1e9";return rows},"INVALID_KLINE"],
    [(rows,q)=>[...rows,bar(q.endTime)],"INVALID_RESPONSE"]
  ]){
    const f=fixture(),original=f.market.historicalKlines;let pages=0;
    f.market.historicalKlines=async q=>{const r=await original(q);if(++pages===2)r.data=edit(r.data,q);return r};
    rejectWithoutEvidence(await read(f),code);assert.equal(pages,2);
    assert.equal(f.calls.filter(c=>c.kind==="clock").length,3);
  }
});

test("page failures preserve sanitized stable errors and stop without retries",async()=>{
  for(const r of [{ok:false,code:"RATE_LIMITED",retryAfterMs:5000},{ok:false,code:"IP_BANNED",retryAfterMs:8000},null,{ok:false,code:{bad:"secret"}},{ok:false,code:"RATE_LIMITED",retryAfterMs:-1}]){
    const f=fixture(),original=f.market.historicalKlines;let pages=0;
    f.market.historicalKlines=async q=>{if(++pages===2)return r;return original(q)};
    const result=await read(f),code=typeof r?.code==="string"&&r.retryAfterMs>=0?r.code:"INVALID_RESPONSE";
    rejectWithoutEvidence(result,code);assert.equal(pages,2);
    if(code!=="INVALID_RESPONSE")assert.equal(result.retryAfterMs,r.retryAfterMs);
  }
});

test("cross-page wall drift and missing monotonic clock fail closed",async()=>{
  const f=fixture(),original=f.market.historicalKlines;let pages=0;
  f.market.historicalKlines=async q=>{const r=await original(q);if(++pages===2)f.jumpWall(10000);return r};
  rejectWithoutEvidence(await read(f),"INVALID_CLOCK");assert.equal(pages,2);
  const g=fixture();rejectWithoutEvidence(await readHistoricalRange({market:g.market,now:g.now,...g.input}),"INVALID_PORT");assert.equal(g.calls.length,0);
});

test("small per-page clock drifts cannot accumulate across the full range",async()=>{
  const f=fixture(),original=f.market.historicalKlines;let pages=0;
  // Each page has a fresh clock anchor and drifts only 60 ms; the range anchor
  // must still fail after cumulative drift reaches 120 ms across two pages.
  f.market.historicalKlines=async q=>{pages++;f.jumpWall(60);return original(q)};
  rejectWithoutEvidence(await read(f),"INVALID_CLOCK");assert.equal(pages,2);
});

test("individually plausible but regressing venue samples between pages fail closed",async()=>{
  const f=fixture(),original=f.market.serverTime;let clocks=0;
  f.market.serverTime=async()=>{const r=await original();if(++clocks===3)r.data.serverTime-=20;return r};
  rejectWithoutEvidence(await read(f),"INVALID_CLOCK");assert.equal(f.calls.filter(c=>c.kind==="page").length,2);
});

test("max range uses ten bounded sequential pages and no arbitrary query expansion",async()=>{
  const f=fixture(1000),r=await readHistoricalRange({market:f.market,now:f.now,monotonicNow:f.monotonicNow,...f.input,limit:999999,pageSize:999999});
  assert.equal(r.ok,true);assert.equal(r.evidence.length,1000);assert.equal(r.pages.length,10);
  assert.equal(f.calls.length,21);assert.ok(f.calls.filter(c=>c.kind==="page").every(c=>c.limit===100));
});

test("fixed public REST composition retains inclusive API end and rejects second-page partial rows",async()=>{
  const input=query(101),time=input.endTime+10000,seen=[];let cut=false;
  const market=createBinanceRest({now:()=>time,monotonicNow:()=>0,transport:async(url,opts)=>{
    seen.push([url,opts]);
    if(url.pathname==="/api/v3/time")return new Response(JSON.stringify({serverTime:time}));
    const q={startTime:Number(url.searchParams.get("startTime")),limit:Number(url.searchParams.get("limit"))};
    return new Response(JSON.stringify(cut&&q.limit===1?[]:makeRows(q)));
  }});
  const invoke=()=>readHistoricalRange({market,now:()=>time,monotonicNow:()=>0,...input});
  assert.equal((await invoke()).ok,true);
  for(const [url,opts] of seen){assert.equal(url.origin,"https://data-api.binance.vision");assert.equal(opts.method,"GET");assert.equal(opts.credentials,"omit")}
  const pages=seen.map(([url])=>url).filter(url=>url.pathname==="/api/v3/klines");
  assert.equal(pages[0].searchParams.get("endTime"),String(start+100*duration-1));
  assert.equal(pages[1].searchParams.get("startTime"),String(start+100*duration));
  assert.equal(pages[1].searchParams.get("endTime"),String(input.endTime-1));
  cut=true;rejectWithoutEvidence(await invoke(),"KLINE_GAP");
});
