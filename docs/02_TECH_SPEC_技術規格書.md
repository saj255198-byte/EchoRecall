# 技術規格書（Technical Specification）— EchoRecall

| 欄位 | 內容 |
|---|---|
| **專案名稱** | **EchoRecall**（AI 語音回聲與記憶曲線英文訓練系統） |
| **文件版本** | v1.1（精準對齊模型超參數、先驗樣本數與自動難度策略邏輯） |
| **撰寫日期** | 2026-12-23 |

---

## 1. 技術棧與雙模式相依性設計

為兼顧「本機展示（含離線 Whisper 深度學習語音辨識）」與「雲端免費層容器（512Mi RAM 無 GPU）」，系統將相依套件拆分為兩種組態：

| 層級 | 本機完整版（`requirements.txt`） | 雲端輕量版（`requirements-cloud.txt`） |
|---|---|---|
| **Web 框架** | FastAPI `>=0.115.0` + Uvicorn `>=0.30.0` | FastAPI `0.115.6` + Uvicorn `0.34.0` |
| **資料驗證** | Pydantic `>=2.9.0` | Pydantic `2.10.4` |
| **ML / NLP** | scikit-learn `>=1.5.0`、NumPy `>=1.26.0` | scikit-learn `1.6.1`、NumPy `2.2.1`、SciPy `1.15.0` |
| **語音辨識** | `openai-whisper >=20240930`（含 PyTorch） | 移除 Whisper/PyTorch，改採裝置端 STT ＋ Azure 短效權杖 |
| **雲端備份** | 本機 SQLite 檔案 | `google-cloud-storage==2.19.0`（`ml/gcs_sync.py`） |
| **前端介面** | 原生 ES5/ES6（`static/js/app.js`、`speech.js`）＋ Tailwind CDN ＋ PWA (`sw.js`, `manifest.json`) | 同左 |

---

## 2. 資料庫設計與遷移規格（`ml/database.py`）

### 2.1 連線與並發設定
- 儲存引擎：SQLite 單檔（預設 `data/lexipulse_public.db`，可由 `ECHORECALL_DB_PATH` 覆寫，Cloud Run 上設為 `/tmp/echorecall.db`）。
- PRAGMA 設定：
  - `journal_mode = WAL`、`synchronous = NORMAL`
  - `busy_timeout = 5000`
  - `foreign_keys = ON`（註：現行 DDL 以 `user_id` 與 `session_id` 進行應用層邏輯關聯，未宣告實體外鍵約束，便於單表遷移與冪等補發）
- 遷移機制：透過 `schema_version` 資料表追蹤版本，目前自動執行至 **Version 6**（涵蓋舊版 `day_key` 轉換、歷史升級點數冪等補發、點數 60 天效期欄位與金會員加速週數欄位）。

### 2.2 核心資料表與索引

| 資料表 | 主鍵 / 唯一鍵 | 用途說明 |
|---|---|---|
| `user_sessions` | `PK (token_hash)` | 儲存匿名 Token 的 SHA-256 雜湊、建立時間與最後活躍時間 |
| `user_profile` | `PK (user_id)` | 會員等級到期日（`gold_until`, `platinum_until`）、`weekly_pace`、`pending_weekly_pace`、`gold_accelerated_weeks_left`、`timezone`、`consent_ai_training` |
| `word_states` | `PK (user_id, word_id)` | 單字記憶狀態：`stability_days`、`total_reviews`、`correct_reviews`、`streak_correct`、`avg_response_ms`、`last_reviewed_at`、`is_weak` |
| `review_logs` | `PK (id)` | 逐題作答特徵紀錄（含 8 維特徵快照、`predicted_recall`、`speech_confidence`、`session_id`） |
| `practice_sessions` | `PK (session_id)` | 單元練習工作階段，記錄 `settled_at` 與 `xp_awarded` 以確保結算冪等 |
| `completed_days` | `PK (user_id, day_key)` | 7 天路徑完成紀錄（格式 `{track}-p{pace}-w{week}-d{day}`） |
| `daily_checkins` | `PK (user_id, date_str)` | 依使用者時區記錄每日完成單元數與獲得 XP |
| `points_ledger` | `PK (id)`、`UNIQUE(user_id, ref_key)` | 不可變點數帳本，記錄 `delta`、`reason`、`expires_at`（預設 60 天） |
| `rest_days` | `PK (user_id, date_str)` | 休息一天券使用紀錄 |
| `user_settings` | `PK (user_id)` | 使用者目前選擇的學習策略（`conservative` / `balanced` / `intensive`） |
| `user_feedback` | `PK (id)` | 使用者回饋分類與訊息 |

