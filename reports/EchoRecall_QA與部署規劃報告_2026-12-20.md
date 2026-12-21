# EchoRecall QA 與手機部署規劃報告

| 項目 | 內容 |
|---|---|
| 專案名稱 | **EchoRecall**（AI 語音回聲與記憶曲線英文訓練系統；程式內部仍有 LexiPulse 舊名） |
| 報告日期 | 2026-12-20 |
| 目標 | MVP 部署到手機做封閉測試（自己與少數朋友） |
| QA 方式 | 執行既有單元測試、啟動伺服器做 API 冒煙測試、程式碼審查 |
| 程式基準 | `server.py` 1261 行、`ml/database.py` 1134 行、FastAPI + SQLite + 單頁前端（PWA） |

---

## 1. 結論摘要

**可以進入手機測試，但有 2 個必須先修的阻擋項（B1、B2）**，並且要用 HTTPS 部署，否則手機無法使用麥克風。

| 面向 | 評估 |
|---|---|
| 功能與測試 | 15 個單元測試全數通過；API 冒煙測試正常 |
| 身分驗證 | 已改為伺服器簽發 Cookie，相較 12/18 報告大幅進步 |
| 阻擋項 | `/api/dev/set-tier` 任何人可免費升白金（已實測）；`legacy_user_id` 可接管他人帳號 |
| 部署 | 必須 HTTPS；建議「單機 + 反向代理 + SQLite（WAL）+ 每日備份」 |

---

## 2. QA 結果

### 2.1 測試執行紀錄

| 測試 | 結果 |
|---|---|
| `python -m unittest discover -s tests` | 15 項通過，約 1.3 秒。出現 MLP 的 `ConvergenceWarning`（lbfgs 400 次未收斂） |
| 啟動伺服器 | 正常；「140 字、30 段對話」載入成功 |
| `POST /api/session/init` | 200，核發匿名使用者 ID |
| `GET /api/bootstrap`（無 Cookie） | **401**（正確） |
| `GET /api/bootstrap`（有 Cookie） | 200，回應約 162KB，耗時 0.32 秒（本機） |
| `GET /healthz` | 200，回報 db、words、dialogues |
| 安全標頭 | `nosniff`、`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy`、CSP 皆存在 |
| **`POST /api/dev/set-tier`** | **200，一般使用者可直接把自己升為白金（有效期 1 年）** |
| `GET /docs` | 200，Swagger 文件對外公開 |

> [!NOTE]
> 本次未做：真實手機實測（iOS Safari / Android Chrome）、麥克風錄音、Azure 發音評分、Whisper 推論耗時、負載測試。這些列在第 7 節的手機驗收清單。QA 冒煙測試在開發資料庫建立了 1 個測試使用者（`usr_CR6P…`），不影響正式資料。

### 2.2 缺陷清單

