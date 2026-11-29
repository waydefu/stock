import test from "node:test";
import assert from "node:assert/strict";
import {normalizeExchangeRules,readExchangeRules,validateLimitOrder,RULES_MAX_AGE_MS} from "../server/market/exchange-rules.js";
const at=1700000000000;
function fixture(){return {timezone:"UTC",serverTime:at,exchangeFilters:[],symbols:[{symbol:"BTCUSDT",status:"TRADING",baseAsset:"BTC",quoteAsset:"USDT",baseAssetPrecision:8,quoteAssetPrecision:8,orderTypes:["LIMIT","MARKET"],isSpotTradingAllowed:true,filters:[
  {filterType:"PRICE_FILTER",minPrice:"0.01000000",maxPrice:"1000000.00000000",tickSize:"0.01000000"},
  {filterType:"LOT_SIZE",minQty:"0.00001000",maxQty:"1000.00000000",stepSize:"0.00001000"},
  {filterType:"MIN_NOTIONAL",minNotional:"5.00000000",applyToMarket:false,avgPriceMins:5},
  {filterType:"NOTIONAL",minNotional:"10.00000000",maxNotional:"10000.00000000",applyMinToMarket:false,applyMaxToMarket:false,avgPriceMins:5},
  {filterType:"PERCENT_PRICE_BY_SIDE",bidMultiplierUp:"1.2",bidMultiplierDown:"0.2",askMultiplierUp:"5",askMultiplierDown:"0.8",avgPriceMins:1},
  {filterType:"MAX_NUM_ORDERS",maxNumOrders:25}
]}]}}
const normalized=(data=fixture(),t=at,tolerance=0)=>normalizeExchangeRules("BTCUSDT",data,t,tolerance);
const check=(evidence,patch={},now=at)=>validateLimitOrder(evidence,{symbol:"BTCUSDT",price:"50000.00",quantity:"0.00020",...patch},now);
test("exchange rules retain source, immutable exact decimals, observation and content version",()=>{
  const data=fixture(),r=normalized(data);assert.equal(r.ok,true);
  const e=r.evidence;assert.equal(e.schemaVersion,1);assert.equal(e.kind,"EXCHANGE_RULES");assert.equal(e.venue,"BINANCE");assert.equal(e.marketType,"SPOT");assert.equal(e.source,"binance-spot-public-rest");assert.equal(e.eventAt,null);assert.equal(e.observedAt,at);assert.equal(e.fetchedAt,at);assert.equal(e.expiresAt,at+RULES_MAX_AGE_MS);
  assert.equal(e.rules.filters.find(f=>f.filterType==="PRICE_FILTER").tickSize,"0.01000000");
  assert.ok(Object.isFrozen(e)&&Object.isFrozen(e.rules)&&Object.isFrozen(e.rules.filters)&&Object.isFrozen(e.rules.filters[0]));
  data.symbols[0].filters.reverse();data.symbols[0].orderTypes.reverse();data.serverTime=at+10;
  assert.equal(normalized(data,at+10).evidence.ruleVersion,e.ruleVersion);
  data.symbols[0].filters.find(f=>f.filterType==="MAX_NUM_ORDERS").maxNumOrders=26;
  assert.notEqual(normalized(data).evidence.ruleVersion,e.ruleVersion);
  assert.equal(e.rules.filters.find(f=>f.filterType==="MAX_NUM_ORDERS").maxNumOrders,25);
});
test("exchangeInfo rejects malformed, mismatched, non-trading and non-spot data",()=>{
  assert.equal(normalizeExchangeRules("DOGEUSDT",fixture(),at).code,"UNSUPPORTED_SYMBOL");
  for(const [patch,code] of [[{symbol:"ETHUSDT"},"INVALID_SYMBOL_RULES"],[{baseAsset:"ETH"},"INVALID_SYMBOL_RULES"],[{quoteAsset:"BTC"},"INVALID_SYMBOL_RULES"],[{status:"HALT"},"SYMBOL_NOT_TRADING"],[{status:"BREAK"},"SYMBOL_NOT_TRADING"],[{status:"CANCEL_ONLY"},"SYMBOL_NOT_TRADING"],[{status:undefined},"INVALID_SYMBOL_RULES"],[{isSpotTradingAllowed:false},"SPOT_DISABLED"],[{isSpotTradingAllowed:1},"INVALID_SYMBOL_RULES"],[{orderTypes:["MARKET"]},"LIMIT_DISABLED"],[{baseAssetPrecision:9.5},"INVALID_SYMBOL_RULES"],[{quoteAssetPrecision:-1},"INVALID_SYMBOL_RULES"],[{orderTypes:Array(1)},"INVALID_SYMBOL_RULES"]]){
    const data=fixture();Object.assign(data.symbols[0],patch);assert.equal(normalized(data).code,code);
  }
  for(const data of [null,{}, {...fixture(),timezone:"GMT"},{...fixture(),symbols:[]},{...fixture(),symbols:[fixture().symbols[0],fixture().symbols[0]]},{...fixture(),exchangeFilters:null}])assert.equal(normalized(data).code,"INVALID_RESPONSE");
  for(const t of [-1,1.1,Number.MAX_SAFE_INTEGER])assert.equal(normalized(fixture(),t).code,"INVALID_CLOCK");
  assert.equal(normalized(fixture(),at,2001).code,"INVALID_CLOCK");
});
test("exchangeInfo rejects missing, ambiguous, malformed and unsupported filters",()=>{
  const mutate=fn=>{const data=fixture();fn(data.symbols[0].filters);return normalized(data).code};
  assert.equal(mutate(f=>f.splice(0,1)),"MISSING_REQUIRED_FILTER");
  assert.equal(mutate(f=>f.splice(1,1)),"MISSING_REQUIRED_FILTER");
  assert.equal(mutate(f=>f.splice(2,2)),"MISSING_REQUIRED_FILTER");
  assert.equal(mutate(f=>f.push({...f[0]})),"DUPLICATE_FILTER");
  assert.equal(mutate(f=>f.push({filterType:"UNKNOWN_FUTURE_RULE",min:"1"})),"UNSUPPORTED_FILTER");
  for(const patch of [{tickSize:"0"},{tickSize:"1e-2"},{tickSize:0.01},{tickSize:".01"},{tickSize:"01.00"},{tickSize:"0.000000001"},{minPrice:"1000001"},{maxPrice:"-1"},{unexpectedRule:"1"}])assert.equal(mutate(f=>Object.assign(f[0],patch)),"INVALID_FILTER");
  for(const patch of [{stepSize:"0"},{stepSize:"0.000000001"},{minQty:"0"},{maxQty:"0.000001"}])assert.equal(mutate(f=>Object.assign(f[1],patch)),"INVALID_FILTER");
  assert.equal(mutate(f=>{f[2].applyToMarket="false"}),"INVALID_FILTER");
  assert.equal(mutate(f=>{f[3].minNotional="10001"}),"INVALID_FILTER");
  assert.equal(mutate(f=>{f[2].minNotional="10001"}),"INVALID_FILTER");
});
test("static limit check uses exact arithmetic, intersects notional rules, and cannot authorize execution",()=>{
  const e=normalized().evidence;
  const accepted=check(e);assert.equal(accepted.ok,true);assert.equal(accepted.scope,"STATIC_LIMIT_CONSTRAINTS_ONLY");assert.equal(accepted.executionAllowed,false);assert.equal(accepted.notional,"10");
  assert.deepEqual(accepted.unvalidatedFilterTypes,["MAX_NUM_ORDERS","PERCENT_PRICE_BY_SIDE"]);
  for(const [patch,code] of [[{symbol:"ETHUSDT"},"RULE_SYMBOL_MISMATCH"],[{price:50000},"INVALID_ORDER_VALUES"],[{quantity:"0"},"INVALID_ORDER_VALUES"],[{price:"50000.001"},"PRICE_TICK"],[{quantity:"0.000201"},"QUANTITY_STEP"],[{quantity:"0.000001"},"QUANTITY_RANGE"],[{price:"1000001"},"PRICE_RANGE"],[{quantity:"1000.00001"},"QUANTITY_RANGE"],[{quantity:"0.00019"},"MIN_NOTIONAL"],[{quantity:"0.20001"},"MAX_NOTIONAL"]])assert.equal(check(e,patch).code,code);
  assert.equal(check(e,{quantity:"0.2"}).notional,"10000");
  // A zero lower/upper price bound is documented disabled; nonzero tick remains required.
  const data=fixture();Object.assign(data.symbols[0].filters[0],{minPrice:"0",maxPrice:"0",tickSize:"0.02"});const zeroBounds=normalized(data).evidence;
  assert.equal(check(zeroBounds,{price:"0.04",quantity:"250"}).ok,true);
  assert.equal(check(zeroBounds,{price:"0.03",quantity:"500"}).code,"PRICE_TICK");
  // Spot tick/step are multiples of zero, not relative to minPrice or minQty.
  data.symbols[0].filters[0].minPrice="0.01";const offset=normalized(data).evidence;
  assert.equal(check(offset,{price:"0.02",quantity:"500"}).ok,true);
  assert.equal(check(offset,{price:"0.03",quantity:"500"}).code,"PRICE_TICK");
});
test("stale, future and tampered rule evidence fail closed at use time",()=>{
  const e=normalized().evidence;
  assert.equal(check(e,{},at+RULES_MAX_AGE_MS-1).ok,true);
  assert.equal(check(e,{},at+RULES_MAX_AGE_MS).code,"STALE_RULES");
  assert.equal(check(e,{},at-1).code,"INVALID_CLOCK");
  const uncertain=normalized(fixture(),at,500).evidence;
  assert.equal(check(uncertain,{},at+RULES_MAX_AGE_MS-500).code,"STALE_RULES");
  for(const patch of [{source:"other"},{schemaVersion:2},{expiresAt:e.expiresAt+10},{ruleVersion:"forged"},{quality:"FRESH"},{rules:{...e.rules,baseAssetPrecision:0}}])assert.equal(check({...e,...patch}).code,"INVALID_RULE_EVIDENCE");
});
test("read-only port uses clock bounds and no retry/fallback",async()=>{
  let calls=[];
  const market={serverTime:async()=>{calls.push("time");return {ok:true,data:{serverTime:at},fetchedAt:at}},exchangeInfo:async s=>{calls.push(s);return {ok:true,data:fixture(),fetchedAt:at}}};
  const r=await readExchangeRules({market,now:()=>at,monotonicNow:()=>0,symbol:"BTCUSDT"});assert.equal(r.ok,true);assert.equal(r.mode,"PUBLIC_READ_ONLY");assert.deepEqual(calls,["time","BTCUSDT"]);
  calls=[];assert.equal((await readExchangeRules({market,now:()=>at,monotonicNow:()=>0,symbol:"BTCUSDT&x=1"})).code,"UNSUPPORTED_SYMBOL");assert.deepEqual(calls,[]);
  calls=[];market.serverTime=async()=>({ok:true,data:{serverTime:at+3000},fetchedAt:at});assert.equal((await readExchangeRules({market,now:()=>at,monotonicNow:()=>0,symbol:"BTCUSDT"})).code,"CLOCK_UNCERTAIN");assert.deepEqual(calls,[]);
  market.serverTime=async()=>({ok:true,data:{serverTime:at},fetchedAt:at});market.exchangeInfo=async()=>({ok:true,data:fixture(),fetchedAt:at+1});assert.equal((await readExchangeRules({market,now:()=>at,monotonicNow:()=>0,symbol:"BTCUSDT"})).code,"INVALID_CLOCK");
  market.exchangeInfo=async()=>({ok:false,code:"RATE_LIMITED",retryAfterMs:10000});assert.deepEqual(await readExchangeRules({market,now:()=>at,monotonicNow:()=>0,symbol:"BTCUSDT"}),{ok:false,code:"RATE_LIMITED",retryAfterMs:10000});
  market.exchangeInfo=async()=>null;assert.equal((await readExchangeRules({market,now:()=>at,monotonicNow:()=>0,symbol:"BTCUSDT"})).code,"INVALID_RESPONSE");
});