**關鍵索引**：
- `idx_review_logs_user_ts` ON `review_logs(user_id, timestamp)`
- `idx_review_logs_session` ON `review_logs(user_id, session_id)`
- `idx_word_states_user_word` ON `word_states(user_id, word_id)`
- `idx_user_sessions_user` ON `user_sessions(user_id)`
- `idx_points_user` ON `points_ledger(user_id)`
- `idx_feedback_user` ON `user_feedback(user_id)`

---

## 3. AI / ML / NLP 核心引擎規格

### 3.1 多模型記憶保留率預測（`ml/retention_model.py`）
- **8 維認知特徵向量**（`build_feature_vector`）：
  1. `log_days_since_last`: $\ln(1 + t)$
  2. `log_stability`: $\ln(1 + S)$
  3. `decay_ratio`: $\min(5.0, t / S)$
  4. `past_accuracy`: 歷史答對率 $[0, 1]$
  5. `streak_correct`: $\min(10, \text{streak}) / 10$
  6. `log_avg_rt`: $\ln(1 + \max(300, \text{avg\_ms}) / 1000)$
  7. `word_complexity`: $\min(18, \text{len(word)}) / 18$
  8. `mode_difficulty`: 題型難度權重（`en_to_zh=0.25` 至 `mini_write=0.85`）
- **訓練與評比機制**：
  - **冷啟動與個人化加權**：`fit_all_models()` 先以 `_generate_ebbinghaus_prior(n_samples=480, seed=42)` 產生 **480 筆**符合艾賓浩斯衰減與非線性交互懲罰的先驗樣本（權重 `1.0`），再混入該使用者的真實 `review_logs`（批次訓練權重 **`4.0`**），以 80/20 分層切分訓練／驗證集。
  - **三模型規格**：經 `StandardScaler` 標準化後同時訓練：
    1. **SGD Logistic**：`SGDClassifier(loss="log_loss", penalty="l2", alpha=0.01)`；每次單題作答透過 `partial_fit` 即時線上微調（單題權重 **`3.0`**）。
    2. **Random Forest**：`RandomForestClassifier(n_estimators=60, max_depth=6, min_samples_leaf=4)`。
    3. **Deep MLP**：實作採用 `MLPClassifier(hidden_layer_sizes=(16, 8), activation="tanh", solver="lbfgs", alpha=2.5, max_iter=400)`（針對小樣本表格特徵收斂優化；程式檔頭早期註解之 `8->32->16->1 ReLU+Adam` 已收斂為此輕量架構）。
  - **動態重訓與選模**：每累積滿 **10 筆**真實作答（`real_sample_count % 10 == 0`）自動重訓三模型，計算驗證集 **ROC-AUC**、**Brier Score**、**Log-Loss** 與 **Accuracy**，初始化時自動挑選 ROC-AUC 最高者為主力模型。
- **自適應策略引擎（`compute_auto_strategy`）**：
  - 未滿 **7 個活躍日**或近 40 題未滿 **20 題**時，自動鎖定為 `balanced` 第一週暖身觀察期。
  - 達標後依近 40 題正確率與中斷天數動態調度：中斷 `>= 14` 天自動降階暖身；正確率 `< 68%` 切換 `conservative`（保留目標 90%）；`>= 85%` 切換 `intensive`（保留目標 68%）；其餘維持 `balanced`（保留目標 80%）。
- **記憶體防護**：`USER_ENGINES` 採 `OrderedDict` LRU 快取，上限 `MAX_CACHED_USERS = 200`。

### 3.2 NLP 智慧干擾項引擎（`ml/nlp_distractor.py`）
- **雙向量空間混合相似度矩陣**：
  $$\text{Sim}_{\text{hybrid}} = 0.65 \times \text{CosineSim}(\text{Word TF-IDF}_{1\text{–}2\text{gram}}) + 0.35 \times \text{CosineSim}(\text{Char TF-IDF}_{2\text{–}4\text{gram}})$$
- 依目標單字 `stability_days` 與 `strategy_id` 從排序後的同軌候選字池抽樣：
  - `conservative` → 尾段 40%（`easy_distinct`）
  - `balanced`（`S < 2.5`）→ 中段 30%–75%（`medium_adaptive`）
  - `intensive` 或 `S >= 2.5` → 前 4–6 名高相似陷阱字（`hard_semantic_trap`）

### 3.3 寬鬆音素口說評分（`ml/phonetic_grader.py`）
- 針對裝置端語音辨識多候選結果（`alternatives`），執行：縮寫展開（`don't` → `do not`）、冠詞忽略（`a/an/the`）、同音詞對等映射（`their/there/they're` 等）、字尾弱音容錯（`-s/-es/-ed/-ing`）及近似音素編碼比對，取最高分。

