"""
EchoRecall · AI 記憶曲線單字鍛鍊（專題公開展示版）
-------------------------------------------------------------------------
技術亮點：
  1. FastAPI + SQLite 去識別化多用戶隔離架構（Zero PII，以匿名 X-User-ID 隔離）
  2. 多模型 ML/DL 記憶保留率預測對決：
     - Logistic Regression (Online SGD)
     - Random Forest Classifier (60 Trees)
     - Deep Neural Network (MLPClassifier: 8 -> 32 -> 16 -> 1, ReLU + Adam)
  3. NLP 智慧干擾項引擎：TF-IDF (Word + Char n-gram) + Cosine Similarity 動態調整選項難度
  4. 真實考題資料集：111–114 高考三級歷屆真題 60 字 (5 週) + TOEIC 多益 24 字 (2 週)
"""
from collections import OrderedDict, deque
from contextlib import asynccontextmanager
import csv
import hmac
import io
import json
import logging
import os
import random
import re
import secrets
import threading
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Deque, Dict, List, Literal, Optional

import numpy as np
from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, Response, UploadFile
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from ml import gcs_sync
from ml.database import (
    DB_PATH,
    claim_weekly_echo_reward,
    create_session_token,
    ensure_user_seeded,
    get_all_review_logs,
    get_all_word_states,
    get_conn,
    get_or_create_profile,
    get_points_balance,
    get_points_history,
    get_progress_summary,
    get_user_strategy_id,
    get_word_state,
    init_db,
    insert_review_log,
    load_vocab_datasets,
    maybe_promote_pending_pace,
    record_unit_completion,
    redeem_gold_week,
    reset_user_data,
    resolve_session_token,
    save_user_feedback,
    set_user_consent,
    set_user_pace,
    set_user_strategy_id,
    set_user_timezone,
    settle_practice_session,
    toggle_word_weak,
    update_word_state,
    use_rest_day_pass,
    user_has_existing_data,
    utc_now_iso,
)
from ml.entitlements import (
    ECON_CONFIG,
    allowed_paces,
    allowed_strategies,
    build_entitlements_view,
    can_download_certificate,
    can_use_azure,
    effective_strategy,
    resolve_tier,
)
from ml.nlp_distractor import NLPDistractorEngine
from ml.retention_model import (
    MODE_DIFFICULTY,
    MultiModelRetentionEngine,
    build_feature_vector,
    compute_days_since,
)
from ml.whisper_asr import transcribe_and_score, transcribe_freeform, validate_audio_magic, warmup_model_async

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger("lexipulse.server")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DIALOGUES_PATH = BASE_DIR / "data" / "dialogues.json"
SESSION_COOKIE_NAME = "lexipulse_session"
MAX_AUDIO_BYTES = 5 * 1024 * 1024


def is_dev_env() -> bool:
    """預設本機為 dev；部署環境設定 ECHORECALL_ENV=production 即自動鎖閉 dev 端點與 /docs。"""
    return (os.environ.get("ECHORECALL_ENV", "dev") or "dev").strip().lower() == "dev"


def get_client_ip(request: Request) -> str:
    """取得客戶端真實 IP（支援反向代理／Cloud Run 的 X-Forwarded-For）。"""
    xff = (request.headers.get("x-forwarded-for") or "").strip()
    if xff:
        return xff.split(",")[0].strip() or "proxy"
    return request.client.host if request.client else "local"

DATASETS: Dict[str, List[Dict[str, Any]]] = {}
ALL_WORDS: List[Dict[str, Any]] = []
WORD_BY_ID: Dict[str, Dict[str, Any]] = {}
NLP_ENGINE: Optional[NLPDistractorEngine] = None
DIALOGUES: List[Dict[str, Any]] = []
_INITIALIZED = False

# 每位匿名訪客擁有獨立的 ML/DL 引擎實例（LRU 上限 200 人，防止記憶體無限制成長）
MAX_CACHED_USERS = 200
USER_ENGINES: "OrderedDict[str, MultiModelRetentionEngine]" = OrderedDict()

# 輕量級滑動視窗速率限制器（無須外部 Redis 即可防護單機 DoS）
_RATE_LOCK = threading.Lock()
_RATE_BUCKETS: Dict[str, Deque[float]] = {}


def check_rate_limit(bucket_key: str, max_calls: int, window_sec: float) -> None:
    now = time.monotonic()
    with _RATE_LOCK:
        dq = _RATE_BUCKETS.setdefault(bucket_key, deque())
        cutoff = now - window_sec
        while dq and dq[0] < cutoff:
            dq.popleft()
        if len(dq) >= max_calls:
            raise HTTPException(status_code=429, detail="請求過於頻繁，請稍候再試。")
        dq.append(now)


def bootstrap_resources(warmup_whisper: bool = True) -> None:
    """集中初始化資料庫、題庫、NLP 引擎與 Whisper 背景預載（供 lifespan 與測試呼叫）。"""
    global DATASETS, ALL_WORDS, WORD_BY_ID, NLP_ENGINE, DIALOGUES, _INITIALIZED
    init_db()
    DATASETS = load_vocab_datasets()
    ALL_WORDS = []
    WORD_BY_ID = {}
    for track_words in DATASETS.values():
        for w in track_words:
            ALL_WORDS.append(w)
            WORD_BY_ID[w["id"]] = w

    NLP_ENGINE = NLPDistractorEngine(ALL_WORDS)

    if DIALOGUES_PATH.exists():
        with open(DIALOGUES_PATH, "r", encoding="utf-8") as f:
            DIALOGUES = json.load(f)
    else:
        DIALOGUES = []

    if warmup_whisper and not os.getenv("LEXIPULSE_SKIP_WHISPER_WARMUP"):
        warmup_model_async()

    _INITIALIZED = True
    logger.info("EchoRecall resources ready: words=%d dialogues=%d", len(ALL_WORDS), len(DIALOGUES))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    gcs_sync.restore_from_gcs(DB_PATH)
    bootstrap_resources(warmup_whisper=True)
    gcs_sync.start_background_sync(DB_PATH, interval_sec=45)
    try:
        yield
    finally:
        gcs_sync.stop_and_flush(DB_PATH)

STUDY_STRATEGIES = {
    "conservative": {
        "id": "conservative",
        "title": "穩健基礎模式（高命中＋輔助提示）",
        "badge": "保留目標 90% · 基礎干擾項",
        "target_retention": 0.90,
        "desc": "記憶保留率一低於 90% 就提前複習；干擾選項避開易混淆字，並保留完整中文與拼字首尾提示，適合建立信心。",
    },
    "balanced": {
        "id": "balanced",
        "title": "均衡實戰模式（每日 15 分鐘推薦）",
        "badge": "保留目標 80% · 漸進難度",
        "target_retention": 0.80,
        "desc": "在複習量與記憶效率間取得黃金平衡；初學給予適中選項，待單字穩定度提升後自動切換為近義與拼字相似的干擾選項。",
    },
    "intensive": {
        "id": "intensive",
        "title": "魔鬼考場模式（極限間隔＋零提示陷阱）",
        "badge": "保留目標 68% · 零提示＋高混淆陷阱",
        "target_retention": 0.68,
        "desc": "大幅拉長複習間隔逼大腦深層提取；全數啟用最容易混淆的近義與拼字陷阱選項，並關閉中文翻譯、字母提示與英英線索！",
    },
}


