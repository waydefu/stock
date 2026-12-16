import {BACKTEST_MODES,buildContext,deepFreeze,validateTargetWeights} from "./contract.js";
import {runBacktest} from "./engine.js";

const INTERVAL_MS={
  "4h":4*3600000,
  "1d":24*3600000
};

function weightsEqual(a,b){
  const ka=Object.keys(a).sort();
  const kb=Object.keys(b).sort();
  if(ka.length!==kb.length)return false;
  for(let i=0;i<ka.length;i++){
    if(ka[i]!==kb[i]||a[ka[i]]!==b[kb[i]])return false;
  }
  return true;
}

export function runGoldenParityCheck({
  strategy,
  panelRows,
  universeRows=[],
  splitsLock,
  splitName="VALIDATION",
  unlockHoldout=false,
  mode=BACKTEST_MODES.SPOT_LONG_ONLY,
  interval="4h",
  initialCapital=1000,
  feeBps=20,
  slippageBps=10,
  minNotionalUsdt=10,
  lotStep=1e-6,
  params=null,
  maxBars=500
}){
  const split=splitsLock?.splits?.[splitName];
  if(!split)throw new Error(`INVALID_SPLIT: ${splitName}`);
  if(splitName==="LOCKED_HOLDOUT"&&!unlockHoldout&&!splitsLock.holdout_unlocked){
    const err=new Error(`HOLDOUT_LOCKED: ${splitName}`);
    err.code="HOLDOUT_LOCKED";
    throw err;
  }
  const intervalMs=INTERVAL_MS[interval];
  const isPerp=mode===BACKTEST_MODES.RESEARCH_ONLY_PERP_1X;

  // Limit split bars to maxBars while preserving all pre-split warmup bars (< split.start_ms).
  const splitTimes=[...new Set(
    (panelRows||[])
      .filter(r=>(!r.interval||r.interval===interval)&&r.open_time_ms>=split.start_ms&&r.close_time_ms<split.end_ms)
      .map(r=>r.open_time_ms)
  )].sort((a,b)=>a-b);
  const keptTimes=splitTimes.slice(0,maxBars);
  const cutoffEndMs=keptTimes.length>0?keptTimes[keptTimes.length-1]+intervalMs:split.end_ms;
  const boundedPanel=(panelRows||[]).filter(
    r=>(!r.interval||r.interval===interval)&&r.close_time_ms<cutoffEndMs
  );
  const boundedSplit={
    ...splitsLock,
    splits:{
      ...splitsLock.splits,
      [splitName]:{...split,end_ms:cutoffEndMs}
    }
  };

  // Run 1: Backtest engine recording emitted target weights per bar.
  const engineTargets=[];
  const spyStrategy={
    id:strategy.id,
    defaultParams:strategy.defaultParams,
    computeTargetWeights(ctx){
      const w=strategy.computeTargetWeights(ctx);
      engineTargets.push({asOfCloseMs:ctx.asOfCloseMs,weights:w});
      return w;
    }
  };
  const engineRes=runBacktest({
    strategy:spyStrategy,
    panelRows:boundedPanel,
    universeRows,
    splitsLock:boundedSplit,
    splitName,
    unlockHoldout,
    mode,
    interval,
    initialCapital,
    feeBps,
    slippageBps,
    minNotionalUsdt,
    lotStep,
    params
  });

  // Run 2: Independent minimal Stage-2 target-position reference loop.
  const bySymbol=new Map();
  const sortedBySymbol=new Map();
  for(const row of boundedPanel){
    if(!bySymbol.has(row.symbol)){
      bySymbol.set(row.symbol,new Map());
      sortedBySymbol.set(row.symbol,[]);
    }
    const frozen=deepFreeze({...row});
    bySymbol.get(row.symbol).set(row.open_time_ms,frozen);
    sortedBySymbol.get(row.symbol).push(frozen);
  }
  for(const list of sortedBySymbol.values()){
    list.sort((a,b)=>a.open_time_ms-b.open_time_ms);
  }

  const uniMap=new Map();
  for(const row of universeRows||[]){
    if(!uniMap.has(row.as_of_month)){
      uniMap.set(row.as_of_month,{selected:[],statusBySymbol:new Map()});
    }
    const b=uniMap.get(row.as_of_month);
    b.statusBySymbol.set(row.symbol,row.status);
    if(row.status==="SELECTED")b.selected.push(row.symbol);
  }
  for(const b of uniMap.values())b.selected.sort();

  let refCash=initialCapital;
  let refFeesPaid=0;
  const refQty=new Map();
  const refLastPrice=new Map();
  let pending=null;
  let weightMismatches=0;
  let targetCursor=0;

  const floorLot=q=>q<=0?0:Math.floor(q/lotStep+1e-12)*lotStep;
  const mKey=ms=>new Date(ms).toISOString().slice(0,7);

  for(let i=0;i<keptTimes.length;i++){
    const tOpen=keptTimes[i];
    const tClose=tOpen+intervalMs-1;
    const month=mKey(tOpen);

    if(pending){
      if(tOpen===pending.intendedOpenMs){
        let eqOpen=refCash;
        const refPrices=new Map();
        for(const s of new Set([...refQty.keys(),...Object.keys(pending.weights)])){
          const b=bySymbol.get(s)?.get(tOpen);
          const op=b?(isPerp?b.perp_open:b.spot_open):null;
          const rp=(Number.isFinite(op)&&op>0)?op:refLastPrice.get(s);
          if(Number.isFinite(rp)&&rp>0){
            refPrices.set(s,rp);
            refLastPrice.set(s,rp);
          }
        }
        for(const [s,q] of refQty.entries()){
          eqOpen+=q*(refPrices.get(s)??refLastPrice.get(s)??0);
        }

        const syms=[...new Set([...refQty.keys(),...Object.keys(pending.weights)])].sort();
        const orders=[];
        for(const s of syms){
          const tw=pending.weights[s]??0;
          const cq=refQty.get(s)||0;
          const rp=refPrices.get(s);
          if(!Number.isFinite(rp)||rp<=0)continue;
          const dn=eqOpen*tw-cq*rp;
          if(Math.abs(dn)>=minNotionalUsdt)orders.push({s,tw,cq,dn});
        }
        orders.sort((a,b)=>(a.dn<0?0:1)-(b.dn<0?0:1)||a.s.localeCompare(b.s));

        for(const o of orders){
          const b=bySymbol.get(o.s)?.get(tOpen);
          const op=b?(isPerp?b.perp_open:b.spot_open):null;
          if(!Number.isFinite(op)||op<=0)continue;
          const isBuy=o.dn>0;
          const fp=isBuy?op*(1+slippageBps/10000):op*(1-slippageBps/10000);
          let dq;
          if(o.tw===0&&Math.abs(o.cq*fp)>=minNotionalUsdt){
            dq=-o.cq;
          }else{
            let aq=floorLot(Math.abs(o.dn)/fp);
            if(isBuy&&!isPerp){
              aq=Math.min(aq,floorLot(Math.max(0,refCash)/(fp*(1+feeBps/10000))));
            }
            if(aq<=0||aq*fp<minNotionalUsdt)continue;
            dq=isBuy?aq:-aq;
          }
          const fee=Math.abs(dq)*fp*(feeBps/10000);
          refCash-=dq*fp+fee;
          refFeesPaid+=fee;
          const nq=(refQty.get(o.s)||0)+dq;
          if(Math.abs(nq)<lotStep*0.5)refQty.delete(o.s);
          else refQty.set(o.s,nq);
        }
      }
      pending=null;
    }

    for(const [s,bars] of sortedBySymbol.entries()){
      const b=bySymbol.get(s)?.get(tOpen);
      const cp=b?(isPerp?b.perp_close:b.spot_close):null;
      if(Number.isFinite(cp)&&cp>0)refLastPrice.set(s,cp);
    }

    if(isPerp){
      for(const [s,q] of refQty.entries()){
        if(q===0)continue;
        const b=bySymbol.get(s)?.get(tOpen);
        if(b&&b.funding_settled_in_bar!==null&&b.funding_settled_in_bar!==undefined){
          const mp=Number.isFinite(b.perp_close)&&b.perp_close>0?b.perp_close:refLastPrice.get(s);
          if(Number.isFinite(mp)&&mp>0)refCash-=q*mp*b.funding_settled_in_bar;
        }
      }
    }

    const nextOpen=tOpen+intervalMs;
    const nextMonth=mKey(nextOpen);
    for(const [s,q] of [...refQty.entries()]){
      if(q===0)continue;
      const b=bySymbol.get(s)?.get(tOpen);
      if(!b)continue;
      const sb=sortedBySymbol.get(s)||[];
      const isLast=i<keptTimes.length-1&&sb.length>0&&sb[sb.length-1].open_time_ms===tOpen&&nextOpen<cutoffEndMs;
      const cs=uniMap.get(month)?.statusBySymbol.get(s);
      const ns=uniMap.get(nextMonth)?.statusBySymbol.get(s);
      const nm=i<keptTimes.length-1&&!bySymbol.get(s)?.has(nextOpen);
      const trans=(nextMonth!==month&&(ns==="DELISTED"||ns==="MIGRATED"))||cs==="DELISTED"||cs==="MIGRATED";
      if(isLast||(trans&&(nextMonth!==month||nm))){
        const eb=isPerp?b.perp_close:b.spot_close;
        if(Number.isFinite(eb)&&eb>0){
          const ef=q>0?eb*(1-(slippageBps+50)/10000):eb*(1+(slippageBps+50)/10000);
          const fee=Math.abs(q)*ef*(feeBps/10000);
          refCash-=-q*ef+fee;
          refFeesPaid+=fee;
          refQty.delete(s);
        }
      }
    }

    let eqClose=refCash;
    for(const [s,q] of refQty.entries()){
      eqClose+=q*(refLastPrice.get(s)??0);
    }

    if(i<keptTimes.length-1){
      const activeUni=uniMap.get(month)?.selected||[];
      const curW={};
      if(eqClose>0){
        for(const [s,q] of refQty.entries()){
          const p=refLastPrice.get(s)??0;
          if(q!==0&&p>0)curW[s]=(q*p)/eqClose;
        }
      }
      const hist={};
      for(const s of new Set([...activeUni,"BTCUSDT",...refQty.keys()])){
        const sb=sortedBySymbol.get(s);
        if(!sb)continue;
        const f=sb.filter(x=>x.close_time_ms<=tClose).slice(-350);
        if(f.length>0)hist[s]=f;
      }
      const btcHist=(sortedBySymbol.get("BTCUSDT")||[]).filter(x=>x.close_time_ms<=tClose).slice(-350);
      const ctx=buildContext({
        asOfCloseMs:tClose,
        interval,
        universe:activeUni,
        historyBySymbol:hist,
        btcHistory:btcHist,
        currentWeights:curW,
        params:params??strategy.defaultParams??null,
        alreadyFiltered:true
      });
      const out=strategy.computeTargetWeights(ctx);
      const val=validateTargetWeights(out,{universe:activeUni,mode});
      const eng=engineTargets[targetCursor++];
      if(!eng||eng.asOfCloseMs!==tClose||!weightsEqual(eng.weights,out)){
        weightMismatches+=1;
      }
      pending={intendedOpenMs:nextOpen,weights:val.weights};
    }
  }

  let refFinalEquity=refCash;
  for(const [s,q] of refQty.entries()){
    refFinalEquity+=q*(refLastPrice.get(s)??0);
  }
  const engFinalEquity=engineRes.equityCurve.length>0
    ?engineRes.equityCurve[engineRes.equityCurve.length-1].equity
    :initialCapital;
  const engFeesPaid=engineRes.trades.reduce((acc,t)=>acc+t.fee,0);

  const equityDiffBps=initialCapital>0?(Math.abs(refFinalEquity-engFinalEquity)/initialCapital)*10000:0;
  const feeDiffBps=initialCapital>0?(Math.abs(refFeesPaid-engFeesPaid)/initialCapital)*10000:0;
  const maxDiffBps=Math.max(equityDiffBps,feeDiffBps);

  return {
    passed:weightMismatches===0&&maxDiffBps<=1,
    barsChecked:keptTimes.length,
    weightMismatches,
    equityDiffBps,
    feeDiffBps,
    maxDiffBps,
    engineFinalEquity:engFinalEquity,
    referenceFinalEquity:refFinalEquity
  };
}
