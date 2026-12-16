import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {
  BACKTEST_MODES,
  RESEARCH_ONLY_EXECUTION_FORBIDDEN,
  validateTargetWeights
} from "../research/backtest/contract.js";
import {runBacktest} from "../research/backtest/engine.js";
import {evaluateTournamentGate} from "../research/backtest/gate.js";
import {computeMetrics} from "../research/backtest/metrics.js";
import {runGoldenParityCheck} from "../research/backtest/parity.js";
import {buildContext} from "../research/backtest/contract.js";
import {computeZScore} from "../research/backtest/strategies/indicators.js";
import {ALL_STRATEGIES,CANDIDATE_STRATEGIES} from "../research/backtest/strategies/index.js";

const SPLITS_LOCK=JSON.parse(readFileSync(new URL("../research/data-lake/splits.lock.json",import.meta.url),"utf8"));
const H4_MS=4*3600000;

function makeBar(symbol,openMs,price,{open=price,close=price,high=price*1.01,low=price*0.99,fundingRate=0.0001,fundingSettled=null,oiVal=1e8,btcClose=40000,interval="4h",intervalMs=H4_MS}={}){
  return {
    symbol,
    interval,
    open_time_ms:openMs,
    close_time_ms:openMs+intervalMs-1,
    event_at_ms:openMs+intervalMs,
    spot_open:open,
    spot_high:high,
    spot_low:low,
    spot_close:close,
    spot_volume:100,
    spot_quote_volume:100*close,
    perp_open:open,
    perp_high:high,
    perp_low:low,
    perp_close:close,
    perp_volume:100,
    perp_quote_volume:100*close,
    funding_rate:fundingRate,
    funding_settled_in_bar:fundingSettled,
    sum_open_interest:oiVal/close,
    sum_open_interest_value:oiVal,
    btc_spot_close:btcClose,
    alt_btc_close:close/btcClose
  };
}

function makeUniverse(startMs,endMs,symbols){
  const months=new Set();
  for(let ms=startMs;ms<=endMs;ms+=28*86400000){
    months.add(new Date(ms).toISOString().slice(0,7));
  }
  months.add(new Date(endMs).toISOString().slice(0,7));
  const rows=[];
  for(const m of months){
    for(const sym of symbols){
      rows.push({as_of_month:m,symbol:sym,status:"SELECTED"});
    }
  }
  return rows;
}

function makeSyntheticSeries(barsCount=160){
  const valStart=SPLITS_LOCK.splits.VALIDATION.start_ms;
  const warmupCount=130;
  const startMs=valStart-warmupCount*H4_MS;
  const symbols=["BTCUSDT","ETHUSDT","SOLUSDT"];
  const panel=[];
  for(let i=0;i<warmupCount+barsCount;i++){
    const openMs=startMs+i*H4_MS;
    const btcPx=40000+i*120+Math.sin(i/4)*500;
    const ethPx=2000+i*10+Math.sin(i/3)*40+(i>110?(i-110)*18:0);
    const solPx=100+i*0.8+Math.cos(i/3)*3+(i>120?(i-120)*1.5:0);
    const oiBase=1e8+i*1e6;
    const funding=i%2===0?0.0001:0.0002;
    panel.push(makeBar("BTCUSDT",openMs,btcPx,{btcClose:btcPx,oiVal:oiBase*5,fundingRate:funding}));
    panel.push(makeBar("ETHUSDT",openMs,ethPx,{btcClose:btcPx,oiVal:oiBase*2,fundingRate:funding}));
    panel.push(makeBar("SOLUSDT",openMs,solPx,{btcClose:btcPx,oiVal:oiBase,fundingRate:funding}));
  }
  const universe=makeUniverse(startMs,startMs+(warmupCount+barsCount)*H4_MS,symbols);
  return {panel,universe,valStart};
}

