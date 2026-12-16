# ADR 0007｜雙軌研究沙盒與受憲章約束的 PAPER 自動化

狀態：已於 2026-12-17 獲維護者核准接受（#106）。

背景：隨著 M1 公開行情與情報邊界建立，策略探索需要獨立離線實驗空間與較大歷史資料處理能力，同時避免純研究或文件修改觸發昂貴的 Windows/Android 原生打包建置，並在嚴守不可變風控憲章的前提下，釐清 PAPER 模式下的受控自動化邊界。

決策：
1. **雙軌研究沙盒（`research/`）**：建立與正式程式（`js/`、`server/`、`src-tauri/`）嚴格隔離的 `research/` 沙盒。離線歷史資料整理與報表分析可使用 DuckDB／SQL；但策略訊號函式（如 `target_weight`）必須為純 Node.js 24 ESM 模組，避免 Python 與 JS 實作偏差（若使用任何跨語言工具，晉升前必須通過容忍誤差 `<= 1 bps` 的 Golden Parity Test，超過 1 bps 即失敗擋下）。
2. **沙盒隔離紅線**：`research/` 禁止出現秘密或 `process.env`、禁止呼叫實盤券商／下單或私有帳戶端點（如 `/api/v3/order`、`/fapi/v1/order`、`/sapi/`、`X-MBX-APIKEY`）、禁止 `eval`／`new Function`、禁止觸碰或匯入 `archive/stock-v1/`；`js/` 與 `server/` 禁止匯入 `research/`；`WEB_ASSETS` 與 `dist/` 永不納入 `research/`；`research/data/`、`*.duckdb`、`*.duckdb.wal`、`*.parquet` 列入 `.gitignore`。
3. **憲章約束下的 PAPER 自動化**：僅限 `PAPER` 模式，AI 可在沙盒內提出邊界受限的策略候選；確定性、不可變的數學契約（三段式時間序切分 + 鎖定盲樣本保留集 + 30 天即時 Shadow Pool 前向驗證）可自動治理 Challenger／Champion 的晉升、降權與汰除。AI 與自動化仍嚴格禁止修改或自我核准：LIVE 模式、資金上限、風控政策與硬停機、權限／金鑰，以及評分與晉升程式碼本身。
4. **CI 範圍與 fail-closed 路徑排除**：`.github/workflows/native.yml` 在 `pull_request` 與 `push`（`main` 分支）改採 fail-closed `paths-ignore:`，僅在全部變更皆落於隔離目錄（`research/**`、`docs/**`、`skills/**`、`tests/research-*.test.js`）時略過 Windows/Android 原生建置，其餘任何根設定（如 `.cargo/**`、`.npmrc`、`.gitattributes`）、前端、Tauri、腳本或後端變更皆自動觸發原生建置，並保留 `workflow_dispatch:`；CodeQL 將 `research` 納入掃描並排除 `research/data`；`scripts/check-syntax.js` 檢查 `research`（略過 `research/data`）。

取捨：在實作 3-way split、盲樣本鎖定與 30 天 Shadow Pool 契約前，PAPER 自動晉升仍不得啟用；雙軌邊界先以 `tests/research-sandbox.test.js` 靜態契約測試與 CodeQL 把關，不變更現有 M0 UI、PAPER fixture 或 `archive/stock-v1`。

安全：維持 PAPER/OFF；無實盤路徑、無私有金鑰、無原生打包授權變更。
