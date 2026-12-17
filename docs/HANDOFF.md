# 交接紀錄｜Crypto Lab v2（2026-12-17）

本檔供下一個 session 或代理快速接手目前進度，不取代 `docs/PROJECT_STATUS.md`（唯一現況來源）、`GOVERNANCE.md` 或 `AGENTS.md`。本檔僅記錄公開狀態、分支／SHA、已驗證契約與待辦步驟，不含任何秘密或私密路徑。

## 1. 目前狀態總覽

| 項目 | 分支／目標 | Commit SHA | 狀態 | 備註 |
| :--- | :--- | :--- | :--- | :--- |
| 主線 | `main` | `fe2b691` | 已更新 | PR `#107`（Issue `#106` 雙軌研究沙盒）已 squash merge |
| PR `#108`（Issue `#105`） | `feat/105-historical-data-lake` → `main` | `57dfa568ee36bbf020420b1f006ef2ccb8e23935` | `OPEN` / `MERGEABLE` | GitHub CI **5/5 PASSED**；已修完第 9 輪 Hermes 審查全部 4 項並推送，**待跑第 10 輪合併前審查** |
| PR `#109`（Issue `#67`） | `feat/67-alpha-backtest-tournament` → `feat/105-historical-data-lake` | `97a8b54ccbbca23ab33016c8baf27b2a1f10c190` | `OPEN` | 尚未套用 `#105` 最終 schema 對齊與硬化修正（清單見第 4 節） |
| v2 策略分支 | `feat/67-v2-vol-managed-strategies` | `81dcb24ce33c5329b7ffe5dc7b03cddc2a80cedf` | 已推送至 `origin` | 領先 `97a8b54` 剛好 1 commit（可直接 `--ff-only` 併入 `#109`） |
| 盲測集 | `LOCKED_HOLDOUT`（`2025-01`..`2026-11`） | — | **嚴格封鎖** | 策略迭代期間禁止 `--unlock-holdout` |
| 審查帳本 | `f8-ship owed` | — | 乾淨（0 筆欠審） | 推送／開 PR／審查／合併一律走 `f8-ship` |

> **重大資料保全警告（刪除 `#105` worktree 前必做）**
> 本機已下載且列入 `.gitignore` 的 **12,410 份** Binance Vision 歷史 `.zip`（27 檔核心／生命週期幣種 2021-10..2026-11 + `BTCUSDT`/`ETHUSDT`/`SOLUSDT` 日頻 OI metrics）與舊 schema `lake.duckdb`，目前存放在 `feat/105-historical-data-lake` 對應 worktree 的 `research/data/` 底下。**移除該 worktree 前，務必先把整包 `research/data/` 搬移到主工作區的 `research/data/` 並確認檔數。**

---

## 2. PR `#108` 已完成修正與不可退化不變量

### 第 9 輪修正（`57dfa56`，本機 47/47 測試與 5 項靜態檢查全過，CI 5/5 通過）
1. **倍數／改名永續合約對齊**：`config.json` 新增 `perp_symbol_aliases`、`schema.sql` 新增 `symbol_perp_map`、`fetch.js` 去重拉取、`lake.js` 補齊 `oi_metrics` 對齊鍵；`aligned_4h_panel`／`aligned_1d_warmup_panel` 將 `1000PEPEUSDT`、`1000SHIBUSDT`、`1000FLOKIUSDT`、`1000LUNCUSDT`、`1000BONKUSDT`、`1000XECUSDT`、`1000BTTCUSDT`（`price_divisor=1000`）及重上市後的 `LUNA2USDT`（`>= 2022-05-31`）、`DODOXUSDT`（`>= 2023-08-01`）（`price_divisor=1`）換算至現貨單位；原始 `perp_klines`/`funding_rates` 表維持 Binance 原合約代號與數值。
2. **補齊全池生命週期紀錄**：依 Binance Vision 實測 S3 最後一根 K 線補入 `RNDR→RENDER`、`GXS→REI`、`EOS→A`（Vaulta 1:1 換幣）、`TON→GRAM` 換幣連續性，與 `WAVES`、`BLZ`、`BSW`、`HOOK`、`SXP`、`MBOX`、`REI` 精確下架時間；新增 `REIUSDT`、`AUSDT`、`GRAMUSDT` 至預設池（88 → 91 檔）。
3. **整月缺資金費率不漏報**：`lake.js` 移除 `symbolsWithFunding.has(bar.symbol)` 限制，任何永續幣種只要 1D 或 4H 滿 24 小時日完全缺少資金費率檔，皆記錄 `FUNDING_INCOMPLETE_DAY`（純現貨不誤報、同日不重複）。
4. **WAL 復原即刻落盤**：`fetch.js` 在 `runPool` 開始前先 flush `startupRecovered` 並清除舊 journal，避免下一批首個請求 HTTP 503 時將已救回的 `.zip` 留在 `manifest.json` 之外。