test("1. Zero lookahead invariance and frozen ctx immutability",()=>{
  const {panel,universe,valStart}=makeSyntheticSeries(40);
  const checkBarIdx=15;
  const targetCloseMs=valStart+checkBarIdx*H4_MS+H4_MS-1;

  for(const strategy of CANDIDATE_STRATEGIES){
    let capturedBaseline=null;
    const spyBase={
      ...strategy,
      computeTargetWeights(ctx){
        // Assert ctx is deeply frozen
        assert.throws(()=>{ctx.universe.push("FAKEUSDT");},TypeError);
        if(ctx.btcHistory.length>0){
          assert.throws(()=>{ctx.btcHistory[0].spot_close=999999;},TypeError);
        }
        const out=strategy.computeTargetWeights(ctx);
        if(ctx.asOfCloseMs===targetCloseMs)capturedBaseline=out;
        return out;
      }
    };
    runBacktest({strategy:spyBase,panelRows:panel,universeRows:universe,splitsLock:SPLITS_LOCK,splitName:"VALIDATION"});

    // Mutate all bars strictly > targetCloseMs
    const mutatedPanel=panel.map(b=>b.close_time_ms>targetCloseMs
      ?{...b,spot_close:b.spot_close*10,spot_high:b.spot_high*10,spot_low:b.spot_low*10,alt_btc_close:b.alt_btc_close*10}
      :b
    );
    let capturedMutated=null;
    const spyMut={
      ...strategy,
      computeTargetWeights(ctx){
        const out=strategy.computeTargetWeights(ctx);
        if(ctx.asOfCloseMs===targetCloseMs)capturedMutated=out;
        return out;
      }
    };
    runBacktest({strategy:spyMut,panelRows:mutatedPanel,universeRows:universe,splitsLock:SPLITS_LOCK,splitName:"VALIDATION"});
    assert.deepEqual(capturedBaseline,capturedMutated,`Lookahead detected in ${strategy.id}`);
  }
});

test("2. t close decision -> t+1 open fill and missing t+1 bar yields NO_FILL",()=>{
  const valStart=SPLITS_LOCK.splits.VALIDATION.start_ms;
  const t0=valStart;
  const t1=t0+H4_MS;
  const t2=t0+2*H4_MS;
  const t3=t0+3*H4_MS;

  const panel=[
    makeBar("BTCUSDT",t0,100,{open:100,close:100}),
    makeBar("BTCUSDT",t1,105,{open:110,close:120}),
    makeBar("BTCUSDT",t2,130,{open:130,close:130})
  ];
  const universe=makeUniverse(t0,t3,["BTCUSDT"]);
  const alwaysBuy={
    id:"always_btc",
    computeTargetWeights(){return {BTCUSDT:1};}
  };
  const res=runBacktest({
    strategy:alwaysBuy,
    panelRows:panel,
    universeRows:universe,
    splitsLock:SPLITS_LOCK,
    splitName:"VALIDATION",
    feeBps:0,
    slippageBps:0
  });
  // Decided at t0 close, filled at t1 open=110 (not t0 close=100!).
  assert.equal(res.trades.length,1);
  assert.equal(res.trades[0].timestampMs,t1);
  assert.equal(res.trades[0].fillPrice,110);
  assert.equal(res.noFillCount,0);

  // Now omit t1 completely (gap between t0 and t2) -> decision at t0 cannot fill at missing t1 -> NO_FILL!
  const gappedPanel=[
    makeBar("BTCUSDT",t0,100,{open:100,close:100}),
    makeBar("BTCUSDT",t2,130,{open:130,close:130}),
    makeBar("BTCUSDT",t3,140,{open:140,close:140})
  ];
  const gapRes=runBacktest({
    strategy:alwaysBuy,
    panelRows:gappedPanel,
    universeRows:universe,
    splitsLock:SPLITS_LOCK,
    splitName:"VALIDATION",
    feeBps:0,
    slippageBps:0
  });
  assert.equal(gapRes.noFillCount,1);
  assert.equal(gapRes.trades[0].timestampMs,t3);
});