def compute_auto_strategy(user_id: str) -> Dict[str, Any]:
    """依使用者近一週實際練習表現自動判定最佳訓練強度（不需手動切換）。
    - 初始／未滿 7 個活躍日：維持均衡實戰
    - 滿 7 天且累積 >= 20 題：
        - 近 40 題正確率 < 68%  -> 穩健紮根（conservative）
        - 近 40 題正確率 >= 85% -> 高難度挑戰（intensive）
        - 其餘區間              -> 均衡實戰（balanced）
    """
    conn = get_conn()
    active_row = conn.execute(
        "SELECT COUNT(DISTINCT date_str) AS cnt, MAX(date_str) AS last_date FROM daily_checkins WHERE user_id = ? AND units_completed > 0",
        (user_id,),
    ).fetchone()
    active_days = int(active_row["cnt"]) if active_row else 0
    last_date_str = active_row["last_date"] if active_row else None
    recent_rows = conn.execute(
        "SELECT is_correct FROM review_logs WHERE user_id = ? ORDER BY id DESC LIMIT 40",
        (user_id,),
    ).fetchall()
    conn.close()

    gap_days = 0
    if last_date_str:
        try:
            today_d = datetime.now(timezone.utc).date()
            last_d = datetime.strptime(last_date_str, "%Y-%m-%d").date()
            gap_days = max(0, (today_d - last_d).days)
        except ValueError:
            gap_days = 0

    total_recent = len(recent_rows)
    if active_days < 7 or total_recent < 20:
        base = dict(STUDY_STRATEGIES["balanced"])
        base["auto_mode"] = True
        base["auto_ready"] = False
        base["active_days"] = active_days
        base["recent_accuracy"] = round(sum(int(r["is_correct"]) for r in recent_rows) / total_recent * 100, 1) if total_recent else None
        base["auto_reason"] = f"目前為第一週暖身觀察期（已鍛鍊 {active_days} / 7 天），系統先以「均衡實戰」陪你上手，滿一週後將依你的答題表現自動調整難度。"
        return base

    acc = sum(int(r["is_correct"]) for r in recent_rows) / total_recent * 100.0
    if gap_days >= 14:
        chosen = "balanced" if acc >= 68.0 else "conservative"
        reason = f"距離上次鍛鍊已隔 {gap_days} 天，系統貼心先將難度放緩為「{STUDY_STRATEGIES[chosen]['title'].split('（')[0]}」，讓您輕鬆暖身找回記憶！"
    elif acc < 68.0:
        chosen = "conservative"
        reason = f"近期表現正確率約 {acc:.0f}%，系統已自動調降為「穩健紮根」，放慢複習步調並給予更清楚的輔助，先把基礎打穩！"
    elif acc >= 85.0:
        chosen = "intensive"
        reason = f"近期正確率高達 {acc:.0f}%！系統偵測到你已游刃有餘，已自動升級為「高難度挑戰」，提高混淆字強度來激發潛力！"
    else:
        chosen = "balanced"
        reason = f"近期正確率穩定在 {acc:.0f}%，處於最理想的記憶成長區間，系統持續為你維持「均衡實戰」步調！"

    base = dict(STUDY_STRATEGIES[chosen])
    base["auto_mode"] = True
    base["auto_ready"] = True
    base["active_days"] = active_days
    base["recent_accuracy"] = round(acc, 1)
    base["auto_reason"] = reason
    return base


def get_user_strategy(user_id: str) -> Dict[str, Any]:
    ensure_user_seeded(user_id, DATASETS)
    return compute_auto_strategy(user_id)


def sanitize_user_id(raw_id: Optional[str]) -> Optional[str]:
    """清理並驗證使用者代碼；無效或空值回傳 None（不再退回共用帳號 guest_default）。"""
    if not raw_id:
        return None
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "", raw_id)[:40]
    if len(cleaned) < 6:
        return None
    return cleaned


def require_user_id(request: Request) -> str:
    """從 HttpOnly Cookie 或原生 App 的 Authorization: Bearer <token> 解析已驗證工作階段，無效回傳 401。"""
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if not token:
        auth_hdr = (request.headers.get("authorization") or "").strip()
        if auth_hdr.lower().startswith("bearer "):
            token = auth_hdr[7:].strip()
    if not token:
        raise HTTPException(status_code=401, detail="尚未建立有效工作階段，請重新整理頁面。")
    uid = resolve_session_token(token)
    if not uid:
        raise HTTPException(status_code=401, detail="工作階段已失效，請重新整理頁面。")
    return uid


def read_upload_limited(upload: UploadFile, max_bytes: int = MAX_AUDIO_BYTES) -> bytes:
    """分塊串流讀取上傳檔，超過上限立即中止，並檢查音訊 Magic Bytes。"""
    chunks: List[bytes] = []
    total = 0
    while True:
        chunk = upload.file.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(status_code=413, detail="音訊檔案過大（上限 5MB）。")
        chunks.append(chunk)
    data = b"".join(chunks)
    if not data:
        raise HTTPException(status_code=400, detail="音訊檔案為空，請重新錄音。")
    if not validate_audio_magic(data):
        raise HTTPException(status_code=400, detail="音訊格式無效，請重新錄音。")
    return data


def get_user_engine(user_id: str) -> MultiModelRetentionEngine:
    ensure_user_seeded(user_id, DATASETS)
    if user_id in USER_ENGINES:
        USER_ENGINES.move_to_end(user_id)
        return USER_ENGINES[user_id]
    logs = get_all_review_logs(user_id)
    eng = MultiModelRetentionEngine(logs)
    # 自動挑選驗證集 ROC-AUC 最高的模型作為主力
    if eng.benchmark:
        eng.set_active_model(eng.benchmark[0]["id"])
    USER_ENGINES[user_id] = eng
    if len(USER_ENGINES) > MAX_CACHED_USERS:
        USER_ENGINES.popitem(last=False)
    return eng


_IS_DEV_BOOT = is_dev_env()
app = FastAPI(
    title="EchoRecall · AI 記憶曲線單字鍛鍊",
    description="去識別化多用戶 FastAPI + scikit-learn (SGD/RF/Deep MLP) + NLP TF-IDF",
    version="3.3.0",
    lifespan=lifespan,
    docs_url="/docs" if _IS_DEV_BOOT else None,
    redoc_url="/redoc" if _IS_DEV_BOOT else None,
    openapi_url="/openapi.json" if _IS_DEV_BOOT else None,
)

