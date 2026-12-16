const DAY_MS=86400000;

export const BARS_PER_YEAR=Object.freeze({
  "4h":2190,
  "1d":365
});

export function computeMetrics({
  equityCurve,
  trades,
  feesPaid=0,
  slippagePaid=0,
  grossProfit=0,
  grossLoss=0,
  interval="4h",
  totalNotionalTraded=0,
  initialCapital=1000
}){
  const barsPerYear=BARS_PER_YEAR[interval]||2190;
  const tradeCount=Array.isArray(trades)?trades.length:0;
  const turnover=initialCapital>0?totalNotionalTraded/initialCapital:0;

  if(!Array.isArray(equityCurve)||equityCurve.length===0||initialCapital<=0){
    return {
      totalReturnPct:0,
      netCagr:0,
      sharpe:0,
      maxDrawdownPct:0,
      calmar:0,
      maxTimeUnderWaterDays:0,
      profitFactor:0,
      tradeCount,
      turnover,
      feeDragPct:0
    };
  }

  const first=equityCurve[0];
  const last=equityCurve[equityCurve.length-1];
  const endEquity=last.equity;
  const totalReturnPct=(endEquity/initialCapital-1)*100;

  const elapsedYears=(last.timestampMs-first.timestampMs)/(365*DAY_MS);
  let netCagr=0;
  if(elapsedYears>0){
    if(endEquity<=0){
      netCagr=-100;
    }else{
      netCagr=(Math.pow(endEquity/initialCapital,1/elapsedYears)-1)*100;
    }
  }

  const returns=[];
  for(let i=1;i<equityCurve.length;i++){
    const prev=equityCurve[i-1].equity;
    const curr=equityCurve[i].equity;
    if(prev>0&&Number.isFinite(curr)){
      returns.push(curr/prev-1);
    }
  }

  let sharpe=0;
  if(returns.length>=30){
    const mean=returns.reduce((a,b)=>a+b,0)/returns.length;
    const variance=returns.reduce((acc,r)=>acc+(r-mean)*(r-mean),0)/(returns.length-1);
    const std=Math.sqrt(variance);
    if(std>0&&Number.isFinite(std)){
      sharpe=(mean/std)*Math.sqrt(barsPerYear);
    }
  }

  let peakEquity=first.equity;
  let peakTimeMs=first.timestampMs;
  let maxDrawdownPct=0;
  let maxTuwMs=0;

  for(const pt of equityCurve){
    if(pt.equity>=peakEquity){
      maxTuwMs=Math.max(maxTuwMs,pt.timestampMs-peakTimeMs);
      peakEquity=pt.equity;
      peakTimeMs=pt.timestampMs;
    }else if(peakEquity>0){
      const dd=((peakEquity-pt.equity)/peakEquity)*100;
      if(dd>maxDrawdownPct)maxDrawdownPct=dd;
    }
  }
  // Include unrecovered tail.
  maxTuwMs=Math.max(maxTuwMs,last.timestampMs-peakTimeMs);
  const maxTimeUnderWaterDays=maxTuwMs/DAY_MS;

  const calmar=maxDrawdownPct>0?netCagr/maxDrawdownPct:0;

  let profitFactor=0;
  if(grossLoss>0){
    profitFactor=grossProfit/grossLoss;
  }else if(grossProfit>0){
    profitFactor=999.99;
  }

  const totalCost=feesPaid+slippagePaid;
  let feeDragPct=0;
  if(totalCost>0){
    feeDragPct=grossProfit>0
      ?Math.min(999.99,(totalCost/grossProfit)*100)
      :Math.min(999.99,(totalCost/initialCapital)*100);
  }

  return {
    totalReturnPct,
    netCagr,
    sharpe,
    maxDrawdownPct,
    calmar,
    maxTimeUnderWaterDays,
    profitFactor,
    tradeCount,
    turnover,
    feeDragPct
  };
}
