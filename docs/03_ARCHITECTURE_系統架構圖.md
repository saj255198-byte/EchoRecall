# 系統架構與資料流圖（Architecture）— EchoRecall

| 欄位 | 內容 |
|---|---|
| **專案名稱** | **EchoRecall**（AI 語音回聲與記憶曲線英文訓練系統） |
| **文件版本** | v1.1（修正拓撲圖跨區連線重疊、補齊模組分層與完整 ERD） |
| **撰寫日期** | 2026-12-23 |

---

## 1. 雲端部署拓撲架構圖（Google Cloud Run + GCS Online Sync）

系統採無伺服器容器單實例部署（`--min-instances 0 --max-instances 1 --workers 1`），兼顧零閒置成本與 SQLite 單進程寫入一致性，並透過 `ml/gcs_sync.py` 解決容器休眠後 `/tmp` 清空的問題。

> **排版設計說明**：為避免跨雙層子圖與雙向折返箭頭造成線條與標籤重疊，下圖拆分為「用戶端 → 雲端接入層 → 應用容器層 → 儲存與外部服務層」四層單向流向；白金語音雙段流程（先取短效權杖、再直連評分）則獨立於 1.2 子圖呈現。

### 1.1 主系統部署與資料持久化拓撲

```mermaid
flowchart TB
    subgraph L1["1. 用戶端層 (Mobile-First PWA / Android TWA)"]
        direction LR
        UI["單頁應用介面<br/>static/index.html + app.js"]
        SW["Service Worker (sw.js)<br/>殼層與音訊離線快取"]
        NativeSTT["裝置端語音辨識<br/>Web Speech / 原生 STT"]
        UI -.->|"離線快取讀寫"| SW
        UI -.->|"免費口說辨識"| NativeSTT
    end

    subgraph L2["2. 雲端接入層 (GCP us-west1)"]
        LB["Cloud Run HTTPS 負載平衡<br/>自動 TLS 憑證 + Proxy Headers"]
    end

    subgraph L3["3. Cloud Run 應用容器 (512Mi RAM / 1 vCPU / 非 root)"]
        FastAPI["FastAPI + Uvicorn<br/>(單 Worker / 驗證 / 限流 / CSP)"]
        ML["ML / NLP 記憶體引擎<br/>(SGD / RF / MLP · LRU 200 人)"]
        SQLite[("SQLite WAL<br/>/tmp/echorecall.db")]
        FastAPI -->|"特徵推論與線上學習"| ML
        FastAPI -->|"參數化讀寫"| SQLite
    end

    subgraph L4["4. 雲端持久化與外部語音服務"]
        direction LR
        GCS[("Google Cloud Storage<br/>一致性快照備份 (.backup)")]
        Azure["Azure Speech Service<br/>(白金會員短效權杖代發)"]
    end

    UI -->|"HTTPS (Cookie / Bearer)"| LB
    LB -->|"HTTP 轉發 (8080)"| FastAPI
    SQLite -->|"啟動還原 / 每 45s 與 SIGTERM 備份"| GCS
    FastAPI -->|"POST issueToken (600s 效期)"| Azure
```

### 1.2 口說評分雙路徑分流圖（免費裝置端 vs 白金雲端）

```mermaid
flowchart LR
    User["學習者口說錄音"] --> Check{"會員等級判定"}

    Check -->|"銀 / 金會員 (零雲端成本)"| LocalSTT["裝置端原生 STT<br/>產生辨識候選詞"]
    LocalSTT --> Phonetic["寬鬆音素評分引擎<br/>ml/phonetic_grader.py"]
    Phonetic --> Result["可理解度分數與回饋"]

    Check -->|"白金會員 (精準音素評分)"| TokenAPI["FastAPI<br/>POST /api/speech/azure-token"]
    TokenAPI -->|"1. 驗證白金並換發 600s Token"| BrowserSDK["前端 speech.js"]
    BrowserSDK -->|"2. 攜帶短效 Token 直連"| AzureCloud["Azure Speech 發音評分"]
    AzureCloud --> Result
```

---

## 2. 後端模組分層依賴圖

按「API 入口層 → 領域規則與持久化層 → AI / 語音引擎層」單向分層，消除跨層交叉線：

```mermaid
flowchart LR
    subgraph Entry["API 入口與安全層"]
        Server["server.py<br/>路由 / Token 驗證 / 限流 / 安全標頭"]
    end

    subgraph Domain["領域規則與資料持久化層"]
        Ent["ml/entitlements.py<br/>銀金白金權益 / 點數經濟常數"]
        DB["ml/database.py<br/>SQLite WAL / Schema v6 / 冪等結算"]
        GCS["ml/gcs_sync.py<br/>sqlite3.backup 快照同步"]
        DB -->|"讀取經濟與等級規則"| Ent
        DB -->|"寫入時標記 dirty"| GCS
    end

    subgraph Engines["AI / ML / 語音引擎層"]
        Ret["ml/retention_model.py<br/>8 維特徵 + SGD / RF / MLP"]
        NLP["ml/nlp_distractor.py<br/>Word + Char TF-IDF 干擾項"]
        Phon["ml/phonetic_grader.py<br/>縮寫 / 同音詞 / 字尾容錯評分"]
        ASR["ml/whisper_asr.py<br/>本機 Whisper + Magic Bytes 驗證"]
    end

    Server --> Ent
    Server --> DB
    Server --> Ret
    Server --> NLP
    Server --> Phon
    Server --> ASR
```

---

## 3. 核心業務序列圖（Sequence Diagrams）

### 3.1 匿名工作階段初始化與跨裝置驗證流程