app.add_middleware(GZipMiddleware, minimum_size=1000)


@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Permissions-Policy"] = "microphone=(self), camera=(), geolocation=()"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; "
        "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://aka.ms; "
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
        "font-src 'self' https://fonts.gstatic.com data:; "
        "img-src 'self' data: blob:; "
        "media-src 'self' blob: data:; "
        "connect-src 'self' https://*.speech.microsoft.com wss://*.speech.microsoft.com; "
        "frame-ancestors 'none'"
    )
    if request.method in ("POST", "PUT", "PATCH", "DELETE") and response.status_code < 400:
        gcs_sync.mark_dirty()
    if request.url.scheme == "https" or (request.headers.get("x-forwarded-proto") or "").lower() == "https":
        response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    return response


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


# -------------------- Request Models --------------------
class SessionInitPayload(BaseModel):
    legacy_user_id: Optional[str] = Field(default=None, max_length=40)
    timezone: Optional[str] = Field(default=None, max_length=60)
class ReviewSubmission(BaseModel):
    word_id: str = Field(..., min_length=1, max_length=40)
    skill: Literal["聽", "說", "讀", "寫"] = "讀"
    mode: str = Field(default="sentence_cloze", min_length=1, max_length=40)
    is_correct: bool
    response_ms: int = Field(default=3000, ge=0, le=600000)
    speech_confidence: Optional[float] = Field(default=None, ge=0.0, le=100.0)
    session_id: Optional[str] = Field(default=None, max_length=80)


class UnitCompletionPayload(BaseModel):
    session_id: Optional[str] = Field(default=None, max_length=80)
    day_key: Optional[str] = Field(default=None, max_length=60)
    track: str = Field(default="gov_real", max_length=30)
    week: int = Field(default=1, ge=0, le=52)
    day: int = Field(default=1, ge=0, le=7)
    pace: Optional[int] = Field(default=None, ge=10, le=30)
    part_no: int = Field(default=1, ge=1, le=5)
    total_parts: int = Field(default=1, ge=1, le=5)
    accuracy: int = Field(default=100, ge=0, le=100)
    xp: int = Field(default=0, ge=0, le=5000)  # 保留欄位向後相容，但伺服端一律忽略此值
    duration_sec: int = Field(default=0, ge=0, le=86400)


class SetPacePayload(BaseModel):
    pace: Literal[10, 20, 30]


class RedeemGoldPayload(BaseModel):
    weeks: int = Field(default=1, ge=1, le=1)


class DevSetTierPayload(BaseModel):
    tier: Literal["silver", "gold", "platinum"]


class FeedbackPayload(BaseModel):
    category: Literal["功能建議", "問題回報", "題庫勘誤", "其他"] = "功能建議"
    message: str = Field(..., min_length=3, max_length=1000)


class ConsentPayload(BaseModel):
    consent_ai_training: bool


class ToggleWeakPayload(BaseModel):
    word_id: str = Field(..., min_length=1, max_length=40)


class SelectModelPayload(BaseModel):
    model_id: Literal["sgd_logistic", "random_forest", "deep_mlp"]


class SelectStrategyPayload(BaseModel):
    strategy_id: Literal["conservative", "balanced", "intensive"]


# -------------------- Helpers --------------------
def enrich_word(
    w: Dict[str, Any],
    state: Optional[Dict[str, Any]],
    engine: MultiModelRetentionEngine,
    mode: str = "sentence_cloze",
    target_retention: float = 0.80,
) -> Dict[str, Any]:
    if not state:
        return {
            **w,
            "stability_days": 1.0,
            "total_reviews": 0,
            "correct_reviews": 0,
            "streak_correct": 0,
            "is_weak": False,
            "days_since_last": 0.0,
            "predicted_recall": 0.50,
            "predicted_recall_pct": 50.0,
            "needs_review": False,
        }

    days_since = compute_days_since(state["last_reviewed_at"])
    past_acc = (state["correct_reviews"] / state["total_reviews"]) if state["total_reviews"] > 0 else 0.70
    features = build_feature_vector(
        days_since_last=days_since,
        stability_days=state["stability_days"],
        past_accuracy=past_acc,
        streak_correct=state["streak_correct"],
        avg_response_ms=state["avg_response_ms"],
        word_len=len(w["word"]),
        mode=mode,
    )
    prob = engine.predict_recall_prob(features)
    return {
        **w,
        "stability_days": round(state["stability_days"], 1),
        "total_reviews": state["total_reviews"],
        "correct_reviews": state["correct_reviews"],
        "streak_correct": state["streak_correct"],
        "is_weak": bool(state["is_weak"]),
        "days_since_last": round(days_since, 1),
        "predicted_recall": round(prob, 4),
        "predicted_recall_pct": round(prob * 100, 1),
        "needs_review": bool((state["total_reviews"] > 0 and prob < target_retention) or state["is_weak"] == 1),
    }


# -------------------- Routes --------------------
@app.get("/healthz")
def health_check():
    """健康檢查與資料庫連線探測端點。"""
    try:
        conn = get_conn()
        conn.execute("SELECT 1").fetchone()
        conn.close()
        db_status = "ok"
    except Exception:
        logger.exception("Health check DB error")
        raise HTTPException(status_code=503, detail="Database unavailable")
    return {
        "status": "ok",
        "db": db_status,
        "words": len(ALL_WORDS),
        "dialogues": len(DIALOGUES),
    }


@app.post("/api/session/init")
def init_session(
    request: Request,
    response: Response,
    payload: Optional[SessionInitPayload] = None,
):
    """由伺服器簽發高熵值 HttpOnly Cookie；僅本機 dev 環境允許繼承舊版 ID，正式環境一律簽發新身分。"""
    client_ip = get_client_ip(request)
    check_rate_limit(f"session_init:{client_ip}", max_calls=30, window_sec=60.0)

    existing_token = request.cookies.get(SESSION_COOKIE_NAME)
    if existing_token:
        existing_uid = resolve_session_token(existing_token)
        if existing_uid:
            ensure_user_seeded(existing_uid, DATASETS)
            if payload and payload.timezone:
                set_user_timezone(existing_uid, payload.timezone)
            return {"user_id": existing_uid, "migrated": False}

    migrated = False
    uid: Optional[str] = None
    if is_dev_env() and payload and payload.legacy_user_id:
        candidate = sanitize_user_id(payload.legacy_user_id)
        if candidate and candidate.startswith("usr_") and user_has_existing_data(candidate):
            uid = candidate
            migrated = True

    if not uid:
        uid = f"usr_{secrets.token_urlsafe(12)}"

    token = create_session_token(uid)
    ensure_user_seeded(uid, DATASETS)
    if payload and payload.timezone:
        set_user_timezone(uid, payload.timezone)
    is_https = (request.url.scheme == "https") or ((request.headers.get("x-forwarded-proto") or "").lower() == "https")
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        samesite="lax",
        secure=is_https,
        max_age=365 * 24 * 3600,
        path="/",
    )
    return {"user_id": uid, "migrated": migrated}