### 不可退化契約（若後續審查有意見，請守住這 4 條）
- **嚴格因果資金費率（第 8 輪 Blocker 決議）**：`aligned_4h_panel` 與 `aligned_1d_warmup_panel` 的 `funding_settled_in_bar` **只看該根 K 線區間內已收盤結算**，絕不回看下一根 K 線或 `ingest_anomalies`（避免解鎖 2025-01-01 盲測時改寫已收盤的 2024-12-31 `VALIDATION`）。跨日週期切換等事後異常只記在 `ingest_anomalies` 供品質報告稽核。
- **早停盤分列事件**：`spot_klines` 與 `perp_klines` 以 `(symbol, open_time_ms, close_time_ms)` `FULL OUTER JOIN`，`event_at_ms = close_time_ms`；早停盤現貨列與完整永續列分開輸出，避免在停盤時刻偷看晚收盤永續價。
- **明確黑名單**：`excluded_symbols` 採 82 檔明列（穩定幣與歷史槓桿代幣），**不要改回 `(UP|DOWN|BULL|BEAR)USDT$` 正則**（會誤殺 `JUPUSDT`、`SYRUPUSDT`）。
- **重上市隔離**：`symbol_asset_epochs` 獨立隔離 `LUNAUSDT`（`2022-05-31`）與 `FTTUSDT`（`2023-09-22`），即使僅匯入 4H 也能區分 `asset_id`。

---

## 3. 下次接手步驟（依序執行）

### 步驟 A：審查並合併 PR `#108`
1. 切進 `feat/105-historical-data-lake` worktree，確認 `gh pr checks 108` 仍為 `57dfa56` 5/5 全綠。
2. 執行 `f8-ship review-request 108`，確認本機 `MemAvailable >= 4100 MB` 後執行 `f8-ship review 57dfa568ee36bbf020420b1f006ef2ccb8e23935`（timeout `>= 1500s`）。
3. 若回 `BLOCK`（exit 7）：修完並補回歸測試（守住上方 4 條不變量），跑 `node --test tests/research-data-lake.test.js tests/research-sandbox.test.js` 與 5 項靜態檢查，提交並 `f8-ship push`、等 CI 綠燈再重審。
4. 取得 `APPROVE` 後：
   - **先搬移 `research/data/` 到主工作區並確認 12,410 份 `.zip` 存在。**
   - 在主工作區執行 `f8-ship merge 108 --squash --delete-branch` 與 `git pull --ff-only`。
   - 移除 `wt-105` worktree 與已合併本地分支 `feat/105-historical-data-lake`。

### 步驟 B：重建主工作區鎖定版 `lake.duckdb`
1. 移除舊版 `manifest.json`（若格式與 `57dfa56` 不同），先針對既有 27 檔已下載幣種跑快取 `fetch`（`--skip-metrics`），再補跑 `BTCUSDT,ETHUSDT,SOLUSDT` OI metrics 快取 `fetch`（避免未經確認就一次抓取其餘 64 檔完整 5 年資料；注意 `LUNAUSDT` 會自動補抓 `LUNA2USDT` 永續）。
   - 既有 27 檔清單：`BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,AVAXUSDT,LINKUSDT,DOTUSDT,TRXUSDT,LTCUSDT,ATOMUSDT,UNIUSDT,NEARUSDT,APTUSDT,ARBUSDT,OPUSDT,SUIUSDT,AAVEUSDT,MATICUSDT,POLUSDT,FTMUSDT,SUSDT,EOSUSDT,LUNAUSDT,FTTUSDT`。
2. 執行 `node research/data-lake/cli.js ingest`（**不加 `--unlock-holdout`**）與 `node research/data-lake/cli.js report`。
3. 驗證 `lake_meta.holdout_unlocked = false`、`spot_klines` 無 `>= 2025-01-01` 資料、`aligned_1d_panel` 自 `2022-01-01` 起、`aligned_1d_warmup_panel` 含 `2021-10..2021-12` 暖身資料。

