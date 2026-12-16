import {computeDonchian,computeEma,computeRealizedVol,extractSeries} from "./indicators.js";

const DEFAULT_PARAMS=Object.freeze({
  btcFastEma:20,
  btcSlowEma:60,
  maxBtcVol:0.06,
  volWindow:20,
  entryN:30,
  exitN:15,
  capWeight:0.5,
  maxPositions:2
});

export const regimeFilteredTrendStrategy=Object.freeze({
  id:"regime_filtered_trend",
  description:"Macro BTC trend/volatility Risk-On/Risk-Off filter with Donchian breakout",
  defaultParams:DEFAULT_PARAMS,
  paramGrid:[
    {...DEFAULT_PARAMS},
    {...DEFAULT_PARAMS,btcFastEma:16,btcSlowEma:50},
    {...DEFAULT_PARAMS,btcFastEma:24,btcSlowEma:72},
    {...DEFAULT_PARAMS,entryN:24,exitN:12},
    {...DEFAULT_PARAMS,entryN:36,exitN:18},
    {...DEFAULT_PARAMS,maxBtcVol:0.07}
  ],
  computeTargetWeights(ctx){
    const p={...DEFAULT_PARAMS,...(ctx.params||{})};
    const btcCloses=extractSeries(ctx.btcHistory,"close");
    if(btcCloses.length<Math.max(p.btcSlowEma,p.volWindow+2))return {};

    const btcClose=btcCloses[btcCloses.length-1];
    const btcFast=computeEma(btcCloses,p.btcFastEma);
    const btcSlow=computeEma(btcCloses,p.btcSlowEma);
    const btcVol=computeRealizedVol(btcCloses,p.volWindow);
    if(btcFast===null||btcSlow===null||btcVol===null)return {};

    const riskOn=btcClose>btcSlow&&btcFast>btcSlow&&btcVol<=p.maxBtcVol;
    if(!riskOn)return {};

    const minBars=p.entryN+2;
    const candidates=[];
    for(const symbol of ctx.universe){
      const bars=ctx.historyBySymbol[symbol];
      if(!bars||bars.length<minBars)continue;
      const closes=extractSeries(bars,"close");
      if(closes.length<minBars)continue;

      const close=closes[closes.length-1];
      const donEntry=computeDonchian(bars,p.entryN);
      const donExit=computeDonchian(bars,p.exitN);
      if(!donEntry||!donExit)continue;

      const isHeld=(ctx.currentWeights[symbol]||0)>0;
      if(close>donEntry.high||(isHeld&&close>donExit.low)){
        const mom=close/closes[closes.length-1-p.entryN]-1;
        candidates.push({symbol,score:mom});
      }
    }

    candidates.sort((a,b)=>(b.score-a.score)||a.symbol.localeCompare(b.symbol));
    const chosen=candidates.slice(0,p.maxPositions);
    if(chosen.length===0)return {};

    const perSlot=Math.min(p.capWeight,1/p.maxPositions);
    const out={};
    for(const c of chosen){
      out[c.symbol]=perSlot;
    }
    return out;
  }
});