@app.get("/")
def serve_home():
    return FileResponse(str(STATIC_DIR / "index.html"))


@app.get("/sw.js")
def serve_service_worker():
    return FileResponse(
        str(STATIC_DIR / "sw.js"),
        media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/"},
    )


@app.get("/api/me")
def get_me(uid: str = Depends(require_user_id)):
    """回傳目前使用者的會員等級、權益、每週單字量與點數餘額。"""
    profile = get_or_create_profile(uid)
    ent = build_entitlements_view(profile)
    ent["user_id"] = uid
    ent["points_balance"] = get_points_balance(uid)
    return ent


@app.post("/api/me/pace")
def api_set_pace(
    payload: SetPacePayload,
    uid: str = Depends(require_user_id),
):
    profile = get_or_create_profile(uid)
    tier = resolve_tier(profile)
    gold_left = int(profile.get("gold_accelerated_weeks_left") or 0) if tier == "gold" else None
    avail = allowed_paces(tier, gold_left)
    if payload.pace not in avail:
        msg = (
            "本次點數兌換的金會員 1 週加速體驗已完成，升級白金會員即可每週不限週次使用 20／30 字！"
            if tier == "gold"
            else f"每週 {payload.pace} 字需金會員或白金會員才可啟用，目前銀會員預設每週 10 字。"
        )
        raise HTTPException(
            status_code=403,
            detail={
                "code": "PACE_LOCKED",
                "message": msg,
                "allowed_paces": avail,
            },
        )
    updated = set_user_pace(uid, payload.pace)
    promoted = maybe_promote_pending_pace(uid)
    if promoted:
        updated = get_or_create_profile(uid)
    ent = build_entitlements_view(updated)
    ent["points_balance"] = get_points_balance(uid)
    if promoted:
        msg = f"偵測到您已完成上個週期，已立即為您切換為每週期 {promoted} 字！"
    elif ent.get("pending_weekly_pace"):
        msg = f"已預約下個週期改為 {payload.pace} 字（本週期維持 {ent['weekly_pace']} 字不歸零，練完本週期 7 關即自動切換）"
    else:
        msg = f"下個週期將維持每週期 {ent['weekly_pace']} 字"
    return {"status": "ok", "message": msg, "me": ent}


@app.post("/api/feedback")
def api_submit_feedback(
    payload: FeedbackPayload,
    uid: str = Depends(require_user_id),
):
    check_rate_limit(f"feedback:{uid}", max_calls=10, window_sec=300.0)
    fid = save_user_feedback(uid, payload.category, payload.message.strip())
    return {"status": "ok", "id": fid, "message": "感謝您的寶貴回饋，我們會持續優化 EchoRecall！"}


@app.post("/api/me/consent")
def api_set_consent(
    payload: ConsentPayload,
    uid: str = Depends(require_user_id),
):
    updated = set_user_consent(uid, payload.consent_ai_training)
    ent = build_entitlements_view(updated)
    ent["points_balance"] = get_points_balance(uid)
    return {"status": "ok", "me": ent}


@app.get("/api/rewards/certificate")
def api_get_certificate(uid: str = Depends(require_user_id)):
    """付費白金會員專屬：產生表揚學習成果與四科強項的個人化成就獎狀與診斷報表。"""
    profile = get_or_create_profile(uid)
    tier = resolve_tier(profile)
    if not can_download_certificate(tier):
        raise HTTPException(
            status_code=403,
            detail={
                "code": "CERT_LOCKED",
                "message": "學習成就獎狀與個人診斷報表為白金會員專屬功能。",
            },
        )
    progress = get_progress_summary(uid)
    states = get_all_word_states(uid)
    logs = get_all_review_logs(uid)
    learned_words = sum(1 for st in states.values() if st["total_reviews"] > 0)
    mastered_words = sum(1 for st in states.values() if st["total_reviews"] > 0 and st["stability_days"] >= 5.0)
    total_correct = sum(int(r["is_correct"]) for r in logs)
    overall_acc = round((total_correct / max(1, len(logs))) * 100, 1) if logs else 0.0

    skill_stats: Dict[str, Dict[str, Any]] = {
        s: {"total": 0, "correct": 0, "accuracy": None} for s in ("聽", "說", "讀", "寫")
    }
    for r in logs:
        sk = r["skill"]
        if sk in skill_stats:
            skill_stats[sk]["total"] += 1
            skill_stats[sk]["correct"] += int(r["is_correct"])
    for sk, st in skill_stats.items():
        if st["total"] > 0:
            st["accuracy"] = round(st["correct"] / st["total"] * 100, 1)

    practiced_skills = [(k, v["accuracy"]) for k, v in skill_stats.items() if v["accuracy"] is not None]
    strongest = max(practiced_skills, key=lambda x: x[1])[0] if practiced_skills else "讀"
    streak = progress["streak"]
    if streak >= 7:
        praise = f"你已連續堅持學習 {streak} 天，累積掌握 {learned_words} 個核心單字，這份穩定投入正是考場勝出的關鍵！"
    elif learned_words >= 10:
        praise = f"你已完成 {len(logs)} 次紮實練習並累積 {learned_words} 個核心單字，記憶穩定度正在穩步提升中，繼續保持！"
    else:
        praise = "每一個單字都是向目標邁進的一步！你已經踏出最棒的起點，繼續保持每日節奏！"

    return {
        "issued_date": progress.get("today_date"),
        "user_id": uid,
        "level": progress["rewards"]["level"],
        "total_xp": progress["total_xp"],
        "streak": streak,
        "weekly_words_practiced": progress.get("weekly_words_practiced", 0),
        "learned_words": learned_words,
        "mastered_words": mastered_words,
        "total_reviews": len(logs),
        "overall_accuracy": overall_acc,
        "strongest_skill": strongest,
        "skill_stats": skill_stats,
        "praise": praise,
    }


@app.get("/api/rewards/summary")
def api_rewards_summary(uid: str = Depends(require_user_id)):
    profile = get_or_create_profile(uid)
    progress = get_progress_summary(uid)
    ent = build_entitlements_view(profile)
    return {
        "me": ent,
        "rewards": progress["rewards"],
        "total_xp": progress["total_xp"],
        "streak": progress["streak"],
        "ledger": get_points_history(uid, limit=10),
        "econ_config": {
            "points_per_gold_week": ECON_CONFIG["points_per_gold_week"],
            "gold_week_days": ECON_CONFIG["gold_week_days"],
            "max_redeem_weeks_30d": ECON_CONFIG["max_redeem_weeks_30d"],
            "max_gold_bank_days": ECON_CONFIG["max_gold_bank_days"],
        },
    }


