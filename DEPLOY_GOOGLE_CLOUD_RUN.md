# EchoRecall · Google Cloud Run 免費手機測試部署指南

本指南專為「**一個人用手機免費測試**」設計，使用 Google Cloud Run 的 **Always Free 免費額度**（每月 200 萬次請求、自帶 HTTPS、免管伺服器），且已移除龐大的 PyTorch／Whisper，映像檔僅約 250MB，冷啟動不到 2 秒。

> **關於 Google AI Pro**：Google AI Pro 屬於個人版 Google One 訂閱（提供 Gemini Pro、NotebookLM、2TB 雲端硬碟），不包含 GCP 雲端主機額度；但 GCP 本身對 Cloud Run 與 Cloud Storage 皆提供 **Always Free 永久免費額度**（個人測試實際費用為 \$0），新開通 GCP 帳號另附贈 90 天 US\$300 試用金。

---

## 步驟 1：建立 GCP 專案與預算警示（3 分鐘）

1. 前往 [Google Cloud Console](https://console.cloud.google.com/) 登入您的 Google 帳號。
2. 建立一個新專案（例如命名為 `echorecall-mvp`），記下「專案 ID」。
3. 開通帳單帳號（GCP 規定即使使用免費層也需綁定信用卡），並立刻在「帳單 → 預算與快訊」建立一個 **NT\$30（或 US\$1）的預算警示**，確保絕不意外扣款。
4. 在「API 和服務」啟用以下 3 個 API（執行部署腳本時系統也會提示自動啟用）：
   - `Cloud Run Admin API`
   - `Cloud Build API`
   - `Artifact Registry API`

---

## 步驟 2：（選配但強烈建議）建立免費 5GB 儲存桶保存學習紀錄

Cloud Run 容器在閒置約 15 分鐘後會自動休眠歸零。為了讓您的練習紀錄**不會因為容器休眠而消失**，請在 GCP Always Free 區域建立一個免費 5GB 的 Cloud Storage Bucket（`us-west1`）：

```bash
# 在 Mac 終端機登入 gcloud（若尚未安裝，可執行 brew install --cask google-cloud-sdk）
gcloud auth login
gcloud config set project 你的專案ID

# 建立免費儲存桶（名稱須全球唯一，例如 echorecall-db-你的名字）
gcloud storage buckets create gs://echorecall-db-你的名字 --location=us-west1
```

> EchoRecall 已內建 `ml/gcs_sync.py`，啟動時自動從 GCS 還原 SQLite，有作答時每 45 秒與關機前使用 `sqlite3 online backup` 安全備份回去，完全免費且不會發生 WAL 損壞。

---

## 步驟 3：一行指令部署上線（約 2 分鐘）

在專案資料夾內執行：

```bash
export GCP_PROJECT_ID="你的專案ID"
export ECHORECALL_GCS_BUCKET="echorecall-db-你的名字"   # 步驟 2 建立的儲存桶
export ECHORECALL_ADMIN_KEY="自訂一組只有你知道的密碼"     # 讓你在手機上切換白金測試用

# 若想在手機白金模式測試 Azure 發音評分，可選填以下兩行：
# export AZURE_SPEECH_KEY="你的Azure金鑰"
# export AZURE_SPEECH_REGION="eastus"

bash deploy_cloudrun.sh
```

部署完成後，終端機會顯示一個免費 HTTPS 網址，例如：
`https://echorecall-xxxxxx-uw.a.run.app`

---

## 步驟 4：手機開測與白金測試開關

1. 直接用手機 **Safari (iOS)** 或 **Chrome (Android)** 開啟該 `https://...run.app` 網址。
2. **加入主畫面**：iOS Safari 點底部分享鍵 →「加入主畫面」，即可以全螢幕 App 方式鍛鍊。
3. **驗證安全阻擋項已生效**：
   - 開啟 `https://你的網址/docs` → 應回傳 **404**（Q3 通過）。
   - `👑 會員` 頁上看不到公開的「銀／金／白金」測試按鈕（B1 通過）。
4. **開啟個人白金測試**：
   - 在 `👑 會員` 卡片下方點選 **「🔑 金鑰切換方案」**，輸入您設定的 `ECHORECALL_ADMIN_KEY`，即可立即切換為白金會員測試所有功能！
