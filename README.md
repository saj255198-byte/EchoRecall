# EchoRecall · AI 記憶曲線單字鍛鍊

> 結合 **多模型遺忘曲線預測（SGD / Random Forest / Deep MLP）**、**NLP 語意／字形干擾選項生成** 與 **7 天聲波路徑** 的行動優先（Mobile-First PWA）智慧英文詞彙訓練系統。

🌐 **Live Demo**: https://echorecall-657004203399.us-west1.run.app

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

本專案支援以容器部署至 Google Cloud Run（所有金鑰皆透過環境變數注入，程式碼內無任何硬編碼密鑰）。

---

## 工程與技術文件（Documentation）

完整規格、架構圖與驗收測試文件請見 [文件中心（docs/README.md）](./docs/README.md)：

| 文件 | 說明 |
|---|---|
| [01. 產品需求規格書 (PRD)](./docs/01_PRD_需求規格書.md) | 銀／金／白金權限矩陣、功能需求與 Given-When-Then 可執行驗收標準 |
| [02. 技術規格書 (Technical Spec)](./docs/02_TECH_SPEC_技術規格書.md) | 雙模式依賴、SQLite WAL / Schema v6、8 維 ML 預測與 TF-IDF NLP 引擎、API 契約與資安設計 |
| [03. 系統架構與資料流圖 (Architecture)](./docs/03_ARCHITECTURE_系統架構圖.md) | Cloud Run 拓撲圖、口說雙路徑分流圖、模組依賴圖、序列圖與完整 ER 圖（Mermaid） |
| [04. QA 測試與驗收計畫 (Test Plan)](./docs/04_TEST_PLAN_QA測試與驗收計畫.md) | 16 項核心自動化測試矩陣、資安邊界測試與行動端／PWA 實機驗收檢查表 |
| [05. 部署與維運手冊 (Runbook)](./docs/05_OPERATIONS_部署與維運手冊.md) | 環境變數、Docker / Cloud Run 部署步驟、GCS 快照災難復原與 PostgreSQL 擴展路徑 |
