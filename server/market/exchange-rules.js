import {SOURCE,validSymbol,validTimestamp,checkClock,failure} from "./contract.js";

// Current public Spot exchangeInfo is an observation, not an effective-from rule history.
// https://developers.binance.com/docs/binance-spot-api-docs/filters
// https://developers.binance.com/docs/binance-spot-api-docs/rest-api/general-endpoints
export const RULES_MAX_AGE_MS=60000;
const MAX_CLOCK_UNCERTAINTY_MS=2000;
const MAX_CLOCK_DRIFT_MS=100;
const SCOPE="STATIC_LIMIT_CONSTRAINTS_ONLY";
const STATUS=new Set(["TRADING","HALT","BREAK","CANCEL_ONLY"]);
const STATIC_FILTERS=new Set(["PRICE_FILTER","LOT_SIZE","MIN_NOTIONAL","NOTIONAL"]);
const SYMBOL_FILTERS=new Set([...STATIC_FILTERS,"PERCENT_PRICE","PERCENT_PRICE_BY_SIDE","ICEBERG_PARTS","MARKET_LOT_SIZE","MAX_NUM_ORDERS","MAX_NUM_ALGO_ORDERS","MAX_NUM_ICEBERG_ORDERS","MAX_POSITION","TRAILING_DELTA","MAX_NUM_ORDER_LISTS","MAX_NUM_ORDER_AMENDS"]);
const EXCHANGE_FILTERS=new Set(["EXCHANGE_MAX_NUM_ORDERS","EXCHANGE_MAX_NUM_ALGO_ORDERS","EXCHANGE_MAX_NUM_ICEBERG_ORDERS","EXCHANGE_MAX_NUM_ORDER_LISTS"]);
const record=v=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
const precision=v=>Number.isSafeInteger(v)&&v>=0&&v<=18;
const token=v=>typeof v==="string"&&v===v.trim()&&/^[A-Z][A-Z0-9_]{0,63}$/.test(v);
const compareText=(a,b)=>a<b?-1:a>b?1:0;