### 步驟 C：整理並落地 PR `#109`（Issue `#67`）
1. 在 `wt-67` worktree 執行 `git merge --ff-only 81dcb24`（併入 v2 策略），再 `git merge --no-edit origin/main`（合併已落地 `#108`，**禁止 force push**）。
2. 套用第 4 節已盤點好的 7 項修正並補齊回歸測試。
3. 執行 `node --test tests/research-backtest.test.js tests/research-data-lake.test.js tests/research-sandbox.test.js` 與 5 項靜態檢查 + `git diff --check origin/main`。
4. 對重建後的 `research/data/lake.duckdb` 重跑 1D 淘汰賽（`TRAIN,VALIDATION`，**不加 `--unlock-holdout`**），確認最新績效與 `0.0000 bps` Golden Parity。
5. 提交、`f8-ship push`、用 REST API 將 PR `#109` base 改回 `main`（`gh api -X PATCH repos/waydefu/stock/pulls/109 -f base=main`，因 `gh pr edit --base` 會遇到舊 GraphQL `projectCards` 錯誤；若未觸發 CI 則 close 再 reopen PR `#109`）、更新 PR 說明、等 CI 全綠、`f8-ship review-request 109` + `f8-ship review <sha>`，核准後 `f8-ship merge 109 --squash --delete-branch`。

### 步驟 D：清理與同步
- 主工作區 `git pull --ff-only`，移除 `wt-67`、`wt-v2`（及任何殘留暫存 worktree）與已合併本地分支。
- 確認 `Issue #105`／`#106` 已關閉；`Issue #67` 維持開啟並留言記錄最新 1D 淘汰賽結果（在尚未有策略過 13/13 前，`LOCKED_HOLDOUT` 維持封鎖）。
- 同步更新 `docs/PROJECT_STATUS.md`（並視需要更新 `docs/RISK_REGISTER.md`）。

---

## 4. PR `#109` 已盤點必修正清單（7 項）

1. **`research/backtest/cli.js`**：
   - 以 `../data-lake/cli.js` 的 `parseBoolFlag` 取代 `Boolean(flags["unlock-holdout"])`（避免 `--unlock-holdout=false` 誤判為 `true`）。
   - 嚴格驗證 `--interval` 僅接受 `4h`／`1d`（其餘拋出 `INVALID_INTERVAL`），並拒絕空的 `--splits-list`。
   - 檢查 `dbPath` 存在性；查詢 `LOCKED_HOLDOUT` 前先查 `SELECT holdout_unlocked FROM lake_meta LIMIT 1`，若為 `false` 直接拋出 `HOLDOUT_LOCKED`（避免靜默讀 0 列）；若 `splitsLock.manifest_sha256` 與 `lake_meta.manifest_sha256` 不符則拋出 `MANIFEST_MISMATCH`。
   - 1D 改讀 `aligned_1d_warmup_panel`（取得 `2021-10..2021-12` 暖身 K 線），`ORDER BY open_time_ms, close_time_ms, symbol`。
   - `universe_membership` 查詢加上 `WHERE effective_from_ms < <maxEndMs> ORDER BY as_of_month, symbol, effective_from_ms`。
   - 把 `manifestPath`（支援 `--manifest` 覆寫）傳入**每一次** `runBacktest` 與 `runGoldenParityCheck` 呼叫。
   - `.tmp-bt-${process.pid}-${Date.now()}` 避免並發碰撞；`writeFileSync` 前 `mkdirSync(dirname(outPath), {recursive:true})`；`main()` 加上 `import.meta.url` 入口守衛。
2. **`research/backtest/engine.js`**：
   - **滑價清倉反手 bug（高優先）**：第 262–275 行在 `order.targetWeight === 0` 且滑價使 `Math.abs(order.currentQty * fillPrice) < minNotionalUsdt` 時，原本會落入 `else` 分支用較低的 `fillPrice` 反算賣出股數，導致 `SPOT_LONG_ONLY` 賣過頭變負倉位。須獨立處理 `if (order.targetWeight === 0)`，低於門檻即記為 `untradableDustEvents` 並 `continue`；同時對現貨減倉（`!isPerp && !isBuy`）加上 `Math.min(absQty, Math.max(0, order.currentQty))`。
   - **早停盤分列去重**：索引 `panelRows` 時依模式只保留具正主市場收盤價的列（現貨模式 `spot_close > 0`、永續模式 `perp_close > 0`），並依 `(symbol, open_time_ms)` 去重，避免晚收盤永續列覆蓋早停盤現貨列或重複計入指標。
   - **月中異動與 `asset_id` 隔離**：依 `effective_from_ms`／`effective_to_ms` 解析 `universeRows`（單元測試 mock 省略時由 `as_of_month` 推算），過濾 `effective_from_ms >= split.end_ms`；在 `tOpen`/`tClose`/`nextOpenMs`（`< split.end_ms`）遇到 `DELISTED`／`MIGRATED` 或 `asset_id` 變更（如 `LUNAUSDT` → `LUNAUSDT#relaunch-2022-05-31`）時強制以最後舊價加罰 `50 bps` 出清；建立 `historyBySymbol` 時僅保留與當前 `asset_id` 相同的歷史 K 線，並在 `asset_id` 切換時清除舊 `lastPriceBySymbol`。
