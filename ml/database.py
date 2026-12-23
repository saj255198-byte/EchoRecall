"""
去識別化多用戶 SQLite 資料層 (Zero-PII Multi-User Schema)
-------------------------------------------------------------------------
所有學習狀態與 ML 訓練紀錄皆以匿名 session_id (user_id) 隔離儲存，
不含任何個人識別資訊 (PII)，適合公開部署作為機器學習／深度學習專題展示版。
"""
import hashlib
import json
import os
import re
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from ml.entitlements import (
    ECON_CONFIG,
    TIER_PLATINUM,
    allowed_paces,
    levelup_points_reward,
    resolve_tier,
)

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = Path(os.environ.get("ECHORECALL_DB_PATH") or str(DATA_DIR / "lexipulse_public.db"))
_SEEDED_USERS: Set[str] = set()


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def local_today_str(tz_name: Optional[str] = None) -> str:
    """依使用者 IANA 時區回傳 YYYY-MM-DD（預設 Asia/Taipei）。"""
    try:
        tz = ZoneInfo(tz_name or "Asia/Taipei")
        return datetime.now(tz).strftime("%Y-%m-%d")
    except (ZoneInfoNotFoundError, Exception):
        return datetime.now().strftime("%Y-%m-%d")


def _local_now(tz_name: Optional[str] = None) -> datetime:
    try:
        return datetime.now(ZoneInfo(tz_name or "Asia/Taipei"))
    except (ZoneInfoNotFoundError, Exception):
        return datetime.now()


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def load_vocab_datasets() -> Dict[str, List[Dict[str, Any]]]:
    datasets = {}
    mapping = {
        "gov_real": DATA_DIR / "vocab_gov_real_111_114.json",
        "toeic_new": DATA_DIR / "vocab_toeic_new.json",
    }
    for key, path in mapping.items():
        if path.exists():
            with open(path, "r", encoding="utf-8") as f:
                datasets[key] = json.load(f)
        else:
            datasets[key] = []
    return datasets


def _run_migrations(conn: sqlite3.Connection) -> None:
    """集中式資料庫結構遷移，避免散落於各業務函式。"""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS schema_version (
            version INTEGER PRIMARY KEY,
            applied_at TEXT NOT NULL
        )
        """
    )
    row = conn.execute("SELECT COALESCE(MAX(version), 0) AS v FROM schema_version").fetchone()
    current_v = int(row["v"]) if row else 0

    if current_v < 1:
        cols = [r["name"] for r in conn.execute("PRAGMA table_info(review_logs)").fetchall()]
        if "speech_confidence" not in cols:
            conn.execute("ALTER TABLE review_logs ADD COLUMN speech_confidence REAL")
        conn.execute(
            "INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (1, ?)",
            (utc_now_iso(),),
        )

    if current_v < 2:
        conn.executescript(
            """
            CREATE INDEX IF NOT EXISTS idx_review_logs_user_ts
                ON review_logs(user_id, timestamp);
            CREATE INDEX IF NOT EXISTS idx_word_states_user_word
                ON word_states(user_id, word_id);
            CREATE INDEX IF NOT EXISTS idx_user_sessions_user
                ON user_sessions(user_id);
            """
        )
        conn.execute(
            "INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (2, ?)",
            (utc_now_iso(),),
        )

    if current_v < 3:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS user_profile (
                user_id TEXT PRIMARY KEY,
                weekly_pace INTEGER NOT NULL DEFAULT 10,
                gold_until TEXT,
                platinum_until TEXT,
                platinum_source TEXT,
                timezone TEXT NOT NULL DEFAULT 'Asia/Taipei',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS points_ledger (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                delta INTEGER NOT NULL,
                reason TEXT NOT NULL,
                ref_key TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE (user_id, ref_key)
            );

            CREATE TABLE IF NOT EXISTS practice_sessions (
                session_id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                day_key TEXT,
                part_no INTEGER NOT NULL DEFAULT 1,
                settled_at TEXT,
                xp_awarded INTEGER NOT NULL DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_points_user ON points_ledger(user_id);
            """
        )
        cd_cols = [r["name"] for r in conn.execute("PRAGMA table_info(completed_days)").fetchall()]
        if "pace" not in cd_cols:
            conn.execute("ALTER TABLE completed_days ADD COLUMN pace INTEGER")
        rl_cols = [r["name"] for r in conn.execute("PRAGMA table_info(review_logs)").fetchall()]
        if "session_id" not in rl_cols:
            conn.execute("ALTER TABLE review_logs ADD COLUMN session_id TEXT")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_review_logs_session ON review_logs(user_id, session_id)")

        # D7 舊資料相容遷移：{track}-w{N}-d{D} -> {track}-p10-w{N}-d{D}（pace=10）
        legacy_rows = conn.execute("SELECT user_id, day_key, track, week, day FROM completed_days").fetchall()
        for row in legacy_rows:
            dk = row["day_key"]
            if "-p" not in dk and re.match(r"^[a-z0-9_]+-w\d+-d\d+$", dk):
                new_dk = f"{row['track']}-p10-w{row['week']}-d{row['day']}"
                exists = conn.execute(
                    "SELECT 1 FROM completed_days WHERE user_id = ? AND day_key = ?",
                    (row["user_id"], new_dk),
                ).fetchone()
                if not exists:
                    conn.execute(
                        "UPDATE completed_days SET day_key = ?, pace = 10 WHERE user_id = ? AND day_key = ?",
                        (new_dk, row["user_id"], dk),
                    )
            elif row["pace"] is None:
                m = re.search(r"-p(\d+)-", dk)
                pace_val = int(m.group(1)) if m else 10
                conn.execute(
                    "UPDATE completed_days SET pace = ? WHERE user_id = ? AND day_key = ?",
                    (pace_val, row["user_id"], dk),
                )

        # 為既有使用者建立 user_profile 並依歷史等級冪等補發一次升級點數
        now_iso = utc_now_iso()
        existing_users = {
            r["user_id"]
            for r in conn.execute(
                "SELECT DISTINCT user_id FROM daily_checkins UNION SELECT DISTINCT user_id FROM review_logs"
            ).fetchall()
        }
        for uid in existing_users:
            conn.execute(
                """
                INSERT OR IGNORE INTO user_profile (user_id, weekly_pace, timezone, created_at)
                VALUES (?, 10, 'Asia/Taipei', ?)
                """,
                (uid, now_iso),
            )
            xp_row = conn.execute(
                "SELECT COALESCE(SUM(xp_earned), 0) AS total_xp FROM daily_checkins WHERE user_id = ?",
                (uid,),
            ).fetchone()
            total_xp = int(xp_row["total_xp"]) if xp_row else 0
            lv = compute_reward_state(total_xp, 0, False)["level"]
            for target_lv in range(2, lv + 1):
                pts = levelup_points_reward(target_lv)
                if pts > 0:
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO points_ledger (user_id, delta, reason, ref_key, created_at)
                        VALUES (?, ?, 'levelup', ?, ?)
                        """,
                        (uid, pts, f"levelup:{target_lv}", now_iso),
                    )

        conn.execute(
            "INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (3, ?)",
            (now_iso,),
        )

    if current_v < 4:
        now_iso = utc_now_iso()
        up_cols = [r["name"] for r in conn.execute("PRAGMA table_info(user_profile)").fetchall()]
        if "pending_weekly_pace" not in up_cols:
            conn.execute("ALTER TABLE user_profile ADD COLUMN pending_weekly_pace INTEGER")
        if "consent_ai_training" not in up_cols:
            conn.execute("ALTER TABLE user_profile ADD COLUMN consent_ai_training INTEGER NOT NULL DEFAULT 0")
        if "consent_at" not in up_cols:
            conn.execute("ALTER TABLE user_profile ADD COLUMN consent_at TEXT")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS user_feedback (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                category TEXT NOT NULL,
                message TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_feedback_user ON user_feedback(user_id);
            """
        )
        conn.execute(
            "INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (4, ?)",
            (now_iso,),
        )

    if current_v < 5:
        now_iso = utc_now_iso()
        pl_cols = [r["name"] for r in conn.execute("PRAGMA table_info(points_ledger)").fetchall()]
        if "expires_at" not in pl_cols:
            conn.execute("ALTER TABLE points_ledger ADD COLUMN expires_at TEXT")
        # 舊正數點數補寫 60 天效期
        ttl_days = int(ECON_CONFIG.get("points_ttl_days", 60))
        legacy_pts = conn.execute(
            "SELECT id, created_at FROM points_ledger WHERE delta > 0 AND (expires_at IS NULL OR expires_at = '')"
        ).fetchall()
        for pr in legacy_pts:
            try:
                base = datetime.fromisoformat(pr["created_at"])
                if base.tzinfo is None:
                    base = base.replace(tzinfo=timezone.utc)
            except Exception:
                base = datetime.now(timezone.utc)
            exp_iso = (base + timedelta(days=ttl_days)).isoformat()
            conn.execute("UPDATE points_ledger SET expires_at = ? WHERE id = ?", (exp_iso, pr["id"]))
        conn.execute(
            "INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (5, ?)",
            (now_iso,),
        )

    if current_v < 6:
        now_iso = utc_now_iso()
        up_cols = [r["name"] for r in conn.execute("PRAGMA table_info(user_profile)").fetchall()]
        if "gold_accelerated_weeks_left" not in up_cols:
            conn.execute("ALTER TABLE user_profile ADD COLUMN gold_accelerated_weeks_left INTEGER NOT NULL DEFAULT 0")
        conn.execute(
            "INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (6, ?)",
            (now_iso,),
        )


