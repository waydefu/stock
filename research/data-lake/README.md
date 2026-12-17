# 離線真實歷史資料湖（`research/data-lake/`，#105）

本模組負責從 Binance Vision 公開靜態檔下載、校驗、正規化並建置本機 DuckDB 歷史資料湖（`research/data/lake.duckdb`），專供 `research/` 沙盒進行零未來資訊洩漏（zero-lookahead）與抗存活偏差（anti-survivorship）的策略研究。

## 核心設計與零洩漏契約
1. **純公開來源與完整性驗證**：只允許 `https://data.binance.vision` 與 `https://s3-ap-northeast-1.amazonaws.com/data.binance.vision`；所有 `.zip` 均先驗證對應 `.CHECKSUM` SHA-256，並以純 Node.js 24 (`node:zlib` + `node:crypto`) 單檔解壓，拒絕路徑穿越、多檔壓縮或損毀封包。
2. **Spot 2025-01+ 微秒時間正規化**：Spot 月檔自 2025-01 起由 13 位毫秒改為 16 位微秒，`csv.js` 以 `BigInt` 驗證整微秒邊界並精確轉為 UTC epoch 毫秒。
3. **Funding Rate 嚴格因果對齊與缺段標記**：真實 `calc_time` 常見 `+0..+31ms` 結算抖動（如 `08:00:00.027Z`）；資料湖同時保存原始 `calc_time_ms` 與四捨五入整點 `settlement_slot_ms`（抖動容限 `<= 60000ms`），並於 `aligned_4h_panel` / `aligned_1d_panel` 嚴格以 `settlement_slot_ms <= close_time_ms AND calc_time_ms <= close_time_ms`（區間結算為 `[open_time_ms, close_time_ms]`）對齊，`event_at_ms = close_time_ms` 與 `verify-split` 切分邊界一致。`funding_settled_in_bar` 僅依該根 K 線區間內已收盤結算檢核起訖涵蓋與內部連續性（絕不回看下一根或盲測期資料，避免解鎖盲測改寫驗證集）；跨日週期切換等事後異常另記錄於 `ingest_anomalies`（`FUNDING_GAP` / `FUNDING_INCOMPLETE_DAY`）供品質報告稽核。
4. **OI 與早收盤對齊**：`oi_metrics` 僅取 `create_time_ms > open_time_ms AND create_time_ms <= close_time_ms` 的最新紀錄；若現貨因遷移或下架提早收盤而永續持續交易，`aligned_4h_panel` / `aligned_1d_panel` 以 `(symbol, open_time_ms, close_time_ms)` 各自輸出對應收盤事件，既不在現貨提早收盤時刻偷看永續價，也不遺失永續收盤 K 線；缺口絕不合成前向填補（`KLINE_GAP` 只記於 `ingest_anomalies`）。
5. **抗存活偏差 Universe 與期現合約對映**：`config.json` 納入 91 個涵蓋 2021–2026 各輪高流動性與改名／下架／崩盤幣種（包含 `RNDR→RENDER`、`MATIC→POL`、`FTM→S`、`EOS→A`、`GXS→REI`、`TON→GRAM` 換幣連續性與 `WAVES`/`BLZ`/`BSW`/`HOOK`/`SXP`/`MBOX`/`REI` 下架紀錄，並以明確黑名單排除穩定幣與歷史槓桿代幣，絕不誤殺如 `JUPUSDT`、`SYRUPUSDT` 等現貨標的；亦支援 `fetch --discover-symbols` 從 Binance Vision S3 動態探索）；`symbol_perp_map`（`perp_symbol_aliases`）在 `fetch` 與 `aligned_*_panel` 自動將倍數或改名永續合約（如 `1000PEPEUSDT`/`1000SHIBUSDT`/`1000FLOKIUSDT`/`1000LUNCUSDT`/`1000BONKUSDT`/`1000XECUSDT`/`1000BTTCUSDT` 及重上市後的 `LUNA2USDT`/`DODOXUSDT`）按 `price_divisor` 換算至現貨計價單位並對齊資金費率與 OI（原始 `perp_klines`/`funding_rates` 表維持 Binance 原始合約代號不變）；`symbol_asset_epochs` 與 `universe_membership` 以 `(effective_from_ms, effective_to_ms, asset_id)` 嚴格隔離月中重上市資產（即使僅匯入 4H 資料，2022-05-31 `LUNAUSDT` 仍獨立標記為 `LUNAUSDT#relaunch-2022-05-31`）。
6. **三段式時間切分鎖定**：`splits.lock.json` 固定 `TRAIN`（2022–2023）、`VALIDATION`（2024）、`LOCKED_HOLDOUT`（2025–2026-11）；未解鎖時 `ingest` 在異常偵測與實體寫入前即完全剔除盲測列（`lake.duckdb` 零盲測位元組與異常紀錄），`aligned_4h_panel` / `aligned_1d_panel` 嚴格對齊 `[TRAIN.start_ms, effective_end_ms)` 並與 `verify-split` 一致（需暖身 K 線時改查 `aligned_1d_warmup_panel`）。

## CLI 用法
```bash
# 下載指定幣種與非盲測驗證區間（可先略過或分批下載 daily OI metrics）
node research/data-lake/cli.js fetch --symbols BTCUSDT,ETHUSDT --intervals 4h,1d --from 2024-11 --to 2024-11 --skip-metrics

# 驗證解壓並匯入 research/data/lake.duckdb
node research/data-lake/cli.js ingest

# 檢查 split 邊界（若未加 --unlock-holdout 且觸及 LOCKED_HOLDOUT 會拒絕）
node research/data-lake/cli.js verify-split --query-end 2024-12-31T23:59:59.999Z

# 產生資料品質摘要報告
node research/data-lake/cli.js report
```
