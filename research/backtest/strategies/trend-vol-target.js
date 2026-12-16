import {computeAtr,computeDonchian,computeEma,extractSeries,getPrice} from "./indicators.js";

const DEFAULT_PARAMS=Object.freeze({
  entryN:40,
  exitN:20,
  fastEma:20,
  slowEma:60,
  atrPeriod:14,
  targetVol:0.02,
  capWeight:0.35,
  maxPositions:3
});

export const trendVolTargetStrategy=Object.freeze({
  id:"trend_vol_target",
  description:"Donchian breakout + EMA trend filter + inverse ATR volatility targeting",
  defaultParams:DEFAULT_PARAMS,
  paramGrid:[
    {...DEFAULT_PARAMS},
    {...DEFAULT_PARAMS,entryN:34,exitN:17},
    {...DEFAULT_PARAMS,entryN:48,exitN:24},
    {...DEFAULT_PARAMS,fastEma:16,slowEma:50},
    {...DEFAULT_PARAMS,targetVol:0.017,capWeight:0.30},
    {...DEFAULT_PARAMS,targetVol:0.024,capWeight:0.40}
  ],
  computeTargetWeights(ctx){
    const p={...DEFAULT_PARAMS,...(ctx.params||{})};
    const minBars=Math.max(p.entryN,p.slowEma,p.atrPeriod)+2;
    const candidates=[];

    for(const symbol of ctx.universe){
      const bars=ctx.historyBySymbol[symbol];
      if(!bars||bars.length<minBars)continue;
      const closes=extractSeries(bars,"close");
      if(closes.length<minBars)continue;

      const close=closes[closes.length-1];
      const fast=computeEma(closes,p.fastEma);
      const slow=computeEma(closes,p.slowEma);
      const donEntry=computeDonchian(bars,p.entryN);
      const donExit=computeDonchian(bars,p.exitN);
      const atr=computeAtr(bars,p.atrPeriod);
      if(fast===null||slow===null||!donEntry||!donExit||atr===null||!(atr>0))continue;

      const isHeld=(ctx.currentWeights[symbol]||0)>0;
      const breakout=close>donEntry.high&&fast>slow;
      const holdAlive=isHeld&&close>donExit.low&&fast>=slow;

      if(breakout||holdAlive){
        const atrPct=atr/close;
        const weight=Math.min(p.capWeight,p.targetVol/atrPct);
        const score=(close-donEntry.high)/atr;
        candidates.push({symbol,weight,score});
      }
    }

    candidates.sort((a,b)=>(b.score-a.score)||a.symbol.localeCompare(b.symbol));
    const chosen=candidates.slice(0,p.maxPositions);
    const total=chosen.reduce((acc,c)=>acc+c.weight,0);
    const scale=total>1?1/total:1;

    const out={};
    for(const c of chosen){
      const w=c.weight*scale;
      if(w>0)out[c.symbol]=w;
    }
    return out;
  }
});