test("3. MIN_NOTIONAL & 30 USDT vs 1,000 USDT dust and skip behavior",()=>{
  const valStart=SPLITS_LOCK.splits.VALIDATION.start_ms;
  const t0=valStart;
  const t1=t0+H4_MS;
  const t2=t0+2*H4_MS;
  const panel=[
    makeBar("BTCUSDT",t0,100),
    makeBar("ETHUSDT",t0,100),
    makeBar("BTCUSDT",t1,100),
    makeBar("ETHUSDT",t1,50), // drop ETH below minNotional for 30 USDT when exiting!
    makeBar("BTCUSDT",t2,100),
    makeBar("ETHUSDT",t2,40)
  ];
  const universe=makeUniverse(t0,t2,["BTCUSDT","ETHUSDT"]);

  // 0.25 * 30 = 7.5 < 10 minNotional -> skipped; 0.25 * 1000 = 250 -> executed
  const smallTarget={
    id:"quarter_eth",
    computeTargetWeights(){return {ETHUSDT:0.25};}
  };
  const r30=runBacktest({strategy:smallTarget,panelRows:panel,universeRows:universe,splitsLock:SPLITS_LOCK,splitName:"VALIDATION",initialCapital:30,minNotionalUsdt:10});
  const r1000=runBacktest({strategy:smallTarget,panelRows:panel,universeRows:universe,splitsLock:SPLITS_LOCK,splitName:"VALIDATION",initialCapital:1000,minNotionalUsdt:10});
  assert.equal(r30.trades.length,0);
  assert.ok(r1000.trades.length>=1);

  // Buy 0.4 * 30 = 12 USDT at t1 open (100), then drop to 40 at t2 open (4.8 USDT < 10) when target goes 0 -> untradableDustEvents!
  const exitAfterDrop={
    id:"buy_then_exit",
    computeTargetWeights(ctx){
      return ctx.btcHistory.length===1?{ETHUSDT:0.4}:{};
    }
  };
  const dustRes=runBacktest({
    strategy:exitAfterDrop,
    panelRows:[
      makeBar("BTCUSDT",t0,100),
      makeBar("ETHUSDT",t0,100),
      makeBar("BTCUSDT",t1,100),
      makeBar("ETHUSDT",t1,100,{open:100,close:40}),
      makeBar("BTCUSDT",t2,100),
      makeBar("ETHUSDT",t2,40,{open:40,close:40})
    ],
    universeRows:universe,
    splitsLock:SPLITS_LOCK,
    splitName:"VALIDATION",
    initialCapital:30,
    minNotionalUsdt:10,
    feeBps:0,
    slippageBps:0
  });
  assert.equal(dustRes.trades.length,1);
  assert.equal(dustRes.untradableDustEvents.length,1);
  assert.equal(dustRes.untradableDustEvents[0].symbol,"ETHUSDT");
});