| # | 嚴重度 | 缺陷 | 位置 | 建議 |
|---|---|---|---|---|
| **B1** | **阻擋** | **`/api/dev/set-tier` 沒有任何環境保護。** 已實測：任何已登入者可免費成為白金，之後付費功能與 Azure 發音評分（有成本）形同全開。 | `server.py:668` | 以環境變數 `ECHORECALL_ENV=dev` 才註冊此路由；正式環境直接不掛載。加測試確認 production 下回傳 404。 |
| **B2** | **阻擋** | **`legacy_user_id` 帳號接管。** `session/init` 接受用戶端傳入的舊 ID，只要 ID 符合 `usr_` 開頭且有資料，就核發該帳號的 Cookie。舊版 ID 只有約 8 碼隨機字元，且會出現在舊版匯出網址、日誌中，可被猜測或取得。 | `server.py:487-491` | 此遷移功能只在本機有舊資料時需要。測試環境直接移除；若要保留，改為一次性遷移碼，且遷移後停用該舊 ID。 |
| Q1 | 高 | **Session 永不過期、無撤銷機制。** Cookie 有效期 1 年，資料庫的 token 沒有過期欄位，也沒有登出或「撤銷所有裝置」。手機遺失就無法止損。 | `user_sessions`、`resolve_session_token` | 加 `expires_at`（建議 90 天滑動續期）、`/api/logout`、定期清理過期 token。 |
| Q2 | 高 | **速率限制只存在單進程記憶體**，且以 `request.client.host` 為 key。放在反向代理或 Tunnel 後面時，所有人的 IP 都是代理 IP，30 次/分鐘的 `session_init` 限制會變成全站共用。 | `check_rate_limit`、`session_init` | uvicorn 加 `--proxy-headers --forwarded-allow-ips=<代理 IP>`；或在代理層（Caddy / Cloudflare）做限流。僅單進程部署。 |
| Q3 | 中 | **`/docs`、`/openapi.json` 公開**，暴露所有端點（含 dev 端點）。 | FastAPI 預設 | 正式環境 `FastAPI(docs_url=None, redoc_url=None, openapi_url=None)`。 |
| Q4 | 中 | **CSP 仍允許 `'unsafe-inline'` 與 `cdn.tailwindcss.com`。** Tailwind CDN 不建議用於正式環境，且每次載入需下載編譯器，手機 4G 下較慢；PWA 離線時也無法載入。 | `add_security_headers`、`index.html` | 用 Tailwind CLI 建置靜態 CSS，字型自行託管，再移除 CDN 與 `unsafe-inline`。 |
| Q5 | 中 | **`/api/bootstrap` 回應 162KB**，每次開啟 App 都重新下載。行動網路與低階手機上偏重。 | `get_bootstrap` | 詞庫改成靜態 JSON（可快取，帶版本號）；bootstrap 只回個人狀態。已啟用 GZip，需確認代理沒有關閉壓縮。 |
| Q6 | 中 | **PWA 圖示為 `data:` SVG。** iOS「加入主畫面」不支援 SVG 圖示，會顯示預設截圖；Android 安裝橫幅也可能不出現。 | `manifest.json` | 提供 192、512 的 PNG（含 maskable）與 `apple-touch-icon`。 |
| Q7 | 中 | **MLP 訓練不收斂警告。** 資料量少時 `max_iter=400` 不足，預測可能不穩。 | `ml/retention_model.py` | 少於一定筆數時不啟用 MLP；輸入特徵先標準化。 |
| Q8 | 中 | **語音暫存檔**以 `delete=False` 建立，雖在 `finally` 刪除，但程序被強制結束時可能殘留。 | `whisper_asr.py:139,208` | 啟動時清理暫存目錄；專用 `TMPDIR`。 |
| Q9 | 低 | **測試覆蓋偏窄**（15 項）。授權（B1、B2）、XP 防刷、點數兌換、速率限制、時區未見對應測試。 | `tests/test_core.py` | 補上列出的測試；加入 CI（GitHub Actions）。 |
| Q10 | 低 | **品牌名稱不一致**（LexiPulse / EchoRecall），CSV 檔名、API 標題、日誌仍用舊名。 | 多處 | 統一更名。 |
| Q11 | 低 | **Azure 權杖端點**（`/api/speech/azure-token`）每人每小時限 30 次，但沒有檢查是否為白金（需確認權益判定在此端點是否生效）。 | `server.py:1095` | 驗證 tier 後才核發權杖，並加測試。 |

### 2.3 已確認的優點

- 驗證已改為伺服器簽發的高熵 token，只存 SHA-256 雜湊；Cookie 設定 `HttpOnly`、`SameSite=Lax`、HTTPS 時 `Secure`。
- XP 改由伺服器計算，忽略前端傳入值，防刷分。
- 資料庫已具備 `schema_version`、索引、`busy_timeout`、WAL（實測 `journal_mode=wal`）、外鍵。
- 上傳有大小限制與 magic bytes 檢查；多個端點已加速率限制。
- 有 `/healthz` 健康檢查、lifespan 初始化。

---

## 3. 部署架構規劃

### 3.1 手機為什麼一定要 HTTPS

手機瀏覽器只在**安全環境**（HTTPS 或 localhost）允許麥克風、Service Worker 與「加入主畫面」。若用 `http://192.168.x.x:8000` 從手機連電腦，**錄音與 PWA 都無法運作**。所以部署方案必須提供 HTTPS 網址。

