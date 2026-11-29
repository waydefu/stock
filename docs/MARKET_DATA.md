# M1 #64｜公開行情資料契約

## REST 首批（歷史紀錄）
來源：Binance Spot 官方 https://developers.binance.com/en/docs/products/spot/rest-api 、 https://developers.binance.com/docs/binance-spot-api-docs/rest-api/market-data-endpoints 。僅固定公開 data-api.binance.vision GET /api/v3/time 和 /api/v3/aggTrades；aggregate trade 的 T 為毫秒事件時間、a 為 aggregate ID、p/q 為十進位字串。最新成交不是可成交報價或買賣盤，不應用作成交保證。
架構：server/market/contract.js 純資料驗證與 sequence 判斷；application.js 協調公開 port 與時鐘；binance-rest.js 固定 GET 來源、限流拒絕、timeout、128KiB body 上限；scripts/market-smoke.js 是獨立組裝入口。與 js/ 前端及 native 分離，不加入 dist、不連 AI 或交易執行。CLI 手動一次性 npm run market:smoke，失敗退出 1，禁止 fallback。
契約：schemaVersion, venue, marketType, source, kind, symbol, sequence, eventAt/observedAt/fetchedAt/expiresAt（UTC epoch ms）、quality、精確 price/quantity 字串。時間不可信、未來、過期、無效資料均拒絕；429 遵守 Retry-After（無數字採 60 秒），418 本行程禁止再請求，無自動重試；只在單一 adapter 實例序列化，未實作分散限流。REST 最新快照跳號不代表丟包；compareSequence 用於診斷，WS gap/recovery 另階段。現在未接持久資料、exchangeInfo、歷史 K 線、WS、持續服務、行情 UI 或風控執行。真實端點 smoke 需地區/網路允許，測試 mock 不代表已連線。
驗收：正確來源與 decimal 保留、非法 symbol、未來/過期、時鐘偏差、sequence 重複/回退/缺口、固定唯讀 GET、429/418、網路/JSON/大 body 失敗；實際 REST smoke 及歷史/交易規則/WS 仍待 #64。

追加稽核：批次最終評估時間加時鐘不確定性，早期已過期證據不再標 FRESH；時鐘回退即拒絕。獨立 backend module graph 及前端交付隔離反例測試；CodeQL 掃描涵蓋 server/。

大掃補強：watchlist 複製與稀疏陣列拒絕；每筆 port 回傳的 fetchedAt 須落在本地請求/收到時間區間，批次時鐘回退拒絕；到期時刻即失效；序列診斷要求合法 symbol/source、正規安全整數 ID 與有效 decimal/方向；adapter 發現本地時鐘回退後保持拒絕，取消 body 失敗不掩蓋限流結果。此處仍使用 wall clock，無法保證偵測所有向前跳時，持續服務需 monotonic clock 與重同步。

## M1 第二批候選：歷史、規則、有限 WS

- REST adapter 新增固定唯讀 `GET /api/v3/klines`、`GET /api/v3/exchangeInfo`；固定不使用 HTTP cache，與時間及最新成交共用 timeout、128 KiB response 上限、序列化、429/418 拒絕。所有 symbol 均需在初始 BTC/ETH/SOL USDT watchlist；無任意 URL、憑證或別的 HTTP 動詞。
- 歷史 K 線：固定 UTC 間隔（1s、分鐘、小時、1d），半開區間 `[startTime,endTime)`、最多 100 根，向 Binance 傳 inclusive `endTime-1`。要求交易所時間已證明窗口結束，拒絕未收盤、缺口、重複、亂序、非法時間、精度與 OHLC/量欄位；整批失敗，不補資料。保留 decimal 字串、`eventAt=closeTime+1`、`observedAt=fetchedAt`、`expiresAt=null`、`HISTORICAL_CLOSED`。這是歷史資料而非 FRESH 即時證據；尚未有分頁、持久化或回測接線。
- 交易規則：官方 https://developers.binance.com/docs/binance-spot-api-docs/filters 與 exchangeInfo，提供版本化、來源與觀察期限、固定點精確的靜態限制證據；不得作為完整交易權威，動態百分比、成交、市場條件或帳戶規則另驗。未取得或不適用的規則不得擅自放寬。
- WebSocket：官方 https://developers.binance.com/docs/binance-spot-api-docs/web-socket-streams ，固定 public raw aggTrade 來源、對照交易所時間、單 symbol 有限樣本；驗證資料型態、序號/重複/缺口、斷線、重連退避及取消。拒絕缺口、不可證明連續或過期資料；不是常駐服務、訂單簿或自動成交權威。
- 手動驗證入口：`npm run market:smoke`（現有 REST snapshot）、`npm run market:smoke -- history`（BTCUSDT 5 根已閉合 1m）、`npm run market:smoke -- rules`（BTCUSDT）、`npm run market:smoke -- stream`（BTCUSDT 有限樣本）。各模式有明確成功／錯誤；不使用 fixture fallback，失敗 exit 1。

