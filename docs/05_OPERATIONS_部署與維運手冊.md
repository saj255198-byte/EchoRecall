# 部署與維運手冊（Operations Runbook）— EchoRecall

| 欄位 | 內容 |
|---|---|
| **專案名稱** | **EchoRecall**（AI 語音回聲與記憶曲線英文訓練系統） |
| **文件版本** | v1.0 |
| **撰寫日期** | 2026-12-23 |

---

## 1. 環境變數規格

| 環境變數 | 必填 | 預設值 | 說明 |
|---|---|---|---|
| `ECHORECALL_ENV` | 正式環境必填 | `dev` | 設為 `production` 即關閉 `/docs`、`/openapi.json` 及 `/api/dev/set-tier` |
| `ECHORECALL_DB_PATH` | 雲端必填 | `data/lexipulse_public.db` | Cloud Run 容器建議設為 `/tmp/echorecall.db` |
| `ECHORECALL_GCS_BUCKET` | 選填（雲端建議） | 無 | 設定後啟用 `ml/gcs_sync.py` 自動還原與每 45 秒／關機快照同步 |
| `ECHORECALL_GCS_BLOB` | 選填 | `echorecall.db` | GCS Bucket 內的備份物件名稱 |
| `ECHORECALL_ADMIN_KEY` | 選填 | 無 | 設定後開放 `POST /api/admin/activate-tier` 供測試者切換白金方案 |
| `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` | 白金語音必填 | 無 / `eastus` | 伺服器端代發 Azure 短效權杖用，嚴禁寫入前端或版本控制 |
| `LEXIPULSE_SKIP_WHISPER_WARMUP` | 雲端／測試必填 | 無 | 設為 `1` 跳過啟動時背景載入 Whisper 模型 |

---

## 2. 部署方式

### 2.1 本機開發（含 Whisper 語音辨識）
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn server:app --host 127.0.0.1 --port 8088
```

### 2.2 Docker 容器執行（雲端輕量版）
本專案 `Dockerfile` 採 `python:3.11-slim`、非 root 使用者（`appuser`）與單 Worker 模式啟動：
```bash
docker build -t echorecall:latest .
docker run --rm -p 8080:8080 \
  -e ECHORECALL_ENV=production \
  -e ECHORECALL_DB_PATH=/tmp/echorecall.db \
  echorecall:latest
```
> 注意：`CMD` 明確指定 `--workers 1 --proxy-headers --forwarded-allow-ips='*'`，確保記憶體內 LRU 快取、速率限制與 SQLite WAL 寫入一致，並能於反向代理後方取得正確來源資訊。

### 2.3 Google Cloud Run 免費層一鍵部署（`deploy_cloudrun.sh`）
```bash
export GCP_PROJECT_ID="你的GCP專案ID"
export ECHORECALL_GCS_BUCKET="你的備份Bucket名稱"   # 建議設定，避免容器休眠丟失資料
export ECHORECALL_ADMIN_KEY="自訂高強度測試金鑰"     # 選填，供手機測試白金功能
./deploy_cloudrun.sh
```
預設資源配置：`--memory 512Mi --cpu 1 --min-instances 0 --max-instances 1 --concurrency 20 --timeout 60`（部署於 `us-west1` 等 Always-Free 區域）。

---

## 3. 資料備份與災難復原（SQLite + GCS）

1. **自動同步機制（`ml/gcs_sync.py`）**：
   - **啟動時**：`restore_from_gcs` 下載最新快照至本機 `DB_PATH` 後再執行 `init_db()` 遷移。
   - **運行中**：凡有資料異動呼叫 `mark_dirty()`，背景執行緒每 45 秒以 `sqlite3.Connection.backup()` 產生一致性快照並上傳 GCS（避免直接複製 WAL 檔案導致損毀）。
   - **關機前**：FastAPI `lifespan` 結束階段收到 `SIGTERM` 時呼叫 `stop_and_flush()` 強制執行最後一次備份。
2. **手動備份檢查**：
   ```bash
   sqlite3 data/lexipulse_public.db ".backup '/tmp/manual_backup.db'"
   sqlite3 /tmp/manual_backup.db "PRAGMA integrity_check;"
   ```

---

## 4. 監控、日誌與水平擴展路徑

### 4.1 健康檢查與日誌
- **探針端點**：`GET /healthz`，正常回傳 `{"status": "ok", "db": "ok", "words": 140, "dialogues": 30}`；異常回傳 `HTTP 503`。
- **日誌層級**：透過 `logging` 輸出 `lexipulse.server` 與 `echorecall.gcs_sync` 紀錄，已避免記錄使用者 Cookie Token 與音訊原始內容。

### 4.2 規模化升級路徑（何時脫離單實例 SQLite）
當系統達到以下任一門檻時，建議啟動架構升級：
1. 同時在線活躍人數超過 **200 人**，或出現明顯的 `database is locked` 等待；
2. 需要水平擴展為 **2 個以上 Cloud Run 實例（`--max-instances > 1`）**。

**升級步驟**：
- **資料庫**：將 `ml/database.py` 遷移至 Cloud SQL（PostgreSQL），並導入 Alembic 管理 Schema。
- **快取與限流**：將 `server.py` 的記憶體內 `USER_ENGINES`（或改為依需求推論）與 `_RATE_LIMIT_BUCKETS` 移至 Redis（Memorystore），即可安全開啟多實例自動擴展。