### 3.2 建議方案（依階段）

| 階段 | 方案 | 適用 | 成本 | 說明 |
|---|---|---|---|---|
| **A. 今天就能測** | 筆電執行 + **Cloudflare Tunnel**（或 Tailscale Funnel） | 自己與 1–3 位朋友 | 免費 | 不開 Router 埠；自動 HTTPS。缺點：筆電要開機，Whisper 吃本機 CPU。 |
| **B. 穩定封閉測試（建議）** | 小型雲端主機（2 vCPU / 4GB RAM）+ Docker + Caddy | 10–30 人 | 約 US\$10–20/月 | 固定網址、自動憑證、24 小時運作。 |
| C. 公開上線 | 容器平台 + 託管 PostgreSQL + 物件儲存 | 數百人以上 | 視用量 | 需完成第 4.4 節的遷移。 |

### 3.3 階段 B 架構

```mermaid
flowchart LR
    Phone["手機 PWA<br/>(Safari / Chrome)"] -->|HTTPS 443| Caddy["Caddy 反向代理<br/>自動憑證、限流、壓縮"]
    Caddy -->|127.0.0.1:8000| App["uvicorn + FastAPI<br/>單 worker"]
    App --> DB[("SQLite WAL<br/>/data/echorecall.db")]
    App --> Models["Whisper 模型<br/>(tiny/base)"]
    App -->|權杖| Azure["Azure Speech<br/>(僅白金)"]
    DB -->|每日備份| Backup["物件儲存<br/>加密、保留 14 天"]
    App --> Logs["結構化日誌"]
```

重點決策：

1. **單進程、單 worker。** 目前的速率限制與使用者引擎快取都在記憶體內，多 worker 會各存一份。MVP 用 1 個 worker 就夠。
2. **靜態資源由 Caddy 直接提供**，加 `Cache-Control`，PWA 離線更穩。
3. **Whisper 用 `tiny` 或 `base`**，並限制同時推論數（Semaphore，建議 1–2）。長期方向是裝置端辨識為主，伺服器只做白金功能。
4. **不要用 `--reload`，不要綁 `0.0.0.0` 直接曝露**：uvicorn 只聽 `127.0.0.1`，只有 Caddy 對外。
5. **設定一律由環境變數提供**（見 3.4）。

### 3.4 環境變數與組態

| 變數 | 用途 | 備註 |
|---|---|---|
| `ECHORECALL_ENV` | `dev` / `production` | production 不掛載 dev 端點、關閉 `/docs` |
| `AZURE_SPEECH_KEY`、`AZURE_SPEECH_REGION` | Azure 權杖代發 | 只放伺服器；不寫入程式與前端 |
| `ECHORECALL_DB_PATH` | 資料庫路徑 | 放在 Volume 上，不要在程式目錄 |
| `ECHORECALL_BACKUP_*` | 備份目的地與金鑰 | 見第 4.3 節 |
| `LEXIPULSE_SKIP_WHISPER_WARMUP` | 測試時跳過預載 | 僅測試用 |

### 3.5 部署步驟（階段 B）

1. 修正 B1、B2、Q2、Q3（見第 2.2 節）。
2. 把 `requirements.lock.txt` 用於容器建置，固定版本。Whisper 會連帶安裝 PyTorch，映像檔約數 GB，建議使用 CPU 版 torch。
3. 撰寫 `Dockerfile`（非 root 使用者、唯讀根檔案系統、資料目錄為掛載 Volume）。
4. `Caddyfile`：自動 HTTPS、GZip/Brotli、`request_body max_size 6MB`、對 `/api/session/init` 與 `/api/speech/*` 限流。
5. 設定防火牆：只開 80/443；SSH 僅金鑰登入、限制來源 IP。
6. 設定每日備份與還原演練（見 4.3）。
7. 以 `/healthz` 做外部監控（UptimeRobot 等，免費）。
8. 手機開啟網址 → 「加入主畫面」→ 執行第 7 節驗收清單。

---

## 4. 資料庫規劃

### 4.1 現況

