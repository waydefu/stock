function monthOf(ms){
  return new Date(ms).toISOString().slice(0,7);
}

function normalizeCurrentWeights(currentWeights,allowedSet){
  const clean={};
  let sum=0;
  for(const [sym,w] of Object.entries(currentWeights||{})){
    if(allowedSet.has(sym)&&Number.isFinite(w)&&w>0){
      clean[sym]=w;
      sum+=w;
    }
  }
  if(sum>1){
    for(const sym of Object.keys(clean))clean[sym]/=sum;
  }
  return clean;
}

export const cashBenchmark=Object.freeze({
  id:"CASH",
  description:"100% USDT cash benchmark",
  defaultParams:null,
  paramGrid:[],
  computeTargetWeights(){
    return {};
  }
});

export const btcBuyHoldBenchmark=Object.freeze({
  id:"BTC_BUY_HOLD",
  description:"100% BTCUSDT buy-and-hold benchmark",
  defaultParams:null,
  paramGrid:[],
  computeTargetWeights(ctx){
    return ctx.btcHistory.length>0?{BTCUSDT:1}:{};
  }
});

export const universeEqualWeightBenchmark=Object.freeze({
  id:"UNIVERSE_EQUAL_WEIGHT_BUY_HOLD",
  description:"Monthly rebalanced 1/N equal-weight active universe benchmark",
  defaultParams:null,
  paramGrid:[],
  computeTargetWeights(ctx){
    const eligible=ctx.universe.filter(sym=>(ctx.historyBySymbol[sym]?.length||0)>0);
    if(eligible.length===0)return {};

    const btc=ctx.btcHistory;
    const isMonthChange=btc.length>=2
      ?monthOf(btc[btc.length-1].open_time_ms)!==monthOf(btc[btc.length-2].open_time_ms)
      :true;
    const heldCount=Object.keys(ctx.currentWeights||{}).length;

    if(isMonthChange||heldCount===0){
      const w=1/eligible.length;
      const out={};
      for(const sym of eligible)out[sym]=w;
      return out;
    }
    return normalizeCurrentWeights(ctx.currentWeights,new Set([...ctx.universe,"BTCUSDT"]));
  }
});
