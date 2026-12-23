# EchoRecall 工程文件中心（Documentation Hub）

| 項目 | 內容 |
|---|---|
| **專案名稱** | **EchoRecall**（AI 語音回聲與記憶曲線英文訓練系統） |
| **文件基準日** | 2026-12-23 |
| **系統版本** | v3.2.0（Mobile-First PWA + FastAPI + ML/NLP + Cloud Run） |
| **Live Demo** | `https://echorecall-657004203399.us-west1.run.app` |

---

## 文件導覽

本目錄收錄由現行系統反向梳理並強化的工程規格文件，涵蓋產品需求、技術設計、系統架構、QA 驗收標準與維運部署手冊：

| 編號 | 文件 | 對象 | 核心內容 |
|---|---|---|---|
| 01 | [產品需求規格書 (PRD)](./01_PRD_需求規格書.md) | 產品經理、主管、工程師 | 產品定位、會員分級權限矩陣、功能需求（FR-01～FR-08）、**Given-When-Then 可執行驗收標準 (AC)**、NFR 與防弊規則 |
| 02 | [技術規格書 (Technical Spec)](./02_TECH_SPEC_技術規格書.md) | 後端／ML／資安工程師 | 雙模式依賴架構、SQLite WAL 與 6 版 Schema 遷移、8 維 ML 記憶預測與 TF-IDF NLP 引擎、API 契約與資安防護 |
| 03 | [系統架構與資料流圖 (Architecture)](./03_ARCHITECTURE_系統架構圖.md) | 架構師、技術主管 | 分層雲端部署拓撲圖、口說評分雙路徑分流圖、模組分層依賴圖、關鍵業務序列圖與完整 11 表 ER 圖 |
| 04 | [QA 測試與驗收計畫 (Test Plan)](./04_TEST_PLAN_QA測試與驗收計畫.md) | QA、全端工程師 | 16 項自動化單元／整合測試矩陣、資安邊界測試用例、手機實機與 PWA 上架驗收檢查表 |
| 05 | [部署與維運手冊 (Runbook)](./05_OPERATIONS_部署與維運手冊.md) | DevOps、維運工程師 | 本機啟動、Docker 容器化、Google Cloud Run Always-Free 部署、環境變數、GCS 災難復原與 PostgreSQL 擴展路徑 |

---

## 工程成熟度摘要（截至 2026-12-23）

- **去識別化與零個資（Zero-PII）**：以伺服器簽發的高熵匿名 Token（SHA-256 雜湊儲存）進行多用戶資料隔離。
- **伺服端權威結算**：所有會員權益（銀／金／白金）、每日 XP 上限（600）、防疲勞遞減與點數兌換均由伺服端驗證計算，杜絕前端竄改。
- **自動化測試驗證**：`tests/test_core.py` 共 **16 項** 核心功能與資安防護測試，執行結果 **16/16 通過（OK）**。
- **雲端無伺服器化就緒**：區分完整本機版（含 Whisper ASR）與雲端輕量版（`requirements-cloud.txt`，無 PyTorch 依賴），支援 `SQLite WAL + GCS Online Backup` 低成本持久化。
