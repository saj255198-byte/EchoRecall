#!/usr/bin/env bash
set -euo pipefail

# EchoRecall · Google Cloud Run 免費層一鍵部署腳本（個人手機測試專用）
# 使用前請先安裝 gcloud CLI 並執行：gcloud auth login

PROJECT_ID="${GCP_PROJECT_ID:-}"
REGION="${GCP_REGION:-us-west1}"        # us-west1 / us-central1 / us-east1 皆屬 GCP Always Free 區域
SERVICE_NAME="${GCP_SERVICE:-echorecall}"
GCS_BUCKET="${ECHORECALL_GCS_BUCKET:-}"  # 選填：填寫後自動把 SQLite 備份至免費 5GB GCS，容器休眠不丟紀錄
ADMIN_KEY="${ECHORECALL_ADMIN_KEY:-}"    # 選填：設定您自己的測試金鑰，可在手機上解鎖白金測試

if [ -z "$PROJECT_ID" ]; then
  PROJECT_ID="$(gcloud config get-value project 2>/dev/null || true)"
fi

if [ -z "$PROJECT_ID" ] || [ "$PROJECT_ID" = "(unset)" ]; then
  echo "❌ 尚未指定 GCP 專案 ID。請先執行："
  echo "   export GCP_PROJECT_ID=\"你的專案ID\""
  exit 1
fi

echo "🚀 準備部署 EchoRecall 至 Google Cloud Run..."
echo "   專案：${PROJECT_ID}"
echo "   區域：${REGION}（Always Free 區域）"
echo "   服務：${SERVICE_NAME}"

ENV_VARS="ECHORECALL_ENV=production,ECHORECALL_DB_PATH=/tmp/echorecall.db,LEXIPULSE_SKIP_WHISPER_WARMUP=1"
if [ -n "$GCS_BUCKET" ]; then
  ENV_VARS="${ENV_VARS},ECHORECALL_GCS_BUCKET=${GCS_BUCKET}"
  echo "   資料庫同步：gs://${GCS_BUCKET}/echorecall.db"
else
  echo "   ⚠️ 未設定 ECHORECALL_GCS_BUCKET（容器閒置休眠後紀錄將重置）"
fi
if [ -n "$ADMIN_KEY" ]; then
  ENV_VARS="${ENV_VARS},ECHORECALL_ADMIN_KEY=${ADMIN_KEY}"
  echo "   個人白金測試金鑰：已啟用"
fi
if [ -n "${AZURE_SPEECH_KEY:-}" ] && [ -n "${AZURE_SPEECH_REGION:-}" ]; then
  ENV_VARS="${ENV_VARS},AZURE_SPEECH_KEY=${AZURE_SPEECH_KEY},AZURE_SPEECH_REGION=${AZURE_SPEECH_REGION}"
  echo "   Azure 發音評分：已設定"
fi

gcloud run deploy "$SERVICE_NAME" \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --source . \
  --allow-unauthenticated \
  --memory 512Mi \
  --cpu 1 \
  --min-instances 0 \
  --max-instances 1 \
  --concurrency 20 \
  --timeout 60 \
  --set-env-vars "$ENV_VARS"

echo ""
echo "✅ 部署完成！請用手機瀏覽器開啟上方顯示的 Service URL（https://...run.app）。"
echo "📱 iOS Safari：點底部分享鍵 →「加入主畫面」即可當作 App 使用！"
