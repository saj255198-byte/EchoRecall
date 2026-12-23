# 產品需求規格書（PRD）— EchoRecall

| 欄位 | 內容 |
|---|---|
| **專案名稱** | **EchoRecall**（AI 語音回聲與記憶曲線英文訓練系統） |
| **文件版本** | v1.1（補齊自適應難度門檻與防疲勞獎懲量化規格） |
| **撰寫日期** | 2026-12-23 |
| **目標平台** | Mobile-First PWA（iOS Safari / Android Chrome / TWA APK）＋ 桌面瀏覽器 |

---

## 1. 產品定位與目標客群

EchoRecall 是一款結合「多模型遺忘曲線預測」、「NLP 語意／字形干擾項生成」與「寬鬆音素口說評分」的行動優先英文單字訓練系統，專為**台灣公職國考考生**與**TOEIC 多益商務英語學習者**設計。

### 核心價值主張
1. **免費也能完整學習**：基礎學習軌道、7 天訓練路徑與記憶曲線排程對所有使用者開放；付費與點數經濟用於解鎖「每週更高字數步調」、「進階魔鬼模式」與「雲端精準發音評分」。
2. **單手優先的行動體驗**：針對通勤與零碎時間設計，支援 PWA 加入主畫面與離線音訊快取。
3. **Zero-PII 隱私優先**：無須註冊帳號、不蒐集姓名／Email／電話，以伺服器簽發匿名工作階段隔離資料。

---

## 2. 使用者角色與權益矩陣（`ml/entitlements.py`）

系統定義三種會員等級，判定優先序為 **白金（Platinum）＞ 金（Gold）＞ 銀（Silver）**，以 UTC 時間戳為唯一判定基準：

| 權益項目 | 銀會員（免費） | 金會員（點數兌換） | 白金會員（付費） |
|---|---|---|---|
| **雙軌詞庫與 7 天訓練路徑** | ✅ 完整開放（公職 100 字＋TOEIC 40 字） | ✅ 完整開放 | ✅ 完整開放 |
| **每週單字量步調 (`weekly_pace`)** | 固定 `10` 字／週 | `10 / 20 / 30` 字／週（限加速週額度內） | `10 / 20 / 30` 字／週（無限制） |
| **學習策略 (`strategy_id`)** | `conservative`、`balanced` | 含 `intensive`（魔鬼考場模式） | 含 `intensive`（魔鬼考場模式） |
| **口說評分引擎** | 裝置端原生辨識＋寬鬆音素評分 | 裝置端原生辨識＋寬鬆音素評分 | 雲端 Azure Speech 發音評分（短效權杖） |
| **成就獎狀與完整診斷下載** | ❌ 鎖定 | ❌ 鎖定 | ✅ 開放 (`/api/rewards/certificate`) |
| **點數兌換金會員** | ✅ 可兌換 | ✅ 可續期（受上限限制） | 不適用 |

---

## 3. 功能需求與可執行驗收標準（Functional Requirements & AC）

### FR-01：匿名工作階段管理與跨裝置授權
- **需求說明**：首次開啟自動向伺服器申請高熵匿名 Cookie；原生 App / WebView 環境同步支援 `Authorization: Bearer <token>`。
- **驗收標準（AC）**：
  - **AC-01.1**：`Given` 未攜帶任何憑證的請求 `When` 呼叫任一受保護端點（如 `/api/bootstrap`） `Then` 伺服器必須回傳 `HTTP 401`。
  - **AC-01.2**：`Given` 合法的 Cookie 或 Bearer Token `When` 呼叫 `/api/me` `Then` 回傳對應 `user_id` 與完整權益視圖，且不同 `user_id` 之間資料完全隔離。
  - **AC-01.3**：`Given` 正式環境（`ECHORECALL_ENV=production`） `When` 傳入 `legacy_user_id` 嘗試繼承舊資料 `Then` 系統忽略該欄位並核發全新匿名 ID，防止帳號接管。

### FR-02：雙軌詞庫與可調式每週單字量
- **需求說明**：支援公職國考（100 字）與 TOEIC（40 字）雙軌道，並支援動態計算 10 / 20 / 30 字／週的學習切片與 30 組聽力對話。
- **驗收標準（AC）**：
  - **AC-02.1**：`Given` 銀會員請求將 `weekly_pace` 切換為 `20` 或 `30` `When` 呼叫 `POST /api/me/pace` `Then` 伺服端拒絕或自動降階回 `10`，並於回應標記 `pace_downgraded`。
  - **AC-02.2**：`Given` 金或白金會員變更 `weekly_pace` `When` 會員到期降回銀會員 `Then` `effective_pace` 自動回落至 `10`，且原有已完成的單字紀錄與進度不得遺失。

### FR-03：AI 個人化記憶曲線與自適應出題
- **需求說明**：依使用者作答紀錄即時更新單字穩定度，並透過 3 種 ML/DL 模型預測記憶保留率，決定待複習清單與干擾選項難度。
- **驗收標準（AC）**：
  - **AC-03.1**：`Given` 使用者提交作答結果（`POST /api/review`） `When` 寫入 `review_logs` 後 `Then` 同步更新 `word_states`（`stability_days`、`streak_correct`、`avg_response_ms`）並回傳最新預測保留率。
  - **AC-03.2**：`Given` 未滿 7 個活躍日或近 40 題未滿 20 題的新用戶 `When` 取得學習策略 `Then` 預設為 `balanced`（目標保留率 `0.80`）暖身期；滿 7 天且近 40 題正確率 `< 68%` 自動降為 `conservative`（`0.90`）、`>= 85%` 自動升為 `intensive`（`0.68`），距離上次練習 `>= 14` 天則自動放緩暖身。

