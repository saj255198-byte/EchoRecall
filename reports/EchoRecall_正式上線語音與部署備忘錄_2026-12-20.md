# EchoRecall 正式上線語音演進與部署備忘錄

| 項目 | 內容 |
|---|---|
| 專案名稱 | **EchoRecall** |
| 建立日期 | 2026-12-20 |
| 用途 | 未來正式公開上線／上架前必看的技術決策與確認清單 |

---

## 1. 口說辨識（STT）純 \$0 長期演進路線

### 目前階段（MVP 測試期 — 已實作）
- **免費使用者**：瀏覽器原生 `Web Speech Recognition` ＋ 自研容錯比對（`static/js/speech.js`：縮寫還原、同音詞映射、音素比對、相鄰 2～3 拆字合併如 `stream line` → `streamline`）。
- **白金會員**：透過後端 `/api/speech/azure-token` 換取短效權杖，呼叫 **Azure Speech Pronunciation Assessment** 取得準確度／流暢度／完整度評分。

### 正式上線升級路線：瀏覽器端 WebGPU / WASM 輕量 Whisper（純 \$0）
當未來正式公開上線，若希望**免付伺服器算力費、免第三方 API 費，又解決部分手機瀏覽器不支援或辨識不準的問題**，請評估導入：
- **技術方案**：`Transformers.js`（WebGPU 優先、自動降級 WASM）載入輕量模型（如 `whisper-tiny.en` 量化版）。
- **運作方式**：錄音後直接在**使用者手機本地瀏覽器**完成推論與評分，不上傳伺服器、不消耗 Cloud Run CPU/RAM。

#### 上線前導入時必須確認的 4 個檢查點：
1. **模型下載體積與體驗（約 40–75 MB）**
   - 不可在開啟首頁時強制阻塞下載；應提供「語音引擎預載進度條」，且預設僅在 **Wi-Fi 環境或使用者主動點擊啟用** 時下載。
2. **永久本地快取**
   - 確認模型權重存入瀏覽器 `Cache API` / `IndexedDB`，確保僅首次載入需下載，之後離線與重開皆秒開。
3. **手機相容性與自動降級**
   - iOS Safari / 中階 Android 若 WebGPU 支援度不足或推論超過 5 秒，需自動平滑降級回「方案 1（Web Speech ＋ 音素容錯）」。
4. **CSP 與跨來源隔離標頭檢查**
   - 若啟用多執行緒 WASM（`SharedArrayBuffer`），需設定 `COOP / COEP` 標頭，屆時務必測試是否影響 Google Fonts、Azure Speech SDK 或 Tailwind 資源載入。

---

## 2. 正式上線前其他必查確認項目

- [ ] **環境安全隔離**：確認 Cloud Run / 正式主機已設 `ECHORECALL_ENV=production`（`/api/dev/set-tier` 與 `/docs` 必須回傳 `404`）。
- [ ] **個人測試金鑰管理**：公開展示或正式營運前，評估是否移除 `ECHORECALL_ADMIN_KEY` 或換成高強度隨機金鑰。
- [ ] **前端靜態化（QA 報告 Q4）**：將 HTML 內的 Tailwind CDN 改為建置後的靜態 CSS 檔，並收緊 CSP 移除 `'unsafe-inline'`。
- [ ] **Google OAuth 2.0 跨裝置同步**：正式網域就緒後，串接 Google Cloud Console Client ID，將目前 `👑 會員` 頁預留的 Google 登入按鈕與 `consent_ai_training` 授權欄位正式打通。
- [ ] **Android TWA 去網址列**：若正式打包上架 Google Play（`.aab`），將 PWABuilder 產出的 `assetlinks.json` 放上 `/.well-known/assetlinks.json`。
- [ ] **資料庫與備份**：使用者規模若超過 200 人同時活躍，依 [EchoRecall_QA與部署規劃報告_2026-12-20.md](./EchoRecall_QA與部署規劃報告_2026-12-20.md) 第 4.4 節由 SQLite + GCS 遷移至 PostgreSQL。
