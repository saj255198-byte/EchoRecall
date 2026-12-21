"""
本地深度學習語音辨識引擎 (OpenAI Whisper · Transformer Encoder-Decoder)
-------------------------------------------------------------------------
功能：
  1. 懶載入 Whisper `base.en` 模型（首次呼叫時載入，不拖慢 FastAPI 啟動）
  2. 接收前端 MediaRecorder 上傳的音訊，進行英文語音轉文字 (ASR)
  3. 解析模型解碼指標：`avg_logprob` (發音聲學信心度) 與 `no_speech_prob` (靜音機率)
  4. 計算逐詞比對得分，並結合聲學信心度回傳給前端與 ML 記憶模型
"""
import logging
import math
import os
import re
import tempfile
import threading
import time
from typing import Any, Dict, List

from ml.phonetic_grader import grade_spoken_attempt

logger = logging.getLogger("lexipulse.whisper")

_MODEL_LOCK = threading.Lock()
_INFERENCE_SEM = threading.BoundedSemaphore(2)
_WHISPER_MODEL = None


def validate_audio_magic(audio_bytes: bytes) -> bool:
    """檢查音訊檔案前導 Magic Bytes，防止偽造副檔名上傳非音訊檔案。"""
    if not audio_bytes or len(audio_bytes) < 12:
        return False
    head = audio_bytes[:12]
    if head.startswith(b"\x1a\x45\xdf\xa3"):  # WebM / MKV
        return True
    if head[:4] == b"RIFF" and head[8:12] == b"WAVE":  # WAV
        return True
    if head.startswith(b"OggS"):  # OGG
        return True
    if head.startswith(b"ID3") or (head[0] == 0xFF and (head[1] & 0xE0) == 0xE0):  # MP3
        return True
    if head[4:8] == b"ftyp":  # MP4 / M4A
        return True
    if head.startswith(b"fLaC"):  # FLAC
        return True
    return False


def _resolve_model_name() -> str:
    """
    自動偵測執行環境選擇 Whisper 模型：
    - 若設定環境變數 WHISPER_MODEL，優先採用。
    - 若偵測到雲端免費 PaaS (Render/Railway/Fly/HF Spaces/Cloud Run) 或系統記憶體 < 3GB，自動降級為 base.en。
    - 其餘本機環境（如 Mac）預設採用高精準度的 turbo (large-v3-turbo)。
    """
    env_override = (os.getenv("WHISPER_MODEL") or "").strip()
    if env_override:
        return env_override

    cloud_markers = ("RENDER", "RAILWAY_ENVIRONMENT", "FLY_APP_NAME", "SPACE_ID", "K_SERVICE", "DYNO")
    if any(os.getenv(k) for k in cloud_markers):
        return "base.en"

    try:
        if hasattr(os, "sysconf"):
            total_bytes = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
            if total_bytes < 3 * (1024 ** 3):
                return "base.en"
    except Exception:
        pass

    return "turbo"


_MODEL_NAME = _resolve_model_name()


def _get_model():
    global _WHISPER_MODEL, _MODEL_NAME
    if _WHISPER_MODEL is None:
        with _MODEL_LOCK:
            if _WHISPER_MODEL is None:
                import whisper
                try:
                    _WHISPER_MODEL = whisper.load_model(_MODEL_NAME)
                except MemoryError:
                    _MODEL_NAME = "base.en"
                    _WHISPER_MODEL = whisper.load_model(_MODEL_NAME)
    return _WHISPER_MODEL


def _normalize_text(text: str) -> str:
    cleaned = re.sub(r"[^a-z0-9'\s-]", " ", (text or "").lower())
    cleaned = cleaned.replace("-", " ")
    return re.sub(r"\s+", " ", cleaned).strip()


def _levenshtein(a: str, b: str) -> int:
    m, n = len(a), len(b)
    if m == 0:
        return n
    if n == 0:
        return m
    dp = list(range(n + 1))
    for i in range(1, m + 1):
        prev = dp[0]
        dp[0] = i
        for j in range(1, n + 1):
            cur = dp[j]
            cost = 0 if a[i - 1] == b[j - 1] else 1
            dp[j] = min(dp[j] + 1, dp[j - 1] + 1, prev + cost)
            prev = cur
    return dp[n]


def _evaluate_match(reference_text: str, spoken_text: str) -> Dict[str, Any]:
    res = grade_spoken_attempt(reference_text, [spoken_text])
    return {"text_score": res["score"], "matched_words": res["matched_words"]}


def warmup_model_async() -> None:
    """伺服器啟動時於背景執行緒預載 Whisper 模型，避免使用者首次錄音等待十餘秒。"""
    threading.Thread(target=_get_model, daemon=True).start()


