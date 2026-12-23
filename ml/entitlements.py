"""
EchoRecall 會員分級（銀 / 金 / 白金）與獎勵經濟設定中心
-------------------------------------------------------------------------
所有權益判定、可選每週單字量、難度策略權限與點數經濟數值集中於此，
確保伺服端為唯一權威來源，且便於後續調整。
"""
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

# -------------------- 會員等級常數 --------------------
TIER_SILVER = "silver"
TIER_GOLD = "gold"
TIER_PLATINUM = "platinum"

TIER_LABELS = {
    TIER_SILVER: "銀",
    TIER_GOLD: "金",
    TIER_PLATINUM: "白金",
}

ALL_PACES = (10, 20, 30)

# -------------------- 獎勵經濟設定（可集中調參） --------------------
ECON_CONFIG = {
    "points_ttl_days": 60,            # 點數自獲得日起 60 天有效（逾期自動失效，防止無限囤積）
    "points_per_gold_week": 250,      # 250 點兌換 1 週（7 天）金會員（需約 2~3 週穩定鍛鍊）
    "gold_week_days": 7,              # 每次兌換固定以 1 週（7 天）為單位，配合每週字數切換
    "max_redeem_weeks_30d": 1,        # 滾動 30 天最多兌換 1 週，避免太容易換到好幾週
    "max_gold_bank_days": 7,          # 金會員剩餘效期上限 7 天（不可囤積多週）
    "daily_xp_cap": 600,              # 每日 XP 上限（防刷分）
    "repeat_day_xp_ratio": 0.2,       # 同日同 day_key 重練只給 20% XP
    "base_session_xp": 30,            # 單節完成基礎 XP
    "xp_per_correct": 10,             # 每答對一題 XP
    "max_session_xp": 200,            # 單節 XP 上限（不隨 20/30 字無限放大）
}


def levelup_points_reward(new_level: int) -> int:
    """每次升至新等級（Lv >= 2）發放的點數：30 + 5 * (new_level - 2)。"""
    if new_level < 2:
        return 0
    return 30 + 5 * (new_level - 2)


def _parse_utc(iso_str: Optional[str]) -> Optional[datetime]:
    if not iso_str:
        return None
    try:
        dt = datetime.fromisoformat(iso_str)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def resolve_tier(profile: Dict[str, Any], now: Optional[datetime] = None) -> str:
    """依 UTC 時間戳即時判定有效等級：白金 > 金 > 銀。"""
    ref = now or datetime.now(timezone.utc)
    plat_until = _parse_utc(profile.get("platinum_until"))
    if plat_until and plat_until > ref:
        return TIER_PLATINUM
    gold_until = _parse_utc(profile.get("gold_until"))
    if gold_until and gold_until > ref:
        return TIER_GOLD
    return TIER_SILVER


def allowed_paces(tier: str, gold_accelerated_weeks_left: Optional[int] = None) -> List[int]:
    if tier == TIER_PLATINUM:
        return [10, 20, 30]
    if tier == TIER_GOLD:
        if gold_accelerated_weeks_left is None or int(gold_accelerated_weeks_left) > 0:
            return [10, 20, 30]
        return [10]
    return [10]


def allowed_strategies(tier: str) -> List[str]:
    if tier in (TIER_GOLD, TIER_PLATINUM):
        return ["conservative", "balanced", "intensive"]
    return ["conservative", "balanced"]


def can_use_azure(tier: str) -> bool:
    return tier == TIER_PLATINUM


def can_download_certificate(tier: str) -> bool:
    """學習成就獎狀與完整診斷報表僅限付費白金會員下載。"""
    return tier == TIER_PLATINUM


def effective_pace(requested_pace: int, tier: str, gold_accelerated_weeks_left: Optional[int] = None) -> int:
    """若會員到期或金會員 1 週加速額度已用畢，自動降回允許範圍（不刪進度）。"""
    paces = allowed_paces(tier, gold_accelerated_weeks_left)
    if requested_pace in paces:
        return requested_pace
    return paces[0]


def effective_strategy(requested_strategy: str, tier: str) -> str:
    allowed = allowed_strategies(tier)
    if requested_strategy in allowed:
        return requested_strategy
    return "balanced"


def build_entitlements_view(profile: Dict[str, Any], now: Optional[datetime] = None) -> Dict[str, Any]:
    tier = resolve_tier(profile, now)
    gold_weeks_raw = profile.get("gold_accelerated_weeks_left")
    gold_weeks_left = int(gold_weeks_raw) if gold_weeks_raw is not None else (1 if tier == TIER_GOLD else 0)
    stored_pace = int(profile.get("weekly_pace") or 10)
    active_pace = effective_pace(stored_pace, tier, gold_weeks_left)
    pending_raw = profile.get("pending_weekly_pace")
    pending_pace = int(pending_raw) if pending_raw else None
    avail_paces = allowed_paces(tier, gold_weeks_left)
    if pending_pace and pending_pace not in avail_paces:
        pending_pace = None
    return {
        "tier": tier,
        "tier_label": TIER_LABELS.get(tier, "銀"),
        "gold_until": profile.get("gold_until"),
        "gold_accelerated_weeks_left": gold_weeks_left if tier == TIER_GOLD else 0,
        "platinum_until": profile.get("platinum_until"),
        "weekly_pace": active_pace,
        "pending_weekly_pace": pending_pace,
        "stored_weekly_pace": stored_pace,
        "pace_downgraded": active_pace != stored_pace,
        "allowed_paces": avail_paces,
        "allowed_strategies": allowed_strategies(tier),
        "can_use_azure": can_use_azure(tier),
        "can_download_certificate": can_download_certificate(tier),
        "can_redeem_gold": tier != TIER_PLATINUM,
        "consent_ai_training": bool(profile.get("consent_ai_training")),
        "timezone": profile.get("timezone") or "Asia/Taipei",
    }
