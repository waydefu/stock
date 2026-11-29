# ADR 0007｜REST 雙時鐘與有界歷史範圍

狀態：候選，待維護者審查（#64）。補充 ADR 0005，不改交易授權或 2 秒校時門檻。

背景：先前 snapshot/history 的單次 wall clock 校時不能完全防止觀察過程中的向前跳時；交易規則與 WS 已採雙時鐘。單頁 100 根 K 線不足以驗證跨頁區間覆蓋；不合作的 transport 若忽略 AbortSignal，應用層不能無限等待或猜測遠端已停止。

決策：應用層明確注入 wall clock 與單調計時器，拒絕漂移/回退及超界校時，使用保守時間上下界。歷史 range 使用已存在單頁契約、有限頁數和完整性驗證，失敗不公開部分數據；應用層不直接持有 HTTP 或任何下單權。REST adapter 硬 deadline（host 單調時間檢查與 timer race）、逾時永久失效關閉、429 cooldown 使用 wall/monotonic 共同截止，保留既有 rate/ban 限制；同 process 同步 JS 無法強制中斷。

取捨：保守拒絕優先於可用性。限制固定請求與資料量，無全量資料庫、常駐服務、依賴更新或擅自回補；所有真實資料驗收仍需合格來源與時鐘。UI/native dist 與 archive 不變，PAPER/OFF 保持。