3. **`research/backtest/parity.js`**：
   - 接受並轉傳 `manifestPath` 與 `maxContextBars` 至 `verifySplitGuard` 與 `runBacktest`；驗證 `interval`。
   - 完整同步 `engine.js` 的暖身 `refLastPrice` 游標推進、主市場過濾與去重、`effective_from_ms`/`effective_to_ms` 與 `asset_id` 切換邏輯，以及 `targetWeight === 0` 與現貨減倉上限。
4. **`research/backtest/strategies/trend-vol-target.js`**：移除第 1 行未使用的 `getPrice` import。
5. **`research/backtest/strategies/deadband-funding-trend-4h.js`**：於 `description` 註明同時評估於 1D 與 4H（保持 `id` 不變）。
6. **`research/backtest/README.md`**：補列 `vol_managed_regime_cta` 與 `deadband_funding_trend_4h`，並補充 `aligned_1d_warmup_panel` 與 `manifestPath` 說明。
7. **`tests/research-backtest.test.js`**：更新 `makeBar` 的 `event_at_ms` 為 `openMs + intervalMs - 1` 及測試 6 標題（6 候選 + 3 基準），並新增回歸測試覆蓋：`--unlock-holdout=false`／無效 `--interval`、pinned `manifestPath` 轉傳、早停盤 spot/perp 分列不互蓋、月中遷移與 `asset_id` 重上市強制出清與歷史隔離、以及滑價觸發 `untradableDustEvents` 且不變負倉位。

---

## 5. 重建前探索性 1D 淘汰賽快照（僅供參考，須重跑）

以下取自 `#105` 舊 schema（27 檔）上的 `TRAIN`／`VALIDATION` 試跑（`feeBps=20`、`slippageBps=10`、`minNotionalUsdt=10`，`LOCKED_HOLDOUT` 未開啟）；**全部候選皆為 `NO_GO`**，重建 `lake.duckdb` 後必須重跑以取得正式數字：

- `BTC_BUY_HOLD`（1,000 USDT，`VALIDATION`）：CAGR `+111.17%`、Sharpe `1.674`、MaxDD `26.15%`、Calmar `4.25`、TUW `238.0d`。
- `deadband_funding_trend_4h`（1,000 USDT，`VALIDATION`）：CAGR `+23.31%`、Sharpe `1.152`、MaxDD `17.10%`、Calmar `1.36`、TUW `239.0d`、PF `1.82`、64 筆交易、費用拖累 `14.42%`、`6/6` 參數高原、`0.0000 bps` Golden Parity（30 USDT：CAGR `+31.16%`、Sharpe `1.439`、59 筆；`TRAIN` 1,000 USDT：總報酬 `+9.38%`、CAGR `+4.59%`、Sharpe `0.347`）。通過 **12/13** 項，僅未過 `MAX_TUW_DAYS (239.0d > 180d)`。
- `vol_managed_regime_cta`（1,000 USDT，`VALIDATION`）：CAGR `+17.34%`、Sharpe `0.959`、MaxDD `24.81%`、TUW `289.0d`、`5/6` 參數高原、`0.0000 bps` parity（未過 `BEAT_BTC_RISK_ADJUSTED` 與 `MAX_TUW_DAYS`）。

## 6. 待維護者後續決策（不阻擋 PR `#108`/`#109` 合併）
1. 本地 `lake.duckdb` 重建後，是否要繼續補抓 `config.json` 91 檔預設池中其餘 64 檔的 5 年歷史資料（目前已有 27 檔）。
2. PR `#109` 落地後，針對 `MAX_TUW_DAYS`：維持 `180d` 絕對門檻並設計 v3 策略，或另案檢討相對 BTC 238 天盤整期的 TUW 指標（**不得擅自調降 `gate.js` 門檻**）。