@app.post("/api/rewards/redeem")
def api_redeem_gold(
    payload: RedeemGoldPayload,
    uid: str = Depends(require_user_id),
):
    try:
        result = redeem_gold_week(uid, weeks=payload.weeks)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    profile = get_or_create_profile(uid)
    ent = build_entitlements_view(profile)
    ent["points_balance"] = result["points_balance"]
    return {"status": "ok", "redemption": result, "me": ent}


class AdminActivatePayload(BaseModel):
    admin_key: str = Field(..., min_length=4, max_length=128)
    tier: Literal["silver", "gold", "platinum"] = "platinum"


@app.post("/api/dev/set-tier")
def api_dev_set_tier(
    payload: DevSetTierPayload,
    uid: str = Depends(require_user_id),
):
    """本機開發專用（僅 ECHORECALL_ENV=dev 開放；正式環境回傳 404）。"""
    if not is_dev_env():
        raise HTTPException(status_code=404, detail="Not Found")
    get_or_create_profile(uid)
    now = datetime.now(timezone.utc)
    conn = get_conn()
    if payload.tier == "silver":
        conn.execute("UPDATE user_profile SET gold_until = NULL, platinum_until = NULL, platinum_source = NULL WHERE user_id = ?", (uid,))
    elif payload.tier == "gold":
        until = (now + timedelta(days=7)).isoformat()
        conn.execute("UPDATE user_profile SET gold_until = ?, gold_accelerated_weeks_left = 1, platinum_until = NULL, platinum_source = NULL WHERE user_id = ?", (until, uid))
    else:
        until = (now + timedelta(days=365)).isoformat()
        conn.execute("UPDATE user_profile SET platinum_until = ?, platinum_source = 'dev_test' WHERE user_id = ?", (until, uid))
    conn.commit()
    conn.close()
    profile = get_or_create_profile(uid)
    ent = build_entitlements_view(profile)
    ent["user_id"] = uid
    ent["points_balance"] = get_points_balance(uid)
    ent["dev_mode"] = True
    return {"status": "ok", "me": ent}


@app.post("/api/admin/activate-tier")
def api_admin_activate_tier(
    payload: AdminActivatePayload,
    uid: str = Depends(require_user_id),
):
    """正式環境個人測試專用：須輸入伺服器環境變數 ECHORECALL_ADMIN_KEY 才可切換測試方案。"""
    expected = (os.environ.get("ECHORECALL_ADMIN_KEY") or "").strip()
    if not expected:
        raise HTTPException(status_code=404, detail="Not Found")
    check_rate_limit(f"admin_tier:{uid}", max_calls=10, window_sec=300.0)
    if not hmac.compare_digest(payload.admin_key.strip(), expected):
        raise HTTPException(status_code=403, detail="測試金鑰不正確")
    get_or_create_profile(uid)
    now = datetime.now(timezone.utc)
    conn = get_conn()
    if payload.tier == "silver":
        conn.execute("UPDATE user_profile SET gold_until = NULL, platinum_until = NULL, platinum_source = NULL WHERE user_id = ?", (uid,))
    elif payload.tier == "gold":
        until = (now + timedelta(days=7)).isoformat()
        conn.execute("UPDATE user_profile SET gold_until = ?, gold_accelerated_weeks_left = 1, platinum_until = NULL, platinum_source = NULL WHERE user_id = ?", (until, uid))
    else:
        until = (now + timedelta(days=365)).isoformat()
        conn.execute("UPDATE user_profile SET platinum_until = ?, platinum_source = 'admin_key' WHERE user_id = ?", (until, uid))
    conn.commit()
    conn.close()
    profile = get_or_create_profile(uid)
    ent = build_entitlements_view(profile)
    ent["user_id"] = uid
    ent["points_balance"] = get_points_balance(uid)
    ent["dev_mode"] = is_dev_env()
    return {"status": "ok", "me": ent}


@app.get("/api/bootstrap")
def get_bootstrap(uid: str = Depends(require_user_id)):
    engine = get_user_engine(uid)
    maybe_promote_pending_pace(uid)
    profile = get_or_create_profile(uid)
    me = build_entitlements_view(profile)
    me["user_id"] = uid
    me["points_balance"] = get_points_balance(uid)
    me["dev_mode"] = is_dev_env()
    me["admin_key_enabled"] = bool((os.environ.get("ECHORECALL_ADMIN_KEY") or "").strip())
    pace = me["weekly_pace"]
    strategy = get_user_strategy(uid)
    states = get_all_word_states(uid)
    progress = get_progress_summary(uid)
    logs = get_all_review_logs(uid)

    gov_real = [enrich_word(w, states.get(w["id"]), engine, target_retention=strategy["target_retention"]) for w in DATASETS.get("gov_real", [])]
    toeic_new = [enrich_word(w, states.get(w["id"]), engine, target_retention=strategy["target_retention"]) for w in DATASETS.get("toeic_new", [])]

    all_enriched = gov_real + toeic_new
    due_words = [w for w in all_enriched if w["needs_review"]]
    due_words.sort(key=lambda x: x["predicted_recall"])
    learned_count = sum(1 for w in all_enriched if w["total_reviews"] > 0)

    return {
        "user_id": uid,
        "me": me,
        "weekly_pace": pace,
        "allowed_paces": me["allowed_paces"],
        "active_strategy": strategy,
        "strategies": list(STUDY_STRATEGIES.values()),
        "tracks": {
            "gov_real": {
                "id": "gov_real",
                "name": "公職國考英語",
                "shortName": "公職國考",
                "category": "國家考試",
                "description": "專為公務人員考試設計的高階字彙與語境訓練，涵蓋公共政策、法規、社會與新聞評論高頻詞彙。",
                "wordsPerWeek": pace,
                "words": gov_real,
            },
            "toeic_new": {
                "id": "toeic_new",
                "name": "TOEIC 多益商務英語",
                "shortName": "TOEIC 多益",
                "category": "商務職場",
                "description": "聚焦職場商務、差旅、採購、物流、人資與聽力對話的高頻情境詞彙。",
                "wordsPerWeek": pace,
                "words": toeic_new,
            },
        },
        "dialogues": DIALOGUES,
        "review_summary": {
            "total_words": len(all_enriched),
            "learned_count": learned_count,
            "due_count": len(due_words),
            "weak_count": sum(1 for w in all_enriched if w["is_weak"]),
            "urgent_words": [
                {
                    "id": w["id"],
                    "word": w["word"],
                    "zh": w["zh"].split("；")[0],
                    "predicted_recall": w["predicted_recall"],
                }
                for w in due_words[:4]
            ],
        },
        "progress": progress,
        "ml_summary": engine.get_summary(logs),
    }


