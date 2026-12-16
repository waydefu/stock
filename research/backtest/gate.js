export const GO_THRESHOLDS=Object.freeze({
  minTrades1000:30,
  minTrades30:15,
  minSharpe:0.8,
  minCalmar:0.6,
  maxBtcDrawdownRatio:0.7,
  minSharpeBeatBtcDelta:0.25,
  maxDrawdownPct:25,
  maxTimeUnderWaterDays:180,
  minProfitFactor:1.25,
  maxFeeDragPct:35,
  minPlateauRuns:4,
  minPlateauPassRatio:0.75,
  plateauMinSharpe:0.6,
  maxParityDiffBps:1
});

export function evaluateTournamentGate({
  candidate1000,
  candidate30,
  btcBenchmark1000,
  plateauRuns=[],
  parityResult
}){
  const m1000=candidate1000?.metrics;
  const m30=candidate30?.metrics;
  const btc=btcBenchmark1000?.metrics;
  const failedCriteria=[];

  if(!m1000||!m30||!btc){
    return {
      verdict:"NO_GO",
      failedCriteria:["MISSING_RUN_RESULTS"],
      thresholds:GO_THRESHOLDS,
      summary:{passedCriteria:0,totalCriteria:13}
    };
  }

  if(!(m1000.tradeCount>=GO_THRESHOLDS.minTrades1000)){
    failedCriteria.push(`MIN_TRADES_1000 (${m1000.tradeCount} < ${GO_THRESHOLDS.minTrades1000})`);
  }
  if(!(m30.tradeCount>=GO_THRESHOLDS.minTrades30)){
    failedCriteria.push(`MIN_TRADES_30 (${m30.tradeCount} < ${GO_THRESHOLDS.minTrades30})`);
  }
  if(!(m1000.netCagr>0&&m1000.totalReturnPct>0)){
    failedCriteria.push(`POSITIVE_RETURN_1000 (CAGR=${m1000.netCagr.toFixed(2)}%, Ret=${m1000.totalReturnPct.toFixed(2)}%)`);
  }
  if(!(m30.netCagr>0&&m30.totalReturnPct>0)){
    failedCriteria.push(`POSITIVE_RETURN_30 (CAGR=${m30.netCagr.toFixed(2)}%, Ret=${m30.totalReturnPct.toFixed(2)}%)`);
  }
  if(!(m1000.sharpe>=GO_THRESHOLDS.minSharpe)){
    failedCriteria.push(`MIN_SHARPE (${m1000.sharpe.toFixed(3)} < ${GO_THRESHOLDS.minSharpe})`);
  }
  if(!(m1000.calmar>=GO_THRESHOLDS.minCalmar)){
    failedCriteria.push(`MIN_CALMAR (${m1000.calmar.toFixed(3)} < ${GO_THRESHOLDS.minCalmar})`);
  }

  const beatsBtcDrawdown=m1000.maxDrawdownPct<=GO_THRESHOLDS.maxBtcDrawdownRatio*btc.maxDrawdownPct;
  const beatsBtcSharpe=m1000.sharpe>=btc.sharpe+GO_THRESHOLDS.minSharpeBeatBtcDelta;
  if(!(beatsBtcDrawdown||beatsBtcSharpe)){
    failedCriteria.push(
      `BEAT_BTC_RISK_ADJUSTED (DD=${m1000.maxDrawdownPct.toFixed(2)}% vs 0.7*BTC=${(0.7*btc.maxDrawdownPct).toFixed(2)}%, Sharpe=${m1000.sharpe.toFixed(3)} vs BTC+0.25=${(btc.sharpe+0.25).toFixed(3)})`
    );
  }

  if(!(m1000.maxDrawdownPct<=GO_THRESHOLDS.maxDrawdownPct)){
    failedCriteria.push(`MAX_DRAWDOWN (${m1000.maxDrawdownPct.toFixed(2)}% > ${GO_THRESHOLDS.maxDrawdownPct}%)`);
  }
  if(!(m1000.maxTimeUnderWaterDays<=GO_THRESHOLDS.maxTimeUnderWaterDays)){
    failedCriteria.push(`MAX_TUW_DAYS (${m1000.maxTimeUnderWaterDays.toFixed(1)}d > ${GO_THRESHOLDS.maxTimeUnderWaterDays}d)`);
  }
  if(!(m1000.profitFactor>=GO_THRESHOLDS.minProfitFactor)){
    failedCriteria.push(`MIN_PROFIT_FACTOR (${m1000.profitFactor.toFixed(2)} < ${GO_THRESHOLDS.minProfitFactor})`);
  }
  if(!(m1000.feeDragPct<=GO_THRESHOLDS.maxFeeDragPct)){
    failedCriteria.push(`MAX_FEE_DRAG (${m1000.feeDragPct.toFixed(2)}% > ${GO_THRESHOLDS.maxFeeDragPct}%)`);
  }

  const plateauPassed=plateauRuns.filter(
    r=>r?.metrics?.netCagr>0&&r?.metrics?.sharpe>=GO_THRESHOLDS.plateauMinSharpe
  ).length;
  const plateauRatio=plateauRuns.length>0?plateauPassed/plateauRuns.length:0;
  if(!(plateauRuns.length>=GO_THRESHOLDS.minPlateauRuns&&plateauRatio>=GO_THRESHOLDS.minPlateauPassRatio)){
    failedCriteria.push(
      `PARAM_PLATEAU (${plateauPassed}/${plateauRuns.length} passed, need >=${GO_THRESHOLDS.minPlateauRuns} runs and >=${GO_THRESHOLDS.minPlateauPassRatio*100}%)`
    );
  }

  if(!(parityResult&&parityResult.passed===true&&parityResult.maxDiffBps<=GO_THRESHOLDS.maxParityDiffBps)){
    failedCriteria.push(`GOLDEN_PARITY (passed=${Boolean(parityResult?.passed)}, maxDiffBps=${parityResult?.maxDiffBps ?? "N/A"})`);
  }

  const totalCriteria=13;
  return {
    verdict:failedCriteria.length===0?"GO":"NO_GO",
    failedCriteria,
    thresholds:GO_THRESHOLDS,
    summary:{
      passedCriteria:totalCriteria-failedCriteria.length,
      totalCriteria,
      plateauPassed,
      plateauTotal:plateauRuns.length,
      plateauRatio
    }
  };
}
