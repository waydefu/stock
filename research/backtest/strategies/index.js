import {
  btcBuyHoldBenchmark,
  cashBenchmark,
  universeEqualWeightBenchmark
} from "./benchmarks.js";
import {trendVolTargetStrategy} from "./trend-vol-target.js";
import {regimeFilteredTrendStrategy} from "./regime-filtered-trend.js";
import {altBtcMomentumRotationStrategy} from "./alt-btc-momentum-rotation.js";
import {fundingOiCrowdingFilterStrategy} from "./funding-oi-crowding-filter.js";

export const BENCHMARKS=Object.freeze([
  cashBenchmark,
  btcBuyHoldBenchmark,
  universeEqualWeightBenchmark
]);

export const CANDIDATE_STRATEGIES=Object.freeze([
  trendVolTargetStrategy,
  regimeFilteredTrendStrategy,
  altBtcMomentumRotationStrategy,
  fundingOiCrowdingFilterStrategy
]);

export const ALL_STRATEGIES=Object.freeze([
  ...BENCHMARKS,
  ...CANDIDATE_STRATEGIES
]);
