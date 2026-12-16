# 4H/1D 真實成本回測與多策略淘汰賽（`research/backtest/`，#67）

本模組為純 Node.js 24 ESM 離線回測引擎與策略淘汰賽（Alpha 生死門），建立於 `research/data-lake/`（#105）之上，與正式前端／執行端完全隔離。

## 架構與核心保證
1. **零未來資訊洩漏（`contract.js`）**：每根 K 線收盤 `t` 僅能存取 `close_time_ms <= asOfCloseMs` 且經 `deepFreeze` 凍結的歷史資料，以及 `as_of_month` 對應 `SELECTED` 活躍 universe。
2. **真實成交模型（`engine.js`）**：於 `t` 收盤決策、於 `t+1` 開盤成交（缺 bar 記為 `NO_FILL`，不猜價）；預設保守成本為 `feeBps=20`、`slippageBps=10`、`minNotionalUsdt=10`；支援 `lotStep` 捨去與不可交易零頭（`untradableDustEvents`）、`DELISTED`/`MIGRATED` 強制以最後可用收盤價加罰 `50 bps` 出清，以及僅供研究對照的 `RESEARCH_ONLY_PERP_1X` 資金費率結算（強制標記 `RESEARCH_ONLY_EXECUTION_FORBIDDEN`）。
3. **三段盲測鎖定**：預設依 `research/data-lake/splits.lock.json` 執行 `TRAIN`（2022–2023）與 `VALIDATION`（2024），未顯式傳入 `--unlock-holdout` 時存取 `LOCKED_HOLDOUT` 會直接拋出 `HOLDOUT_LOCKED`。
4. **基準與候選策略（`strategies/`）**：
   - Benchmarks：`CASH`、`BTC_BUY_HOLD`、`UNIVERSE_EQUAL_WEIGHT_BUY_HOLD`
   - Candidates：`trend_vol_target`、`regime_filtered_trend`、`alt_btc_momentum_rotation`、`funding_oi_crowding_filter`
5. **Alpha 生死門與 Golden Parity（`gate.js`、`parity.js`）**：須同時通過 30/1000 USDT 雙本金正報酬、最低交易數、Sharpe/Calmar、風險調整擊敗 BTC、MaxDD/TUW 上限、PF/費用拖累、參數高原（`>= 4` 組且 `>= 75%` 穩定）及 `<= 1 bps` Golden Parity 檢查才可獲 `GO`。

## CLI 用法
```bash
node research/backtest/cli.js --db research/data/lake.duckdb --interval 4h --out research/data/tournament-4h.md
```
