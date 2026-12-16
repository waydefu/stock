import {existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {dirname,join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {runDuckdbSql,verifySplitGuard} from "../data-lake/lake.js";
import {BACKTEST_MODES} from "./contract.js";
import {runBacktest} from "./engine.js";
import {evaluateTournamentGate} from "./gate.js";
import {runGoldenParityCheck} from "./parity.js";
import {ALL_STRATEGIES,CANDIDATE_STRATEGIES} from "./strategies/index.js";

const HERE=fileURLToPath(new URL(".",import.meta.url));
const RESEARCH_ROOT=resolve(HERE,"..");
const DEFAULT_DB_PATH=join(RESEARCH_ROOT,"data","lake.duckdb");
const DEFAULT_SPLITS_PATH=join(RESEARCH_ROOT,"data-lake","splits.lock.json");

function parseArgs(argv){
  const flags={};
  for(let i=0;i<argv.length;i++){
    const token=argv[i];
    if(!token.startsWith("--"))continue;
    const eq=token.indexOf("=");
    if(eq!==-1){
      flags[token.slice(2,eq)]=token.slice(eq+1);
      continue;
    }
    const key=token.slice(2);
    const next=argv[i+1];
    if(!next||next.startsWith("--")){
      flags[key]=true;
    }else{
      flags[key]=next;
      i+=1;
    }
  }
  return flags;
}

function sqlStr(val){
  return `'${String(val).replaceAll("'","''")}'`;
}

function loadLakeFromDuckdb({dbPath,interval,maxEndMs}){
  const panelView=interval==="1d"?"aligned_1d_panel":"aligned_4h_panel";
  const tmpDir=join(dirname(dbPath),`.tmp-bt-${process.pid}`);
  mkdirSync(tmpDir,{recursive:true});
  const panelFile=join(tmpDir,"panel.ndjson");
  const universeFile=join(tmpDir,"universe.ndjson");

  try{
    runDuckdbSql(dbPath,`
      COPY (
        SELECT *
        FROM ${panelView}
        WHERE close_time_ms < ${Math.trunc(maxEndMs)}
        ORDER BY open_time_ms, symbol
      ) TO ${sqlStr(panelFile)} (FORMAT JSON);
      COPY (
        SELECT *
        FROM universe_membership
        ORDER BY as_of_month, symbol
      ) TO ${sqlStr(universeFile)} (FORMAT JSON);
    `);
    const readNdjson=p=>readFileSync(p,"utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line=>JSON.parse(line));
    return {
      panelRows:readNdjson(panelFile),
      universeRows:readNdjson(universeFile)
    };
  }finally{
    rmSync(tmpDir,{recursive:true,force:true});
  }
}

function fmtPct(v){
  return `${Number(v).toFixed(2)}%`;
}

function fmtNum(v,digits=2){
  return Number(v).toFixed(digits);
}

function renderTournamentReport({
  interval,
  splitsRun,
  resultsBySplit,
  stressMatrix,
  perpComparison,
  verdicts
}){
  const lines=[
    `# Alpha 策略淘汰賽報告（${interval.toUpperCase()}）`,
    "",
    `- 預設成本模型：\`feeBps=20\`, \`slippageBps=10\`, \`minNotionalUsdt=10\``,
    `- 測試切分：${splitsRun.map(s=>`\`${s}\``).join(", ")}`,
    ""
  ];

  for(const splitName of splitsRun){
    lines.push(`## ${splitName}（1,000 USDT vs 30 USDT）`);
    lines.push("| 策略 | 本金 | 報酬率 | CAGR | Sharpe | MaxDD | Calmar | TUW(天) | PF | 交易數 | 週轉率 | 費用拖累 |");
    lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
    for(const row of resultsBySplit[splitName]){
      const m=row.metrics;
      lines.push(
        `| \`${row.strategyId}\` | ${row.initialCapital} | ${fmtPct(m.totalReturnPct)} | ${fmtPct(m.netCagr)} | ${fmtNum(m.sharpe,3)} | ${fmtPct(m.maxDrawdownPct)} | ${fmtNum(m.calmar,2)} | ${fmtNum(m.maxTimeUnderWaterDays,1)} | ${fmtNum(m.profitFactor,2)} | ${m.tradeCount} | ${fmtNum(m.turnover,2)}x | ${fmtPct(m.feeDragPct)} |`
      );
    }
    lines.push("");
  }

  lines.push("## VALIDATION 成本壓力矩陣（1,000 USDT）");
  lines.push("| 策略 | feeBps | slippageBps | CAGR | Sharpe | MaxDD | 交易數 |");
  lines.push("|---|---|---|---|---|---|---|");
  for(const r of stressMatrix){
    lines.push(
      `| \`${r.strategyId}\` | ${r.feeBps} | ${r.slippageBps} | ${fmtPct(r.metrics.netCagr)} | ${fmtNum(r.metrics.sharpe,3)} | ${fmtPct(r.metrics.maxDrawdownPct)} | ${r.metrics.tradeCount} |`
    );
  }
  lines.push("");

  lines.push("## RESEARCH_ONLY_PERP_1X 比較（VALIDATION，1,000 USDT）");
  lines.push("| 策略 | 模式標記 | CAGR | Sharpe | MaxDD | 交易數 |");
  lines.push("|---|---|---|---|---|---|");
  for(const r of perpComparison){
    lines.push(
      `| \`${r.strategyId}\` | \`${r.modeTag}\` | ${fmtPct(r.metrics.netCagr)} | ${fmtNum(r.metrics.sharpe,3)} | ${fmtPct(r.metrics.maxDrawdownPct)} | ${r.metrics.tradeCount} |`
    );
  }
  lines.push("");

  lines.push("## VALIDATION Alpha 生死門（GO / NO_GO）");
  lines.push("| 候選策略 | 判定 | 參數高原通過 | Golden Parity | 失敗項目 |");
  lines.push("|---|---|---|---|---|");
  for(const v of verdicts){
    const failText=v.gate.failedCriteria.length===0?"無":v.gate.failedCriteria.join("; ");
    lines.push(
      `| \`${v.strategyId}\` | **${v.gate.verdict}** | ${v.gate.summary.plateauPassed}/${v.gate.summary.plateauTotal} | ${v.parity.passed?"PASS":"FAIL"} (${fmtNum(v.parity.maxDiffBps,4)} bps) | ${failText} |`
    );
  }
  lines.push("");
  return lines.join("\n");
}

function main(){
  const flags=parseArgs(process.argv.slice(2));
  const dbPath=flags.db?resolve(flags.db):DEFAULT_DB_PATH;
  const splitsPath=flags.splits?resolve(flags.splits):DEFAULT_SPLITS_PATH;
  const interval=flags.interval==="1d"?"1d":"4h";
  const unlockHoldout=Boolean(flags["unlock-holdout"]);
  const splitsLock=JSON.parse(readFileSync(splitsPath,"utf8"));
  const requestedSplits=(flags["splits-list"]||flags.splits_list)
    ?String(flags["splits-list"]||flags.splits_list).split(",").map(s=>s.trim()).filter(Boolean)
    :["TRAIN","VALIDATION"];

  const manifestCandidate=join(dirname(dbPath),"manifest.json");
  const manifestPath=(existsSync(manifestCandidate)||splitsLock.manifest_sha256)?manifestCandidate:null;

  for(const splitName of requestedSplits){
    const split=splitsLock.splits[splitName];
    if(!split)throw new Error(`INVALID_SPLIT: ${splitName}`);
    verifySplitGuard({
      splitsLock,
      queryEndMs:split.end_ms-1,
      unlockHoldout,
      manifestPath
    });
  }

  const maxEndMs=Math.max(...requestedSplits.map(s=>splitsLock.splits[s].end_ms));
  const {panelRows,universeRows}=loadLakeFromDuckdb({dbPath,interval,maxEndMs});

  const resultsBySplit={};
  for(const splitName of requestedSplits){
    const rows=[];
    for(const strategy of ALL_STRATEGIES){
      for(const initialCapital of [1000,30]){
        rows.push(runBacktest({
          strategy,
          panelRows,
          universeRows,
          splitsLock,
          splitName,
          unlockHoldout,
          mode:BACKTEST_MODES.SPOT_LONG_ONLY,
          interval,
          initialCapital,
          feeBps:20,
          slippageBps:10,
          minNotionalUsdt:10
        }));
      }
    }
    resultsBySplit[splitName]=rows;
  }

  const evalSplit=requestedSplits.includes("VALIDATION")?"VALIDATION":requestedSplits[0];
  const stressMatrix=[];
  for(const strategy of CANDIDATE_STRATEGIES){
    for(const feeBps of [10,20]){
      for(const slippageBps of [0,10,30]){
        stressMatrix.push(runBacktest({
          strategy,
          panelRows,
          universeRows,
          splitsLock,
          splitName:evalSplit,
          unlockHoldout,
          mode:BACKTEST_MODES.SPOT_LONG_ONLY,
          interval,
          initialCapital:1000,
          feeBps,
          slippageBps,
          minNotionalUsdt:10
        }));
      }
    }
  }

  const perpComparison=CANDIDATE_STRATEGIES.map(strategy=>runBacktest({
    strategy,
    panelRows,
    universeRows,
    splitsLock,
    splitName:evalSplit,
    unlockHoldout,
    mode:BACKTEST_MODES.RESEARCH_ONLY_PERP_1X,
    interval,
    initialCapital:1000,
    feeBps:20,
    slippageBps:10,
    minNotionalUsdt:10
  }));

  const evalRows=resultsBySplit[evalSplit];
  const btcBenchmark1000=evalRows.find(r=>r.strategyId==="BTC_BUY_HOLD"&&r.initialCapital===1000);
  const verdicts=CANDIDATE_STRATEGIES.map(strategy=>{
    const candidate1000=evalRows.find(r=>r.strategyId===strategy.id&&r.initialCapital===1000);
    const candidate30=evalRows.find(r=>r.strategyId===strategy.id&&r.initialCapital===30);
    const plateauRuns=(strategy.paramGrid||[]).map(params=>runBacktest({
      strategy,
      panelRows,
      universeRows,
      splitsLock,
      splitName:evalSplit,
      unlockHoldout,
      mode:BACKTEST_MODES.SPOT_LONG_ONLY,
      interval,
      initialCapital:1000,
      feeBps:20,
      slippageBps:10,
      minNotionalUsdt:10,
      params
    }));
    const parity=runGoldenParityCheck({
      strategy,
      panelRows,
      universeRows,
      splitsLock,
      splitName:evalSplit,
      unlockHoldout,
      mode:BACKTEST_MODES.SPOT_LONG_ONLY,
      interval,
      initialCapital:1000,
      feeBps:20,
      slippageBps:10,
      minNotionalUsdt:10,
      maxBars:500
    });
    const gate=evaluateTournamentGate({
      candidate1000,
      candidate30,
      btcBenchmark1000,
      plateauRuns,
      parityResult:parity
    });
    return {strategyId:strategy.id,gate,parity};
  });

  const markdown=renderTournamentReport({
    interval,
    splitsRun:requestedSplits,
    resultsBySplit,
    stressMatrix,
    perpComparison,
    verdicts
  });

  if(flags.out){
    const outPath=resolve(flags.out);
    writeFileSync(outPath,markdown,"utf8");
    console.log(JSON.stringify({outPath,verdicts:verdicts.map(v=>({id:v.strategyId,verdict:v.gate.verdict}))},null,2));
  }else{
    console.log(markdown);
  }
}

main();
