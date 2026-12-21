# EchoRecall · AI 記憶曲線單字鍛鍊

> 結合 **多模型遺忘曲線預測（SGD / Random Forest / Deep MLP）**、**NLP 語意／字形干擾選項生成** 與 **7 天聲波路徑** 的行動優先（Mobile-First PWA）智慧英文詞彙訓練系統。

🌐 **Live Demo**: https://echorecall-657004203399.us-west1.run.app

![EchoRecall 一頁專題簡報](./reports/EchoRecall_一頁專題簡報_2026-12-20.png)

---

## 核心特色

1. **多模型機器學習與深度學習記憶預測引擎（`ml/retention_model.py`）**
   - 擷取 8 維認知記憶特徵（間隔天數、記憶穩定度、衰減比、歷史正確率、連對數、反應時間、字長、題型難度），結合艾賓浩斯先驗與真實學習數據（4 倍權重）同時訓練 **Online SGD Logistic**、**Random Forest (60 Trees)** 與 **Deep MLP**，自動依驗證集 ROC-AUC 挑選最佳模型估算保留率。
2. **NLP 智慧干擾項生成（`ml/nlp_distractor.py`）**
   - 以 Word TF-IDF + Char 2–4 gram TF-IDF 混合餘弦相似度矩陣，依單字記憶穩定度動態挑選近義與形似誘答選項。
3. **7 天聲波鍛鍊路徑與多模態練習**
   - 涵蓋雙軌詞庫（台灣公職國考 100 字 ＋ TOEIC 多益 40 字）、30 組雙人多國口音聽力對話、語境填空、隨機單字母拼寫提示、無提示盲測，以及音素／同音詞／拆字合併容錯的口說評分（`ml/phonetic_grader.py`）。
4. **防疲勞獎勵與雲端持久化**
   - 第 2～3 單元給予加碼、逾 3 單元獎勵遞減並提醒休息；依前次練習時間自動提前 3 小時提醒；點數設 60 天效期並以週為單位兌換金會員。
   - 採用 **Google Cloud Run + SQLite WAL + GCS Online Backup（`ml/gcs_sync.py`）**，所有使用者採去識別化隔離儲存（Zero-PII）。

---

## 本機開發啟動

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn server:app --host 127.0.0.1 --port 8088
```

執行單元測試：
```bash
.venv/bin/python -m unittest discover -s tests -v
```

## 雲端部署（Google Cloud Run）

請參閱 [DEPLOY_GOOGLE_CLOUD_RUN.md](./DEPLOY_GOOGLE_CLOUD_RUN.md)（所有金鑰皆透過環境變數注入，程式碼內無任何硬編碼密鑰）。