test("4. Exact hand-calculated fee/slippage/1x Perp funding PnL (< 1e-9 error) + RESEARCH_ONLY_EXECUTION_FORBIDDEN",()=>{
  const valStart=SPLITS_LOCK.splits.VALIDATION.start_ms;
  const t0=valStart;
  const t1=t0+H4_MS;
  const t2=t0+2*H4_MS;

  // Bar 0: signal -0.5 short BTCUSDT
  // Bar 1: open=100 -> short fill = 100 * (1 - 0.001) = 99.9.
  //   targetNotional = -500 -> qty = floor((500 / 99.9)/1e-6)*1e-6 = 5.005005
  //   notional = 5.005005 * 99.9 = 500
  //   fee = notional * 0.002
  //   close=100, funding_settled_in_bar = +0.001 -> short receives 5.005005 * 100 * 0.001
  // Bar 2: signal 0 -> close at open=90 -> buy fill = 90 * (1 + 0.001) = 90.09
  const panel=[
    makeBar("BTCUSDT",t0,100,{open:100,close:100,fundingSettled:0}),
    makeBar("BTCUSDT",t1,100,{open:100,close:100,fundingSettled:0.001}),
    makeBar("BTCUSDT",t2,90,{open:90,close:90,fundingSettled:null})
  ];
  const universe=makeUniverse(t0,t2,["BTCUSDT"]);
  const shortOnce={
    id:"short_once",
    computeTargetWeights(ctx){
      return ctx.btcHistory.length===1?{BTCUSDT:-0.5}:{};
    }
  };

  const res=runBacktest({
    strategy:shortOnce,
    panelRows:panel,
    universeRows:universe,
    splitsLock:SPLITS_LOCK,
    splitName:"VALIDATION",
    mode:BACKTEST_MODES.RESEARCH_ONLY_PERP_1X,
    initialCapital:1000,
    feeBps:20,
    slippageBps:10,
    minNotionalUsdt:10,
    lotStep:1e-6
  });

  assert.equal(res.modeTag,RESEARCH_ONLY_EXECUTION_FORBIDDEN);
  assert.equal(res.trades.length,2);

  const entryFill=100*(1-0.001);
  const qty=Math.floor((500/entryFill)/1e-6+1e-12)*1e-6;
  const entryNotional=qty*entryFill;
  const entryFee=entryNotional*0.002;
  const fundingGain=qty*100*0.001;
  const exitFill=90*(1+0.001);
  const exitNotional=qty*exitFill;
  const exitFee=exitNotional*0.002;
  const expectedFinalEquity=1000+(entryNotional-exitNotional)-entryFee-exitFee+fundingGain;

  const actualFinalEquity=res.equityCurve[res.equityCurve.length-1].equity;
  assert.ok(Math.abs(actualFinalEquity-expectedFinalEquity)<1e-9,`Expected ${expectedFinalEquity}, got ${actualFinalEquity}`);

  // Also ensure contract rejects short weights in SPOT_LONG_ONLY
  assert.throws(()=>validateTargetWeights({BTCUSDT:-0.5},{universe:["BTCUSDT"],mode:BACKTEST_MODES.SPOT_LONG_ONLY}),err=>err.code==="INVALID_WEIGHTS");
});

test("5. maxTimeUnderWaterDays, zero-trade sharpe=0 (no NaN), and DELISTED forced exit with 50 bps penalty",()=>{
  const DAY_MS=86400000;
  const m=computeMetrics({
    equityCurve:[
      {timestampMs:0,equity:100},
      {timestampMs:10*DAY_MS,equity:120},
      {timestampMs:20*DAY_MS,equity:110},
      {timestampMs:40*DAY_MS,equity:120}, // 30 days underwater
      {timestampMs:90*DAY_MS,equity:115}  // 50 days unrecovered tail!
    ],
    trades:[],
    interval:"1d",
    initialCapital:100
  });
  assert.equal(m.sharpe,0);
  assert.ok(!Number.isNaN(m.sharpe));
  assert.equal(m.maxTimeUnderWaterDays,50);

  // Delisting forced exit test
  const tPre=Date.UTC(2025,3,30,16,0,0); // 2025-04-30 16:00Z: decide to buy EOS
  const t0=tPre+H4_MS; // 2025-04-30 20:00Z: fill buy at t0 open, close=8 before 2025-05 DELISTED transition
  const t1=t0+H4_MS; // 2025-05-01 00:00Z: EOSUSDT transitions to DELISTED in 2025-05 while BTC continues
  const panel=[
    makeBar("BTCUSDT",tPre,40000),
    makeBar("EOSUSDT",tPre,10,{open:10,close:10}),
    makeBar("BTCUSDT",t0,40000),
    makeBar("EOSUSDT",t0,10,{open:10,close:8}),
    makeBar("BTCUSDT",t1,40000)
  ];
  const universe=[
    {as_of_month:"2025-04",symbol:"BTCUSDT",status:"SELECTED"},
    {as_of_month:"2025-04",symbol:"EOSUSDT",status:"SELECTED"},
    {as_of_month:"2025-05",symbol:"BTCUSDT",status:"SELECTED"},
    {as_of_month:"2025-05",symbol:"EOSUSDT",status:"DELISTED"}
  ];
  const buyEos={
    id:"buy_eos",
    computeTargetWeights(ctx){
      return ctx.universe.includes("EOSUSDT")?{EOSUSDT:0.5}:{};
    }
  };
  const delistRes=runBacktest({
    strategy:buyEos,
    panelRows:panel,
    universeRows:universe,
    splitsLock:SPLITS_LOCK,
    splitName:"LOCKED_HOLDOUT",
    unlockHoldout:true,
    slippageBps:10,
    feeBps:20
  });
  const forcedExit=delistRes.trades.find(t=>t.reason==="DELIST_OR_MIGRATE_EXIT");
  assert.ok(forcedExit,"Expected DELIST_OR_MIGRATE_EXIT trade");
  // Extra 50 bps penalty on top of 10 bps slippage -> 60 bps off 8 = 8 * (1 - 0.006)
  assert.ok(Math.abs(forcedExit.fillPrice-8*(1-0.006))<1e-12);
});

