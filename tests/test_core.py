"""
LexiPulse 核心功能與資安防護自動化測試
執行方式：
  .venv/bin/python -m unittest discover -s tests -v
  (若安裝 pytest 亦可直接執行 .venv/bin/pytest -v)
"""
import io
import os
import struct
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import MagicMock

os.environ["LEXIPULSE_SKIP_WHISPER_WARMUP"] = "1"

import ml.database as db
from ml.whisper_asr import validate_audio_magic
import server


def _make_wav_bytes(duration_frames: int = 8000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(struct.pack("<" + "h" * duration_frames, *([0] * duration_frames)))
    return buf.getvalue()


class LexiPulseCoreTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._orig_db_path = db.DB_PATH
        cls._tmpdir = tempfile.TemporaryDirectory()
        db.DB_PATH = Path(cls._tmpdir.name) / "test_lexipulse.db"
        server.bootstrap_resources(warmup_whisper=False)

    @classmethod
    def tearDownClass(cls):
        db.DB_PATH = cls._orig_db_path
        db._SEEDED_USERS.clear()
        cls._tmpdir.cleanup()

    def test_sanitize_user_id_no_guest_fallback(self):
        self.assertIsNone(server.sanitize_user_id(None))
        self.assertIsNone(server.sanitize_user_id(""))
        self.assertIsNone(server.sanitize_user_id("!!!"))
        self.assertIsNone(server.sanitize_user_id("abc"))
        self.assertEqual(server.sanitize_user_id("usr_k99r5mlo"), "usr_k99r5mlo")
        self.assertEqual(server.sanitize_user_id("usr_abc!@#123"), "usr_abc123")

    def test_progressive_xp_curve_and_rewards(self):
        curve = [db.xp_needed_for_level(lv) for lv in range(1, 7)]
        self.assertEqual(curve, [150, 225, 350, 525, 750, 1025])
        # 嚴格遞增，避免快速刷取大量休息券
        for a, b in zip(curve, curve[1:]):
            self.assertGreater(b, a)

        r0 = db.compute_reward_state(0, 0, False)
        self.assertEqual(r0["level"], 1)
        self.assertEqual(r0["available_passes"], 0)

        r2 = db.compute_reward_state(400, 1, False)
        self.assertEqual(r2["level"], 3)
        self.assertEqual(r2["earned_passes"], 2)
        self.assertEqual(r2["available_passes"], 1)

    def test_streak_and_rest_day_pass_protection(self):
        uid = "usr_test_streak_01"
        db.ensure_user_seeded(uid, server.DATASETS)
        # 寫入昨天打卡紀錄（200 XP -> Lv.2，有 1 張休息券，且今日尚未打卡）
        conn = db.get_conn()
        from datetime import datetime, timedelta
        yesterday = (datetime.now() - timedelta(days=1)).strftime("%Y-%m-%d")
        conn.execute(
            "INSERT INTO daily_checkins (user_id, date_str, units_completed, xp_earned) VALUES (?, ?, 1, 200)",
            (uid, yesterday),
        )
        conn.commit()
        conn.close()

        before = db.get_progress_summary(uid)
        self.assertEqual(before["streak"], 1)
        self.assertEqual(before["rewards"]["available_passes"], 1)

        after = db.use_rest_day_pass(uid)
        self.assertTrue(after["rewards"]["rested_today"])
        self.assertEqual(after["rewards"]["available_passes"], 0)
        self.assertEqual(after["streak"], 2)

        # 重複使用同一天必須被擋下
        with self.assertRaises(ValueError):
            db.use_rest_day_pass(uid)

    def test_session_token_roundtrip_and_401_guard(self):
        uid = "usr_cookie_test_01"
        token = db.create_session_token(uid)
        self.assertGreaterEqual(len(token), 32)
        self.assertEqual(db.resolve_session_token(token), uid)
        self.assertIsNone(db.resolve_session_token("invalid_token_value_123456"))

        # 缺少 Cookie 應回傳 401
        req = MagicMock()
        req.cookies = {}
        with self.assertRaises(server.HTTPException) as ctx:
            server.require_user_id(req)
        self.assertEqual(ctx.exception.status_code, 401)

    def test_audio_magic_bytes_validation(self):
        self.assertTrue(validate_audio_magic(_make_wav_bytes()))
        self.assertTrue(validate_audio_magic(b"\x1a\x45\xdf\xa3" + b"\x00" * 20))
        self.assertTrue(validate_audio_magic(b"OggS" + b"\x00" * 20))
        self.assertFalse(validate_audio_magic(b"<html>not audio</html>"))
        self.assertFalse(validate_audio_magic(b"short"))

    def test_rate_limiter_enforces_limit(self):
        key = "test_bucket_unit"
        server.check_rate_limit(key, max_calls=2, window_sec=60.0)
        server.check_rate_limit(key, max_calls=2, window_sec=60.0)
        with self.assertRaises(server.HTTPException) as ctx:
            server.check_rate_limit(key, max_calls=2, window_sec=60.0)
        self.assertEqual(ctx.exception.status_code, 429)

    def test_healthz_and_review_submission(self):
        h = server.health_check()
        self.assertEqual(h["status"], "ok")
        self.assertEqual(h["db"], "ok")
        self.assertGreater(h["words"], 0)

        uid = "usr_review_test_01"
        first_word_id = server.ALL_WORDS[0]["id"]
        payload = server.ReviewSubmission(
            word_id=first_word_id,
            skill="讀",
            mode="sentence_cloze",
            is_correct=True,
            response_ms=2400,
        )
        res = server.submit_review(payload=payload, uid=uid)
        self.assertEqual(res["word_id"], first_word_id)
        self.assertGreater(res["stability_after"], 0)

    def test_db_wal_and_indexes_created(self):
        conn = db.get_conn()
        mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
        self.assertEqual(mode.lower(), "wal")
        indexes = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='index'"
            ).fetchall()
        }
        conn.close()
        self.assertIn("idx_review_logs_user_ts", indexes)
        self.assertIn("idx_word_states_user_word", indexes)
        self.assertIn("idx_user_sessions_user", indexes)
        self.assertIn("idx_points_user", indexes)

    def test_entitlements_tier_locks_and_gold_redemption(self):
        uid = "usr_tier_test_01"
        db.get_or_create_profile(uid)
        me = server.get_me(uid=uid)
        self.assertEqual(me["tier"], "silver")
        self.assertEqual(me["allowed_paces"], [10])
        self.assertFalse(me["can_use_azure"])

        # 銀會員切 20 字應回 403 PACE_LOCKED
        with self.assertRaises(server.HTTPException) as ctx:
            server.api_set_pace(server.SetPacePayload(pace=20), uid=uid)
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "PACE_LOCKED")

        # 銀會員切魔鬼模式應回 403 STRATEGY_LOCKED
        with self.assertRaises(server.HTTPException) as ctx2:
            server.select_study_strategy(server.SelectStrategyPayload(strategy_id="intensive"), uid=uid)
        self.assertEqual(ctx2.exception.status_code, 403)
        self.assertEqual(ctx2.exception.detail["code"], "STRATEGY_LOCKED")

        # 冪等發點 300 點 -> 兌換 1 週（7天）金會員（250點） -> 解鎖 20/30 字（但仍不可用 Azure）
        self.assertTrue(db.grant_points(uid, 300, "bonus", "test_bonus_1"))
        self.assertFalse(db.grant_points(uid, 300, "bonus", "test_bonus_1"))
        self.assertEqual(db.get_points_balance(uid), 300)

        redeem_res = server.api_redeem_gold(server.RedeemGoldPayload(weeks=1), uid=uid)
        self.assertEqual(redeem_res["me"]["tier"], "gold")
        self.assertEqual(redeem_res["me"]["points_balance"], 50)
        self.assertEqual(redeem_res["redemption"]["redeemed_days"], 7)
        self.assertIn(20, redeem_res["me"]["allowed_paces"])
        self.assertFalse(redeem_res["me"]["can_use_azure"])

        # 30 天內不可重複兌換第 2 週（防止點數太容易換好幾週）
        db.grant_points(uid, 250, "bonus", "test_bonus_2")
        with self.assertRaises(server.HTTPException) as ctx3:
            server.api_redeem_gold(server.RedeemGoldPayload(weeks=1), uid=uid)
        self.assertEqual(ctx3.exception.status_code, 400)

        # 點數過期後自動從有效餘額扣除
        conn = db.get_conn()
        past_iso = "2020-01-01T00:00:00+00:00"
        conn.execute(
            "INSERT INTO points_ledger (user_id, delta, reason, ref_key, created_at, expires_at) VALUES (?, 999, 'bonus', 'expired_test', ?, ?)",
            (uid, past_iso, past_iso),
        )
        conn.commit()
        conn.close()
        self.assertEqual(db.get_points_balance(uid), 300)

        pace_res = server.api_set_pace(server.SetPacePayload(pace=20), uid=uid)
        self.assertEqual(pace_res["me"]["weekly_pace"], 10)
        self.assertEqual(pace_res["me"]["pending_weekly_pace"], 20)
        self.assertEqual(pace_res["me"]["gold_accelerated_weeks_left"], 1)

        # 完成第 1 週（10字）自動升格為 20字，再完成該週（20字）7 天後消耗金會員 1 週加速額度並自動回到 10 字
        for d in range(1, 8):
            r_w1 = server.complete_unit(
                server.UnitCompletionPayload(session_id=f"g_w1_d{d}", day_key=f"gov_real-p10-w1-d{d}", track="gov_real", week=1, day=d, pace=10, accuracy=90, xp=0, duration_sec=40),
                uid=uid,
            )
        self.assertTrue(r_w1["week_completed"])
        self.assertEqual(r_w1["pace_promoted_to"], 20)

        for d in range(1, 8):
            r_w2 = server.complete_unit(
                server.UnitCompletionPayload(session_id=f"g_w2_d{d}", day_key=f"gov_real-p20-w2-d{d}", track="gov_real", week=2, day=d, pace=20, accuracy=90, xp=0, duration_sec=40),
                uid=uid,
            )
        self.assertTrue(r_w2["gold_week_quota_used"])
        self.assertEqual(r_w2["pace_promoted_to"], 10)
        with self.assertRaises(server.HTTPException) as ctx4:
            server.api_set_pace(server.SetPacePayload(pace=20), uid=uid)
        self.assertEqual(ctx4.exception.status_code, 403)

    def test_server_side_xp_anti_tamper_and_idempotency(self):
        uid = "usr_xp_guard_01"
        db.ensure_user_seeded(uid, server.DATASETS)
        sid = "ses_unit_test_001"
        wid = server.ALL_WORDS[0]["id"]
        # 送 2 筆真實作答（2 對）
        for _ in range(2):
            server.submit_review(
                server.ReviewSubmission(word_id=wid, skill="讀", mode="en_to_zh", is_correct=True, response_ms=2000, session_id=sid),
                uid=uid,
            )
        # 前端嘗試篡改 xp=5000，伺服端應忽略並只依真實 2 題計算 (30 + 2*10 = 50)
        res1 = server.complete_unit(
            server.UnitCompletionPayload(session_id=sid, day_key="gov_real-p10-w1-d1", track="gov_real", week=1, day=1, pace=10, accuracy=100, xp=5000, duration_sec=60),
            uid=uid,
        )
        self.assertEqual(res1["xp_awarded"], 50)
        self.assertFalse(res1["already_settled"])

        # 重送同一個 session_id 應冪等不重複發 XP
        res2 = server.complete_unit(
            server.UnitCompletionPayload(session_id=sid, day_key="gov_real-p10-w1-d1", track="gov_real", week=1, day=1, pace=10, accuracy=100, xp=5000, duration_sec=60),
            uid=uid,
        )
        self.assertTrue(res2["already_settled"])
        self.assertEqual(res2["progress"]["total_xp"], 50)

    def test_phonetic_tolerant_grading_20_cases(self):
        from ml.phonetic_grader import grade_spoken_attempt

        # 20 組真實易誤殺口說語料（同音字、縮寫、冠詞缺漏、微弱尾音、多候選）皆應通過
        pass_cases = [
            ("their right to write", ["there write two right"]),
            ("we don't hear it here", ["we do not here it hear"]),
            ("she advocated stricter rules", ["she advocate stricter rule"]),
            ("the committee reached a consensus", ["committee reach consensus"]),
            ("please submit the invoice", ["please submit invoice"]),
            ("it's too late for four items", ["it is two late four for item"]),
            ("they knew the new policy", ["they no new policy"]),
            ("i'll wait by the site", ["i will weight buy sight"]),
            ("the principal shared a principle", ["principle share principal"]),
            ("weather affects the effect", ["whether effect affect"]),
            ("we're compliant with the rules", ["we are compliant with rule"]),
            ("the mayor publicly advocated safety", ["mayor publicly advocate safety"]),
            ("they're planning to streamline operations", ["there plan two streamline operation"]),
            ("he's eligible for the grant", ["he is eligible four grant"]),
            ("can't see the sea clearly", ["can not sea see clearly"]),
            ("council offered clear counsel", ["counsel offer clear council"]),
            ("peace of mind is a piece", ["piece of mind is peace"]),
            ("plain view from the plane", ["plane view from plain"]),
            ("role of the roll call", ["roll of role call"]),
            ("consolidate", ["wrong word", "consolidates"]),  # 多候選命中
        ]
        for ref, cands in pass_cases:
            res = grade_spoken_attempt(ref, cands)
            self.assertTrue(res["passed"], f"Expected PASS for ref={ref!r}, cands={cands!r}, got={res}")

        # 完全無關的胡言亂語應失敗
        bad = grade_spoken_attempt("consolidate administrative costs", ["banana orange apple"])
        self.assertFalse(bad["passed"])

    def test_azure_token_locked_for_silver_and_gold(self):
        uid = "usr_azure_gate_01"
        db.get_or_create_profile(uid)
        with self.assertRaises(server.HTTPException) as ctx:
            server.api_issue_azure_token(uid=uid)
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "AZURE_LOCKED")

    def test_bearer_token_auth_and_timezone_support(self):
        uid = "usr_bearer_tz_01"
        token = db.create_session_token(uid)
        req = MagicMock()
        req.cookies = {}
        req.headers = {"authorization": f"Bearer {token}"}
        self.assertEqual(server.require_user_id(req), uid)

        saved_tz = db.set_user_timezone(uid, "America/New_York")
        self.assertEqual(saved_tz, "America/New_York")
        self.assertRegex(db.local_today_str("America/New_York"), r"^\d{4}-\d{2}-\d{2}$")
        # 無效時區安全回退 Asia/Taipei
        self.assertEqual(db.set_user_timezone(uid, "Invalid/Zone"), "Asia/Taipei")

    def test_v4_calendar_feedback_consent_and_platinum_certificate(self):
        uid = "usr_v4_features_01"
        db.ensure_user_seeded(uid, server.DATASETS)

        # 1. 真實日曆與本週練字數
        wid = server.ALL_WORDS[0]["id"]
        server.submit_review(
            server.ReviewSubmission(word_id=wid, skill="聽", mode="listening", is_correct=True, response_ms=1800, session_id="ses_cal_1"),
            uid=uid,
        )
        prog = db.get_progress_summary(uid)
        self.assertRegex(prog["today_date"], r"^\d{4}-\d{2}-\d{2}$")
        self.assertGreaterEqual(prog["weekly_words_practiced"], 1)
        self.assertIn(prog["today_date"], prog["calendar_days"])

        # 2. 會員意見反饋
        fb_res = server.api_submit_feedback(server.FeedbackPayload(category="功能建議", message="希望日曆可以點看每天練了哪些字"), uid=uid)
        self.assertEqual(fb_res["status"], "ok")
        self.assertGreater(fb_res["id"], 0)

        # 3. 學習資料授權同意
        c_on = server.api_set_consent(server.ConsentPayload(consent_ai_training=True), uid=uid)
        self.assertTrue(c_on["me"]["consent_ai_training"])
        c_off = server.api_set_consent(server.ConsentPayload(consent_ai_training=False), uid=uid)
        self.assertFalse(c_off["me"]["consent_ai_training"])

        # 4. 學習成就獎狀（銀會員應被 403 鎖定，白金會員可開啟）
        with self.assertRaises(server.HTTPException) as ctx:
            server.api_get_certificate(uid=uid)
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(ctx.exception.detail["code"], "CERT_LOCKED")

        server.api_dev_set_tier(server.DevSetTierPayload(tier="platinum"), uid=uid)
        cert = server.api_get_certificate(uid=uid)
        self.assertIn("praise", cert)
        self.assertIn("skill_stats", cert)
        self.assertGreaterEqual(cert["total_reviews"], 1)

    def test_auto_strategy_diminishing_rewards_and_weekly_echo(self):
        uid = "usr_v5_echo_01"
        db.ensure_user_seeded(uid, server.DATASETS)

        # 1. 初始未滿 7 天皆為均衡實戰
        s0 = server.compute_auto_strategy(uid)
        self.assertEqual(s0["id"], "balanced")
        self.assertFalse(s0["auto_ready"])

        # 2. 同日連續完成 4 單元：第 2、3 單元給加碼，第 4 單元遞減並提醒休息
        wid = server.ALL_WORDS[0]["id"]
        results = []
        for idx in range(1, 5):
            sid = f"ses_dim_{idx}"
            server.submit_review(
                server.ReviewSubmission(word_id=wid, skill="讀", mode="en_to_zh", is_correct=True, response_ms=1500, session_id=sid),
                uid=uid,
            )
            res = server.complete_unit(
                server.UnitCompletionPayload(
                    session_id=sid, day_key=f"gov_real-p10-w1-d{idx}", track="gov_real", week=1, day=idx, pace=10, accuracy=100, xp=0, duration_sec=60
                ),
                uid=uid,
            )
            results.append(res)

        self.assertEqual(results[0]["reward_tier"], "daily_goal")
        self.assertEqual(results[1]["reward_tier"], "momentum_bonus")
        self.assertEqual(results[1]["bonus_xp"], 15)
        self.assertEqual(results[2]["reward_tier"], "momentum_bonus")
        self.assertEqual(results[3]["reward_tier"], "diminished_rest")
        self.assertTrue(results[3]["rest_reminder"])
        self.assertLess(results[3]["xp_awarded"], results[0]["xp_awarded"])

        # 3. 補齊第 5~7 天後領取週回音獎勵（且不可重複領取）
        with self.assertRaises(server.HTTPException):
            server.api_claim_weekly_echo(server.WeeklyEchoClaimPayload(track="gov_real", week=1, pace=10), uid=uid)

        for d in range(5, 8):
            last_res = server.complete_unit(
                server.UnitCompletionPayload(
                    session_id=f"ses_dim_{d}", day_key=f"gov_real-p10-w1-d{d}", track="gov_real", week=1, day=d, pace=10, accuracy=95, xp=0, duration_sec=60
                ),
                uid=uid,
            )
        self.assertTrue(last_res["week_completed"])
        echo_res = server.api_claim_weekly_echo(server.WeeklyEchoClaimPayload(track="gov_real", week=1, pace=10), uid=uid)
        self.assertEqual(echo_res["xp_gained"], 60)
        self.assertGreaterEqual(echo_res["points_gained"], 30)
        with self.assertRaises(server.HTTPException):
            server.api_claim_weekly_echo(server.WeeklyEchoClaimPayload(track="gov_real", week=1, pace=10), uid=uid)

    def test_production_security_guards_b1_b2_and_admin_key(self):
        uid = "usr_prod_sec_01"
        db.ensure_user_seeded(uid, server.DATASETS)

        # B1: production 環境下 /api/dev/set-tier 必須回傳 404
        old_env = os.environ.get("ECHORECALL_ENV")
        old_key = os.environ.get("ECHORECALL_ADMIN_KEY")
        try:
            os.environ["ECHORECALL_ENV"] = "production"
            os.environ.pop("ECHORECALL_ADMIN_KEY", None)

            with self.assertRaises(server.HTTPException) as ctx_b1:
                server.api_dev_set_tier(server.DevSetTierPayload(tier="platinum"), uid=uid)
            self.assertEqual(ctx_b1.exception.status_code, 404)

            # B2: production 環境下 legacy_user_id 不得接管既有帳號
            req = MagicMock()
            req.cookies = {}
            req.headers = {}
            req.client = MagicMock(host="203.0.113.10")
            req.url = MagicMock(scheme="https")
            resp = MagicMock()
            init_res = server.init_session(req, resp, server.SessionInitPayload(legacy_user_id=uid))
            self.assertFalse(init_res["migrated"])
            self.assertNotEqual(init_res["user_id"], uid)

            # Admin Key 未設定時回 404；設了金鑰後錯金鑰回 403、對金鑰可升白金
            with self.assertRaises(server.HTTPException) as ctx_ak0:
                server.api_admin_activate_tier(server.AdminActivatePayload(admin_key="secret1234", tier="platinum"), uid=uid)
            self.assertEqual(ctx_ak0.exception.status_code, 404)

            os.environ["ECHORECALL_ADMIN_KEY"] = "my_secret_pass_2026"
            with self.assertRaises(server.HTTPException) as ctx_ak1:
                server.api_admin_activate_tier(server.AdminActivatePayload(admin_key="wrong_pass", tier="platinum"), uid=uid)
            self.assertEqual(ctx_ak1.exception.status_code, 403)

            ok_res = server.api_admin_activate_tier(server.AdminActivatePayload(admin_key="my_secret_pass_2026", tier="platinum"), uid=uid)
            self.assertEqual(ok_res["me"]["tier"], "platinum")
        finally:
            if old_env is None:
                os.environ.pop("ECHORECALL_ENV", None)
            else:
                os.environ["ECHORECALL_ENV"] = old_env
            if old_key is None:
                os.environ.pop("ECHORECALL_ADMIN_KEY", None)
            else:
                os.environ["ECHORECALL_ADMIN_KEY"] = old_key


if __name__ == "__main__":
    unittest.main()
