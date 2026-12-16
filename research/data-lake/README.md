# 離線真實歷史資料湖（`research/data-lake/`，#105）

本模組負責從 Binance Vision 公開靜態檔下載、校驗、正規化並建置本機 DuckDB 歷史資料湖（`research/data/lake.duckdb`），專供 `research/` 沙盒進行零未來資訊洩漏（zero-lookahead）與抗存活偏差（anti-survivorship）的策略研究。

## 核心設計與零洩漏契約
1. **純公開來源與完整性驗證**：只允許 `https://data.binance.vision` 與 `https://s3-ap-northeast-1.amazonaws.com/data.binance.vision`；所有 `.zip` 均先驗證對應 `.CHECKSUM` SHA-256，並以純 Node.js 24 (`node:zlib` + `node:crypto`) 單檔解壓，拒絕路徑穿越、多檔壓縮或損毀封包。
2. **Spot 2025-01+ 微秒時間正規化**：Spot 月檔自 2025-01 起由 13 位毫秒改為 16 位微秒，`csv.js` 以 `BigInt` 驗證整微秒邊界並精確轉為 UTC epoch 毫秒。
3. **Funding Rate 嚴格因果對齊**：真實 `calc_time` 常見 `+0..+31ms` 結算抖動（如 `08:00:00.027Z`）；資料湖同時保存原始 `calc_time_ms` 與四捨五入整點 `settlement_slot_ms`（抖動容限 `<= 60000ms`），並於 `aligned_4h_panel` / `aligned_1d_panel` 嚴格以 `settlement_slot_ms <= close_time_ms AND calc_time_ms <= close_time_ms`（區間結算為 `[open_time_ms, close_time_ms]`）對齊，確保每列均滿足 `funding_calc_time_ms < event_at_ms`。
4. **OI 嚴格時點對齊**：`oi_metrics` 僅取 `create_time_ms > open_time_ms AND create_time_ms <= close_time_ms` 的最新紀錄，嚴格排除 `close_time_ms + 1` 之後的資料，且絕不合成前向填補（`KLINE_GAP` 只記於 `ingest_anomalies`）。
5. **抗存活偏差 Universe**：`config.json` 納入 27 個幣種（含 `MATICUSDT -> POLUSDT`、`FTMUSDT -> SUSDT`、`EOSUSDT` 下架、`LUNAUSDT`、`FTTUSDT` 崩盤）；`universe_membership` 嚴格只讀 `close_time_ms < month_start_ms` 的 `1d` K 線與上市天數（`>= 90` 天）計算月度候選池。
6. **三段式時間切分鎖定**：`splits.lock.json` 固定 `TRAIN`（2022–2023）、`VALIDATION`（2024）、`LOCKED_HOLDOUT`（2025–2026-11），預設鎖定盲樣本查詢（`HOLDOUT_LOCKED`）。

## CLI 用法
```bash
# 下載指定幣種與區間（可先略過或分批下載 daily OI metrics）
node research/data-lake/cli.js fetch --symbols BTCUSDT,ETHUSDT --intervals 4h,1d --from 2026-11 --to 2026-11 --skip-metrics

# 驗證解壓並匯入 research/data/lake.duckdb
node research/data-lake/cli.js ingest

# 檢查 split 邊界（若未加 --unlock-holdout 且觸及 LOCKED_HOLDOUT 會拒絕）
node research/data-lake/cli.js verify-split --query-end 2024-12-31T23:59:59.999Z

# 產生資料品質摘要報告
node research/data-lake/cli.js report
```