test("6. All 4 candidate strategies + 3 benchmarks satisfy contract.js and pass Golden Parity <= 1 bps",()=>{
  const {panel,universe}=makeSyntheticSeries(120);
  for(const strategy of ALL_STRATEGIES){
    const parity=runGoldenParityCheck({
      strategy,
      panelRows:panel,
      universeRows:universe,
      splitsLock:SPLITS_LOCK,
      splitName:"VALIDATION",
      maxBars:120
    });
    assert.equal(parity.weightMismatches,0,`Weight mismatch for ${strategy.id}`);
    assert.ok(parity.passed&&parity.maxDiffBps<=1,`Parity failed for ${strategy.id}: ${parity.maxDiffBps} bps`);
  }
});

test("7. LOCKED_HOLDOUT and overlapping splits throw HOLDOUT_LOCKED unless explicitly unlocked",()=>{
  const {panel,universe}=makeSyntheticSeries(10);
  assert.throws(
    ()=>runBacktest({
      strategy:ALL_STRATEGIES[0],
      panelRows:panel,
      universeRows:universe,
      splitsLock:SPLITS_LOCK,
      splitName:"LOCKED_HOLDOUT"
    }),
    err=>err.code==="HOLDOUT_LOCKED"
  );
  // Overlapping VALIDATION split touching LOCKED_HOLDOUT.start_ms must also throw HOLDOUT_LOCKED
  const overlappingSplits={
    ...SPLITS_LOCK,
    splits:{
      ...SPLITS_LOCK.splits,
      VALIDATION:{
        ...SPLITS_LOCK.splits.VALIDATION,
        end_ms:SPLITS_LOCK.splits.LOCKED_HOLDOUT.start_ms+H4_MS
      }
    }
  };
  assert.throws(
    ()=>runBacktest({
      strategy:ALL_STRATEGIES[0],
      panelRows:panel,
      universeRows:universe,
      splitsLock:overlappingSplits,
      splitName:"VALIDATION"
    }),
    err=>err.code==="HOLDOUT_LOCKED"
  );
  const unlocked=runBacktest({
    strategy:ALL_STRATEGIES[0],
    panelRows:panel,
    universeRows:universe,
    splitsLock:SPLITS_LOCK,
    splitName:"LOCKED_HOLDOUT",
    unlockHoldout:true
  });
  assert.equal(unlocked.splitName,"LOCKED_HOLDOUT");
});