```mermaid
sequenceDiagram
    actor User as 手機用戶
    participant App as 前端 app.js
    participant API as FastAPI (server.py)
    participant DB as SQLite (user_sessions)

    User->>App: 開啟 EchoRecall PWA
    App->>API: POST /api/session/init (timezone)
    alt 已有合法 HttpOnly Cookie
        API->>DB: 查詢 SHA-256(token)
        DB-->>API: 回傳既有 user_id
        API-->>App: 200 {user_id, migrated: false}
    else 首次造訪或憑證無效
        API->>API: 產生高熵 user_id 與 32-byte raw_token
        API->>DB: 儲存 SHA-256(raw_token) 與 user_id
        API->>DB: ensure_user_seeded() 初始化單字狀態
        API-->>App: 200 + Set-Cookie (HttpOnly, SameSite=Lax)
    end
    App->>API: GET /api/bootstrap (Cookie 或 Bearer Token)
    API->>API: require_user_id() 權限檢核
    API-->>App: 200 回傳權益、自動策略、進度與各字預測保留率
```

### 3.2 單題作答、線上學習與單元防刷分結算流程

```mermaid
sequenceDiagram
    actor User as 學習者
    participant App as 前端練習畫面
    participant API as FastAPI
    participant ML as MultiModelRetentionEngine
    participant DB as SQLite

    loop 單元內每道題目
        User->>App: 提交作答結果
        App->>API: POST /api/review (word_id, mode, is_correct, response_ms)
        API->>ML: predict_recall_prob(8 維特徵)
        API->>DB: 寫入 review_logs (含 session_id) 並更新 word_states
        API->>ML: online_update() 線上微調 SGD (weight=3.0)
        opt 每累積滿 10 筆真實作答
            API->>ML: fit_all_models() 重訓 SGD / RF / Deep MLP
        end
        API-->>App: 200 回傳更新後穩定度與保留率
    end

    User->>App: 完成單元訓練
    App->>API: POST /api/complete-unit (session_id, day_key, accuracy)
    API->>DB: 查詢 practice_sessions.settled_at (冪等鎖)
    alt 首次結算
        API->>DB: 依 review_logs 真實答對數計算 XP (含第 2-3 節加碼 / 第 4 節起遞減)
        API->>DB: 檢核升級門檻 -> 寫入 points_ledger (60 天效期)
        API->>DB: 標記 gcs_sync.mark_dirty()
        API-->>App: 200 {xp_awarded, bonus_xp, points_gained, rest_reminder}
    else 重複請求
        API-->>App: 200 {already_settled: true, xp_awarded}
    end
```

---

## 4. 資料庫實體關聯圖（ERD）

> **架構註記**：SQLite 連線雖啟用 `PRAGMA foreign_keys = ON`，但 DDL 採輕量化設計，各資料表之間以 **`user_id`（及 `review_logs.session_id` → `practice_sessions.session_id`）邏輯關聯**，無實體 `FOREIGN KEY` 約束；另有一張獨立的系統遷移表 `schema_version(version PK, applied_at)` 管理 Schema v1～v6。

```mermaid
erDiagram
    user_profile ||--o{ user_sessions : "user_id"
    user_profile ||--o{ word_states : "user_id"
    user_profile ||--o{ review_logs : "user_id"
    user_profile ||--o{ practice_sessions : "user_id"
    practice_sessions ||--o{ review_logs : "session_id"
    user_profile ||--o{ completed_days : "user_id"
    user_profile ||--o{ daily_checkins : "user_id"
    user_profile ||--o{ points_ledger : "user_id"
    user_profile ||--o{ rest_days : "user_id"
    user_profile ||--o| user_settings : "user_id"
    user_profile ||--o{ user_feedback : "user_id"

    user_profile {
        TEXT user_id PK
        INTEGER weekly_pace
        INTEGER pending_weekly_pace
        TEXT gold_until
        INTEGER gold_accelerated_weeks_left
        TEXT platinum_until
        TEXT platinum_source
        TEXT timezone
        INTEGER consent_ai_training
        TEXT created_at
    }
    user_sessions {
        TEXT token_hash PK
        TEXT user_id
        TEXT created_at
        TEXT last_seen_at
    }
    word_states {
        TEXT user_id PK
        TEXT word_id PK
        TEXT track
        REAL stability_days
        INTEGER total_reviews
        INTEGER correct_reviews
        INTEGER streak_correct
        REAL avg_response_ms
        TEXT last_reviewed_at
        INTEGER is_weak
    }
    review_logs {
        INTEGER id PK
        TEXT user_id
        TEXT session_id
        TEXT timestamp
        TEXT word_id
        TEXT skill
        TEXT mode
        INTEGER is_correct
        INTEGER response_ms
        REAL predicted_recall
        REAL speech_confidence
    }
    practice_sessions {
        TEXT session_id PK
        TEXT user_id
        TEXT day_key
        INTEGER part_no
        TEXT settled_at
        INTEGER xp_awarded
    }
    completed_days {
        TEXT user_id PK
        TEXT day_key PK
        TEXT track
        INTEGER week
        INTEGER day
        INTEGER pace
        TEXT completed_at
        INTEGER accuracy
        INTEGER xp
    }
    daily_checkins {
        TEXT user_id PK
        TEXT date_str PK
        INTEGER units_completed
        INTEGER xp_earned
    }
    points_ledger {
        INTEGER id PK
        TEXT user_id
        INTEGER delta
        TEXT reason
        TEXT ref_key UK
        TEXT created_at
        TEXT expires_at
    }
    rest_days {
        TEXT user_id PK
        TEXT date_str PK
        TEXT created_at
    }
    user_settings {
        TEXT user_id PK
        TEXT strategy_id
    }
    user_feedback {
        INTEGER id PK
        TEXT user_id
        TEXT category
        TEXT message
        TEXT created_at
    }
```
