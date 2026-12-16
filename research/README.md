# Research 雙軌研究沙盒（ADR 0007）

本目錄為離線研究與策略實驗沙盒，與正式執行／前端／原生交付（`js/`、`server/`、`src-tauri/`、`dist/`）完全隔離。

## 規則與語言規範
- **資料整理／報表**：允許使用 DuckDB／SQL 進行離線歷史資料清洗、特徵整理與統計報表。
- **策略訊號函式（`target_weight`）**：必須以純 Node.js 24 ESM 模組撰寫，確保研究與執行期無語言實作偏差；若中途使用跨語言工具，進入 PAPER 候選前必須通過 Golden Parity Test（差異 `> 1 bps` 即失敗）。
- **資料不入版控**：`research/data/`、`*.duckdb`、`*.duckdb.wal`、`*.parquet` 已列入 `.gitignore`，只放本機離線資料，不得提交至 Git。

## 隔離紅線（由 `tests/research-sandbox.test.js` 與 CI 把關）
1. 禁止存取 `process.env`、任何金鑰或 secret header（如 `X-MBX-APIKEY`）。
2. 禁止呼叫私有或下單／帳戶 API（如 `/api/v3/order`、`/fapi/v1/order`、`/sapi/`）。
3. 禁止使用 `eval`、`new Function`。
4. 禁止參照、匯入或修改 `archive/stock-v1/`。
5. `js/` 與 `server/` 禁止匯入 `research/`；`scripts/stage-web.js` 的 `WEB_ASSETS` 與 `dist/` 永不包含 `research/`。
6. CodeQL 掃描 `research`（略過 `research/data`），`npm run check:syntax` 檢查 `research/**/*.{js,mjs,cjs}`（略過 `research/data`）。