def transcribe_and_score(audio_bytes: bytes, filename_ext: str, reference_text: str) -> Dict[str, Any]:
    suffix = filename_ext if filename_ext.startswith(".") else f".{filename_ext}"
    if suffix not in (".webm", ".wav", ".mp3", ".ogg", ".m4a", ".mp4"):
        suffix = ".webm"

    if not validate_audio_magic(audio_bytes):
        raise ValueError("上傳檔案格式不符，僅接受有效音訊檔（WebM/WAV/MP3/OGG/M4A）")

    tmp_path = None
    acquired = _INFERENCE_SEM.acquire(timeout=20)
    if not acquired:
        raise RuntimeError("目前語音辨識排隊人數較多，請稍候幾秒再試")
    t0 = time.perf_counter()
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
            tmp.write(audio_bytes)
            tmp_path = tmp.name

        model = _get_model()
        result = model.transcribe(
            tmp_path,
            language="en",
            fp16=False,
            beam_size=1,
            best_of=1,
            temperature=0.0,
            condition_on_previous_text=False,
        )
        logger.info("whisper_score model=%s elapsed=%.2fs bytes=%d", _MODEL_NAME, time.perf_counter() - t0, len(audio_bytes))
        transcript = (result.get("text") or "").strip()
        segments: List[Dict[str, Any]] = result.get("segments") or []

        if segments:
            avg_logprob = sum(float(s.get("avg_logprob", -0.5)) for s in segments) / len(segments)
            no_speech_prob = sum(float(s.get("no_speech_prob", 0.0)) for s in segments) / len(segments)
        else:
            avg_logprob = -1.5
            no_speech_prob = 0.8

        confidence_pct = round(min(99.0, max(5.0, math.exp(avg_logprob) * 100.0)), 1)
        clarity_pct = round(min(99.0, max(5.0, (1.0 - no_speech_prob) * 100.0)), 1)

        match_res = _evaluate_match(reference_text, transcript)
        text_score = match_res["text_score"]
        # 綜合得分：75% 逐詞命中率 + 25% Whisper 聲學信心度
        combined_score = round(text_score * 0.75 + confidence_pct * 0.25)

        return {
            "engine": "whisper",
            "model": _MODEL_NAME,
            "transcript": transcript,
            "score": min(100, max(0, combined_score)),
            "text_score": text_score,
            "confidence_pct": confidence_pct,
            "clarity_pct": clarity_pct,
            "avg_logprob": round(avg_logprob, 3),
            "matched_words": match_res["matched_words"],
        }
    finally:
        _INFERENCE_SEM.release()
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def transcribe_freeform(audio_bytes: bytes, filename_ext: str, language_hint: str | None = None) -> Dict[str, Any]:
    """自由語音測試模式：支援自動偵測 99 種語言（或指定語言），回傳轉錄文字與聲學信心度。"""
    suffix = filename_ext if filename_ext.startswith(".") else f".{filename_ext}"
    if suffix not in (".webm", ".wav", ".mp3", ".ogg", ".m4a", ".mp4"):
        suffix = ".webm"

    if not validate_audio_magic(audio_bytes):
        raise ValueError("上傳檔案格式不符，僅接受有效音訊檔（WebM/WAV/MP3/OGG/M4A）")

    lang = (language_hint or "").strip() or None
    tmp_path = None
    acquired = _INFERENCE_SEM.acquire(timeout=20)
    if not acquired:
        raise RuntimeError("目前語音辨識排隊人數較多，請稍候幾秒再試")
    t0 = time.perf_counter()
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
            tmp.write(audio_bytes)
            tmp_path = tmp.name

        model = _get_model()
        kwargs: Dict[str, Any] = {
            "fp16": False,
            "beam_size": 1,
            "best_of": 1,
            "temperature": 0.0,
            "condition_on_previous_text": False,
        }
        if lang:
            kwargs["language"] = lang

        result = model.transcribe(tmp_path, **kwargs)
        logger.info("whisper_freeform model=%s lang=%s elapsed=%.2fs bytes=%d", _MODEL_NAME, result.get("language"), time.perf_counter() - t0, len(audio_bytes))
        transcript = (result.get("text") or "").strip()
        detected_lang = result.get("language") or (lang or "unknown")
        segments: List[Dict[str, Any]] = result.get("segments") or []

        if segments:
            avg_logprob = sum(float(s.get("avg_logprob", -0.5)) for s in segments) / len(segments)
            no_speech_prob = sum(float(s.get("no_speech_prob", 0.0)) for s in segments) / len(segments)
        else:
            avg_logprob = -1.5
            no_speech_prob = 0.8

        confidence_pct = round(min(99.0, max(5.0, math.exp(avg_logprob) * 100.0)), 1)
        clarity_pct = round(min(99.0, max(5.0, (1.0 - no_speech_prob) * 100.0)), 1)

        return {
            "engine": "whisper",
            "model": _MODEL_NAME,
            "detected_language": detected_lang,
            "transcript": transcript,
            "confidence_pct": confidence_pct,
            "clarity_pct": clarity_pct,
            "avg_logprob": round(avg_logprob, 3),
        }
    finally:
        _INFERENCE_SEM.release()
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