def init_db() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    _SEEDED_USERS.clear()
    conn = get_conn()
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS word_states (
            user_id TEXT NOT NULL,
            word_id TEXT NOT NULL,
            track TEXT NOT NULL,
            stability_days REAL NOT NULL DEFAULT 1.0,
            total_reviews INTEGER NOT NULL DEFAULT 0,
            correct_reviews INTEGER NOT NULL DEFAULT 0,
            streak_correct INTEGER NOT NULL DEFAULT 0,
            avg_response_ms REAL NOT NULL DEFAULT 3600.0,
            last_reviewed_at TEXT,
            is_weak INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (user_id, word_id)
        );

        CREATE TABLE IF NOT EXISTS review_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            timestamp TEXT NOT NULL,
            word_id TEXT NOT NULL,
            track TEXT NOT NULL,
            skill TEXT NOT NULL,
            mode TEXT NOT NULL,
            is_correct INTEGER NOT NULL,
            response_ms INTEGER NOT NULL,
            days_since_last REAL NOT NULL,
            stability_before REAL NOT NULL,
            past_accuracy REAL NOT NULL,
            streak_before INTEGER NOT NULL,
            word_len INTEGER NOT NULL,
            predicted_recall REAL NOT NULL,
            speech_confidence REAL
        );

        CREATE TABLE IF NOT EXISTS completed_days (
            user_id TEXT NOT NULL,
            day_key TEXT NOT NULL,
            track TEXT NOT NULL,
            week INTEGER NOT NULL,
            day INTEGER NOT NULL,
            completed_at TEXT NOT NULL,
            accuracy INTEGER NOT NULL,
            xp INTEGER NOT NULL,
            duration_sec INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (user_id, day_key)
        );

        CREATE TABLE IF NOT EXISTS daily_checkins (
            user_id TEXT NOT NULL,
            date_str TEXT NOT NULL,
            units_completed INTEGER NOT NULL DEFAULT 0,
            xp_earned INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (user_id, date_str)
        );

        CREATE TABLE IF NOT EXISTS user_settings (
            user_id TEXT PRIMARY KEY,
            strategy_id TEXT NOT NULL DEFAULT 'balanced'
        );

        CREATE TABLE IF NOT EXISTS rest_days (
            user_id TEXT NOT NULL,
            date_str TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (user_id, date_str)
        );

        CREATE TABLE IF NOT EXISTS user_sessions (
            token_hash TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_seen_at TEXT NOT NULL
        );
        """
    )
    _run_migrations(conn)
    conn.commit()
    conn.close()


def create_session_token(user_id: str) -> str:
    """簽發高熵值 session token（僅儲存 SHA-256 雜湊於資料庫）。"""
    raw_token = secrets.token_urlsafe(32)
    now = utc_now_iso()
    conn = get_conn()
    conn.execute(
        """
        INSERT INTO user_sessions (token_hash, user_id, created_at, last_seen_at)
        VALUES (?, ?, ?, ?)
        """,
        (_hash_token(raw_token), user_id, now, now),
    )
    conn.commit()
    conn.close()
    return raw_token


def resolve_session_token(raw_token: str) -> Optional[str]:
    if not raw_token or len(raw_token) < 16:
        return None
    conn = get_conn()
    row = conn.execute(
        "SELECT user_id FROM user_sessions WHERE token_hash = ?",
        (_hash_token(raw_token),),
    ).fetchone()
    conn.close()
    return str(row["user_id"]) if row else None


def user_has_existing_data(user_id: str) -> bool:
    conn = get_conn()
    row = conn.execute(
        """
        SELECT 1 FROM review_logs WHERE user_id = ? LIMIT 1
        """,
        (user_id,),
    ).fetchone()
    if not row:
        row = conn.execute(
            "SELECT 1 FROM daily_checkins WHERE user_id = ? LIMIT 1",
            (user_id,),
        ).fetchone()
    conn.close()
    return row is not None


def ensure_user_seeded(user_id: str, datasets: Dict[str, List[Dict[str, Any]]]) -> None:
    if user_id in _SEEDED_USERS:
        return
    conn = get_conn()
    cur = conn.cursor()
    for track_key, words in datasets.items():
        for w in words:
            cur.execute(
                """
                INSERT OR IGNORE INTO word_states
                (user_id, word_id, track, stability_days, total_reviews, correct_reviews, streak_correct, avg_response_ms, last_reviewed_at, is_weak)
                VALUES (?, ?, ?, 1.0, 0, 0, 0, 3600.0, NULL, 0)
                """,
                (user_id, w["id"], track_key),
            )
    conn.commit()
    conn.close()
    _SEEDED_USERS.add(user_id)


def reset_user_data(user_id: str, datasets: Dict[str, List[Dict[str, Any]]]) -> None:
    _SEEDED_USERS.discard(user_id)
    conn = get_conn()
    conn.execute("DELETE FROM word_states WHERE user_id = ?", (user_id,))
    conn.execute("DELETE FROM review_logs WHERE user_id = ?", (user_id,))
    conn.execute("DELETE FROM completed_days WHERE user_id = ?", (user_id,))
    conn.execute("DELETE FROM daily_checkins WHERE user_id = ?", (user_id,))
    conn.execute("DELETE FROM rest_days WHERE user_id = ?", (user_id,))
    conn.execute("DELETE FROM points_ledger WHERE user_id = ?", (user_id,))
    conn.execute("DELETE FROM practice_sessions WHERE user_id = ?", (user_id,))
    conn.execute("DELETE FROM user_settings WHERE user_id = ?", (user_id,))
    conn.execute("UPDATE user_profile SET weekly_pace = 10 WHERE user_id = ?", (user_id,))
    conn.commit()
    conn.close()
    ensure_user_seeded(user_id, datasets)


def get_all_word_states(user_id: str) -> Dict[str, Dict[str, Any]]:
    conn = get_conn()
    rows = conn.execute("SELECT * FROM word_states WHERE user_id = ?", (user_id,)).fetchall()
    conn.close()
    return {r["word_id"]: dict(r) for r in rows}


def get_word_state(user_id: str, word_id: str) -> Optional[Dict[str, Any]]:
    conn = get_conn()
    row = conn.execute(
        "SELECT * FROM word_states WHERE user_id = ? AND word_id = ?",
        (user_id, word_id),
    ).fetchone()
    conn.close()
    return dict(row) if row else None


def update_word_state(
    user_id: str,
    word_id: str,
    stability_days: float,
    total_reviews: int,
    correct_reviews: int,
    streak_correct: int,
    avg_response_ms: float,
    last_reviewed_at: str,
    is_weak: int,
) -> None:
    conn = get_conn()
    conn.execute(
        """
        UPDATE word_states
        SET stability_days = ?, total_reviews = ?, correct_reviews = ?,
            streak_correct = ?, avg_response_ms = ?, last_reviewed_at = ?, is_weak = ?
        WHERE user_id = ? AND word_id = ?
        """,
        (
            stability_days,
            total_reviews,
            correct_reviews,
            streak_correct,
            avg_response_ms,
            last_reviewed_at,
            is_weak,
            user_id,
            word_id,
        ),
    )
    conn.commit()
    conn.close()


def toggle_word_weak(user_id: str, word_id: str) -> int:
    conn = get_conn()
    row = conn.execute(
        "SELECT is_weak FROM word_states WHERE user_id = ? AND word_id = ?",
        (user_id, word_id),
    ).fetchone()
    new_val = 0 if (row and row["is_weak"] == 1) else 1
    conn.execute(
        "UPDATE word_states SET is_weak = ? WHERE user_id = ? AND word_id = ?",
        (new_val, user_id, word_id),
    )
    conn.commit()
    conn.close()
    return new_val


def insert_review_log(user_id: str, entry: Dict[str, Any]) -> None:
    conn = get_conn()
    conn.execute(
        """
        INSERT INTO review_logs
        (user_id, timestamp, word_id, track, skill, mode, is_correct, response_ms,
         days_since_last, stability_before, past_accuracy, streak_before, word_len, predicted_recall, speech_confidence, session_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            user_id,
            entry["timestamp"],
            entry["word_id"],
            entry["track"],
            entry["skill"],
            entry["mode"],
            entry["is_correct"],
            entry["response_ms"],
            entry["days_since_last"],
            entry["stability_before"],
            entry["past_accuracy"],
            entry["streak_before"],
            entry["word_len"],
            entry["predicted_recall"],
            entry.get("speech_confidence"),
            entry.get("session_id"),
        ),
    )
    conn.commit()
    conn.close()