test("8. gate.js returns NO_GO on overfit single-peak (failed plateau) and GO on robust candidate",()=>{
  const strongMetrics={
    totalReturnPct:45,
    netCagr:45,
    sharpe:1.6,
    maxDrawdownPct:12,
    calmar:3.75,
    maxTimeUnderWaterDays:45,
    profitFactor:2.1,
    tradeCount:42,
    turnover:6.5,
    feeDragPct:12
  };
  const btcBench={
    metrics:{
      ...strongMetrics,
      sharpe:1.1,
      maxDrawdownPct:22
    }
  };
  const cand1000={metrics:strongMetrics};
  const cand30={metrics:{...strongMetrics,tradeCount:20,netCagr:32,totalReturnPct:32}};
  const goodParity={passed:true,maxDiffBps:0};

  // Single-peak overfit: only 1/4 plateau neighbors passes -> NO_GO
  const overfitVerdict=evaluateTournamentGate({
    candidate1000:cand1000,
    candidate30:cand30,
    btcBenchmark1000:btcBench,
    plateauRuns:[
      {metrics:{netCagr:30,sharpe:1.2}},
      {metrics:{netCagr:-5,sharpe:-0.2}},
      {metrics:{netCagr:4,sharpe:0.3}},
      {metrics:{netCagr:-2,sharpe:0.1}}
    ],
    parityResult:goodParity
  });
  assert.equal(overfitVerdict.verdict,"NO_GO");
  assert.ok(overfitVerdict.failedCriteria.some(c=>c.startsWith("PARAM_PLATEAU")));

  // Robust plateau: 4/4 neighbors pass -> GO
  const goVerdict=evaluateTournamentGate({
    candidate1000:cand1000,
    candidate30:cand30,
    btcBenchmark1000:btcBench,
    plateauRuns:[
      {metrics:{netCagr:35,sharpe:1.3}},
      {metrics:{netCagr:30,sharpe:1.1}},
      {metrics:{netCagr:25,sharpe:0.9}},
      {metrics:{netCagr:20,sharpe:0.8}}
    ],
    parityResult:goodParity
  });
  assert.equal(goVerdict.verdict,"GO");
  assert.deepEqual(goVerdict.failedCriteria,[]);

  const missingVerdict=evaluateTournamentGate({candidate1000:null,candidate30:null,btcBenchmark1000:null});
  assert.equal(missingVerdict.verdict,"NO_GO");
  assert.equal(missingVerdict.summary.totalCriteria,13);
});

test("9. Zero t+1 existence peeking on held symbol & trailing null z-score safety",()=>{
  // Zero t+1 existence peeking: dropping t2 bar of held ETHUSDT must NOT trigger fake delisting at t1 close
  const valStart=SPLITS_LOCK.splits.VALIDATION.start_ms;
  const t0=valStart;
  const t1=t0+H4_MS;
  const t2=t0+2*H4_MS;
  const uni=makeUniverse(t0,t2,["BTCUSDT","ETHUSDT"]);
  const buyEth={id:"buy_eth",computeTargetWeights(){return {ETHUSDT:0.5};}};

  const fullPanel=[
    makeBar("BTCUSDT",t0,40000),makeBar("ETHUSDT",t0,100),
    makeBar("BTCUSDT",t1,40000),makeBar("ETHUSDT",t1,100),
    makeBar("BTCUSDT",t2,40000),makeBar("ETHUSDT",t2,100)
  ];
  const missingT2EthPanel=fullPanel.filter(b=>!(b.symbol==="ETHUSDT"&&b.open_time_ms===t2));

  const resFull=runBacktest({strategy:buyEth,panelRows:fullPanel,universeRows:uni,splitsLock:SPLITS_LOCK,splitName:"VALIDATION"});
  const resMissing=runBacktest({strategy:buyEth,panelRows:missingT2EthPanel,universeRows:uni,splitsLock:SPLITS_LOCK,splitName:"VALIDATION"});

  // Equity at t1 close MUST be identical because t1 cannot peek whether t2 ETHUSDT bar exists
  assert.equal(resFull.equityCurve[1].equity,resMissing.equityCurve[1].equity);
  assert.equal(resMissing.trades.filter(t=>t.reason==="DELIST_OR_MIGRATE_EXIT").length,0);

  // Trailing null z-score must return null and never reuse stale older values
  const staleSeries=[1,2,3,4,5,6,7,8,9,10,50];
  assert.ok(computeZScore(staleSeries,30,10)>1);
  assert.equal(computeZScore([...staleSeries,null],30,10),null);

  // funding_oi_crowding_filter must NOT block a normal-funding breakout when OI is null
  const crowding=CANDIDATE_STRATEGIES.find(s=>s.id==="funding_oi_crowding_filter");
  const {panel,universe}=makeSyntheticSeries(100);
  const nullOiPanel=panel.map(b=>b.symbol==="ETHUSDT"?{...b,sum_open_interest_value:null,sum_open_interest:null,funding_rate:0.0001}:b);
  const oiRes=runBacktest({strategy:crowding,panelRows:nullOiPanel,universeRows:universe,splitsLock:SPLITS_LOCK,splitName:"VALIDATION"});
  assert.ok(oiRes.trades.length>0,"Should still trade trends when OI is null and funding is not extreme");
});

