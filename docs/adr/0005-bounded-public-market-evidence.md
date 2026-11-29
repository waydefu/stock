# ADR 0005｜有限公開行情資料證據

狀態：候選，待維護者審查（#64）。

背景：M1 首批只讀最新 aggregate trade；歷史、規則與流式資料需要明確區隔，不能把最新成交、回測或靜態規則當作實際成交保證。

決策：沿用 Node.js 24、既有 `server/market` 獨立 boundary；REST adapter 擴充固定公共 GET、共用既有限流與超時，禁止 cache、重定向、認證與任意 URL。歷史 K 線以 venue time 證明整個 UTC 區間已閉合，避免時鐘跳動與缺漏；規則為短時效內容版本化 observation，BigInt 精確靜態檢查不授權執行。WS 為每次手動、單 symbol、有界的唯讀樣本，重連重校時並保存序列；未知缺口/衝突/資料不可信即拒絕。規則與 WS 比較單調及 wall 時鐘，嚴格保守校時/到期，無法保證較舊 REST snapshot wall clock 假設，後者維持已知限制。

取捨：不增加運行時依賴、不做背景服務、持久化、回補、分散限流、UI 接線或紙上執行；後端 inventory 與 UI dist 完全分離。M1 仍需真實端點、資料覆蓋度及延遲驗收，M2 不依測試 fixture 晉升。

安全：仍為 PAPER/OFF；沒有私有交易端點、金鑰、授權、實盤、原生/正式部署，也不改 CI 閘門及 archive。實際公共時鐘校驗超限拒絕，不降低 2 秒政策。
