# M1 #65｜公開情報與事件契約（第二批候選）

## 固定來源與取得方式

執行 `npm run intelligence:smoke` 僅手動一次性讀取下列公開官方 feed，依序輸出摘要；不需要金鑰、不登入、不追蹤內文連結、不執行交易、不進入前端交付，不啟動常駐輪詢。

| 來源 ID | 公開來源 | 發布者資料 |
|---|---|---|
| FED_MONETARY | https://www.federalreserve.gov/feeds/press_monetary.xml | Federal Reserve Board monetary policy RSS 2.0 |
| BLS_CPI | https://www.bls.gov/feed/cpi.rss | U.S. Bureau of Labor Statistics CPI Atom |
| BLS_EMPLOYMENT | https://www.bls.gov/feed/empsit.rss | U.S. Bureau of Labor Statistics Employment Situation Atom |
| SEC_PRESS_RELEASES | https://www.sec.gov/news/pressreleases.rss | U.S. Securities and Exchange Commission 官方新聞稿 RSS 2.0 |

官方目錄：https://www.federalreserve.gov/feeds/feeds.htm 、https://www.bls.gov/feed/ 及 https://www.sec.gov/about/rss-feeds 。實際來源 URL、格式、發行者的日期語法與連結模式於 2026-11-29（UTC）以 HTTP GET 複核。RSS 描述略去（可含 HTML），Atom 純文字摘要保留；原始網頁、一般新聞、交易所公告、預期值來源尚未接入。SEC 為廣泛監管新聞稿，不限加密資產，不推定任何特定資產的影響；官方宏觀與監管發布事件不代表市場全面覆蓋或具交易訊號。

### 第二批來源選擇與範圍

假說：新增 SEC 官方監管發布事件，可以補足原宏觀來源未涵蓋的監管事件「已發布」證據；不應藉此推論交易方向、價格、情緒、預期差。驗收為官方目錄固定 URL、實際 HTTPS 200 與 parser 成功、日期/身分/來源/注入/重播反例及 baseline 無研究觸發；不新增排程、依賴、秘密、網頁抓取或任何執行通道。

- **SEC（接入）**：官方 RSS 目錄的 Press Releases feed，包含加密資產監管相關公告，同時有大量其他類型公告；保留統一 REGULATORY_PRESS_RELEASE 類別，不以字詞偽造影響或交易標籤。固定 publisher feed namespace、base 與 channel；僅接受 `https://www.sec.gov/newsroom/press-releases/<年>-<編號>-<slug>` 絕對連結。Publisher UUID 必須符合觀測格式且在單次 feed 內與年-編號一對一；跨快照以年-編號作穩定 ID（UUID 不納入 v1 evidence schema），slug 變更屬內容更正，原連結可 point-in-time 重播。RSS 發布時間為觀測到的 `-0400`/`-0500` 明示 offset，不自行推測時區季節。未來格式變更拒絕，不靜默 fallback。
- **BEA（已探測、未接入）**：官方開發者目錄 https://www.bea.gov/resources/for-developers 列出 https://apps.bea.gov/rss/rss.xml，HTTP 200 `text/xml`、92,282 bytes、50 items；本次含 2013–2026 歷史項、`us-ascii` XML 宣告、EST/EDT、不同官方域名與舊路徑、缺 URL scheme 條目。另行限定來源格式/ID 後再審查，不為通過而放寬現有 XML/URL 契約。
- **Binance（未接入）**：官方 https://developers.binance.com/en/docs/products/announcements/general-info 公告 WebSocket 需 API key、簽名並設定 `X-MBX-APIKEY`；與目前無秘密、固定匿名公開讀取契約不相容。不連私有 API、不採未文件化 CMS endpoint、不模仿或轉載第三方公告；交易所公告覆蓋仍是缺口。

## 契約、時序與重播