def get_all_review_logs(user_id: str) -> List[Dict[str, Any]]:
    conn = get_conn()
    rows = conn.execute(
        "SELECT * FROM review_logs WHERE user_id = ? ORDER BY id ASC",
        (user_id,),
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def record_unit_completion(
    user_id: str,
    day_key: Optional[str],
    track: str,
    week: int,
    day: int,
    accuracy: int,
    xp: int,
    duration_sec: int,
) -> Dict[str, Any]:
    conn = get_conn()
    today = local_today_str()
    if day_key:
        conn.execute(
            """
            INSERT INTO completed_days (user_id, day_key, track, week, day, completed_at, accuracy, xp, duration_sec)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, day_key) DO UPDATE SET
                completed_at = excluded.completed_at,
                accuracy = MAX(completed_days.accuracy, excluded.accuracy),
                xp = excluded.xp,
                duration_sec = excluded.duration_sec
            """,
            (user_id, day_key, track, week, day, today, accuracy, xp, duration_sec),
        )

    conn.execute(
        """
        INSERT INTO daily_checkins (user_id, date_str, units_completed, xp_earned)
        VALUES (?, ?, 1, ?)
        ON CONFLICT(user_id, date_str) DO UPDATE SET
            units_completed = daily_checkins.units_completed + 1,
            xp_earned = daily_checkins.xp_earned + excluded.xp_earned
        """,
        (user_id, today, xp),
    )
    conn.commit()
    conn.close()
    return get_progress_summary(user_id)


def xp_needed_for_level(level: int) -> int:
    """每一級所需經驗值遞增，避免太快累積過多休息一天券。"""
    lv = max(1, int(level))
    return 150 + 50 * (lv - 1) + 25 * ((lv - 1) ** 2)


def compute_reward_state(total_xp: int, used_passes: int, rested_today: bool) -> Dict[str, Any]:
    remaining_xp = max(0, int(total_xp))
    level = 1
    while remaining_xp >= xp_needed_for_level(level):
        remaining_xp -= xp_needed_for_level(level)
        level += 1
    next_level_xp = xp_needed_for_level(level)
    earned_passes = max(0, level - 1)
    available_passes = max(0, earned_passes - int(used_passes))
    return {
        "level": level,
        "current_level_xp": remaining_xp,
        "next_level_xp": next_level_xp,
        "level_progress_pct": round((remaining_xp / max(1, next_level_xp)) * 100, 1),
        "earned_passes": earned_passes,
        "used_passes": int(used_passes),
        "available_passes": available_passes,
        "rested_today": bool(rested_today),
    }


def get_progress_summary(user_id: str) -> Dict[str, Any]:
    prof_conn = get_conn()
    tz_row = prof_conn.execute("SELECT timezone FROM user_profile WHERE user_id = ?", (user_id,)).fetchone()
    tz_name = tz_row["timezone"] if tz_row and tz_row["timezone"] else "Asia/Taipei"
    prof_conn.close()

    conn = get_conn()
    completed_rows = conn.execute(
        "SELECT * FROM completed_days WHERE user_id = ?", (user_id,)
    ).fetchall()
    checkin_rows = conn.execute(
        "SELECT * FROM daily_checkins WHERE user_id = ? ORDER BY date_str DESC", (user_id,)
    ).fetchall()
    rest_rows = conn.execute(
        "SELECT date_str FROM rest_days WHERE user_id = ?", (user_id,)
    ).fetchall()
    xp_row = conn.execute(
        "SELECT COALESCE(SUM(xp_earned), 0) AS total_xp FROM daily_checkins WHERE user_id = ?",
        (user_id,),
    ).fetchone()
    log_rows = conn.execute(
        "SELECT timestamp, word_id FROM review_logs WHERE user_id = ?",
        (user_id,),
    ).fetchall()
    claimed_echo_rows = conn.execute(
        "SELECT ref_key FROM points_ledger WHERE user_id = ? AND reason = 'weekly_echo'",
        (user_id,),
    ).fetchall()
    conn.close()
    claimed_echo_weeks = [r["ref_key"].replace("weekly_echo:", "") for r in claimed_echo_rows if r["ref_key"]]

    completed_days = {r["day_key"]: dict(r) for r in completed_rows}
    checkins = {r["date_str"]: dict(r) for r in checkin_rows}
    rest_dates = {r["date_str"] for r in rest_rows}

    # 依使用者真實時區統計每日練習單字數與本週（週一至週日）不重複練習單字數
    tz_obj = ZoneInfo(tz_name) if tz_name else ZoneInfo("Asia/Taipei")
    words_by_date: Dict[str, Set[str]] = {}
    for lr in log_rows:
        try:
            dt = datetime.fromisoformat(lr["timestamp"])
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            ds = dt.astimezone(tz_obj).strftime("%Y-%m-%d")
        except Exception:
            ds = str(lr["timestamp"])[:10]
        words_by_date.setdefault(ds, set()).add(lr["word_id"])

    local_now = _local_now(tz_name)
    today = local_now.strftime("%Y-%m-%d")
    week_start = (local_now - timedelta(days=local_now.weekday())).strftime("%Y-%m-%d")
    weekly_words_set: Set[str] = set()
    for ds, wset in words_by_date.items():
        if ds >= week_start:
            weekly_words_set.update(wset)

    calendar_days: Dict[str, Dict[str, Any]] = {}
    all_dates = set(checkins.keys()) | rest_dates | set(words_by_date.keys())
    for ds in sorted(all_dates):
        c = checkins.get(ds, {})
        calendar_days[ds] = {
            "units": int(c.get("units_completed", 0)),
            "xp": int(c.get("xp_earned", 0)),
            "is_rest": ds in rest_dates,
            "words": len(words_by_date.get(ds, set())),
        }

    today_units = checkins.get(today, {}).get("units_completed", 0)
    total_xp = int(xp_row["total_xp"]) if xp_row else 0
    pts_summary = get_points_summary(user_id)
    points_balance = pts_summary["points_balance"]
    rested_today = today in rest_dates

    streak = 0
    cursor = local_now
    today_str = cursor.strftime("%Y-%m-%d")
    if today_str not in checkins and today_str not in rest_dates:
        cursor = cursor - timedelta(days=1)
    while True:
        ds = cursor.strftime("%Y-%m-%d")
        if ds in checkins or ds in rest_dates:
            streak += 1
            cursor = cursor - timedelta(days=1)
        else:
            break

    # 計算「前一天（或最近一次）鍛鍊時間」，並往前推 3 小時作為每日提醒時間
    last_practice_dt = None
    prev_day_dt = None
    for lr in log_rows:
        try:
            dt = datetime.fromisoformat(lr["timestamp"])
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            ldt = dt.astimezone(tz_obj)
            if last_practice_dt is None or ldt > last_practice_dt:
                last_practice_dt = ldt
            if ldt.strftime("%Y-%m-%d") < today:
                if prev_day_dt is None or ldt > prev_day_dt:
                    prev_day_dt = ldt
        except Exception:
            continue
    anchor_dt = prev_day_dt or last_practice_dt
    if anchor_dt is not None:
        last_practice_time = anchor_dt.strftime("%H:%M")
        rem_dt = anchor_dt - timedelta(hours=3)
        suggested_reminder_time = rem_dt.strftime("%H:%M")
    else:
        last_practice_time = None
        suggested_reminder_time = "19:00"

    # 計算距離最近一次鍛鍊已隔幾天（供長休眠回歸暖身機制使用）
    days_since_last_practice = 0
    if last_practice_dt is not None:
        last_d_str = last_practice_dt.strftime("%Y-%m-%d")
        try:
            days_since_last_practice = max(
                0,
                (datetime.strptime(today, "%Y-%m-%d").date() - datetime.strptime(last_d_str, "%Y-%m-%d").date()).days,
            )
        except ValueError:
            days_since_last_practice = 0

    rewards = compute_reward_state(total_xp, len(rest_dates), rested_today)
    rewards["points_balance"] = points_balance
    rewards["expiring_soon_points"] = pts_summary["expiring_soon_points"]
    rewards["next_expiry_date"] = pts_summary["next_expiry_date"]

    return {
        "completed_days": completed_days,
        "today_units": today_units,
        "total_xp": total_xp,
        "streak": streak,
        "active_days": len(checkins),
        "today_date": today,
        "weekly_words_practiced": len(weekly_words_set),
        "calendar_days": calendar_days,
        "claimed_echo_weeks": claimed_echo_weeks,
        "last_practice_time": last_practice_time,
        "suggested_reminder_time": suggested_reminder_time,
        "days_since_last_practice": days_since_last_practice,
        "rewards": rewards,
    }


def get_or_create_profile(user_id: str) -> Dict[str, Any]:
    conn = get_conn()
    row = conn.execute("SELECT * FROM user_profile WHERE user_id = ?", (user_id,)).fetchone()
    if not row:
        now_iso = utc_now_iso()
        conn.execute(
            """
            INSERT OR IGNORE INTO user_profile (user_id, weekly_pace, timezone, created_at)
            VALUES (?, 10, 'Asia/Taipei', ?)
            """,
            (user_id, now_iso),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM user_profile WHERE user_id = ?", (user_id,)).fetchone()
    conn.close()
    return dict(row)


def set_user_timezone(user_id: str, tz_name: str) -> str:
    cleaned = (tz_name or "").strip()[:60]
    try:
        ZoneInfo(cleaned)
    except Exception:
        cleaned = "Asia/Taipei"
    get_or_create_profile(user_id)
    conn = get_conn()
    conn.execute("UPDATE user_profile SET timezone = ? WHERE user_id = ?", (cleaned, user_id))
    conn.commit()
    conn.close()
    return cleaned


def maybe_promote_pending_pace(user_id: str) -> Optional[int]:
    """若使用者已預約下個週期字數，且目前已完成的週期皆已達 7/7 關（沒有進行中半途的週期），立即升格為新字數。"""
    prof = get_or_create_profile(user_id)
    pending_pace = prof.get("pending_weekly_pace")
    if not pending_pace:
        return None
    tier = resolve_tier(prof)
    gold_left = int(prof.get("gold_accelerated_weeks_left") or 0) if tier == "gold" else None
    if int(pending_pace) not in allowed_paces(tier, gold_left):
        return None

    cur_pace = int(prof.get("weekly_pace") or 10)
    conn = get_conn()
    rows = conn.execute(
        """
        SELECT track, week, COUNT(DISTINCT day) AS done_cnt
        FROM completed_days
        WHERE user_id = ? AND (pace = ? OR pace IS NULL)
        GROUP BY track, week
        """,
        (user_id, cur_pace),
    ).fetchall()
    has_full_cycle = any(int(r["done_cnt"]) >= 7 for r in rows)
    has_partial_cycle = any(0 < int(r["done_cnt"]) < 7 for r in rows)
    if has_full_cycle and not has_partial_cycle:
        conn.execute(
            "UPDATE user_profile SET weekly_pace = ?, pending_weekly_pace = NULL WHERE user_id = ?",
            (int(pending_pace), user_id),
        )
        conn.commit()
        conn.close()
        return int(pending_pace)
    conn.close()
    return None


def set_user_pace(user_id: str, pace: int) -> Dict[str, Any]:
    """預約下個週期單字量（本週期維持原進度不歸零；完成本週期 7 關後即自動切換）。"""
    prof = get_or_create_profile(user_id)
    current_pace = int(prof.get("weekly_pace") or 10)
    pending_val = None if int(pace) == current_pace else int(pace)
    conn = get_conn()
    conn.execute("UPDATE user_profile SET pending_weekly_pace = ? WHERE user_id = ?", (pending_val, user_id))
    conn.commit()
    conn.close()
    return get_or_create_profile(user_id)


def save_user_feedback(user_id: str, category: str, message: str) -> int:
    conn = get_conn()
    cur = conn.execute(
        "INSERT INTO user_feedback (user_id, category, message, created_at) VALUES (?, ?, ?, ?)",
        (user_id, category[:30], message[:1000], utc_now_iso()),
    )
    conn.commit()
    fid = cur.lastrowid or 0
    conn.close()
    return int(fid)


def set_user_consent(user_id: str, consented: bool) -> Dict[str, Any]:
    get_or_create_profile(user_id)
    conn = get_conn()
    conn.execute(
        "UPDATE user_profile SET consent_ai_training = ?, consent_at = ? WHERE user_id = ?",
        (1 if consented else 0, utc_now_iso() if consented else None, user_id),
    )
    conn.commit()
    conn.close()
    return get_or_create_profile(user_id)


def grant_points(user_id: str, delta: int, reason: str, ref_key: str) -> bool:
    """冪等發放或扣除點數；正數入帳自動附帶 60 天效期，若 ref_key 已存在則不重複寫入。"""
    now_dt = datetime.now(timezone.utc)
    ttl_days = int(ECON_CONFIG.get("points_ttl_days", 60))
    exp_iso = (now_dt + timedelta(days=ttl_days)).isoformat() if int(delta) > 0 else None
    conn = get_conn()
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO points_ledger (user_id, delta, reason, ref_key, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (user_id, int(delta), reason, ref_key, now_dt.isoformat(), exp_iso),
    )
    conn.commit()
    inserted = cur.rowcount > 0
    conn.close()
    return inserted


def get_points_summary(user_id: str, now: Optional[datetime] = None) -> Dict[str, Any]:
    """採 FIFO（先進先出）計算尚未過期的有效點數餘額、7 天內即將到期點數與最近到期日。"""
    ref = now or datetime.now(timezone.utc)
    soon_cutoff = ref + timedelta(days=7)
    ttl_days = int(ECON_CONFIG.get("points_ttl_days", 60))

    conn = get_conn()
    rows = conn.execute(
        "SELECT delta, created_at, expires_at FROM points_ledger WHERE user_id = ? ORDER BY id ASC",
        (user_id,),
    ).fetchall()
    conn.close()

    batches: List[Dict[str, Any]] = []
    for r in rows:
        d = int(r["delta"])
        if d > 0:
            exp_raw = r["expires_at"]
            exp_dt = None
            if exp_raw:
                try:
                    exp_dt = datetime.fromisoformat(exp_raw)
                    if exp_dt.tzinfo is None:
                        exp_dt = exp_dt.replace(tzinfo=timezone.utc)
                except ValueError:
                    exp_dt = None
            if exp_dt is None:
                try:
                    cdt = datetime.fromisoformat(r["created_at"])
                    if cdt.tzinfo is None:
                        cdt = cdt.replace(tzinfo=timezone.utc)
                    exp_dt = cdt + timedelta(days=ttl_days)
                except Exception:
                    exp_dt = ref + timedelta(days=ttl_days)
            batches.append({"remaining": d, "expires_at": exp_dt})
        elif d < 0:
            need = -d
            for b in batches:
                if b["remaining"] <= 0:
                    continue
                # 僅從當時仍未過期的批次先扣（先進先出）
                take = min(b["remaining"], need)
                b["remaining"] -= take
                need -= take
                if need <= 0:
                    break

    active_batches = [b for b in batches if b["remaining"] > 0 and b["expires_at"] > ref]
    balance = sum(b["remaining"] for b in active_batches)
    expiring_soon = sum(b["remaining"] for b in active_batches if b["expires_at"] <= soon_cutoff)
    next_exp = min((b["expires_at"] for b in active_batches), default=None)
    return {
        "points_balance": int(balance),
        "expiring_soon_points": int(expiring_soon),
        "next_expiry_date": next_exp.strftime("%Y-%m-%d") if next_exp else None,
        "points_ttl_days": ttl_days,
    }


def get_points_balance(user_id: str) -> int:
    return get_points_summary(user_id)["points_balance"]


def get_points_history(user_id: str, limit: int = 10) -> List[Dict[str, Any]]:
    conn = get_conn()
    rows = conn.execute(
        "SELECT id, delta, reason, ref_key, created_at, expires_at FROM points_ledger WHERE user_id = ? ORDER BY id DESC LIMIT ?",
        (user_id, int(limit)),
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def sync_levelup_points(user_id: str, level: int) -> int:
    """確保所有已達成的升級都已冪等發放對應點數，回傳本次新發放的總點數。"""
    gained = 0
    for lv in range(2, max(1, int(level)) + 1):
        pts = levelup_points_reward(lv)
        if pts > 0 and grant_points(user_id, pts, "levelup", f"levelup:{lv}"):
            gained += pts
    return gained


def settle_practice_session(
    user_id: str,
    session_id: Optional[str],
    day_key: Optional[str],
    track: str,
    week: int,
    day: int,
    pace: int,
    part_no: int,
    total_parts: int,
    accuracy: int,
    duration_sec: int,
) -> Dict[str, Any]:
    """伺服端依實際作答紀錄計算 XP（防篡改、防重複結算、重練遞減、每日上限）並自動發放升級點數。"""
    sid = (session_id or "").strip() or f"auto_{secrets.token_urlsafe(10)}"
    profile = get_or_create_profile(user_id)
    today = local_today_str(profile.get("timezone"))
    now_iso = utc_now_iso()

    conn = get_conn()
    existing = conn.execute(
        "SELECT xp_awarded, settled_at FROM practice_sessions WHERE session_id = ? AND user_id = ?",
        (sid, user_id),
    ).fetchone()
    if existing and existing["settled_at"]:
        conn.close()
        return {
            "xp_awarded": int(existing["xp_awarded"]),
            "points_gained": 0,
            "already_settled": True,
            "progress": get_progress_summary(user_id),
        }

    # 依該 session_id 的真實 review_logs 計算答對數；若舊前端尚未帶 session_id，改以安全保底值計算
    log_row = conn.execute(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(is_correct), 0) AS ok_cnt FROM review_logs WHERE user_id = ? AND session_id = ?",
        (user_id, sid),
    ).fetchone()
    logged_total = int(log_row["cnt"]) if log_row else 0
    logged_correct = int(log_row["ok_cnt"]) if log_row else 0

    if logged_total > 0:
        raw_xp = min(
            ECON_CONFIG["max_session_xp"],
            ECON_CONFIG["base_session_xp"] + logged_correct * ECON_CONFIG["xp_per_correct"],
        )
    else:
        # 相容舊版前端尚未傳 session_id：限制最高只能拿單節標準 XP
        est_correct = max(0, min(12, round(12 * max(0, min(100, int(accuracy))) / 100.0)))
        raw_xp = min(
            ECON_CONFIG["max_session_xp"],
            ECON_CONFIG["base_session_xp"] + est_correct * ECON_CONFIG["xp_per_correct"],
        )

    # 同日同 day_key 重練遞減為 20%
    if day_key:
        prev_done = conn.execute(
            "SELECT completed_at FROM completed_days WHERE user_id = ? AND day_key = ?",
            (user_id, day_key),
        ).fetchone()
        if prev_done and prev_done["completed_at"] == today:
            raw_xp = max(10, round(raw_xp * ECON_CONFIG["repeat_day_xp_ratio"]))

    # 每日單元數與 XP 上限（第 2～3 單元給額外動力加碼；超過 3 單元大幅遞減並提醒適度休息）
    today_row = conn.execute(
        "SELECT units_completed, xp_earned FROM daily_checkins WHERE user_id = ? AND date_str = ?",
        (user_id, today),
    ).fetchone()
    today_units_before = int(today_row["units_completed"]) if today_row else 0
    today_units_after = today_units_before + 1
    today_xp = int(today_row["xp_earned"]) if today_row else 0

    bonus_xp = 0
    bonus_points = 0
    rest_reminder = False
    reward_tier = "daily_goal"
    pacing_note = "今日達標！如果還有精神，再多練 1～2 個單元還能領取額外加碼獎勵。"

    if today_units_after in (2, 3):
        bonus_xp = 15
        bonus_points = 5
        raw_xp += bonus_xp
        reward_tier = "momentum_bonus"
        pacing_note = f"手感正熱！今天完成第 {today_units_after} 個單元，額外獲得 +{bonus_xp} 經驗與 +{bonus_points} 點數加碼！"
    elif today_units_after >= 4:
        raw_xp = max(5, round(raw_xp * 0.25))
        reward_tier = "diminished_rest"
        rest_reminder = True
        pacing_note = "今天已經完成超過 3 個單元囉！大腦需要適度休息與睡眠來把記憶寫進長期區，後續獎勵將大幅遞減，明天再回來鍛鍊效果最好。"

    remaining_cap = max(0, ECON_CONFIG["daily_xp_cap"] - today_xp)
    awarded_xp = min(raw_xp, remaining_cap)

    conn.execute(
        """
        INSERT INTO practice_sessions (session_id, user_id, day_key, part_no, settled_at, xp_awarded)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
            settled_at = excluded.settled_at,
            xp_awarded = excluded.xp_awarded
        """,
        (sid, user_id, day_key, int(part_no), now_iso, int(awarded_xp)),
    )

    week_completed = False
    pace_promoted_to: Optional[int] = None
    gold_week_quota_used = False
    if day_key and int(part_no) >= max(1, int(total_parts)):
        conn.execute(
            """
            INSERT INTO completed_days (user_id, day_key, track, week, day, completed_at, accuracy, xp, duration_sec, pace)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, day_key) DO UPDATE SET
                completed_at = excluded.completed_at,
                accuracy = MAX(completed_days.accuracy, excluded.accuracy),
                xp = excluded.xp,
                duration_sec = excluded.duration_sec,
                pace = excluded.pace
            """,
            (user_id, day_key, track, week, day, today, accuracy, awarded_xp, duration_sec, int(pace)),
        )
        done_rows = conn.execute(
            """
            SELECT DISTINCT day FROM completed_days
            WHERE user_id = ? AND track = ? AND week = ? AND (pace = ? OR pace IS NULL)
            """,
            (user_id, track, int(week), int(pace)),
        ).fetchall()
        if len(done_rows) >= 7:
            week_completed = True
            tier = resolve_tier(profile)
            gold_left = int(profile.get("gold_accelerated_weeks_left") or 0)
            # 若金會員剛完成一整個 20/30 字加速週次，消耗本次 1 週體驗額度並於下週自動回到 10 字（白金會員不限週次）
            if tier == "gold" and int(pace) >= 20 and gold_left > 0:
                new_left = max(0, gold_left - 1)
                conn.execute(
                    "UPDATE user_profile SET gold_accelerated_weeks_left = ?, weekly_pace = ?, pending_weekly_pace = NULL WHERE user_id = ?",
                    (new_left, 10 if new_left == 0 else int(pace), user_id),
                )
                if new_left == 0:
                    gold_week_quota_used = True
                    pace_promoted_to = 10
            else:
                pending_pace = profile.get("pending_weekly_pace")
                if pending_pace:
                    if int(pending_pace) in allowed_paces(tier, gold_left):
                        conn.execute(
                            "UPDATE user_profile SET weekly_pace = ?, pending_weekly_pace = NULL WHERE user_id = ?",
                            (int(pending_pace), user_id),
                        )
                        pace_promoted_to = int(pending_pace)

    conn.execute(
        """
        INSERT INTO daily_checkins (user_id, date_str, units_completed, xp_earned)
        VALUES (?, ?, 1, ?)
        ON CONFLICT(user_id, date_str) DO UPDATE SET
            units_completed = daily_checkins.units_completed + 1,
            xp_earned = daily_checkins.xp_earned + excluded.xp_earned
        """,
        (user_id, today, awarded_xp),
    )
    conn.commit()
    conn.close()

    progress = get_progress_summary(user_id)
    points_gained = sync_levelup_points(user_id, progress["rewards"]["level"])
    if bonus_points > 0:
        if grant_points(user_id, bonus_points, "momentum_bonus", f"momentum:{today}:u{today_units_after}"):
            points_gained += bonus_points
    if points_gained > 0:
        progress = get_progress_summary(user_id)
    return {
        "xp_awarded": awarded_xp,
        "bonus_xp": bonus_xp,
        "points_gained": points_gained,
        "today_units": today_units_after,
        "reward_tier": reward_tier,
        "rest_reminder": rest_reminder,
        "pacing_note": pacing_note,
        "week_completed": week_completed,
        "pace_promoted_to": pace_promoted_to,
        "gold_week_quota_used": gold_week_quota_used,
        "already_settled": False,
        "progress": progress,
    }


def claim_weekly_echo_reward(user_id: str, track: str, week: int, pace: int) -> Dict[str, Any]:
    """完成單週 7 天聲波路徑後，領取每週一次的「回音獎勵」（+30 點數 ＋ +60 經驗）。"""
    profile = get_or_create_profile(user_id)
    today = local_today_str(profile.get("timezone"))
    conn = get_conn()
    done_rows = conn.execute(
        """
        SELECT DISTINCT day FROM completed_days
        WHERE user_id = ? AND track = ? AND week = ? AND pace = ?
        """,
        (user_id, track, int(week), int(pace)),
    ).fetchall()
    done_days = {int(r["day"]) for r in done_rows}
    if len(done_days) < 7:
        conn.close()
        raise ValueError(f"本週已完成 {len(done_days)} / 7 天，走完 7 天聲波路徑即可開啟回音獎勵！")

    ref_key = f"weekly_echo:{track}:p{int(pace)}:w{int(week)}"
    already = conn.execute(
        "SELECT 1 FROM points_ledger WHERE user_id = ? AND ref_key = ?",
        (user_id, ref_key),
    ).fetchone()
    if already:
        conn.close()
        raise ValueError("本週的回音獎勵已經領取過囉，繼續挑戰下一週吧！")

    conn.execute(
        """
        INSERT INTO daily_checkins (user_id, date_str, units_completed, xp_earned)
        VALUES (?, ?, 0, 60)
        ON CONFLICT(user_id, date_str) DO UPDATE SET
            xp_earned = daily_checkins.xp_earned + 60
        """,
        (user_id, today),
    )
    conn.commit()
    conn.close()

    grant_points(user_id, 30, "weekly_echo", ref_key)
    progress = get_progress_summary(user_id)
    lv_pts = sync_levelup_points(user_id, progress["rewards"]["level"])
    if lv_pts > 0:
        progress = get_progress_summary(user_id)
    return {
        "status": "ok",
        "xp_gained": 60,
        "points_gained": 30 + lv_pts,
        "message": "🎉 恭喜完成整週聲波鍛鍊！獲得「週回音獎勵」+60 經驗與 +30 點數！",
        "progress": progress,
    }


def redeem_gold_week(user_id: str, weeks: int = 1) -> Dict[str, Any]:
    """以點數兌換金會員週數（1 週 = 7 天，滾動 30 天最多兌換 1 週，不可囤積多週）。"""
    weeks = int(weeks)
    if weeks != 1:
        raise ValueError("每次固定兌換 1 週（7 天）金會員")
    days = weeks * ECON_CONFIG["gold_week_days"]

    profile = get_or_create_profile(user_id)
    now = datetime.now(timezone.utc)
    tier = resolve_tier(profile, now)
    if tier == TIER_PLATINUM:
        raise ValueError("您目前為白金會員，無須消耗點數兌換金會員")

    cost = weeks * ECON_CONFIG["points_per_gold_week"]
    balance = get_points_balance(user_id)
    if balance < cost:
        raise ValueError(f"點數不足（需要 {cost} 點，目前持有 {balance} 點）")

    # 檢查滾動 30 天兌換上限（最多 1 週）
    since_30d = (now - timedelta(days=30)).isoformat()
    conn = get_conn()
    redeem_row = conn.execute(
        """
        SELECT COUNT(*) AS cnt
        FROM points_ledger
        WHERE user_id = ? AND reason = 'redeem_gold' AND created_at >= ?
        """,
        (user_id, since_30d),
    ).fetchone()
    redeemed_weeks_30d = int(redeem_row["cnt"]) if redeem_row else 0
    if redeemed_weeks_30d + weeks > ECON_CONFIG["max_redeem_weeks_30d"]:
        conn.close()
        raise ValueError(f"每 30 天內最多兌換 {ECON_CONFIG['max_redeem_weeks_30d']} 週金會員，避免過度兌換（近期已兌換過）")

    # 檢查囤積上限（不可在金會員尚未到期前重複囤積多週）
    current_gold = None
    if profile.get("gold_until"):
        try:
            current_gold = datetime.fromisoformat(profile["gold_until"])
            if current_gold.tzinfo is None:
                current_gold = current_gold.replace(tzinfo=timezone.utc)
        except ValueError:
            current_gold = None
    if current_gold and current_gold > now:
        conn.close()
        raise ValueError("您目前仍在金會員效期內，請於到期後再兌換下一週")
    new_gold = now + timedelta(days=days)

    ref_key = f"redeem_gold:{now.isoformat()}:{secrets.token_hex(4)}"
    conn.execute(
        """
        INSERT INTO points_ledger (user_id, delta, reason, ref_key, created_at)
        VALUES (?, ?, 'redeem_gold', ?, ?)
        """,
        (user_id, -cost, ref_key, now.isoformat()),
    )
    conn.execute(
        "UPDATE user_profile SET gold_until = ?, gold_accelerated_weeks_left = ? WHERE user_id = ?",
        (new_gold.isoformat(), weeks, user_id),
    )
    conn.commit()
    conn.close()

    return {
        "redeemed_weeks": weeks,
        "redeemed_days": days,
        "points_spent": cost,
        "points_balance": get_points_balance(user_id),
        "gold_until": new_gold.isoformat(),
    }


def use_rest_day_pass(user_id: str) -> Dict[str, Any]:
    summary = get_progress_summary(user_id)
    rewards = summary["rewards"]
    profile = get_or_create_profile(user_id)
    today = local_today_str(profile.get("timezone"))
    if rewards["rested_today"]:
        raise ValueError("今天已經使用過休息一天券了，連勝已受保護！")
    if summary["today_units"] > 0:
        raise ValueError("您今天已經完成訓練達標，不需要消耗休息券喔！")
    if rewards["available_passes"] <= 0:
        raise ValueError("目前沒有可用的休息一天券，繼續累積經驗值升級即可獲得！")

    now = datetime.now(timezone.utc).isoformat()
    conn = get_conn()
    conn.execute(
        "INSERT OR IGNORE INTO rest_days (user_id, date_str, created_at) VALUES (?, ?, ?)",
        (user_id, today, now),
    )
    conn.commit()
    conn.close()
    return get_progress_summary(user_id)


def get_user_strategy_id(user_id: str) -> str:
    conn = get_conn()
    row = conn.execute(
        "SELECT strategy_id FROM user_settings WHERE user_id = ?", (user_id,)
    ).fetchone()
    conn.close()
    return row["strategy_id"] if row else "balanced"


def set_user_strategy_id(user_id: str, strategy_id: str) -> None:
    conn = get_conn()
    conn.execute(
        """
        INSERT INTO user_settings (user_id, strategy_id)
        VALUES (?, ?)
        ON CONFLICT(user_id) DO UPDATE SET strategy_id = excluded.strategy_id
        """,
        (user_id, strategy_id),
    )
    conn.commit()
    conn.close()
