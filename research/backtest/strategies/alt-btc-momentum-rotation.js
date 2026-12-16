import {computeEma,extractSeries} from "./indicators.js";

const INTERVAL_MS={
  "4h":4*3600000,
  "1d":24*3600000
};

const DEFAULT_PARAMS=Object.freeze({
  rebalanceBars:42,
  lookbackBars:42,
  btcFastEma:20,
  btcSlowEma:60,
  topK:2,
  minMom:0
});

export const altBtcMomentumRotationStrategy=Object.freeze({
  id:"alt_btc_momentum_rotation",
  description:"Periodic dual-momentum rotation (ALT/USDT and ALT/BTC) gated by BTC Risk-On regime",
  defaultParams:DEFAULT_PARAMS,
  paramGrid:[
    {...DEFAULT_PARAMS},
    {...DEFAULT_PARAMS,rebalanceBars:36,lookbackBars:36},
    {...DEFAULT_PARAMS,rebalanceBars:50,lookbackBars:50},
    {...DEFAULT_PARAMS,btcFastEma:16,btcSlowEma:50},
    {...DEFAULT_PARAMS,btcFastEma:24,btcSlowEma:72},
    {...DEFAULT_PARAMS,topK:3}
  ],
  computeTargetWeights(ctx){
    const p={...DEFAULT_PARAMS,...(ctx.params||{})};
    const btcCloses=extractSeries(ctx.btcHistory,"close");
    if(btcCloses.length<Math.max(p.btcSlowEma,p.lookbackBars+1))return {};

    const btcClose=btcCloses[btcCloses.length-1];
    const btcFast=computeEma(btcCloses,p.btcFastEma);
    const btcSlow=computeEma(btcCloses,p.btcSlowEma);
    if(btcFast===null||btcSlow===null)return {};

    // Immediate Risk-Off retreat on any bar.
    if(!(btcClose>btcSlow&&btcFast>btcSlow)){
      return {};
    }

    const intervalMs=INTERVAL_MS[ctx.interval]||INTERVAL_MS["4h"];
    const lastBtcBar=ctx.btcHistory[ctx.btcHistory.length-1];
    const barSlot=Math.floor(lastBtcBar.open_time_ms/intervalMs);
    const heldKeys=Object.keys(ctx.currentWeights||{});

    if(barSlot%p.rebalanceBars!==0&&heldKeys.length>0){
      const clean={};
      let sum=0;
      const allowed=new Set([...ctx.universe,"BTCUSDT"]);
      for(const [sym,w] of Object.entries(ctx.currentWeights)){
        if(allowed.has(sym)&&Number.isFinite(w)&&w>0){
          clean[sym]=w;
          sum+=w;
        }
      }
      if(sum>1){
        for(const sym of Object.keys(clean))clean[sym]/=sum;
      }
      return clean;
    }

    const candidates=[];
    for(const symbol of ctx.universe){
      if(symbol==="BTCUSDT")continue;
      const bars=ctx.historyBySymbol[symbol];
      if(!bars||bars.length<p.lookbackBars+1)continue;

      const latest=bars[bars.length-1];
      const prior=bars[bars.length-1-p.lookbackBars];
      const usdtNow=latest.spot_close;
      const usdtPrev=prior.spot_close;
      const altBtcNow=latest.alt_btc_close;
      const altBtcPrev=prior.alt_btc_close;

      if(!(usdtNow>0&&usdtPrev>0&&altBtcNow>0&&altBtcPrev>0))continue;
      const usdtMom=usdtNow/usdtPrev-1;
      const btcRelMom=altBtcNow/altBtcPrev-1;
      if(usdtMom>p.minMom&&btcRelMom>0){
        candidates.push({symbol,score:0.5*usdtMom+0.5*btcRelMom});
      }
    }

    candidates.sort((a,b)=>(b.score-a.score)||a.symbol.localeCompare(b.symbol));
    const chosen=candidates.slice(0,p.topK);
    if(chosen.length===0)return {};

    const w=1/p.topK;
    const out={};
    for(const c of chosen){
      out[c.symbol]=w;
    }
    return out;
  }
});