@app.get("/api/nlp/distractors")
def get_nlp_distractors(
    word_id: str = Query(...),
    uid: str = Depends(require_user_id),
):
    ensure_user_seeded(uid, DATASETS)
    strategy = get_user_strategy(uid)
    state = get_word_state(uid, word_id)
    stability = state["stability_days"] if state else 1.0
    distractors = NLP_ENGINE.pick_adaptive_distractors(
        word_id,
        stability_days=stability,
        k=3,
        strategy_id=strategy["id"],
    )
    return {"word_id": word_id, "stability_days": stability, "strategy": strategy["id"], "distractors": distractors}


@app.get("/api/ml/due-reviews")
def get_due_reviews(
    limit: int = Query(default=12, ge=1, le=30),
    uid: str = Depends(require_user_id),
):
    engine = get_user_engine(uid)
    states = get_all_word_states(uid)
    enriched = [enrich_word(w, states.get(w["id"]), engine) for w in ALL_WORDS]

    # 優先挑選「已學過且預測保留率最低」或「標記弱點」的字；若剛開始學習則從 Week 1 抽取
    reviewed = [w for w in enriched if w["total_reviews"] > 0 or w["is_weak"]]
    if len(reviewed) >= 4:
        reviewed.sort(key=lambda x: (0 if x["is_weak"] else 1, x["predicted_recall"]))
        selected = reviewed[:limit]
    else:
        selected = enriched[:limit]

    return {"total_reviewed": len(reviewed), "selected": selected}


@app.get("/api/ml/adaptive-plan")
def get_adaptive_plan(
    track: str = Query(default="gov_real"),
    week: int = Query(default=1, ge=0, le=20),
    day: int = Query(default=1, ge=0, le=7),
    uid: str = Depends(require_user_id),
):
    """依據 AI 學習診斷（四維技能正確率 + 遺忘曲線保留率 + 難度策略）動態調整本次出題池與題型。"""
    ensure_user_seeded(uid, DATASETS)
    engine = get_user_engine(uid)
    states = get_all_word_states(uid)
    logs = get_all_review_logs(uid)
    strategy = get_user_strategy(uid)

    skill_stats: Dict[str, Dict[str, Any]] = {
        s: {"total": 0, "correct": 0, "accuracy": None} for s in ("聽", "說", "讀", "寫")
    }
    for r in logs:
        sk = r["skill"]
        if sk in skill_stats:
            skill_stats[sk]["total"] += 1
            skill_stats[sk]["correct"] += r["is_correct"]
    for sk, st in skill_stats.items():
        if st["total"] > 0:
            st["accuracy"] = round(st["correct"] / st["total"] * 100, 1)

    # 找出最需要加強的技能順序
    scored_skills = [
        (sk, st["accuracy"] if st["accuracy"] is not None else 72.0, st["total"])
        for sk, st in skill_stats.items()
    ]
    scored_skills.sort(key=lambda item: (item[1], item[2]))
    weakest_skills = [item[0] for item in scored_skills[:2]]

    skill_mode_pool = {
        "聽": ["listen_pick", "listen_sentence_pick"],
        "說": ["speak_word", "speak_sentence"],
        "讀": ["en_clue_pick", "sentence_cloze", "blind_recall"],
        "寫": ["dictation_spell", "letter_scramble", "sentence_builder", "mini_write"],
    }

    track_words = [
        enrich_word(w, states.get(w["id"]), engine)
        for w in ALL_WORDS
        if w.get("track") == track
    ]
    if not track_words:
        track_words = [enrich_word(w, states.get(w["id"]), engine) for w in ALL_WORDS]

    # 從題庫池挑出跨週 / 低保留率動態加練題（改依使用者當前 weekly_pace 執行期切片，不再依賴靜態 week 欄位）
    profile = get_or_create_profile(uid)
    pace = build_entitlements_view(profile)["weekly_pace"]
    if week > 0:
        slice_start = (week - 1) * pace
        slice_end = week * pace
        current_week_ids = {w["id"] for w in track_words[slice_start:slice_end]}
        other_pool = [w for w in track_words if w["id"] not in current_week_ids]
    else:
        other_pool = track_words
    if not other_pool:
        other_pool = track_words
    other_pool.sort(
        key=lambda w: (
            (0 if w["is_weak"] else 1),
            w["predicted_recall"] + random.uniform(-0.08, 0.08),
        )
    )
    bonus_count = 4 if day == 7 else (2 if len(logs) < 8 else 3)
    bonus_words = other_pool[:bonus_count]

    # 依據每字預測保留率 + 診斷弱項技能動態指派題型
    word_mode_overrides: Dict[str, str] = {}
    for w in track_words:
        recall = w["predicted_recall"]
        if recall < 0.58 or w["is_weak"]:
            # 記憶較弱：給予聽覺／語境線索或弱項強化
            cand = skill_mode_pool.get(weakest_skills[0], ["en_to_zh", "listen_pick"])
            if random.random() < 0.55:
                word_mode_overrides[w["id"]] = random.choice(["en_to_zh", "listen_pick", "sentence_cloze"])
            else:
                word_mode_overrides[w["id"]] = random.choice(cand)
        elif recall >= 0.84:
            # 記憶穩固：拉高主動提取與輸出難度
            high_modes = skill_mode_pool.get(weakest_skills[0], []) + ["blind_recall", "dictation_spell", "mini_write", "sentence_builder"]
            word_mode_overrides[w["id"]] = random.choice(high_modes)
        else:
            # 中間保留率：優先補強診斷出的前兩大弱項技能
            target_sk = weakest_skills[0] if random.random() < 0.65 else weakest_skills[1]
            word_mode_overrides[w["id"]] = random.choice(skill_mode_pool.get(target_sk, ["sentence_cloze", "en_clue_pick"]))

    has_history = len(logs) > 0
    weak_names = "、".join(weakest_skills)
    if has_history:
        acc_desc = " / ".join(
            f"{sk} {skill_stats[sk]['accuracy']}%"
            for sk in weakest_skills
            if skill_stats[sk]["accuracy"] is not None
        )
        diagnostic_reason = (
            f"AI 診斷動態調題：偵測「{weak_names}」較需強化"
            + (f"（{acc_desc}）" if acc_desc else "")
            + "，已依記憶保留率為您重排本週單字的練習題型。"
        )
    else:
        diagnostic_reason = (
            f"AI 初始探索模式：目前採「{strategy.get('title', strategy.get('id', 'balanced'))}」策略，"
            f"已從跨週題庫池隨機混入 {len(bonus_words)} 題多元題型，將隨作答紀錄即時收斂個人化出題。"
        )

    return {
        "weakest_skills": weakest_skills,
        "skill_stats": skill_stats,
        "bonus_words": bonus_words,
        "word_mode_overrides": word_mode_overrides,
        "diagnostic_reason": diagnostic_reason,
    }