### 2026-11-29 實際公共端點證據

獨立唯讀檢查 `/api/v3/time` 三次皆 HTTP 200，RTT 8036、6691、7379 ms（max uncertainty 7848、6498、7193 ms），超過既有 2000 ms 安全界線。原始 snapshot smoke 拒絕 `CLOCK_UNCERTAIN`；證明端點可回應、未證明行情資料可用，亦不能單憑 RTT 推論實際時鐘錯誤。未調寬安全門檻、不用重試獲取僥倖成功，完整真實 REST/WS 及延遲覆蓋度驗收仍未通過。

進一步實測：固定 BTCUSDT `exchangeInfo` HTTP 200（6398 ms），11 個 filters；這僅用於核對 schema（含 NOTIONAL、MARKET_LOT_SIZE 等），不是已校時的規則證據。固定 BTCUSDT public WSS 原生握手成功（7236 ms），網址一致、隨即關閉，未讀取或發布成交證據。第二批三個 CLI 模式 history/rules/stream 各一次皆以 `CLOCK_UNCERTAIN` 及 exit 1 結束；沒有下載/接受後續數據或啟用任何執行路徑。

規則觀察 TTL 60 秒、`eventAt=null`（未證明生效時間），本地 canonical content version 不是官方版本；`validateLimitOrder` 只檢查靜態 LIMIT 約束，`executionAllowed=false` 永遠成立，包括通過結果。已知未評估 filters 明列，未知 schema 拒絕。規則讀取需單調時間輸入；wall/monotonic 差超過 100 ms、單調 RTT 超過 2 秒或倒退即拒絕。WS 以單調時間監測漂移（100 ms 界線）、每次重連重校時、最多 3 次、有限樣本/連線時長/訊息量，未知 HTTP 升級失敗不重試；缺口終止，不重新播種或猜測補回。Node WebSocket 訊息上限位於應用層，並非 transport frame 限制；尚無分散限流、常駐監控、完整斷線回補或跨請求歷史分頁。

## M1 第三批候選：全 REST 雙時鐘、有限歷史資料範圍與 transport deadline

- REST 最新成交與歷史讀取引入同一注入式 wall/monotonic clock guard，校時與到期採保守界限，wall/monotonic 漂移超過 100 ms、回退、無效 clock 或 RTT 超過既有 2 秒安全界線即拒絕。單調時間不是 UTC 或交易所權威；無可靠時鐘不得產生 FRESH 證據。先前僅 wall clock 的限制為歷史紀錄。
- `readHistoricalRange` 逐頁取得有限半開 UTC 範圍，最多 1000 根、每頁最多 100 根、至多 10 頁；使用現有單頁契約與校時，整份範圍先確認閉合，跨頁延續 clock guard，缺頁、重複、異常序列、來源或時間不符均整批拒絕，不插補、不返還部分證據。成功保留逐頁校時與完整性 coverage，不冒充常駐行情、即時交易或回測結果。手動 `npm run market:smoke -- history-range` 使用 BTCUSDT 120 根 1m closed bars（至少一分鐘收盤安全距離）。
- 公開 REST transport/response body 若不合作或 deadline 超限，應在有界時間內返回明確錯誤，並停止該不可信 adapter 實例再發請求。跨請求雙時鐘漂移與回退亦拒絕；429 cooldown 至少通過單調與 wall 時間的共同截止，不因 wall 向前跳提前放行。保留 429/418、固定唯讀 endpoint、無私有 API、無 cache 與密鑰限制。退回逾時結果後，不能證明遠端/第三方已停止執行或釋放資源；硬 deadline 同時檢查 host 單調時間，避免已完成的微任務流阻塞 timer；同 process 同步 JS 無法強制中斷。
- 真實端點 clock gate、資料延遲及覆蓋度驗收保持獨立，測試 fixture 不能替代；仍無常駐服務、分散限流、持久 evidence、循環執行或交易權限。

2026-11-30（台北）實際 `npm run market:smoke -- history-range` exit 1：`CLOCK_UNCERTAIN`，未取得或接受 120 根 K 線；保持 2 秒門檻與 #64 open，不晉升 M2。142/142 本地測試全數通過（含硬 deadline 微任務、跨頁範圍與時鐘反例）；CI 仍以提交 SHA 為準。
