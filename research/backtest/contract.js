export const BACKTEST_MODES=Object.freeze({
  SPOT_LONG_ONLY:"SPOT_LONG_ONLY",
  RESEARCH_ONLY_PERP_1X:"RESEARCH_ONLY_PERP_1X"
});

export const RESEARCH_ONLY_EXECUTION_FORBIDDEN="RESEARCH_ONLY_EXECUTION_FORBIDDEN";

function codedError(code,message){
  const err=new Error(`${code}: ${message}`);
  err.code=code;
  return err;
}

export function deepFreeze(value){
  if(value===null||typeof value!=="object"){
    return value;
  }
  if(Object.isFrozen(value)){
    return value;
  }
  if(Array.isArray(value)){
    for(const item of value){
      deepFreeze(item);
    }
  }else{
    for(const key of Object.keys(value)){
      deepFreeze(value[key]);
    }
  }
  return Object.freeze(value);
}

export function buildContext({
  asOfCloseMs,
  interval,
  universe,
  historyBySymbol,
  btcHistory,
  currentWeights,
  params=null,
  alreadyFiltered=false
}){
  if(!Number.isFinite(asOfCloseMs)){
    throw codedError("INVALID_CONTEXT",`Invalid asOfCloseMs: ${asOfCloseMs}`);
  }
  const frozenUniverse=Object.freeze([...universe]);
  const frozenHistory={};

  for(const [symbol,bars] of Object.entries(historyBySymbol||{})){
    if(alreadyFiltered){
      if(bars.length>0&&bars[bars.length-1].close_time_ms>asOfCloseMs){
        throw codedError("LOOKAHEAD_VIOLATION",`History for ${symbol} exceeds asOfCloseMs=${asOfCloseMs}`);
      }
      frozenHistory[symbol]=Object.freeze(bars.slice());
    }else{
      const filtered=bars.filter(b=>b.close_time_ms<=asOfCloseMs).map(b=>deepFreeze({...b}));
      frozenHistory[symbol]=Object.freeze(filtered);
    }
  }
  Object.freeze(frozenHistory);

  let frozenBtc;
  if(alreadyFiltered){
    if(btcHistory&&btcHistory.length>0&&btcHistory[btcHistory.length-1].close_time_ms>asOfCloseMs){
      throw codedError("LOOKAHEAD_VIOLATION",`btcHistory exceeds asOfCloseMs=${asOfCloseMs}`);
    }
    frozenBtc=Object.freeze((btcHistory||[]).slice());
  }else{
    frozenBtc=Object.freeze((btcHistory||[]).filter(b=>b.close_time_ms<=asOfCloseMs).map(b=>deepFreeze({...b})));
  }

  return Object.freeze({
    asOfCloseMs,
    interval,
    universe:frozenUniverse,
    historyBySymbol:frozenHistory,
    btcHistory:frozenBtc,
    currentWeights:Object.freeze({...(currentWeights||{})}),
    params:params?deepFreeze({...params}):null
  });
}

export function validateTargetWeights(output,{universe,mode=BACKTEST_MODES.SPOT_LONG_ONLY}={}){
  if(mode!==BACKTEST_MODES.SPOT_LONG_ONLY&&mode!==BACKTEST_MODES.RESEARCH_ONLY_PERP_1X){
    throw codedError("INVALID_MODE",`Unsupported backtest mode: ${mode}`);
  }
  if(!output||typeof output!=="object"||Array.isArray(output)){
    throw codedError("INVALID_WEIGHTS","Strategy output must be a plain object mapping symbol -> weight");
  }
  const allowed=new Set([...(universe||[]),"BTCUSDT"]);
  const entries=Object.entries(output);
  const clean={};
  let grossExposure=0;
  let netExposure=0;

  for(const [symbol,rawWeight] of entries){
    if(!allowed.has(symbol)){
      throw codedError("INVALID_WEIGHTS",`Symbol ${symbol} is not in active point-in-time universe`);
    }
    if(typeof rawWeight!=="number"||!Number.isFinite(rawWeight)){
      throw codedError("INVALID_WEIGHTS",`Non-finite weight for ${symbol}: ${rawWeight}`);
    }
    if(mode===BACKTEST_MODES.SPOT_LONG_ONLY){
      if(rawWeight<0||rawWeight>1){
        throw codedError("INVALID_WEIGHTS",`SPOT_LONG_ONLY weight out of [0,1] for ${symbol}: ${rawWeight}`);
      }
    }else if(rawWeight<-1||rawWeight>1){
      throw codedError("INVALID_WEIGHTS",`RESEARCH_ONLY_PERP_1X weight out of [-1,1] for ${symbol}: ${rawWeight}`);
    }
    if(rawWeight!==0){
      clean[symbol]=rawWeight;
      grossExposure+=Math.abs(rawWeight);
      netExposure+=rawWeight;
    }
  }

  if(grossExposure>1+1e-12){
    throw codedError("INVALID_WEIGHTS",`Gross weight sum ${grossExposure} exceeds 1.0`);
  }
  if(grossExposure>1){
    for(const sym of Object.keys(clean)){
      clean[sym]=clean[sym]/grossExposure;
    }
    netExposure=netExposure/grossExposure;
    grossExposure=1;
  }

  const cashWeight=Math.max(0,1-grossExposure);
  const modeTag=mode===BACKTEST_MODES.RESEARCH_ONLY_PERP_1X
    ?RESEARCH_ONLY_EXECUTION_FORBIDDEN
    :"PAPER_RESEARCH_ONLY";

  return {
    weights:Object.freeze(clean),
    grossExposure,
    netExposure,
    cashWeight,
    mode,
    modeTag
  };
}
