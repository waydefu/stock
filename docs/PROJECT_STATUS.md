# Project Status｜唯一現況來源

## Current
- 歷史 main 61fa345（2026-11-24）CI 記錄：Quality、Browser E2E、CodeQL、Native packages（Windows x64 與 Android ARM64 建置，含 Kotlin overlay 編譯及 APK artifact）、Pages 全部成功。
- M0 離線工作台：確定性意圖風控 fixture、五個頁面（含流程頁）、SoC 模組契約閘門；UI 尚未連接 Binance、新聞或 AI API。舊台美股已封存凍結。
- 研究 R1–20 僅為探索性，不等於交易策略已晉升。
- 供應鏈：npm lock 已固定；deb4b77 artifact 已下載，三個二進位檔 SHA-256 皆相符。
- 待辦：Windows/Android 真機安裝啟動驗收（含沉浸式 overlay 遮擋）、簽章；完整 Cargo.lock 與 --locked 已由 #84 合入；glib 公告追蹤於 #82；舊 Render 服務處置；CodeQL 與 Dependency Review 尚非 GitHub 必要檢查。
- CI 閘門（#83）：PR 空白檢查改為與 base 比對；Dependabot 將 codeql init/analyze 合併成一組；Web CSP 與 Tauri CSP 完全一致並由 check:packaging 檢查；移除多餘的風控條件與多餘的 Android overlay 步驟；README 的 tag 發布敘述已更正。
- 鎖檔：自 #77 拆出完整已核對 Cargo.lock（SHA-256 e063673d…，與 Cargo.lock.sha256 相同）、固定 LF、cargo metadata 與兩平台建置 --locked。起因是 2026-11-24 上游解析漂移使所有 PR 的 Native 失敗（PR #83 run 45424021983）。#83、#88 原生 CI 已以此 lock 通過；glib 公告（#82）經維護者核准單項例外：cargo tree 確認只在 Linux 依賴樹，Windows/Android 無；新增 Linux 交付前須移除。
- CI actions 升級：合併 Dependabot #36、#78、#79、#80、#81（setup-node 7.1.0、codeql-action init/analyze 同步 4.39.4、dependency-review-action 5.0.1、upload-artifact 7.0.2）；釘選 SHA 已逐一對照官方 tag，大版本僅改 Node 24 runtime 與新增選項，未用到被移除功能。依賴升級維持 check:status 閘門、人工補文件後合併（ADR 0004，#86）；GitHub Actions 由 Dependabot 每週合成一個群組 PR。
- M1 #64 首批：新增獨立 server/market 公開 REST last aggregate trade 證據、時鐘/新鮮度/序列判斷、固定 GET、超時/限流拒絕、手動 smoke 與反例測試；UI 仍 offline，尚無實際 smoke、WS、歷史、交易規則或常駐服務證據。加入批次最終新鮮度／時鐘回退檢查、backend 架構測試及 CodeQL server 範圍；原提交 88c0c3a 五項 CI 通過；PR #77 後續已合入 main；原候選 base 5d50d7d，各候選的 CI 須獨立驗證。
- PR #77 程式大掃：公開行情 watchlist、時間區間、到期與 sequence 契約、限流清理及時鐘失效補強，新增反例測試；屬 #77 已合入的歷史候選記錄，不變更交易權限或封存。
- 修正（Refs #85）：成交時間的未來判斷改用已量測的時鐘不確定度（與 checkClock 一致），避免本機時鐘略慢時全部誤判 FUTURE_TRADE；過期判斷不變。
- M1 #65 首批：官方 Fed monetary RSS、BLS CPI/Employment Atom 固定 HTTPS 唯讀快照；發布與取得時間分離、版本/去重/更正與 point-in-time 重播、過期拒絕、自動研究請求純 metadata、首讀 baseline、XML/注入/限流/逾時反例。2026-11-29 一次性 Node CLI 實際成功讀入三來源 39 條（15/12/12），全數 STALE，0 觸發；尚無 AI、持久事件儲存/配送、常駐服務、新聞/交易所公告、預期與預期差。詳見 INTELLIGENCE.md；原 #92 head aa0f432 的五項 CI 已通過，與 #91 合併後同步候選須以新 SHA 再驗證。