// BigInt arithmetic is exact for every supported price/quantity/notional. Decimal
// token bounds avoid unbounded parsing/exponentiation. Trailing zeros are retained
// in source evidence, but do not add mathematical precision.
function decimal(v){
  if(typeof v!=="string"||v.length>64||v!==v.trim()||!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v))return null;
  const [whole,fraction=""]=v.split(".");
  const frac=fraction.replace(/0+$/,"");
  return {n:BigInt(whole+frac),scale:frac.length};
}
const positive=v=>{const d=decimal(v);return d&&d.n>0n};
const scaled=(d,s)=>d.n*(10n**BigInt(s-d.scale));
function compare(a,b){const s=Math.max(a.scale,b.scale),x=scaled(a,s),y=scaled(b,s);return x<y?-1:x>y?1:0}
function multiple(a,b){const s=Math.max(a.scale,b.scale);return scaled(a,s)%scaled(b,s)===0n}
function hasGridPoint(lo,hi,step){
  if(hi.n===0n)return true; // Disabled price upper bound.
  const scale=Math.max(lo.scale,hi.scale,step.scale),unit=scaled(step,scale);
  const lower=scaled(lo,scale),upper=scaled(hi,scale);
  const first=lower===0n?unit:((lower+unit-1n)/unit)*unit;
  return first<=upper;
}
function formatDecimal(d){
  let s=d.n.toString();if(!d.scale)return s;
  s=s.padStart(d.scale+1,"0");
  return `${s.slice(0,-d.scale)}.${s.slice(-d.scale)}`.replace(/0+$/,"").replace(/\.$/,"");
}
function normalizeFilterList(value,allowed){
  if(!Array.isArray(value)||value.length>32)return failure("INVALID_FILTER");
  const seen=new Set(),filters=[];
  for(const item of value){
    if(!record(item)||!token(item.filterType))return failure("INVALID_FILTER");
    if(!allowed.has(item.filterType))return failure("UNSUPPORTED_FILTER");
    if(seen.has(item.filterType))return failure("DUPLICATE_FILTER");
    seen.add(item.filterType);
    const keys=Object.keys(item).sort(compareText);
    if(keys.length>16||keys.some(k=>k!==k.trim()||!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(k)))return failure("INVALID_FILTER");
    // Nonstatic filter payloads are opaque scalar evidence only, never passed to
    // an evaluator as executable text or treated as satisfied by static checks.
    for(const k of keys){
      if(k==="filterType")continue;
      const v=item[k];
      if(!(typeof v==="boolean"||validTimestamp(v)||decimal(v)))return failure("INVALID_FILTER");
    }
    if(!STATIC_FILTERS.has(item.filterType)&&!validNonstaticFilter(item))return failure("INVALID_FILTER");
    filters.push(Object.freeze(Object.fromEntries(keys.map(k=>[k,item[k]]))));
  }
  filters.sort((a,b)=>compareText(a.filterType,b.filterType));
  return {ok:true,filters:Object.freeze(filters)};
}
function exactFields(filter,required){
  return required.every(k=>Object.hasOwn(filter,k))&&Object.keys(filter).every(k=>k==="filterType"||required.includes(k));
}
// Check documented metadata shape without evaluating any nonstatic rule.
function validNonstaticFilter(f){
  const countKeys={ICEBERG_PARTS:"limit",MAX_NUM_ORDERS:"maxNumOrders",MAX_NUM_ALGO_ORDERS:"maxNumAlgoOrders",MAX_NUM_ICEBERG_ORDERS:"maxNumIcebergOrders",MAX_NUM_ORDER_LISTS:"maxNumOrderLists",MAX_NUM_ORDER_AMENDS:"maxNumOrderAmends",EXCHANGE_MAX_NUM_ORDERS:"maxNumOrders",EXCHANGE_MAX_NUM_ALGO_ORDERS:"maxNumAlgoOrders",EXCHANGE_MAX_NUM_ICEBERG_ORDERS:"maxNumIcebergOrders",EXCHANGE_MAX_NUM_ORDER_LISTS:"maxNumOrderLists"};
  const count=countKeys[f.filterType];
  if(count)return exactFields(f,[count])&&validTimestamp(f[count]);
  const increasing=(lo,hi)=>positive(lo)&&positive(hi)&&compare(decimal(lo),decimal(hi))<=0;
  switch(f.filterType){
    case "PERCENT_PRICE":return exactFields(f,["multiplierUp","multiplierDown","avgPriceMins"])&&validTimestamp(f.avgPriceMins)&&increasing(f.multiplierDown,f.multiplierUp);
    case "PERCENT_PRICE_BY_SIDE":return exactFields(f,["bidMultiplierUp","bidMultiplierDown","askMultiplierUp","askMultiplierDown","avgPriceMins"])&&validTimestamp(f.avgPriceMins)&&increasing(f.bidMultiplierDown,f.bidMultiplierUp)&&increasing(f.askMultiplierDown,f.askMultiplierUp);
    case "MARKET_LOT_SIZE":return exactFields(f,["minQty","maxQty","stepSize"])&&decimal(f.minQty)&&positive(f.maxQty)&&decimal(f.stepSize)&&compare(decimal(f.minQty),decimal(f.maxQty))<=0;
    case "MAX_POSITION":return exactFields(f,["maxPosition"])&&decimal(f.maxPosition);
    case "TRAILING_DELTA":{
      const keys=["minTrailingAboveDelta","maxTrailingAboveDelta","minTrailingBelowDelta","maxTrailingBelowDelta"];
      return exactFields(f,keys)&&keys.every(k=>validTimestamp(f[k]))&&f.minTrailingAboveDelta<=f.maxTrailingAboveDelta&&f.minTrailingBelowDelta<=f.maxTrailingBelowDelta;
    }
    default:return false;
  }
}
function validateStaticFilters(filters,basePrecision,quotePrecision){
  const byType=new Map(filters.map(filter=>[filter.filterType,filter]));
  const p=byType.get("PRICE_FILTER"),q=byType.get("LOT_SIZE"),min=byType.get("MIN_NOTIONAL"),range=byType.get("NOTIONAL");
  if(!p||!q||(!min&&!range))return failure("MISSING_REQUIRED_FILTER");
  if(!exactFields(p,["minPrice","maxPrice","tickSize"])||!decimal(p.minPrice)||!decimal(p.maxPrice)||!positive(p.tickSize))return failure("INVALID_FILTER");
  const lo=decimal(p.minPrice),hi=decimal(p.maxPrice),tick=decimal(p.tickSize);
  // Binance permits 0 for individual price bounds. A disabled tick, however,
  // is outside this conservative fixed-increment research contract.
  if((hi.n>0n&&compare(lo,hi)>0)||!hasGridPoint(lo,hi,tick)||tick.scale>quotePrecision||lo.scale>quotePrecision||hi.scale>quotePrecision)return failure("INVALID_FILTER");
  if(!exactFields(q,["minQty","maxQty","stepSize"])||![q.minQty,q.maxQty,q.stepSize].every(positive))return failure("INVALID_FILTER");
  const qlo=decimal(q.minQty),qhi=decimal(q.maxQty),step=decimal(q.stepSize);
  if(compare(qlo,qhi)>0||!hasGridPoint(qlo,qhi,step)||[qlo,qhi,step].some(v=>v.scale>basePrecision))return failure("INVALID_FILTER");
  if(min&&(!exactFields(min,["minNotional","applyToMarket","avgPriceMins"])||!positive(min.minNotional)||typeof min.applyToMarket!=="boolean"||!validTimestamp(min.avgPriceMins)))return failure("INVALID_FILTER");
  if(range&&(!exactFields(range,["minNotional","maxNotional","applyMinToMarket","applyMaxToMarket","avgPriceMins"])||!positive(range.minNotional)||!positive(range.maxNotional)||typeof range.applyMinToMarket!=="boolean"||typeof range.applyMaxToMarket!=="boolean"||!validTimestamp(range.avgPriceMins)||compare(decimal(range.minNotional),decimal(range.maxNotional))>0))return failure("INVALID_FILTER");
  if(min&&range&&compare(decimal(min.minNotional),decimal(range.maxNotional))>0)return failure("INVALID_FILTER");
  return {ok:true,price:p,lot:q,min,range};
}
export function normalizeExchangeRules(symbol,data,fetchedAt,toleranceMs=0){
  if(!validSymbol(symbol))return failure("UNSUPPORTED_SYMBOL");
  if(!validTimestamp(fetchedAt)||!validTimestamp(fetchedAt+RULES_MAX_AGE_MS)||!validTimestamp(toleranceMs)||toleranceMs>MAX_CLOCK_UNCERTAINTY_MS)return failure("INVALID_CLOCK");
  if(!record(data)||data.timezone!=="UTC"||!Array.isArray(data.symbols)||data.symbols.length!==1||!Array.isArray(data.exchangeFilters))return failure("INVALID_RESPONSE");
  const r=data.symbols[0];
  if(!record(r)||r.symbol!==symbol||r.quoteAsset!=="USDT"||r.baseAsset!==symbol.slice(0,-4)||!STATUS.has(r.status)||typeof r.isSpotTradingAllowed!=="boolean"||!precision(r.baseAssetPrecision)||!precision(r.quoteAssetPrecision)||!Array.isArray(r.orderTypes)||r.orderTypes.length<1||r.orderTypes.length>32)return failure("INVALID_SYMBOL_RULES");
  const orderTypes=[...r.orderTypes];
  if(!orderTypes.every(token)||new Set(orderTypes).size!==orderTypes.length)return failure("INVALID_SYMBOL_RULES");
  if(r.status!=="TRADING")return failure("SYMBOL_NOT_TRADING");
  if(!r.isSpotTradingAllowed)return failure("SPOT_DISABLED");
  if(!orderTypes.includes("LIMIT"))return failure("LIMIT_DISABLED");
  const symbolFilters=normalizeFilterList(r.filters,SYMBOL_FILTERS);
  if(!symbolFilters.ok)return symbolFilters;
  const exchangeFilters=normalizeFilterList(data.exchangeFilters,EXCHANGE_FILTERS);
  if(!exchangeFilters.ok)return exchangeFilters;
  const staticChecks=validateStaticFilters(symbolFilters.filters,r.baseAssetPrecision,r.quoteAssetPrecision);
  if(!staticChecks.ok)return staticChecks;
  const rules=Object.freeze({symbol,status:r.status,baseAsset:r.baseAsset,quoteAsset:r.quoteAsset,baseAssetPrecision:r.baseAssetPrecision,quoteAssetPrecision:r.quoteAssetPrecision,orderTypes:Object.freeze(orderTypes.sort(compareText)),isSpotTradingAllowed:r.isSpotTradingAllowed,filters:symbolFilters.filters,exchangeFilters:exchangeFilters.filters});
  // Exact, deterministic content identity for this schema; not an exchange
  // supplied revision, hash, signature, or proof of historical effectiveness.
  const ruleVersion="exchange-rules-v1:"+JSON.stringify(rules);
  return {ok:true,evidence:Object.freeze({schemaVersion:1,venue:"BINANCE",marketType:"SPOT",source:SOURCE,kind:"EXCHANGE_RULES",symbol,eventAt:null,observedAt:fetchedAt,fetchedAt,expiresAt:fetchedAt+RULES_MAX_AGE_MS,quality:"OBSERVED",clockUncertaintyMs:toleranceMs,ruleVersion,rules,scope:SCOPE})};
}
function revalidateEvidence(e){
  if(!record(e)||e.schemaVersion!==1||e.venue!=="BINANCE"||e.marketType!=="SPOT"||e.source!==SOURCE||e.kind!=="EXCHANGE_RULES"||e.eventAt!==null||e.observedAt!==e.fetchedAt||e.quality!=="OBSERVED"||e.scope!==SCOPE||!record(e.rules)||!validTimestamp(e.clockUncertaintyMs))return null;
  const normalized=normalizeExchangeRules(e.symbol,{timezone:"UTC",symbols:[e.rules],exchangeFilters:e.rules.exchangeFilters},e.fetchedAt,e.clockUncertaintyMs);
  if(!normalized.ok||normalized.evidence.ruleVersion!==e.ruleVersion||normalized.evidence.expiresAt!==e.expiresAt)return null;
  return normalized.evidence;
}
// Static LIMIT compatibility for research only. Dynamic price bands, exchange
// and account limits, other order types, fees, funds and execution rules are
// not evaluated. Even success is explicitly NOT permission or an order intent.
export function validateLimitOrder(evidence,candidate,evaluatedAt){
  const e=revalidateEvidence(evidence);
  if(!e)return failure("INVALID_RULE_EVIDENCE");
  if(!validTimestamp(evaluatedAt)||evaluatedAt<e.fetchedAt||!validTimestamp(evaluatedAt+e.clockUncertaintyMs))return failure("INVALID_CLOCK");
  if(evaluatedAt+e.clockUncertaintyMs>=e.expiresAt)return failure("STALE_RULES");
  if(!record(candidate)||Object.keys(candidate).length!==3||!Object.hasOwn(candidate,"symbol")||!Object.hasOwn(candidate,"price")||!Object.hasOwn(candidate,"quantity"))return failure("INVALID_ORDER_VALUES");
  if(candidate.symbol!==e.symbol)return failure("RULE_SYMBOL_MISMATCH");
  if(!positive(candidate.price)||!positive(candidate.quantity))return failure("INVALID_ORDER_VALUES");
  const price=decimal(candidate.price),quantity=decimal(candidate.quantity);
  const checks=validateStaticFilters(e.rules.filters,e.rules.baseAssetPrecision,e.rules.quoteAssetPrecision);
  const p=checks.price,q=checks.lot;
  const lo=decimal(p.minPrice),hi=decimal(p.maxPrice),tick=decimal(p.tickSize);
  if((lo.n>0n&&compare(price,lo)<0)||(hi.n>0n&&compare(price,hi)>0))return failure("PRICE_RANGE");
  if(price.scale>e.rules.quoteAssetPrecision||!multiple(price,tick))return failure("PRICE_TICK");
  if(compare(quantity,decimal(q.minQty))<0||compare(quantity,decimal(q.maxQty))>0)return failure("QUANTITY_RANGE");
  if(quantity.scale>e.rules.baseAssetPrecision||!multiple(quantity,decimal(q.stepSize)))return failure("QUANTITY_STEP");
  const notional={n:price.n*quantity.n,scale:price.scale+quantity.scale};
  for(const f of [checks.min,checks.range])if(f&&compare(notional,decimal(f.minNotional))<0)return failure("MIN_NOTIONAL");
  if(checks.range&&compare(notional,decimal(checks.range.maxNotional))>0)return failure("MAX_NOTIONAL");
  const unvalidatedFilterTypes=[...e.rules.filters.filter(f=>!STATIC_FILTERS.has(f.filterType)),...e.rules.exchangeFilters].map(f=>f.filterType).sort(compareText);
  return {ok:true,scope:SCOPE,executionAllowed:false,ruleVersion:e.ruleVersion,notional:formatDecimal(notional),unvalidatedFilterTypes};
}
function portFailure(r){
  if(!token(r.code)||!(r.retryAfterMs==null||validTimestamp(r.retryAfterMs)))return failure("INVALID_RESPONSE");
  return failure(r.code,r.retryAfterMs??null);
}
// The adapter is injected by the composition root. Both endpoints use the same
// bounded, unauthenticated REST adapter; no direct network or fallback here.
export async function readExchangeRules({market,now,monotonicNow,symbol}={}){
  if(!validSymbol(symbol))return failure("UNSUPPORTED_SYMBOL");
  if(!market||typeof market.serverTime!=="function"||typeof market.exchangeInfo!=="function"||typeof now!=="function"||typeof monotonicNow!=="function")return failure("INVALID_PORT");
  let firstWall=null,firstMono=null,previousWall=0,previousMono=0;
  const sample=()=>{
    try{
      const t=now(),m=monotonicNow();
      if(!validTimestamp(t)||t<previousWall||!Number.isFinite(m)||m<previousMono||m>Number.MAX_SAFE_INTEGER)return null;
      if(firstWall===null){firstWall=t;firstMono=m}
      if(Math.abs((t-firstWall)-(m-firstMono))>MAX_CLOCK_DRIFT_MS)return null;
      previousWall=t;previousMono=m;
      return t;
    }catch{return null}
  };
  // Wall time may lag the monotonic projection by the allowed drift.
  // Round up and use the later time rather than extending freshness.
  const upperBound=wall=>Math.max(wall,firstWall+Math.ceil(previousMono-firstMono));
  const startedAt=sample();if(startedAt===null)return failure("INVALID_CLOCK");
  let clock;try{clock=await market.serverTime()}catch{return failure("PORT_ERROR")}
  const clockReceivedAt=sample();if(clockReceivedAt===null)return failure("INVALID_CLOCK");
  if(!record(clock)||typeof clock.ok!=="boolean")return failure("INVALID_RESPONSE");
  if(!clock.ok)return portFailure(clock);
  if(!validTimestamp(clock.fetchedAt)||clock.fetchedAt<startedAt||clock.fetchedAt>clockReceivedAt)return failure("INVALID_CLOCK");
  const clockEndUpper=upperBound(clockReceivedAt);
  if(previousMono-firstMono>MAX_CLOCK_UNCERTAINTY_MS)return failure("CLOCK_UNCERTAIN");
  const checked=checkClock(clock.data?.serverTime,startedAt,clockEndUpper);if(!checked.ok)return checked;
  const requestedAt=sample();if(requestedAt===null)return failure("INVALID_CLOCK");
  let r;try{r=await market.exchangeInfo(symbol)}catch{return failure("PORT_ERROR")}
  const receivedAt=sample();if(receivedAt===null)return failure("INVALID_CLOCK");
  if(!record(r)||typeof r.ok!=="boolean")return failure("INVALID_RESPONSE");
  if(!r.ok)return portFailure(r);
  if(!validTimestamp(r.fetchedAt)||r.fetchedAt<requestedAt||r.fetchedAt>receivedAt)return failure("INVALID_CLOCK");
  const normalized=normalizeExchangeRules(symbol,r.data,r.fetchedAt,checked.uncertaintyMs);if(!normalized.ok)return normalized;
  const evaluatedAt=sample();
  if(evaluatedAt===null)return failure("INVALID_CLOCK");
  const conservativeNow=upperBound(evaluatedAt)+checked.uncertaintyMs;
  if(!validTimestamp(conservativeNow))return failure("INVALID_CLOCK");
  if(conservativeNow>=normalized.evidence.expiresAt)return failure("STALE_RULES");
  return {...normalized,mode:"PUBLIC_READ_ONLY",evaluatedAt,clockUncertaintyMs:checked.uncertaintyMs};
}
