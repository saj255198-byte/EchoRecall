# QA 測試策略與可執行驗收計畫（Test Plan）— EchoRecall

| 欄位 | 內容 |
|---|---|
| **專案名稱** | **EchoRecall**（AI 語音回聲與記憶曲線英文訓練系統） |
| **文件版本** | v1.1 |
| **撰寫日期** | 2026-12-23 |
| **最近實測結果** | `.venv/bin/python -m unittest discover -s tests -v` — **16/16 通過（1.172s）** |

---

## 1. 測試金字塔與自動化測試矩陣（`tests/test_core.py`）

系統以 `unittest` + FastAPI `TestClient` 建立自動化驗證網，涵蓋資料層、ML/NLP 演算法、商業規則與資安邊界：

| 測試分組 | 對應測試案例名稱 | 驗證目標與可執行標準 | 狀態 |
|---|---|---|---|
| **身分與驗證** | `test_sanitize_user_id_no_guest_fallback` | 異常或空輸入不得回落為共用帳號 | ✅ 通過 |
| **身分與驗證** | `test_session_token_roundtrip_and_401_guard` | 無 Cookie 回 `401`；簽發 Token 經雜湊驗證後回 `200` | ✅ 通過 |
| **身分與驗證** | `test_bearer_token_auth_and_timezone_support` | 原生 App `Authorization: Bearer` 驗證與時區寫入正常 | ✅ 通過 |
| **資安隔離** | `test_production_security_guards_b1_b2_and_admin_key` | `production` 下 `/api/dev/set-tier` 與 `/docs` 回 `404`；拒絕 `legacy_user_id`；`admin_key` 錯誤回 `403`、正確回 `200` | ✅ 通過 |
| **資安防護** | `test_audio_magic_bytes_validation` | 偽造副檔名但檔頭不符（非 WAV/WEBM/OGG/MP3/MP4）必須被拒絕 | ✅ 通過 |
| **資安防護** | `test_rate_limiter_enforces_limit` | 超出視窗次數上限觸發 `HTTP 429` | ✅ 通過 |
| **資料庫** | `test_db_wal_and_indexes_created` | 確認啟用 `WAL` 模式且核心查詢索引皆存在 | ✅ 通過 |
| **健康與作答** | `test_healthz_and_review_submission` | `/healthz` 回報正常；作答寫入後更新 `word_states` | ✅ 通過 |
| **口說評分** | `test_phonetic_tolerant_grading_20_cases` | 20 組縮寫、冠詞、同音異字與字尾弱音案例全數通過寬鬆評分 | ✅ 通過 |
| **會員權益** | `test_entitlements_tier_locks_and_gold_redemption` | 銀會員無法切 20/30 字與魔鬼模式；250 點兌換金會員扣點與 30 天上限生效 | ✅ 通過 |
| **會員權益** | `test_azure_token_locked_for_silver_and_gold` | 銀、金會員呼叫 `/api/speech/azure-token` 必回 `403` | ✅ 通過 |
| **經濟防弊** | `test_server_side_xp_anti_tamper_and_idempotency` | 前端傳入高 XP 被忽略；同 `session_id` 重複結算不重複給分 | ✅ 通過 |
| **獎勵與連勝** | `test_progressive_xp_curve_and_rewards` | 升級經驗門檻與升級點數發放公式正確 | ✅ 通過 |
| **獎勵與連勝** | `test_streak_and_rest_day_pass_protection` | 連勝計算與休息券保護機制正確 | ✅ 通過 |
| **獎勵與連勝** | `test_auto_strategy_diminishing_rewards_and_weekly_echo` | 防疲勞遞減獎勵、超額提醒與週回聲獎勵領取正確 | ✅ 通過 |
| **v4 功能** | `test_v4_calendar_feedback_consent_and_platinum_certificate` | 日曆打卡、意見回饋、AI 訓練授權開關及白金專屬獎狀權限正確 | ✅ 通過 |

---

## 2. 執行自動化測試指令

```bash
# 執行完整核心與資安自動化測試（自動跳過 Whisper 模型載入以加速）
.venv/bin/python -m unittest discover -s tests -v
```

> **已知非阻擋警告**：`MLPClassifier(hidden_layer_sizes=(16, 8), activation="tanh", solver="lbfgs", max_iter=400)` 在 480 筆先驗＋少量測試樣本下訓練時，scikit-learn 可能輸出 `ConvergenceWarning (lbfgs failed to converge after 400 iterations)`，屬小樣本擬牛頓法常見現象，不影響服務推論與測試結果。

---

## 3. 行動端實機與上架前驗收檢查表（Release Gate）

於手機端（iOS Safari / Android Chrome / TWA APK）部署驗證時，需逐項通過以下驗收準則：

### 3.1 PWA 與安裝體驗
- [ ] **HTTPS 安全環境**：網址為 HTTPS，瀏覽器允許麥克風與 Service Worker 註冊。
- [ ] **加入主畫面**：iOS Safari 與 Android Chrome 皆能顯示正確 App 名稱（`EchoRecall`）與 PNG 圖示，開啟為 `standalone` 全螢幕模式。
- [ ] **離線音訊快取**：開啟已快取題目後切換飛航模式，已播放過的單字音檔仍可正常發音。

### 3.2 行動版 UI/UX 與單手操作
- [ ] **375px 直向無橫捲**：首頁、AI 診斷、詞庫搜尋、個人設定四個分頁於 `375×812` 視窗無水平溢位。
- [ ] **點擊區域**：主要互動按鈕與導覽列高度符合單手觸控標準（`>= 44px`）。
- [ ] **練習流程**：完成 1 個單元期間計時器正常運作；答對／答錯視覺回饋清楚；中途按關閉具有防誤觸確認。

### 3.3 語音、權益與雲端持久化
- [ ] **麥克風權限**：同意權限後可完成口說練習並獲得寬鬆音素評分；拒絕權限時顯示友善引導。
- [ ] **白金隔離驗證**：在 `ECHORECALL_ENV=production` 下，確認 `/docs` 回傳 `404`、`/api/dev/set-tier` 回傳 `404`；一般用戶無法取得 Azure Token。
- [ ] **Cloud Run 休眠持久化**：設定 `ECHORECALL_GCS_BUCKET` 後，完成練習並等待容器重啟／休眠，重新開啟手機 App 進度與連勝紀錄仍完整保留。
