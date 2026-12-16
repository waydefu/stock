# Risk register

| ID | 風險 | 狀態 | 晉升前必備證據 |
|---|---|---|---|
| C-01 | AI 幻覺/外部指令注入 | OPEN | schema、來源與隔離負面測試；#65 有限 XML/namespace/來源驗證、heuristic 文字拒絕、純 metadata trigger；AI 端隔離與完整注入稽核仍待驗（ADR 0007 亦限制 AI 僅能於沙盒提出候選，不可改動憲章或評分程式） |
| C-02 | 過期或亂序行情 | OPEN | REST freshness/clock/sequence、批次最後評估、每筆時間區間、時鐘回退與到期邊界；候選有限 WS gap/reconnect 與歷史 K 線完整閉合反例；實際公開時間端點 RTT 超過 2s，完整 smoke 待驗 |
| C-03 | 重複訂單/未知成交 | OPEN | durable idempotency、查詢對帳 |
| C-04 | 資金與成本/最小名義額 | OPEN | 候選 exchangeInfo 靜態版本化規則、精確 decimal 步進／名義額；不授予執行資格；動態/帳戶規則、真端點與實際撮合待驗 |
| C-05 | 強平/跳空/止損失敗 | OPEN | 風險引擎與實際規則、壓力測試 |
| C-06 | 回測過擬合 | OPEN | 未見資料、成本、前向、樣本數；ADR 0007 規定 PAPER 自動晉升啟用前須具備不可變數學閘門（三段切分 + 鎖定盲樣本 + 30 天即時 Shadow Pool 前向驗證）與 Golden Parity Gate |
| C-07 | 金鑰洩漏/越權 | OPEN | secret isolation、RBAC、無 live path；tests/research-sandbox.test.js 檢查 `research/` 零 `process.env`/秘密 header/下單端點，仍不得放行實盤權限 |
| C-08 | 帳務遷移/部署中斷 | OPEN | 外部資料備份、舊 Render 遷移 |
| C-09 | UI 顯示假即時/假收益 | PARTIAL | mode/source、拒絕與故障區分、流程示範隔離、發布目錄瀏覽器與實機驗收 |
| C-10 | AI/主機成本高於收益 | OPEN | 全成本預算與衡量；#65 單一 adapter 12 次請求、5 分鐘間距、429/418/timeout 拒絕、單次最多 5 研究 trigger；本地時鐘向前跳動、單調時鐘與跨程序及持久預算待驗 |
| C-11 | 交易場所/USDT/法遵風險 | OPEN | 區域與帳戶資格、交易所風險 |
| C-12 | fixture 被誤認成實盤 | PARTIAL | 無網路、無交易 API、模式拒絕測試；Web 與 Tauri 同一 CSP connect-src 'none'（check:packaging 比對）；#65 實際 feed CLI 僅公開唯讀、未連接 UI/AI/交易 |
| C-13 | 供應鏈／發行不可重現 | OPEN | npm lock、完整已核對 Cargo.lock（SHA-256 與既有 digest 相同）、cargo metadata/build --locked 及前後雜湊 gate；GitHub Actions 以完整 SHA 釘選並對照官方 tag；glib 0.18.5（GHSA-wrw7-89jp-8q8g，#82）僅存於 Linux 依賴樹，經維護者核准於 Dependency Review 單項例外，新增 Linux 交付前須移除；Gradle 驗證、SBOM、原生掃描、簽章、tag 保護、實機驗收仍待完成 |
| C-14 | 封存或交付邊界退化 | PARTIAL | Git tree SHA 閘門、dist 白名單與瀏覽器拒絕封存資源測試、封存分支技術保護；ADR 0007 與 tests/research-sandbox.test.js 驗證 `research/` 排除於 `WEB_ASSETS`、不觸碰 `archive/stock-v1`、`research/data/` 與分析產物列入 `.gitignore` |
| C-15 | 跨層耦合／繞過獨立風控 | PARTIAL | 明確模組圖、獨立層級方向檢查、禁止循環與跨層反例測試、純函式測試；獨立 intelligence inventory 與市場/前端隔離；ADR 0007 與 tests/research-sandbox.test.js 驗證 `js/`/`server/` 零匯入 `research/` 且沙盒禁止 `eval`/下單端點；未來 adapter/權限與實際執行邊界仍需驗收 |
| C-16 | 事件來源不完整、預期差/更正與 lookahead 偏差 | OPEN | #65 具官方 Fed/BLS 來源、發布/取得/版本時間、觀測重播、去重/更正與過期 TTL；缺來源/預期明示 null；尚需持久且可信觀測時鐘、可靠新聞/交易所公告、前向與獨立交叉驗證 |

所有 OPEN 不得視為已解決。