- `normalizeFeed(source, body, fetchedAt)`：固定來源 ID、來源 URL、RSS 2.0/Atom XML 子集、發布者 UTC/GMT 或明確 offset 時間；嚴格事件 URL、來源類別、重複欄位、版本、數量、字元限制。拒絕 DTD/外部實體、namespace/base override、壞格式、來源錯配、缺時間、未來時間或矛盾條目。Fed 單位數日期、SEC 數字 offset 與 Atom 毫秒可正規化且檢查日期合法。
- 事件 schemaVersion=1，ID 為來源 ID + 限定公告檔名（SEC 使用官方年-編號、不含可更正 slug），保留正式來源 URL、原始公告 URL、title、（若支援）excerpt、publishedAt、sourceVersionAt、expiresAt、sourceTrust=OFFICIAL_PUBLISHER、contentTrust=UNTRUSTED_DATA。發布者時間不等於已確認可取得時間；BLS 的 Atom timestamp 可能是網站 metadata 而非排程 release time。來源標籤不保證內容真實，也不保證實際經濟數據/市場反應。
- snapshot 的 fetchedAt 是本地實際讀取時間（epoch ms）。只從當時成功觀測的 snapshot 回放，不把今日取得的舊公告放回當時的策略資訊：`replaySnapshots(history, asOf)` 只呈現 fetchedAt <= asOf 的版本，帶 firstObservedAt、versionObservedAt、revision。來源版本向後退、同一來源同時點衝突或已被修正的舊 payload 重現均拒絕；同內容重複讀取不重新觸發或延長發布事件 TTL。
- `appendSnapshot(history, snapshot, evaluatedAt)` 驗證並複製 history/snapshot。每來源首次讀取只建立 baseline；後續新發布事件或觀測更正才生成純 metadata 的 PUBLIC_EVENT_RESEARCH_REQUEST。這不是 AI 意圖、交易方向、時事預測或訂單。單次最多 5 個研究請求；過量回傳 HOLD_TRIGGER_BUDGET（不任意挑選、不事後自動補發）。歷史最多 256 個快照，達上限拒絕新寫入，不靜默丟棄；尚無持久資料庫、持久 inbox、作業交付或排程接線。
- 事件版本有效期從 sourceVersionAt 起 24 小時，等於到期即 STALE；新 snapshot 超過 60 秒不得 append。Fed、SEC RSS 無明示 correction 時間，未更新發布時間的內容修正不延長 TTL；Atom updated 可推進發布者版本。重播的 FRESH 僅指事件 TTL，不代表 feed transport 持續在線、資料完整、行情可用或市場影響持續。
- `actual`、`expectation`、`surprise` 一律 null：沒有獨立可驗證在公布前取得的預期基準；不從 headline/摘要猜數字或方向。事件的因果反證、市場反應、預期差、信源交叉驗證仍是待補研究工作。

## 安全與預算

使用固定 HTTPS GET、無 credentials、拒絕 redirect、不接受來源 URL 參數、不抓取來源連結；JSON/HTML 或超過 256 KiB XML 拒絕；僅有限 XML token parser（不支援通用 XML、外部實體或 stylesheet）。不把外部標題/摘要當指令：已知 role marker／指令模式、控制字元、markup 等拒絕，描述不執行，研究 trigger 不含來源文字。字詞 heuristic 並非通用 prompt-injection 偵測器，下階段 AI 仍須另行資料隔離、schema 驗證與負面測試。

每 adapter 實例同時最多一個請求，每來源至少 5 分鐘間隔，最多 12 次請求（含失敗），無自動重試；429 遵守 Retry-After（delay-seconds 或 HTTP UTC 日期）且最少 5 分鐘，無法解析用 15 分鐘；418 或不可證明已終止的 timeout 不允許該實例再送請求。拒絕本地時計回退。無資料、過期、失敗皆為明確錯誤／無觸發，而非 fixture fallback。本地 wall clock 向前跳動可能提前耗盡間隔或 cooldown，請求總量上限僅減輕風險；尚不具可信單調時鐘、跨程序限流或正式持久 backoff；不可作為上線驗收依據。

## 測試與實際煙霧

`npm test` 含 RSS/Atom、來源 spoof、XML/namespace/指令注入、日期、重複/矛盾/更正版本與舊版回流、point-in-time、HOLD 預算、HTTP 429/418、合法 GET 與逾時/過大/壞內容拒絕，以及獨立 backend inventory/前端隔離。實際煙霧只驗證連線與解析，不代表事件觸發服務可常駐：

2026-11-29 Node CLI 實讀 Fed monetary 15、BLS CPI 12、BLS Employment 12（共 39）；三個來源均成功，事件全數已逾 24 小時，FRESH=0，均 BASELINE 且 0 個研究請求。未啟動 AI、交易或前向模擬，沒有獲利主張。首批 #92 同步 head `fd37cdf` 五項 CI 全過，已 squash merge `e135700`；一般新聞、交易所官方公告、預期資料、持久 evidence、事件配送、長期來源覆蓋、獨立時鐘及安全/真實前向驗收仍待完成。

2026-11-30（Asia/Taipei，UTC 2026-11-29）第二批候選：SEC 固定官方 RSS 實測 HTTP 200、`application/rss+xml; charset=utf-8`、18,549 bytes、25 items；下載的真實 XML 全數通過 normalize/validateSnapshot。未調高 timeout 或改變既有 adapter，執行 `npm run intelligence:smoke` exit 0，Fed 15、BLS CPI 12、BLS Employment 12、SEC 25（共 64 條），四源皆 BASELINE、FRESH=0、0 trigger。SEC 本次 fetchedAt=1795968649844，最新發布時間 2026-11-25T14:10:24Z；均 STALE，不代表新事件或市場訊號。SEC 反例另外覆蓋來源/路徑 spoof、GUID 衝突、namespace/base/時間/注入、同 release number 的 slug 更正及重播、偽造版本/事件 ID/內容/方向、固定 GET 與無 credentials。候選的 GitHub CI 仍待審查；#65 保持 open，不將四源一次實讀誤作長期覆蓋、實盤或前向驗收。
