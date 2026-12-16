import {allocateVolManagedWeights,checkBtcRegime} from "./vol-regime-core.js";

const DEFAULT_PARAMS=Object.freeze({
  entryN:20,
  exitN:10,
  btcFastEma:20,
  btcSlowEma:60,
  volWindow:20,
  targetAnnVol:0.22,
  maxGross:0.90,
  maxPositions:2,
  minSlotWeight:0.38,
  minGrossFloor:0.25,
  deadband:0.12,
  zWindow:25,
  fundingOverheatZ:1.5,
  oiSurgeZ:1.5
});

export const volManagedRegimeCtaStrategy=Object.freeze({
  id:"vol_managed_regime_cta",
  description:"Moreira-Muir volatility-managed regime CTA with ALT/BTC filter, crowding throttle, and deadband hysteresis",
  defaultParams:DEFAULT_PARAMS,
  paramGrid:[
    {...DEFAULT_PARAMS},
    {...DEFAULT_PARAMS,entryN:16,exitN:8},
    {...DEFAULT_PARAMS,entryN:24,exitN:12},
    {...DEFAULT_PARAMS,targetAnnVol:0.18},
    {...DEFAULT_PARAMS,targetAnnVol:0.26},
    {...DEFAULT_PARAMS,btcFastEma:16,btcSlowEma:50,deadband:0.10}
  ],
  computeTargetWeights(ctx){
    const p={...DEFAULT_PARAMS,...(ctx.params||{})};
    if(!checkBtcRegime(ctx,p,{requireStrictFast:false,maxBtcBarVol:null})){
      return {};
    }
    return allocateVolManagedWeights(ctx,p,{requireAltBtc:true});
  }
});
