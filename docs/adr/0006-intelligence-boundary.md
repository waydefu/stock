# ADR 0006：公開情報獨立 backend 邊界

狀態：提出，待 PR 一併審查。

背景：#65 可與 #64 行情資料並行，外部公告／摘要是不可信資料，不應直接進入交易或 UI。需要發布時間與實際觀測時間分離的可回放契約，且目前無資料庫或常駐服務權限。

決策：server/intelligence 專屬 API，`xml.js` 為有限純 parser，`contract.js` 為純版本化資料契約，`application.js` 為注入 port 的快照用例及無 I/O 重播/觸發判定，`public-feeds.js` 為固定公開 HTTP adapter。server/market 保持獨立，兩者不互相 import；scripts/intelligence-smoke.js 是手動唯讀組合根。前端 module-contract.js / WEB_ASSETS 不納入 backend，使用 tests/intelligence-architecture.test.js 專屬 inventory；原 market architecture gate 按目錄分離並拒絕未登記的根邊界。

限制：零新增依賴、有限 XML 與固定官方 Fed/BLS 發布來源；ignore RSS 描述、拒絕不支援格式。所有非官方新聞、交易所公告、預期值、持久 audit 與事件配送暫不實作。純 metadata 研究請求不含文字、模型或交易權限，第一觀測不觸發；缺資料、超預算等採拒絕或 HOLD。現有 PAPER fixture、風控、部署、封存不變。

第二批候選：SEC 官方 Press Releases RSS 為新增固定來源，僅擴充純 contract 內來源特定驗證與 URL 比對，不更改 schemaVersion=1、adapter、資料邊界或模組 inventory。保持描述忽略與純 metadata；不加入需要金鑰或非文件化的交易所公告來源。
