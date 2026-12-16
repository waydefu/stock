import {
  BACKTEST_MODES,
  buildContext,
  deepFreeze,
  RESEARCH_ONLY_EXECUTION_FORBIDDEN,
  validateTargetWeights
} from "./contract.js";
import {computeMetrics} from "./metrics.js";

const HOUR_MS=3600000;
const INTERVAL_MS=Object.freeze({
  "4h":4*HOUR_MS,
  "1d":24*HOUR_MS
});

function codedError(code,message){
  const err=new Error(`${code}: ${message}`);
  err.code=code;
  return err;
}

function floorToLot(qty,lotStep){
  if(qty<=0)return 0;
  return Math.floor(qty/lotStep+1e-12)*lotStep;
}

function monthKey(ms){
  return new Date(ms).toISOString().slice(0,7);
}

export function runBacktest({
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
  maxContextBars=350
}){
  if(!strategy||typeof strategy.computeTargetWeights!=="function"){
    throw codedError("INVALID_STRATEGY","Strategy must implement computeTargetWeights(ctx)");
  }
  const intervalMs=INTERVAL_MS[interval];
  if(!intervalMs){
    throw codedError("INVALID_INTERVAL",`Unsupported interval: ${interval}`);
  }
  const split=splitsLock?.splits?.[splitName];
  if(!split){
    throw codedError("INVALID_SPLIT",`Unknown split: ${splitName}`);
  }
  if(splitName==="LOCKED_HOLDOUT"&&!unlockHoldout&&!splitsLock.holdout_unlocked){
    throw codedError("HOLDOUT_LOCKED",`Split ${splitName} is locked; pass unlockHoldout=true to override`);
  }
  if(mode!==BACKTEST_MODES.SPOT_LONG_ONLY&&mode!==BACKTEST_MODES.RESEARCH_ONLY_PERP_1X){
    throw codedError("INVALID_MODE",`Unsupported backtest mode: ${mode}`);
  }

  const isPerp=mode===BACKTEST_MODES.RESEARCH_ONLY_PERP_1X;
  const modeTag=isPerp?RESEARCH_ONLY_EXECUTION_FORBIDDEN:"PAPER_RESEARCH_ONLY";

  // Index panel rows strictly < split.end_ms (hard truncate future splits).
  const barsBySymbol=new Map();
  const sortedBarsBySymbol=new Map();
  const decisionTimesSet=new Set();

  for(const raw of panelRows||[]){
    if(raw.interval&&raw.interval!==interval)continue;
    if(raw.close_time_ms>=split.end_ms)continue;
    const frozenBar=deepFreeze({...raw});
    if(!barsBySymbol.has(raw.symbol)){
      barsBySymbol.set(raw.symbol,new Map());
      sortedBarsBySymbol.set(raw.symbol,[]);
    }
    barsBySymbol.get(raw.symbol).set(raw.open_time_ms,frozenBar);
    sortedBarsBySymbol.get(raw.symbol).push(frozenBar);
    if(raw.open_time_ms>=split.start_ms&&raw.open_time_ms<split.end_ms){
      decisionTimesSet.add(raw.open_time_ms);
    }
  }

  for(const bars of sortedBarsBySymbol.values()){
    bars.sort((a,b)=>a.open_time_ms-b.open_time_ms);
  }
  const decisionTimes=[...decisionTimesSet].sort((a,b)=>a-b);

  // Index point-in-time universe rows by as_of_month.
  const universeByMonth=new Map();
  for(const row of universeRows||[]){
    if(!universeByMonth.has(row.as_of_month)){
      universeByMonth.set(row.as_of_month,{selected:[],statusBySymbol:new Map()});
    }
    const bucket=universeByMonth.get(row.as_of_month);
    bucket.statusBySymbol.set(row.symbol,row.status);
    if(row.status==="SELECTED"){
      bucket.selected.push(row.symbol);
    }
  }
  for(const bucket of universeByMonth.values()){
    bucket.selected.sort();
  }

  // Rolling pointer per symbol for O(1) zero-lookahead context construction.
  const cursorBySymbol=new Map();
  for(const sym of sortedBarsBySymbol.keys()){
    cursorBySymbol.set(sym,0);
  }

  let cash=initialCapital;
  const qtyBySymbol=new Map();
  const avgEntryBySymbol=new Map();
  const lastPriceBySymbol=new Map();
  let feesPaid=0;
  let slippagePaid=0;
  let totalNotionalTraded=0;
  let grossProfit=0;
  let grossLoss=0;
  const trades=[];
  const equityCurve=[];
  const untradableDustEvents=[];
  let noFillCount=0;
  let pendingOrder=null;

  function applyTrade({symbol,deltaQty,fillPrice,basePrice,timestampMs,reason}){
    const tradeNotional=Math.abs(deltaQty)*fillPrice;
    const fee=tradeNotional*(feeBps/10000);
    const slipCost=Math.abs(deltaQty)*Math.abs(fillPrice-basePrice);

    const prevQty=qtyBySymbol.get(symbol)||0;
    const prevAvg=avgEntryBySymbol.get(symbol)||0;

    if(prevQty===0||Math.sign(prevQty)===Math.sign(deltaQty)){
      const newQty=prevQty+deltaQty;
      const newAvg=(Math.abs(prevQty)*prevAvg+Math.abs(deltaQty)*fillPrice)/Math.abs(newQty);
      qtyBySymbol.set(symbol,newQty);
      avgEntryBySymbol.set(symbol,newAvg);
    }else{
      const closedAbs=Math.min(Math.abs(prevQty),Math.abs(deltaQty));
      const pnl=prevQty>0
        ?closedAbs*(fillPrice-prevAvg)
        :closedAbs*(prevAvg-fillPrice);
      if(pnl>0)grossProfit+=pnl;
      else if(pnl<0)grossLoss+=Math.abs(pnl);

      const newQty=prevQty+deltaQty;
      if(Math.abs(newQty)<lotStep*0.5){
        qtyBySymbol.delete(symbol);
        avgEntryBySymbol.delete(symbol);
      }else if(Math.sign(newQty)===Math.sign(prevQty)){
        qtyBySymbol.set(symbol,newQty);
      }else{
        qtyBySymbol.set(symbol,newQty);
        avgEntryBySymbol.set(symbol,fillPrice);
      }
    }

    cash-=deltaQty*fillPrice+fee;
    feesPaid+=fee;
    slippagePaid+=slipCost;
    totalNotionalTraded+=tradeNotional;

    trades.push({
      timestampMs,
      symbol,
      side:deltaQty>0?"BUY":"SELL",
      qty:Math.abs(deltaQty),
      fillPrice,
      basePrice,
      notional:tradeNotional,
      fee,
      slippageCost:slipCost,
      reason
    });
  }

  for(let i=0;i<decisionTimes.length;i++){
    const tOpen=decisionTimes[i];
    const tClose=tOpen+intervalMs-1;
    const asOfMonth=monthKey(tOpen);

    // Step A: Execute pending orders at tOpen.
    if(pendingOrder){
      if(tOpen!==pendingOrder.intendedOpenMs){
        noFillCount+=1;
        pendingOrder=null;
      }else{
        let equityAtOpen=cash;
        const openRefPrices=new Map();
        for(const sym of new Set([...qtyBySymbol.keys(),...Object.keys(pendingOrder.weights)])){
          const bar=barsBySymbol.get(sym)?.get(tOpen);
          const openPrice=bar?(isPerp?bar.perp_open:bar.spot_open):null;
          const refPrice=(Number.isFinite(openPrice)&&openPrice>0)?openPrice:lastPriceBySymbol.get(sym);
          if(Number.isFinite(refPrice)&&refPrice>0){
            openRefPrices.set(sym,refPrice);
            lastPriceBySymbol.set(sym,refPrice);
          }
        }
        for(const [sym,qty] of qtyBySymbol.entries()){
          const ref=openRefPrices.get(sym)??lastPriceBySymbol.get(sym)??0;
          equityAtOpen+=qty*ref;
        }

        const allSymbols=[...new Set([...qtyBySymbol.keys(),...Object.keys(pendingOrder.weights)])].sort();
        const planned=[];
        for(const symbol of allSymbols){
          const targetWeight=pendingOrder.weights[symbol]??0;
          const currentQty=qtyBySymbol.get(symbol)||0;
          const refPrice=openRefPrices.get(symbol);
          if(!Number.isFinite(refPrice)||refPrice<=0){
            if(targetWeight!==0||currentQty!==0)noFillCount+=1;
            continue;
          }
          const targetNotional=equityAtOpen*targetWeight;
          const currentNotional=currentQty*refPrice;
          const deltaNotional=targetNotional-currentNotional;

          if(Math.abs(deltaNotional)<minNotionalUsdt){
            if(targetWeight===0&&currentQty!==0){
              untradableDustEvents.push({
                timestampMs:tOpen,
                symbol,
                qty:currentQty,
                notional:Math.abs(currentNotional)
              });
            }
            continue;
          }
          planned.push({symbol,targetWeight,currentQty,deltaNotional});
        }

        // Execute reductions/sells before buys so cash is freed cleanly.
        planned.sort((a,b)=>{
          const aSell=a.deltaNotional<0?0:1;
          const bSell=b.deltaNotional<0?0:1;
          return aSell-bSell||a.symbol.localeCompare(b.symbol);
        });

        for(const order of planned){
          const bar=barsBySymbol.get(order.symbol)?.get(tOpen);
          const execOpen=bar?(isPerp?bar.perp_open:bar.spot_open):null;
          if(!Number.isFinite(execOpen)||execOpen<=0){
            noFillCount+=1;
            continue;
          }
          const isBuy=order.deltaNotional>0;
          const fillPrice=isBuy
            ?execOpen*(1+slippageBps/10000)
            :execOpen*(1-slippageBps/10000);

          let deltaQty;
          if(order.targetWeight===0&&Math.abs(order.currentQty*fillPrice)>=minNotionalUsdt){
            deltaQty=-order.currentQty;
          }else{
            let absQty=floorToLot(Math.abs(order.deltaNotional)/fillPrice,lotStep);
            if(isBuy&&!isPerp){
              const maxCashQty=floorToLot(Math.max(0,cash)/(fillPrice*(1+feeBps/10000)),lotStep);
              absQty=Math.min(absQty,maxCashQty);
            }
            if(absQty<=0||absQty*fillPrice<minNotionalUsdt){
              continue;
            }
            deltaQty=isBuy?absQty:-absQty;
          }

          applyTrade({
            symbol:order.symbol,
            deltaQty,
            fillPrice,
            basePrice:execOpen,
            timestampMs:tOpen,
            reason:"REBALANCE"
          });
        }
        pendingOrder=null;
      }
    }

    // Step B: Advance symbol cursors up to tClose, apply funding, and handle delistings/migrations.
    for(const [sym,bars] of sortedBarsBySymbol.entries()){
      let idx=cursorBySymbol.get(sym);
      while(idx<bars.length&&bars[idx].close_time_ms<=tClose){
        const b=bars[idx];
        const cp=isPerp?b.perp_close:b.spot_close;
        if(Number.isFinite(cp)&&cp>0){
          lastPriceBySymbol.set(sym,cp);
        }
        idx+=1;
      }
      cursorBySymbol.set(sym,idx);
    }

    if(isPerp){
      for(const [sym,qty] of qtyBySymbol.entries()){
        if(qty===0)continue;
        const bar=barsBySymbol.get(sym)?.get(tOpen);
        if(bar&&bar.funding_settled_in_bar!==null&&bar.funding_settled_in_bar!==undefined){
          const markPrice=Number.isFinite(bar.perp_close)&&bar.perp_close>0
            ?bar.perp_close
            :lastPriceBySymbol.get(sym);
          if(Number.isFinite(markPrice)&&markPrice>0){
            cash-=qty*markPrice*bar.funding_settled_in_bar;
          }
        }
      }
    }

    // Check delisting / migration forced exit at bar tClose.
    const nextOpenMs=tOpen+intervalMs;
    const nextMonth=monthKey(nextOpenMs);
    const currStatusMap=universeByMonth.get(asOfMonth)?.statusBySymbol;
    const nextStatusMap=universeByMonth.get(nextMonth)?.statusBySymbol;

    for(const [sym,qty] of [...qtyBySymbol.entries()]){
      if(qty===0)continue;
      const bar=barsBySymbol.get(sym)?.get(tOpen);
      if(!bar)continue;
      const symBars=sortedBarsBySymbol.get(sym)||[];
      const isLastBar=i<decisionTimes.length-1&&symBars.length>0&&symBars[symBars.length-1].open_time_ms===tOpen&&nextOpenMs<split.end_ms;
      const currStatus=currStatusMap?.get(sym);
      const nextStatus=nextStatusMap?.get(sym);
      const nextMissing=i<decisionTimes.length-1&&!barsBySymbol.get(sym)?.has(nextOpenMs);
      const isTransitioningOut=(
        (nextMonth!==asOfMonth&&(nextStatus==="DELISTED"||nextStatus==="MIGRATED"))||
        currStatus==="DELISTED"||
        currStatus==="MIGRATED"
      );

      if(isLastBar||(isTransitioningOut&&(nextMonth!==asOfMonth||nextMissing))){
        const exitBase=isPerp?bar.perp_close:bar.spot_close;
        if(Number.isFinite(exitBase)&&exitBase>0){
          const exitSlipBps=slippageBps+50;
          const exitFill=qty>0
            ?exitBase*(1-exitSlipBps/10000)
            :exitBase*(1+exitSlipBps/10000);
          applyTrade({
            symbol:sym,
            deltaQty:-qty,
            fillPrice:exitFill,
            basePrice:exitBase,
            timestampMs:tClose,
            reason:"DELIST_OR_MIGRATE_EXIT"
          });
        }
      }
    }

    // Step C: Mark-to-market equity at bar tClose.
    let equityAtClose=cash;
    for(const [sym,qty] of qtyBySymbol.entries()){
      const p=lastPriceBySymbol.get(sym)??0;
      equityAtClose+=qty*p;
    }
    equityCurve.push({timestampMs:tClose,equity:equityAtClose});

    // Step D: Compute target weights at bar tClose for t+1 open.
    if(i<decisionTimes.length-1){
      const activeUniverse=universeByMonth.get(asOfMonth)?.selected||[];
      const currentWeights={};
      if(equityAtClose>0){
        for(const [sym,qty] of qtyBySymbol.entries()){
          const p=lastPriceBySymbol.get(sym)??0;
          if(qty!==0&&p>0){
            currentWeights[sym]=(qty*p)/equityAtClose;
          }
        }
      }

      const historyBySymbol={};
      for(const sym of new Set([...activeUniverse,"BTCUSDT",...qtyBySymbol.keys()])){
        const bars=sortedBarsBySymbol.get(sym);
        if(!bars)continue;
        const endIdx=cursorBySymbol.get(sym)||0;
        if(endIdx>0){
          const startIdx=Math.max(0,endIdx-maxContextBars);
          historyBySymbol[sym]=bars.slice(startIdx,endIdx);
        }
      }
      const btcAll=sortedBarsBySymbol.get("BTCUSDT")||[];
      const btcEnd=cursorBySymbol.get("BTCUSDT")||0;
      const btcHistory=btcEnd>0?btcAll.slice(Math.max(0,btcEnd-maxContextBars),btcEnd):[];

      const ctx=buildContext({
        asOfCloseMs:tClose,
        interval,
        universe:activeUniverse,
        historyBySymbol,
        btcHistory,
        currentWeights,
        params:params??strategy.defaultParams??null,
        alreadyFiltered:true
      });
      const rawOutput=strategy.computeTargetWeights(ctx);
      const validated=validateTargetWeights(rawOutput,{universe:activeUniverse,mode});
      pendingOrder={
        intendedOpenMs:tOpen+intervalMs,
        weights:validated.weights
      };
    }
  }

  // Include mark-to-market unrealized PnL of remaining open positions in grossProfit/grossLoss.
  for(const [sym,qty] of qtyBySymbol.entries()){
    if(qty===0)continue;
    const mark=lastPriceBySymbol.get(sym);
    const avg=avgEntryBySymbol.get(sym);
    if(Number.isFinite(mark)&&Number.isFinite(avg)){
      const unrealized=qty>0?qty*(mark-avg):Math.abs(qty)*(avg-mark);
      if(unrealized>0)grossProfit+=unrealized;
      else if(unrealized<0)grossLoss+=Math.abs(unrealized);
    }
  }

  const metrics=computeMetrics({
    equityCurve,
    trades,
    feesPaid,
    slippagePaid,
    grossProfit,
    grossLoss,
    interval,
    totalNotionalTraded,
    initialCapital
  });

  return {
    strategyId:strategy.id||"unknown",
    mode,
    modeTag,
    splitName,
    initialCapital,
    feeBps,
    slippageBps,
    minNotionalUsdt,
    params:params??strategy.defaultParams??null,
    metrics,
    equityCurve,
    trades,
    untradableDustEvents,
    noFillCount
  };
}