@app.post("/api/review")
def submit_review(
    payload: ReviewSubmission,
    uid: str = Depends(require_user_id),
):
    engine = get_user_engine(uid)
    w = WORD_BY_ID.get(payload.word_id)
    if not w:
        raise HTTPException(status_code=404, detail="Word not found")

    state = get_word_state(uid, payload.word_id)
    if not state:
        raise HTTPException(status_code=404, detail="Word state not found")

    days_since = compute_days_since(state["last_reviewed_at"])
    past_acc = (state["correct_reviews"] / state["total_reviews"]) if state["total_reviews"] > 0 else 0.70
    response_ms = max(300, min(60000, int(payload.response_ms)))

    features = build_feature_vector(
        days_since_last=days_since,
        stability_days=state["stability_days"],
        past_accuracy=past_acc,
        streak_correct=state["streak_correct"],
        avg_response_ms=state["avg_response_ms"],
        word_len=len(w["word"]),
        mode=payload.mode,
    )
    predicted_recall = engine.predict_recall_prob(features)
    y_true = 1 if payload.is_correct else 0

    insert_review_log(
        uid,
        {
            "timestamp": utc_now_iso(),
            "word_id": payload.word_id,
            "track": w["track"],
            "skill": payload.skill,
            "mode": payload.mode,
            "is_correct": y_true,
            "response_ms": response_ms,
            "days_since_last": round(days_since, 4),
            "stability_before": round(state["stability_days"], 4),
            "past_accuracy": round(past_acc, 4),
            "streak_before": state["streak_correct"],
            "word_len": len(w["word"]),
            "predicted_recall": round(predicted_recall, 4),
            "speech_confidence": payload.speech_confidence,
            "session_id": payload.session_id,
        },
    )

    engine.online_update(features, y_true)
    if engine.real_sample_count % 10 == 0:
        engine.fit_all_models(get_all_review_logs(uid))

    new_stability = engine.update_stability_after_review(
        stability_before=state["stability_days"],
        is_correct=payload.is_correct,
        response_ms=response_ms,
        days_since_last=days_since,
        predicted_recall=predicted_recall,
    )
    new_total = state["total_reviews"] + 1
    new_correct = state["correct_reviews"] + y_true
    new_streak = (state["streak_correct"] + 1) if payload.is_correct else 0
    new_avg_rt = (state["avg_response_ms"] * 0.7 + response_ms * 0.3) if state["total_reviews"] > 0 else float(response_ms)
    new_weak = 0 if (payload.is_correct and new_streak >= 2) else (1 if not payload.is_correct else state["is_weak"])

    update_word_state(
        user_id=uid,
        word_id=payload.word_id,
        stability_days=new_stability,
        total_reviews=new_total,
        correct_reviews=new_correct,
        streak_correct=new_streak,
        avg_response_ms=round(new_avg_rt, 1),
        last_reviewed_at=utc_now_iso(),
        is_weak=new_weak,
    )

    return {
        "word_id": payload.word_id,
        "active_model": engine.active_model_id,
        "predicted_recall_before": round(predicted_recall * 100, 1),
        "stability_before": round(state["stability_days"], 1),
        "stability_after": new_stability,
        "is_weak": bool(new_weak),
        "real_samples": engine.real_sample_count,
    }


@app.post("/api/ml/select-model")
def select_active_model(
    payload: SelectModelPayload,
    uid: str = Depends(require_user_id),
):
    engine = get_user_engine(uid)
    active = engine.set_active_model(payload.model_id)
    return {"active_model_id": active, "ml_summary": engine.get_summary(get_all_review_logs(uid))}


@app.post("/api/strategy/select")
def select_study_strategy(
    payload: SelectStrategyPayload,
    uid: str = Depends(require_user_id),
):
    ensure_user_seeded(uid, DATASETS)
    profile = get_or_create_profile(uid)
    tier = resolve_tier(profile)
    if payload.strategy_id not in allowed_strategies(tier):
        raise HTTPException(
            status_code=403,
            detail={
                "code": "STRATEGY_LOCKED",
                "message": "魔鬼考場模式需金會員或白金會員才可啟用。",
                "allowed_strategies": allowed_strategies(tier),
            },
        )
    set_user_strategy_id(uid, payload.strategy_id)
    return {"active_strategy": get_user_strategy(uid)}


@app.post("/api/ml/retrain")
def retrain_models(uid: str = Depends(require_user_id)):
    check_rate_limit(f"retrain:{uid}", max_calls=6, window_sec=60.0)
    engine = get_user_engine(uid)
    logs = get_all_review_logs(uid)
    engine.fit_all_models(logs)
    return {"status": "retrained", "ml_summary": engine.get_summary(logs)}


@app.post("/api/session/reset")
def reset_session(uid: str = Depends(require_user_id)):
    check_rate_limit(f"reset:{uid}", max_calls=5, window_sec=60.0)
    reset_user_data(uid, DATASETS)
    USER_ENGINES[uid] = MultiModelRetentionEngine([])
    return {"status": "reset", "user_id": uid}


@app.get("/api/ml/analytics")
def get_ml_analytics(uid: str = Depends(require_user_id)):
    engine = get_user_engine(uid)
    logs = get_all_review_logs(uid)
    summary = engine.get_summary(logs)

    skill_stats: Dict[str, Dict[str, Any]] = {
        s: {"total": 0, "correct": 0, "accuracy": None} for s in ("聽", "說", "讀", "寫")
    }
    for r in logs:
        sk = r["skill"]
        if sk in skill_stats:
            skill_stats[sk]["total"] += 1
            skill_stats[sk]["correct"] += r["is_correct"]
    for sk, st in skill_stats.items():
        if st["total"] > 0:
            st["accuracy"] = round(st["correct"] / st["total"] * 100, 1)

    speech_scores = [float(r["speech_confidence"]) for r in logs if r.get("speech_confidence") is not None]
    avg_speech_conf = round(sum(speech_scores) / len(speech_scores), 1) if speech_scores else None

    return {
        "user_id": uid,
        "active_strategy": get_user_strategy(uid),
        "strategies": list(STUDY_STRATEGIES.values()),
        "ml_summary": summary,
        "skill_stats": skill_stats,
        "avg_speech_confidence": avg_speech_conf,
        "speech_sample_count": len(speech_scores),
        "nlp_top_pairs": NLP_ENGINE.get_top_similar_pairs(limit=8),
    }