| 項目 | 現況 |
|---|---|
| 引擎 | SQLite，單檔，WAL 模式 |
| 結構 | 以 `user_id` 隔離；有 `schema_version`（目前至 v2）、索引、外鍵 |
| 主要資料 | `user_sessions`、`user_profile`、`word_states`、`review_logs`、`daily_checkins`、`completed_days`、`rest_days`、點數流水等 |
| 規模 | 開發庫約 150KB，3 個 session、17 筆作答紀錄 |

### 4.2 MVP 階段建議（維持 SQLite）

10–30 位測試者、每人每天約數百筆作答，SQLite 完全足夠，風險在於**備份與寫入並發**，不在效能。

| 項目 | 做法 |
|---|---|
| 位置 | 掛載 Volume；不放在 git 或程式目錄 |
| 並發 | 已有 WAL 與 `busy_timeout=5000`；維持單 worker；寫入交易要短 |
| 連線 | 每請求新開連線可接受；若出現 `database is locked` 再改用連線池 |
| 遷移 | 沿用 `schema_version`；每次部署前自動備份再遷移，失敗即回復 |
| 清理 | 定期刪除過期 session；`review_logs` 保留策略見 4.5 |
| 檢查 | 每週執行 `PRAGMA integrity_check`；備份後在另一處做還原測試 |

### 4.3 備份策略

- **每日**：用 `sqlite3 .backup`（線上一致性備份，不可直接複製 `.db` 檔，WAL 還有未合併內容）。
- **持續複寫（建議）**：Litestream 把 WAL 持續複製到物件儲存，可還原到任一時間點，成本極低。
- **保留**：14 天每日 + 8 週每週；備份檔加密，金鑰與資料分開存放。
- **還原演練**：上線前至少做一次，並記錄所需時間。

### 4.4 升級路徑（SQLite → PostgreSQL）

觸發條件，達到任一項就遷移：

- 同時活躍使用者超過約 200 人，或需要多個 app 實例；
- 出現持續的 `database is locked`；
- 需要複寫、細緻權限或資料倉儲分析。

遷移準備（MVP 期間就可先做）：

1. 所有 SQL 集中在 `ml/database.py`（已是如此），避免在 `server.py` 散寫查詢。
2. 時間欄位統一存 UTC ISO 字串或 `timestamptz`；布林與 JSON 欄位使用相容寫法。
3. 以 SQLAlchemy 或遷移工具（Alembic）取代手寫遷移。
4. 把速率限制與引擎快取移到 Redis，才能多實例。

### 4.5 資料保留與隱私

| 資料 | 保留 | 備註 |
|---|---|---|
| 作答紀錄 `review_logs` | 12 個月，之後彙總為統計 | ML 訓練需要，但舊資料可降採樣 |
| Session token | 90 天（滑動） | 登出即刪除 |
| 回饋 / 意見 | 12 個月 | 避免收集不必要內容 |
| **語音錄音** | **不儲存**（處理後立即刪除） | 屬生物特徵相關資料，應在隱私說明明確寫出 |
| 備份 | 14 天 + 8 週 | 刪除請求在備份過期後完全生效 |

另需提供：**匯出我的資料**（已有 CSV）與**刪除我的帳號與資料**（尚未提供，建議補上）。

---

## 5. 資安處理規劃

### 5.1 威脅與對策