test("NOTIONAL-only, MIN_NOTIONAL-only and documented nonstatic metadata remain distinct",()=>{
  const data=fixture(),s=data.symbols[0];
  s.filters=s.filters.filter(f=>f.filterType!=="MIN_NOTIONAL");
  s.filters.push({filterType:"MARKET_LOT_SIZE",minQty:"0.00000000",maxQty:"10.00000000",stepSize:"0.00000000"},{filterType:"MAX_NUM_ORDER_LISTS",maxNumOrderLists:20},{filterType:"MAX_NUM_ORDER_AMENDS",maxNumOrderAmends:10});
  data.exchangeFilters.push({filterType:"EXCHANGE_MAX_NUM_ORDERS",maxNumOrders:1000});
  const e=normalized(data).evidence,r=check(e);assert.equal(r.ok,true);assert.equal(r.executionAllowed,false);
  assert.deepEqual(r.unvalidatedFilterTypes,["EXCHANGE_MAX_NUM_ORDERS","MARKET_LOT_SIZE","MAX_NUM_ORDERS","MAX_NUM_ORDER_AMENDS","MAX_NUM_ORDER_LISTS","PERCENT_PRICE_BY_SIDE"]);
  assert.equal(check(e,{orderType:"MARKET"}).code,"INVALID_ORDER_VALUES");
  const legacy=fixture();legacy.symbols[0].filters=legacy.symbols[0].filters.filter(f=>f.filterType!=="NOTIONAL");
  assert.equal(check(normalized(legacy).evidence,{quantity:"0.0001"}).notional,"5");
  assert.equal(check(e,{quantity:"0.0001"}).code,"MIN_NOTIONAL");
});
test("strict decimal tokens, nonstatic filter shape and impossible grids reject invalid data",()=>{
  const e=normalized().evidence;
  assert.equal(check(e,{price:"50000.00\n"}).code,"INVALID_ORDER_VALUES");
  assert.equal(check(e,{quantity:"0.00020\r"}).code,"INVALID_ORDER_VALUES");
  for(const mutate of [
    f=>{f[0].tickSize="0.01\n"},f=>{f[0].priceExponent=8},f=>{f[1].qtyExponent=8},f=>{f[3].notionalExponent=8},f=>{f[5].maxNumOrders="25"},f=>{delete f[5].maxNumOrders},
    f=>{f[4].bidMultiplierUp="0.1"},f=>Object.assign(f[0],{minPrice:"0.03",maxPrice:"0.04",tickSize:"0.05"}),
    f=>Object.assign(f[1],{minQty:"0.00003",maxQty:"0.00004",stepSize:"0.00005"})
  ]){const data=fixture();mutate(data.symbols[0].filters);assert.equal(normalized(data).code,"INVALID_FILTER");}
});
test("clock rollback and observed rules expiry during the read abort without publishing",async()=>{
  let t=at;
  const market={serverTime:async()=>({ok:true,data:{serverTime:at},fetchedAt:at}),exchangeInfo:async()=>{t--;return {ok:true,data:fixture(),fetchedAt:t}}};
  assert.equal((await readExchangeRules({market,now:()=>t,monotonicNow:()=>Math.max(0,t-at),symbol:"BTCUSDT"})).code,"INVALID_CLOCK");
  t=at;market.exchangeInfo=async()=>{t+=RULES_MAX_AGE_MS;return {ok:true,data:fixture(),fetchedAt:at}};
  assert.equal((await readExchangeRules({market,now:()=>t,monotonicNow:()=>Math.max(0,t-at),symbol:"BTCUSDT"})).code,"STALE_RULES");
});