@app.post("/api/speech/azure-token")
def api_issue_azure_token(uid: str = Depends(require_user_id)):
    """僅白金會員可用：由伺服端以私密金鑰向 Azure 換取 10 分鐘短效授權權杖，原始金鑰永不外洩至前端。"""
    profile = get_or_create_profile(uid)
    tier = resolve_tier(profile)
    if not can_use_azure(tier):
        raise HTTPException(
            status_code=403,
            detail={
                "code": "AZURE_LOCKED",
                "message": "Azure 音素級四維發音評分為白金會員專屬功能。",
            },
        )
    check_rate_limit(f"azure_token:{uid}", max_calls=30, window_sec=3600.0)
    azure_key = (os.getenv("AZURE_SPEECH_KEY") or "").strip()
    azure_region = (os.getenv("AZURE_SPEECH_REGION") or "eastus").strip()
    if not azure_key:
        raise HTTPException(status_code=503, detail="伺服器尚未配置 Azure Speech 金鑰。")

    sts_url = f"https://{azure_region}.api.cognitive.microsoft.com/sts/v1.0/issueToken"
    req = urllib.request.Request(
        sts_url,
        data=b"",
        method="POST",
        headers={"Ocp-Apim-Subscription-Key": azure_key, "Content-Length": "0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            tok = resp.read().decode("utf-8")
        return {"token": tok, "region": azure_region, "expires_in_sec": 600}
    except Exception:
        logger.exception("Azure STS token exchange failed uid=%s", uid)
        raise HTTPException(status_code=502, detail="暫時無法取得 Azure 語音授權權杖，請稍後再試。")


@app.post("/api/speech/transcribe")
def api_speech_transcribe(
    audio: UploadFile = File(...),
    reference_text: str = Form(..., min_length=1, max_length=500),
    uid: str = Depends(require_user_id),
):
    """使用本機 OpenAI Whisper 模型進行深度學習英文語音辨識與聲學信心評分（同步於執行緒池執行，不阻塞事件迴圈）。"""
    check_rate_limit(f"speech:{uid}", max_calls=20, window_sec=60.0)
    audio_bytes = read_upload_limited(audio)
    ext = Path(audio.filename or "recording.webm").suffix or ".webm"
    try:
        return transcribe_and_score(audio_bytes, ext, reference_text)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception:
        logger.exception("Whisper transcribe error uid=%s", uid)
        raise HTTPException(status_code=500, detail="語音辨識暫時失敗，請稍後再試。")


@app.post("/api/speech/free-test")
def api_speech_free_test(
    audio: UploadFile = File(...),
    language_hint: Optional[str] = Form(default=None),
    uid: str = Depends(require_user_id),
):
    """Whisper 多語自由測試區：自動偵測語言並回傳轉錄結果與聲學信心分數。"""
    check_rate_limit(f"speech:{uid}", max_calls=20, window_sec=60.0)
    audio_bytes = read_upload_limited(audio)

    safe_lang = None
    if language_hint and re.fullmatch(r"[a-z]{2,3}", language_hint.strip().lower()):
        safe_lang = language_hint.strip().lower()

    ext = Path(audio.filename or "recording.webm").suffix or ".webm"
    try:
        return transcribe_freeform(audio_bytes, ext, safe_lang)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception:
        logger.exception("Whisper free-test error uid=%s", uid)
        raise HTTPException(status_code=500, detail="多語語音辨識暫時失敗，請稍後再試。")


@app.post("/api/complete-unit")
def complete_unit(
    payload: UnitCompletionPayload,
    uid: str = Depends(require_user_id),
):
    """由伺服端依實際作答紀錄計算 XP（忽略前端傳入的 xp），防止刷分並自動發放升級點數。"""
    profile = get_or_create_profile(uid)
    active_pace = build_entitlements_view(profile)["weekly_pace"]
    res = settle_practice_session(
        user_id=uid,
        session_id=payload.session_id,
        day_key=payload.day_key,
        track=payload.track,
        week=payload.week,
        day=payload.day,
        pace=payload.pace or active_pace,
        part_no=payload.part_no,
        total_parts=payload.total_parts,
        accuracy=payload.accuracy,
        duration_sec=payload.duration_sec,
    )
    return {
        "status": "ok",
        "xp_awarded": res["xp_awarded"],
        "bonus_xp": res.get("bonus_xp", 0),
        "points_gained": res["points_gained"],
        "today_units": res.get("today_units", 1),
        "reward_tier": res.get("reward_tier", "daily_goal"),
        "rest_reminder": res.get("rest_reminder", False),
        "pacing_note": res.get("pacing_note", ""),
        "week_completed": res.get("week_completed", False),
        "pace_promoted_to": res.get("pace_promoted_to"),
        "gold_week_quota_used": res.get("gold_week_quota_used", False),
        "already_settled": res["already_settled"],
        "progress": res["progress"],
    }


class WeeklyEchoClaimPayload(BaseModel):
    track: str = Field(min_length=1, max_length=40)
    week: int = Field(ge=1, le=50)
    pace: int = Field(default=10, ge=10, le=30)


@app.post("/api/rewards/weekly-echo")
def api_claim_weekly_echo(
    payload: WeeklyEchoClaimPayload,
    uid: str = Depends(require_user_id),
):
    try:
        return claim_weekly_echo_reward(uid, payload.track, payload.week, payload.pace)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/rewards/use-rest-day")
def api_use_rest_day(uid: str = Depends(require_user_id)):
    try:
        progress = use_rest_day_pass(uid)
        return {"status": "ok", "progress": progress}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/word/toggle-weak")
def api_toggle_weak(
    payload: ToggleWeakPayload,
    uid: str = Depends(require_user_id),
):
    ensure_user_seeded(uid, DATASETS)
    new_val = toggle_word_weak(uid, payload.word_id)
    return {"word_id": payload.word_id, "is_weak": bool(new_val)}


def _csv_safe(val: Any) -> Any:
    """防範 CSV Formula Injection (CWE-1236)。"""
    if isinstance(val, str) and val and val[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + val
    return val


@app.get("/api/export/csv")
def export_review_logs_csv(uid: str = Depends(require_user_id)):
    """匯出去識別化的作答特徵集 CSV，方便於 Colab / Jupyter Notebook 進行模型比較分析。"""
    logs = get_all_review_logs(uid)
    output = io.StringIO()
    fieldnames = [
        "id", "timestamp", "word_id", "track", "skill", "mode",
        "is_correct", "response_ms", "days_since_last", "stability_before",
        "past_accuracy", "streak_before", "word_len", "predicted_recall",
    ]
    writer = csv.DictWriter(output, fieldnames=fieldnames)
    writer.writeheader()
    for row in logs:
        writer.writerow({k: _csv_safe(row[k]) for k in fieldnames})
    output.seek(0)
    return StreamingResponse(
        iter([output.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f"attachment; filename=echorecall_dataset_{uid}.csv"},
    )