| 威脅 | 風險 | 對策 | 狀態 |
|---|---|---|---|
| 免費升級會員 | 高 | 移除或環境隔離 dev 端點（B1） | **待修** |
| 帳號接管 | 高 | 移除舊 ID 遷移（B2）；session 過期與撤銷（Q1） | **待修** |
| 刷 XP / 點數 | 中 | XP 由伺服器計算；兌換在伺服端扣點、交易內完成 | 已處理，補測試 |
| 暴力或濫用語音端點（CPU 耗盡） | 中 | 速率限制、並行上限、音訊長度上限、5MB 限制 | 部分完成（Q2） |
| Azure 金鑰外洩 | 高 | 金鑰只在伺服器；對用戶端只發短效權杖；僅白金可取得 | 架構正確，需驗證 tier（Q11） |
| XSS | 中 | 移除 `unsafe-inline`、使用者輸入用 `textContent`、改靜態 CSS | 待改（Q4） |
| CSRF | 低 | `SameSite=Lax` + 僅允許同源；狀態變更都用 POST | 已有；建議檢查 `Origin` 標頭 |
| 中間人攻擊 | 高 | 全站 HTTPS、HSTS（程式已在 https 時送出） | 部署時啟用 |
| 資料外洩（備份、日誌） | 中 | 備份加密；日誌不記錄 token、錄音內容、Cookie | 待確認 |
| 相依套件漏洞 | 中 | 鎖定版本；每月 `pip-audit`；容器映像掃描 | 有 lock 檔，需排程 |
| 伺服器入侵 | 中 | 非 root 容器、最小權限、系統自動更新、SSH 金鑰 | 部署時處理 |

### 5.2 上線前資安檢查清單

- [ ] `ECHORECALL_ENV=production`，確認 `/api/dev/*` 回傳 404
- [ ] `/docs`、`/openapi.json` 關閉
- [ ] 移除 `legacy_user_id` 遷移
- [ ] Session 有過期與登出；Cookie `Secure` 已生效（HTTPS 下）
- [ ] 代理後的真實 IP 正確（`--proxy-headers`），限流以真實 IP 計算
- [ ] 秘密都在環境變數或祕密管理，`git log` 與映像內無金鑰
- [ ] 備份已加密並完成一次還原測試
- [ ] 隱私說明頁（收集什麼、語音不保存、如何刪除）
- [ ] 外部掃描一次：SSL Labs、`securityheaders.com`、OWASP ZAP 基準掃描

---

## 6. 建議的施作順序

| 順序 | 工作 | 預估 |
|---|---|---|
| 1 | 修 B1、B2、Q3（今天可完成） | 0.5 天 |
| 2 | 階段 A：Cloudflare Tunnel 先讓手機測試（驗證流程與麥克風） | 0.5 天 |
| 3 | Q1（session 過期與登出）、Q2（代理 IP） | 1 天 |
| 4 | Q4–Q6（靜態 CSS、PWA 圖示、bootstrap 瘦身） | 1–2 天 |
| 5 | 階段 B：Docker + Caddy + 備份 + 監控 | 1–2 天 |
| 6 | 補測試（Q9）與 CI；刪除帳號功能 | 1 天 |

---

## 7. 手機驗收清單（實機測試時逐項勾選）

| 類別 | 項目 |
|---|---|
| 安裝 | iOS Safari / Android Chrome 能「加入主畫面」，圖示正確、全螢幕開啟 |
| 登入 | 首次開啟自動建立工作階段；關閉再開仍保持；清除網站資料後是新使用者 |
| 排版 | 直向 375px 無橫向捲動；導覽不被裁切；按鈕可單手點擊（至少 44px） |
| 訓練 | 完成一個單元；計時器正常；答對與答錯回饋清楚；中途離開有確認 |
| 語音 | 允許麥克風後可錄音；拒絕權限時有友善提示；背景噪音下結果合理 |
| 發音 | 音檔可播放（iOS 需使用者手勢後才能播）；離線時已快取音檔可用 |
| 網路 | 4G 下首頁載入時間小於 3 秒；斷網時有明確提示，不白屏 |
| 時區 | 手機時區與伺服器不同時，連勝與每日打卡日期正確 |
| 權益 | 一般使用者無法使用白金功能；點數兌換結果正確 |
| 安全 | 無 Cookie 呼叫 API 回 401；`/api/dev/*` 回 404；`/docs` 無法開啟 |
| 資料 | 作答後重新整理，進度保留；匯出 CSV 只含自己的資料 |

---

## 8. 限制與假設

- 假設測試者為少數人、單一地區；若要公開上架，需另做隱私法遵（個資法、App Store 規範）與付費金流審查。
- 價格為估計值，依供應商與用量而異。
- 本報告未涵蓋 `ml/phonetic_grader.py`、`ml/entitlements.py` 的逐行審查與真實手機測試。