### FR-04：NLP 智慧干擾項生成
- **需求說明**：依單字穩定度與學習策略，動態從詞庫挑選不同語意／字形相似度的 3 個干擾選項。
- **驗收標準（AC）**：
  - **AC-04.1**：`Given` `strategy_id="conservative"` `When` 請求干擾項（`/api/nlp/distractors`） `Then` 僅從餘弦相似度最低的後 40% 候選池抽樣（`selection_strategy="easy_distinct"`）。
  - **AC-04.2**：`Given` `strategy_id="intensive"` 或單字 `stability_days >= 2.5` `When` 請求干擾項 `Then` 從相似度最高的前 4～6 名陷阱字抽樣（`selection_strategy="hard_semantic_trap"`），且不包含題目本字。

### FR-05：多模態口說評分（寬鬆音素＋雲端進階）
- **需求說明**：免費路徑採裝置端語音辨識搭配寬鬆音素容錯評分；白金會員額外開放 Azure Speech 短效權杖與本機 Whisper 轉錄（開發展示）。
- **驗收標準（AC）**：
  - **AC-05.1**：`Given` 英文縮寫（`don't` vs `do not`）、冠詞差異（`a/an/the`）、常見同音詞（`their/there`）或微弱字尾音（`-s/-ed`） `When` 經 `ml/phonetic_grader.py` 評分 `Then` 應判定為可理解並給予高分通過。
  - **AC-05.2**：`Given` 銀或金會員呼叫 `POST /api/speech/azure-token` `When` 伺服端檢查等級 `Then` 必須回傳 `HTTP 403` 禁止存取。

### FR-06：伺服端獎勵經濟、防疲勞與防刷分
- **需求說明**：所有 XP 計算、升級發點、休息券與點數兌換金會員皆於伺服端交易內執行。
- **驗收標準（AC）**：
  - **AC-06.1**：`Given` 前端於 `POST /api/complete-unit` 傳入偽造的高額 `xp` `When` 伺服端執行 `settle_practice_session` `Then` 一律忽略前端 `xp`，僅依資料庫實際作答數計算（基礎 `30` + 每題對 `10`，單節上限 `200`，每日總上限 `600`；同日同 `day_key` 重練僅給 `20%` XP、保底 `10` XP）。
  - **AC-06.2**：`Given` 使用者於同一日連續完成多個單元 `When` 完成第 **2～3** 單元 `Then` 觸發 `momentum_bonus` 額外加碼 `+15 XP` 與 `+5 點數`；`When` 完成第 **4** 單元（含）以上 `Then` 觸發防疲勞機制（`diminished_rest`），單節 XP 遞減為 `25%`（保底 `5` XP）並回傳 `rest_reminder=true`。
  - **AC-06.3**：`Given` 同一 `session_id` 重複送出結算請求 `When` 伺服端檢查 `practice_sessions.settled_at` `Then` 回傳 `already_settled=true` 且不重複發放 XP 與點數（冪等性）。
  - **AC-06.4**：`Given` 累積 `>= 250` 點的銀／金會員 `When` 呼叫 `POST /api/rewards/redeem` `Then` 扣除 250 點並延長 7 天金會員（點數自獲得起 60 天有效）；若滾動 30 天內已兌換達 1 週上限或剩餘效期已達 7 天上限，必須拒絕兌換。

### FR-07：休息券與跨時區連勝保護
- **需求說明**：依使用者回報的本地時區計算每日打卡與連續天數（Streak），升級可獲得「休息一天券」保護連勝。
- **驗收標準（AC）**：
  - **AC-07.1**：`Given` 使用者當天尚未完成單元但持有 `available_passes >= 1` `When` 呼叫 `POST /api/rewards/use-rest-day` `Then` 寫入 `rest_days` 並維持連勝不斷；若同日重複使用或今日已完成訓練，回傳 `HTTP 400`。

### FR-08：資料匯出與意見回饋
- **需求說明**：允許使用者匯出個人去識別化作答特徵集 CSV，及提交產品回饋與 AI 訓練資料授權同意狀態。
- **驗收標準（AC）**：
  - **AC-08.1**：`Given` 已驗證使用者 `When` 呼叫 `GET /api/export/csv` `Then` 僅下載該 `user_id` 所屬的作答特徵 CSV，不得包含其他使用者資料。

---

## 4. 非功能性需求（Non-Functional Requirements）

| 類別 | 需求指標 | 驗證方式 |
|---|---|---|
| **安全性** | 所有受保護 API 強制驗證 Token；`production` 環境自動關閉 `/docs` 與 `/api/dev/*`；音訊上傳限制 `<= 5MB` 且檢查檔頭 Magic Bytes | `test_production_security_guards_b1_b2_and_admin_key`、`test_audio_magic_bytes_validation` |
| **效能與資源** | 雲端容器記憶體限制 `512Mi` / `1 vCPU`；個人 ML 引擎記憶體快取採 LRU 上限 `200` 人；SQLite 啟用 `WAL` 與 `busy_timeout=5000ms` | Cloud Run 部署規格、`/api/bootstrap` GZip 壓縮 |
| **可用性與離線** | 支援 PWA `manifest.json` 與 `sw.js` 音訊與殼層快取；提供 `/healthz` 健康檢查探針 | `GET /healthz` 回傳 `200` 及 DB／題庫計數 |
| **隱私與合規** | 資料庫與匯出檔案不含任何 PII；AI 訓練授權（`consent_ai_training`）預設關閉（`0`），需使用者明確同意 | `test_v4_calendar_feedback_consent_and_platinum_certificate` |