test("10. v2 strategies deadband hysteresis, slot concentration (minSlotWeight=0.38), and Risk-Off immediate exit",()=>{
  const cta=CANDIDATE_STRATEGIES.find(s=>s.id==="vol_managed_regime_cta");
  const trend4h=CANDIDATE_STRATEGIES.find(s=>s.id==="deadband_funding_trend_4h");
  assert.ok(cta&&trend4h,"Both v2 strategies must be registered in CANDIDATE_STRATEGIES");

  // Build 1d bullish series with moderate volatility so gross/2 < 0.38 triggers 1-slot concentration.
  const D1_MS=24*3600000;
  const baseMs=Date.UTC(2024,0,1,0,0,0);
  const btcBars=[];
  const ethBars=[];
  const solBars=[];
  for(let i=0;i<70;i++){
    const openMs=baseMs+i*D1_MS;
    const wave=i%2===0?1.022:0.985;
    const btcPx=(40000+i*150)*wave;
    const ethPx=(2000+i*25)*(i===69?1.08:wave);
    const solPx=(100+i*1.2)*(i===69?1.07:wave);
    btcBars.push(makeBar("BTCUSDT",openMs,btcPx,{btcClose:btcPx,interval:"1d",intervalMs:D1_MS}));
    ethBars.push(makeBar("ETHUSDT",openMs,ethPx,{btcClose:btcPx,interval:"1d",intervalMs:D1_MS}));
    solBars.push(makeBar("SOLUSDT",openMs,solPx,{btcClose:btcPx,interval:"1d",intervalMs:D1_MS}));
  }
  const closeMs=btcBars[btcBars.length-1].close_time_ms;

  const ctxFresh=buildContext({
    asOfCloseMs:closeMs,
    interval:"1d",
    universe:["BTCUSDT","ETHUSDT","SOLUSDT"],
    historyBySymbol:{BTCUSDT:btcBars,ETHUSDT:ethBars,SOLUSDT:solBars},
    btcHistory:btcBars,
    currentWeights:{},
    params:cta.defaultParams
  });
  const wFresh=cta.computeTargetWeights(ctxFresh);
  const keys=Object.keys(wFresh);
  assert.equal(keys.length,1,`Expected single-slot concentration when gross/2 < 0.38, got ${JSON.stringify(wFresh)}`);
  assert.ok(wFresh[keys[0]]>=0.38,"Concentrated slot weight must be >= minSlotWeight (0.38)");

  const heldSym=keys[0];
  const curWWithinDeadband=wFresh[heldSym]-0.05;
  const ctxDeadband=buildContext({
    asOfCloseMs:closeMs,
    interval:"1d",
    universe:["BTCUSDT","ETHUSDT","SOLUSDT"],
    historyBySymbol:{BTCUSDT:btcBars,ETHUSDT:ethBars,SOLUSDT:solBars},
    btcHistory:btcBars,
    currentWeights:{[heldSym]:curWWithinDeadband},
    params:cta.defaultParams
  });
  const wHeld=cta.computeTargetWeights(ctxDeadband);
  assert.equal(wHeld[heldSym],curWWithinDeadband,"Deadband must hold curW when |desiredW - curW| < deadband");

  const crashBtc=btcBars.map((b,idx)=>idx===btcBars.length-1?{...b,spot_close:20000,spot_low:19500}:b);
  const ctxRiskOff=buildContext({
    asOfCloseMs:closeMs,
    interval:"1d",
    universe:["BTCUSDT","ETHUSDT","SOLUSDT"],
    historyBySymbol:{BTCUSDT:crashBtc,ETHUSDT:ethBars,SOLUSDT:solBars},
    btcHistory:crashBtc,
    currentWeights:{[heldSym]:curWWithinDeadband},
    params:cta.defaultParams
  });
  assert.deepEqual(cta.computeTargetWeights(ctxRiskOff),{},"Risk-Off must immediately exit to 100% USDT cash");
});
