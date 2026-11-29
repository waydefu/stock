import {createBinanceRest} from "../server/market/binance-rest.js";
import {readMarketSnapshot} from "../server/market/application.js";
import {readHistoricalKlines} from "../server/market/klines.js";
import {readHistoricalRange} from "../server/market/history-range.js";
import {readExchangeRules} from "../server/market/exchange-rules.js";
import {createBinanceStream} from "../server/market/binance-stream.js";
const now=()=>Date.now(),monotonicNow=()=>performance.now();
const market=createBinanceRest({transport:globalThis.fetch,now,monotonicNow});
const [mode="snapshot",...extra]=process.argv.slice(2);
let result;
if(extra.length)result={ok:false,code:"INVALID_SMOKE_MODE"};
else if(mode==="snapshot")result=await readMarketSnapshot({market,now,monotonicNow});
else if(mode==="history"){
  // Five already closed UTC 1m bars; leave one full minute of margin.
  const endTime=Math.floor(now()/60000)*60000-60000;
  result=await readHistoricalKlines({market,now,monotonicNow,symbol:"BTCUSDT",interval:"1m",startTime:endTime-300000,endTime});
}else if(mode==="history-range"){
  // Explicit 120-bar two-page history smoke; no open candle or silent retry.
  const endTime=Math.floor(now()/60000)*60000-60000;
  result=await readHistoricalRange({market,now,monotonicNow,symbol:"BTCUSDT",interval:"1m",startTime:endTime-120*60000,endTime});
}else if(mode==="rules")result=await readExchangeRules({market,now,monotonicNow,symbol:"BTCUSDT"});
else if(mode==="stream"){
  const stream=createBinanceStream({transport:url=>new WebSocket(url),now,monotonicNow,market});
  result=await stream.read("BTCUSDT",{maxTrades:2});
}else result={ok:false,code:"INVALID_SMOKE_MODE"};
console.log(JSON.stringify(result,null,2));
if(!result.ok)process.exitCode=1;
