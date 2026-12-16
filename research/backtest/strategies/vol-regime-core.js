import {
  computeDonchian,
  computeEma,
  computeRealizedVol,
  computeZScore,
  extractSeries
} from "./indicators.js";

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

export function isEntryCrowded(bars,closes,params){
  if(closes.length<2)return false;
  const priceUp=closes[closes.length-1]>closes[closes.length-2];
  if(!priceUp)return false;

  const fundingSeries=bars.map(b=>b.funding_rate);
  const fundingZ=computeZScore(fundingSeries,params.zWindow,10);
  const oiDeltas=computeOiDeltaSeries(bars);
  const oiZ=computeZScore(oiDeltas,params.zWindow,10);

  const isOverheated=fundingZ!==null&&fundingZ>params.fundingOverheatZ&&oiZ!==null&&oiZ>params.oiSurgeZ;
  const isExtremeFundingOnly=oiZ===null&&fundingZ!==null&&fundingZ>params.fundingOverheatZ+0.5;
  return isOverheated||isExtremeFundingOnly;
}

export function checkBtcRegime(ctx,params,{requireStrictFast=false,maxBtcBarVol=null}={}){
  const btcCloses=extractSeries(ctx.btcHistory,"close");
  const needed=Math.max(params.btcSlowEma,maxBtcBarVol!==null?params.volWindow+2:0);
  if(btcCloses.length<needed)return false;

  const btcClose=btcCloses[btcCloses.length-1];
  const btcFast=computeEma(btcCloses,params.btcFastEma);
  const btcSlow=computeEma(btcCloses,params.btcSlowEma);
  if(btcFast===null||btcSlow===null)return false;

  const fastOk=requireStrictFast?(btcFast>btcSlow):(btcFast>=btcSlow);
  if(!(btcClose>btcSlow&&fastOk))return false;

  if(maxBtcBarVol!==null){
    const btcVol=computeRealizedVol(btcCloses,params.volWindow);
    if(btcVol===null||btcVol>maxBtcBarVol)return false;
  }
  return true;
}

export function allocateVolManagedWeights(ctx,params,{requireAltBtc=false}={}){
  const minBars=Math.max(params.entryN,params.volWindow,params.zWindow)+2;
  const symbols=new Set([...(ctx.universe||[])]);
  if((ctx.btcHistory?.length||0)>0)symbols.add("BTCUSDT");

  const candidates=[];
  for(const symbol of symbols){
    const bars=ctx.historyBySymbol[symbol];
    if(!bars||bars.length<minBars)continue;
    const closes=extractSeries(bars,"close");
    if(closes.length<minBars)continue;

    const close=closes[closes.length-1];
    const donEntry=computeDonchian(bars,params.entryN);
    const donExit=computeDonchian(bars,params.exitN);
    const barVol=computeRealizedVol(closes,params.volWindow);
    if(!donEntry||!donExit||barVol===null)continue;

    const curW=ctx.currentWeights?.[symbol]??0;
    const isHeld=curW>0;

    let eligible=false;
    if(isHeld){
      eligible=close>donExit.low;
    }else if(close>donEntry.high){
      let altBtcOk=true;
      if(requireAltBtc&&symbol!=="BTCUSDT"){
        const nowAltBtc=bars[bars.length-1].alt_btc_close;
        const prevAltBtc=bars[bars.length-1-params.entryN]?.alt_btc_close;
        altBtcOk=typeof nowAltBtc==="number"&&typeof prevAltBtc==="number"&&prevAltBtc>0&&(nowAltBtc/prevAltBtc-1)>=0;
      }
      if(altBtcOk&&!isEntryCrowded(bars,closes,params)){
        eligible=true;
      }
    }

    if(eligible){
      const retN=close/closes[closes.length-1-params.entryN]-1;
      const score=retN/Math.max(barVol,1e-6);
      candidates.push({symbol,score,barVol});
    }
  }

  if(candidates.length===0)return {};
  candidates.sort((a,b)=>(b.score-a.score)||a.symbol.localeCompare(b.symbol));
  let chosen=candidates.slice(0,params.maxPositions);

  const barsPerYear=ctx.interval==="1d"?365:2190;
  const targetBarVol=params.targetAnnVol/Math.sqrt(barsPerYear);
  const portBarVol=chosen.reduce((acc,c)=>acc+c.barVol,0)/chosen.length;
  const gross=Math.min(params.maxGross,targetBarVol/Math.max(portBarVol,1e-6));

  if(gross<params.minGrossFloor){
    return {};
  }

  // Small-account slot concentration: avoid splitting below minSlotWeight.
  const desiredWeights={};
  if(chosen.length===2&&gross/2<params.minSlotWeight){
    chosen=[chosen[0]];
  }
  if(chosen.length===1){
    desiredWeights[chosen[0].symbol]=Math.min(params.maxGross,Math.max(params.minSlotWeight,gross));
  }else{
    const perSlot=gross/chosen.length;
    for(const c of chosen){
      desiredWeights[c.symbol]=perSlot;
    }
  }

  // Deadband hysteresis on held positions; full exits and new entries execute immediately.
  const out={};
  let sum=0;
  for(const [symbol,desiredW] of Object.entries(desiredWeights)){
    const curW=ctx.currentWeights?.[symbol]??0;
    const w=(curW>0&&desiredW>0&&Math.abs(desiredW-curW)<params.deadband)?curW:desiredW;
    if(w>0){
      out[symbol]=w;
      sum+=w;
    }
  }

  const maxCap=Math.min(params.maxGross,1.0);
  if(sum>maxCap){
    const scale=maxCap/sum;
    for(const sym of Object.keys(out)){
      out[sym]*=scale;
    }
  }
  return out;
}