- 2026-11-30：#91 的 fdaa456 同提交 Quality、Browser E2E、Dependency Review、CodeQL、Native packages 已全數通過，維護者授權後已 squash merge 為 `4007e16`；#64 真實數據驗收仍 HOLD。#92 同步主線以保留兩邊契約與風險文件。
- M1 #64 第二批候選（2026-11-29）：公開 REST 歷史已閉合 K 線、官方 exchangeInfo 版本化交易規則、有限唯讀 WS aggTrade 樣本；具明確資料品質、拒絕、固定來源、反例測試與手動 smoke 入口。尚未接 UI、執行或持久化；獨立實際 `/api/v3/time` 三次 HTTP 200、RTT 6.7–8.0 秒，時鐘閘門拒絕 `CLOCK_UNCERTAIN`，history/rules/stream smoke 均同理由 exit 1；公開 WSS 握手及 exchangeInfo 原始 schema 可達性已有獨立檢查，但不是可用行情證據。真實端點完整驗收尚未通過，維持 #64 open。其餘里程碑不晉升。
- 雙軌研究沙盒與原生 CI 解耦（#106，ADR 0007，維護者於 2026-12-17 核准）：建立 `research/` 離線研究沙盒邊界（DuckDB／SQL 整理 + 純 Node.js 24 ESM 策略訊號模組與 Golden Parity Gate、PAPER 模式受憲章約束的確定性 Challenger／Champion 自動晉升方向）、`tests/research-sandbox.test.js` 詞法級紅線測試、`check:syntax` 與 CodeQL 納管 `research`（略過 `research/data`），並於 `.github/workflows/native.yml` 採 fail-closed `paths-ignore` 僅略過純研究／文件目錄（保留 `workflow_dispatch:`）；既有超前草擬之 PR #93／#95 已結案關閉，改以本雙軌憲章落地。
- 2026-12-17 交接快照（詳見 `docs/HANDOFF.md`）：PR `#107`（`#106`）已合入 `main`（`fe2b691`）；PR `#108`（`#105` 離線 Binance Vision 4H/1D 歷史資料湖）位於 `57dfa56`，已修完第 9 輪審查全部 4 項且 GitHub CI 5/5 通過，待執行第 10 輪合併前審查；PR `#109`（`#67` 回測引擎）位於 `97a8b54`，v2 策略分支 `feat/67-v2-vol-managed-strategies`（`81dcb24`）已推送至遠端，待 `#108` 合併後對齊最終 schema 與硬化清單。`LOCKED_HOLDOUT`（2025–2026）仍嚴格封鎖；無任何實盤或 runtime 權限變更。

## Scope
前端離線單次固定情境示範；僅現貨多頭意圖風控模型。後端提供手動公開 REST/有限 WS CLI（公用時間端點可連線但 clock gate 未過）、官方宏觀事件 feed CLI（一次性實讀 smoke 已成功）。無持續服務、實際撮合、持久帳本、私有交易 API、合約或槓桿、實盤。

## Known gaps
M1 公開行情與事件資料、M2 AI 決策與量化驗證、M3 durable paper ledger/撮合、M4 安全/風控/故障驗收、M5 未來全自動實盤的另案審批。未完成時不得顯示運作中或可交易。舊 Render 服務與外部資料處置尚無完成證據，#63 保持 open。Native 正式簽章、可重現依賴鎖與實機驗收未完成，見 DEPLOYMENT.md。

## Enforcement
AGENTS、GOVERNANCE、RISK_REGISTER；新 Quality、Browser E2E、CodeQL。真實交易禁止；禁止調低風控、靜默 fallback 或混用 archive。
