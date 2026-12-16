import {computeDonchian,computeEma,computeZScore,extractSeries} from "./indicators.js";

const DEFAULT_PARAMS=Object.freeze({
  entryN:30,
  exitN:15,
  fastEma:20,
  slowEma:60,
  zWindow:30,
  fundingOverheatZ:1.5,
  oiSurgeZ:1.5,
  capWeight:0.35,
  maxPositions:3
});

function computeOiDeltaSeries(bars){
  const deltas=[];
  for(let i=1;i<bars.length;i++){
    const prev=bars[i-1].sum_open_interest_value;
    const curr=bars[i].sum_open_interest_value;
    if(typeof prev==="number"&&typeof curr==="number"&&Number.isFinite(prev)&&Number.isFinite(curr)&&prev>0){
      deltas.push((curr-prev)/prev);
    }else{
      deltas.push(null);
    }
  }
  return deltas;
}

export const fundingOiCrowdingFilterStrategy=Object.freeze({
  id:"funding_oi_crowding_filter",
  description:"Donchian/EMA trend core gated by rolling funding rate and open interest crowding z-scores",
  defaultParams:DEFAULT_PARAMS,
  paramGrid:[
    {...DEFAULT_PARAMS},
    {...DEFAULT_PARAMS,entryN:25,exitN:12},
    {...DEFAULT_PARAMS,entryN:36,exitN:18},
    {...DEFAULT_PARAMS,fundingOverheatZ:1.2,oiSurgeZ:1.2},
    {...DEFAULT_PARAMS,fundingOverheatZ:1.8,oiSurgeZ:1.8},
    {...DEFAULT_PARAMS,capWeight:0.30,zWindow:25}
  ],
  computeTargetWeights(ctx){
    const p={...DEFAULT_PARAMS,...(ctx.params||{})};
    const minBars=Math.max(p.entryN,p.slowEma,p.zWindow)+2;
    const candidates=[];

    for(const symbol of ctx.universe){
      const bars=ctx.historyBySymbol[symbol];
      if(!bars||bars.length<minBars)continue;
      const closes=extractSeries(bars,"close");
      if(closes.length<minBars)continue;

      const close=closes[closes.length-1];
      const prevClose=closes[closes.length-2];
      const priceUp=close>prevClose;

      const fast=computeEma(closes,p.fastEma);
      const slow=computeEma(closes,p.slowEma);
      const donEntry=computeDonchian(bars,p.entryN);
      const donExit=computeDonchian(bars,p.exitN);
      if(fast===null||slow===null||!donEntry||!donExit)continue;

      const fundingSeries=bars.map(b=>b.funding_rate);
      const fundingZ=computeZScore(fundingSeries,p.zWindow,10);
      const oiDeltas=computeOiDeltaSeries(bars);
      const oiZ=computeZScore(oiDeltas,p.zWindow,10);
      const latestFunding=bars[bars.length-1].funding_rate;

      const isOverheated=priceUp&&fundingZ!==null&&fundingZ>p.fundingOverheatZ&&oiZ!==null&&oiZ>p.oiSurgeZ;
      const isExtremeFundingOnly=priceUp&&oiZ===null&&fundingZ!==null&&fundingZ>p.fundingOverheatZ+0.5;
      const isHeld=(ctx.currentWeights[symbol]||0)>0;

      const breakoutEntry=close>donEntry.high&&fast>slow&&!isOverheated&&!isExtremeFundingOnly;
      const flushRecovery=typeof latestFunding==="number"&&latestFunding<0&&priceUp&&fast>=slow&&close>donExit.low;
      const holdAlive=isHeld&&close>donExit.low&&fast>=slow;

      if(breakoutEntry||flushRecovery||holdAlive){
        let weight=p.capWeight;
        if(isHeld&&isOverheated){
          weight*=0.5;
        }else if(isHeld&&isExtremeFundingOnly){
          weight*=0.75;
        }else if(fundingZ!==null&&fundingZ>=0.5&&!flushRecovery){
          weight*=0.75;
        }
        const score=close/closes[closes.length-1-p.entryN]-1;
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