test("exchange rule read requires monotonic clock and rejects wall forward jumps or monotonic rollback",async()=>{
  let wall=at,mono=0;
  const market={serverTime:async()=>({ok:true,data:{serverTime:at},fetchedAt:at}),exchangeInfo:async()=>{wall+=3500;mono+=10;return {ok:true,data:fixture(),fetchedAt:wall}}};
  assert.equal((await readExchangeRules({market,now:()=>wall,symbol:"BTCUSDT"})).code,"INVALID_PORT");
  assert.equal((await readExchangeRules({market,now:()=>wall,monotonicNow:()=>mono,symbol:"BTCUSDT"})).code,"INVALID_CLOCK");
  wall=at;mono=10;market.exchangeInfo=async()=>{wall+=100;mono--;return {ok:true,data:fixture(),fetchedAt:wall}};
  assert.equal((await readExchangeRules({market,now:()=>wall,monotonicNow:()=>mono,symbol:"BTCUSDT"})).code,"INVALID_CLOCK");
});

test("monotonic clock calibration rejects hidden RTT over two seconds",async()=>{
  let wall=at,mono=0,reads=0;
  const market={serverTime:async()=>{wall+=2000;mono+=2095;return {ok:true,data:{serverTime:at+1000},fetchedAt:wall}},exchangeInfo:async()=>{reads++;return {ok:true,data:fixture(),fetchedAt:wall}}};
  assert.equal((await readExchangeRules({market,now:()=>wall,monotonicNow:()=>mono,symbol:"BTCUSDT"})).code,"CLOCK_UNCERTAIN");
  assert.equal(reads,0);
});
test("exchange read rejects drift over 100ms and expires using the conservative upper clock bound",async()=>{
  let wall=at,mono=0;
  const market={serverTime:async()=>({ok:true,data:{serverTime:at},fetchedAt:at}),exchangeInfo:async()=>{wall+=101;return {ok:true,data:fixture(),fetchedAt:wall}}};
  assert.equal((await readExchangeRules({market,now:()=>wall,monotonicNow:()=>mono,symbol:"BTCUSDT"})).code,"INVALID_CLOCK");
  wall=at;mono=0;market.exchangeInfo=async()=>{wall+=RULES_MAX_AGE_MS-50;mono+=RULES_MAX_AGE_MS;return {ok:true,data:fixture(),fetchedAt:at}};
  assert.equal((await readExchangeRules({market,now:()=>wall,monotonicNow:()=>mono,symbol:"BTCUSDT"})).code,"STALE_RULES");
});