---

## 4. API 端點契約總覽（`server.py`）

> 除 `/healthz`、`POST /api/session/init`、`/`、`/sw.js` 外，其餘端點皆透過 `Depends(require_user_id)` 強制驗證 Cookie 或 Bearer Token，未授權回傳 `401`。

| 分類 | Method & Path | 權限 / 限流 | 核心職責 |
|---|---|---|---|
| **系統** | `GET /healthz` | 公開 | 回報 DB 連通狀態、單字數（140）、對話數（30） |
| **驗證** | `POST /api/session/init` | IP 限流 30/60s | 核發高熵 `HttpOnly` Cookie；支援時區設定 |
| **個人** | `GET /api/me` / `POST /api/me/pace` / `POST /api/me/consent` | 登入者 | 查詢會員權益、切換週字數（檢核等級）、更新 AI 訓練授權 |
| **個人** | `POST /api/feedback` | 登入者・10/300s | 寫入使用者回饋 |
| **學習** | `GET /api/bootstrap` | 登入者 | 一次載入個人進度、策略、詞庫與各字預測保留率 |
| **學習** | `GET /api/ml/due-reviews` / `GET /api/ml/adaptive-plan` | 登入者 | 取得待複習單字與 AI 診斷動態出題計畫 |
| **學習** | `GET /api/nlp/distractors` | 登入者 | 取得指定單字的自適應 NLP 干擾選項 |
| **學習** | `POST /api/review` | 登入者 | 記錄單題作答、更新穩定度與 SGD 線上學習 |
| **ML** | `GET /api/ml/analytics` / `POST /api/ml/select-model` / `POST /api/ml/retrain` | 登入者（retrain 6/60s） | 取得模型指標與特徵權重、切換主力模型、手動重訓 |
| **學習** | `POST /api/strategy/select` / `POST /api/session/reset` | 登入者（reset 5/60s） | 切換學習策略、重置個人練習紀錄 |
| **語音** | `POST /api/speech/azure-token` | **白金會員**・30/3600s | 由伺服器向 Azure 換發 600 秒短效權杖 |
| **語音** | `POST /api/speech/transcribe` / `POST /api/speech/free-test` | 登入者・20/60s | 上限 5MB + Magic Bytes 驗證，呼叫本機 Whisper 評分 |
| **獎勵** | `POST /api/complete-unit` | 登入者 | 冪等結算單節 XP、升級點數與防疲勞提醒 |
| **獎勵** | `GET /api/rewards/summary` / `POST /api/rewards/redeem` / `POST /api/rewards/weekly-echo` / `POST /api/rewards/use-rest-day` | 登入者 | 點數帳本查詢、250 點換 7 天金會員、週回聲獎勵、休息券 |
| **報表** | `GET /api/rewards/certificate` / `GET /api/export/csv` | 獎狀限**白金** | 取得成就獎狀資料、匯出個人特徵集 CSV |
| **維運** | `POST /api/dev/set-tier` | 僅 `ECHORECALL_ENV=dev` | 正式環境回傳 `404` |
| **維運** | `POST /api/admin/activate-tier` | 需 `ECHORECALL_ADMIN_KEY`・10/300s | `hmac.compare_digest` 驗證後切換測試方案 |

---

## 5. 資安設計規格

1. **環境隔離（`is_dev_env`）**：設定 `ECHORECALL_ENV=production` 時，自動關閉 `/docs`、`/redoc`、`/openapi.json`，並使 `/api/dev/set-tier` 回傳 `404`；管理員測試切換改以獨立 `ECHORECALL_ADMIN_KEY` 搭配常數時間比對（`hmac.compare_digest`）保護。
2. **工作階段安全**：Token 使用 `secrets.token_urlsafe(32)` 產生，資料庫僅保存 SHA-256 雜湊；Cookie 強制 `HttpOnly`、`SameSite=Lax`，HTTPS 下自動加上 `Secure`。
3. **HTTP 安全標頭中介層**：回應全面注入 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`、`Content-Security-Policy` 與 HTTPS 下的 `Strict-Transport-Security`。
4. **輸入與上傳防護**：音訊上傳由 `read_upload_limited` 分塊讀取防止記憶體爆量（上限 5MB），並透過 `validate_audio_magic` 驗證檔頭（WAV/WEBM/OGG/MP3/MP4/M4A）後才送入模型；所有 SQL 皆採參數化查詢。
5. **經濟防弊**：`UnitCompletionPayload.xp` 僅保留欄位向後相容但**伺服端一律忽略**，以資料庫 `review_logs` 真實作答數與 `practice_sessions` 冪等鎖結算。
