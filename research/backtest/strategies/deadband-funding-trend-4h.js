import {allocateVolManagedWeights,checkBtcRegime} from "./vol-regime-core.js";

const DEFAULT_PARAMS=Object.freeze({
  btcFastEma:40,
  btcSlowEma:120,
  volWindow:30,
  maxBtcBarVol:0.035,
  entryN:42,
  exitN:21,
  targetAnnVol:0.25,
  maxGross:0.90,
  maxPositions:2,
  minSlotWeight:0.38,
  minGrossFloor:0.25,
  deadband:0.15,
  zWindow:30,
  fundingOverheatZ:1.5,
  oiSurgeZ:1.5
});

export const deadbandFundingTrend4hStrategy=Object.freeze({
  id:"deadband_funding_trend_4h",
  description:"4H dual BTC regime trend with crowding throttle, vol-targeting, and deadband hysteresis",
  defaultParams:DEFAULT_PARAMS,
  paramGrid:[
    {...DEFAULT_PARAMS},
    {...DEFAULT_PARAMS,entryN:36,exitN:18},
    {...DEFAULT_PARAMS,entryN:50,exitN:25},
    {...DEFAULT_PARAMS,targetAnnVol:0.21},
    {...DEFAULT_PARAMS,targetAnnVol:0.29},
    {...DEFAULT_PARAMS,btcFastEma:34,btcSlowEma:100,deadband:0.12}
  ],
  computeTargetWeights(ctx){
    const p={...DEFAULT_PARAMS,...(ctx.params||{})};
    if(!checkBtcRegime(ctx,p,{requireStrictFast:true,maxBtcBarVol:p.maxBtcBarVol})){
      return {};
    }
    return allocateVolManagedWeights(ctx,p,{requireAltBtc:false});
  }
});
