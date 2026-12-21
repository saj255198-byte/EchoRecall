"""
寬鬆音素／可理解度口說評分引擎 (WP4.4)
-------------------------------------------------------------------------
參考多鄰國「以可理解度（Intelligibility）為核心」的評分理念：
  1. 忽略大小寫、標點與常見冠詞差異（a / an / the）
  2. 展開常見英文縮寫（don't -> do not, it's -> it is, we'll -> we will）
  3. 容忍常見同音異字（their/there/they're, right/write, hear/here, two/to/too...）
  4. 容忍單複數／過去式微弱尾音（-s, -es, -ed, -ing）與輕微音近差異（近似音素編碼）
  5. 支援多候選辨識結果（alternatives），取最高分
"""
import re
from typing import Any, Dict, List, Sequence

CONTRACTIONS = {
    "i'm": "i am",
    "you're": "you are",
    "we're": "we are",
    "they're": "they are",
    "he's": "he is",
    "she's": "she is",
    "it's": "it is",
    "that's": "that is",
    "there's": "there is",
    "don't": "do not",
    "doesn't": "does not",
    "didn't": "did not",
    "won't": "will not",
    "can't": "cannot",
    "cannot": "can not",
    "couldn't": "could not",
    "shouldn't": "should not",
    "wouldn't": "would not",
    "isn't": "is not",
    "aren't": "are not",
    "wasn't": "was not",
    "weren't": "were not",
    "haven't": "have not",
    "hasn't": "has not",
    "i'll": "i will",
    "we'll": "we will",
    "they'll": "they will",
    "i've": "i have",
    "we've": "we have",
}

HOMOPHONE_GROUPS = [
    {"to", "too", "two"},
    {"there", "their", "theyre"},
    {"write", "right", "rite"},
    {"hear", "here"},
    {"no", "know"},
    {"new", "knew"},
    {"see", "sea"},
    {"meet", "meat"},
    {"for", "four"},
    {"by", "buy", "bye"},
    {"wait", "weight"},
    {"peace", "piece"},
    {"plain", "plane"},
    {"role", "roll"},
    {"cite", "site", "sight"},
    {"principal", "principle"},
    {"compliment", "complement"},
    {"council", "counsel"},
    {"affect", "effect"},
    {"weather", "whether"},
]

HOMOPHONE_MAP: Dict[str, str] = {}
for idx, grp in enumerate(HOMOPHONE_GROUPS):
    canonical = f"__hp{idx}__"
    for w in grp:
        HOMOPHONE_MAP[w] = canonical

ARTICLES = {"a", "an", "the"}


def normalize_spoken(text: str) -> List[str]:
    low = (text or "").lower().replace("’", "'").replace("-", " ")
    for k, v in CONTRACTIONS.items():
        low = re.sub(rf"\b{re.escape(k)}\b", v, low)
    cleaned = re.sub(r"[^a-z0-9\s]", " ", low)
    return [tok for tok in cleaned.split() if tok]


def phonetic_key(word: str) -> str:
    """簡化近似音素編碼（類 Metaphone），讓發音相近的拼字映射到相同鍵。"""
    w = re.sub(r"[^a-z]", "", (word or "").lower())
    if not w:
        return ""
    if w in HOMOPHONE_MAP:
        return HOMOPHONE_MAP[w]
    # 常見英文發音群正規化
    replacements = [
        ("ph", "f"), ("gh", "f"), ("ck", "k"), ("qu", "k"),
        ("tion", "shn"), ("sion", "shn"), ("ce", "se"), ("ci", "si"), ("cy", "sy"),
        ("c", "k"), ("z", "s"), ("v", "f"), ("wr", "r"), ("kn", "n"),
    ]
    for src, dst in replacements:
        w = w.replace(src, dst)
    # 壓縮連續重複字元
    out = [w[0]]
    for ch in w[1:]:
        if ch != out[-1]:
            out.append(ch)
    # 保留首音，去除中間母音（保留尾音結構）
    first = out[0]
    rest = "".join(ch for ch in out[1:] if ch not in "aeiouy")
    return first + rest


def _strip_weak_suffix(word: str) -> str:
    for suf in ("ies", "ing", "ed", "es", "s"):
        if len(word) > len(suf) + 2 and word.endswith(suf):
            stem = word[: -len(suf)]
            # 處理英文 CVC 雙寫子音（如 planning -> plann -> plan, stopped -> stopp -> stop）
            if suf in ("ing", "ed") and len(stem) >= 3 and stem[-1] == stem[-2]:
                stem = stem[:-1]
            return stem
    return word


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


def words_phonetically_match(ref_word: str, spk_word: str) -> bool:
    if ref_word == spk_word:
        return True
    if HOMOPHONE_MAP.get(ref_word) and HOMOPHONE_MAP.get(ref_word) == HOMOPHONE_MAP.get(spk_word):
        return True
    if _strip_weak_suffix(ref_word) == _strip_weak_suffix(spk_word):
        return True
    if phonetic_key(ref_word) == phonetic_key(spk_word) and len(ref_word) >= 3:
        return True
    if len(ref_word) >= 4 and _levenshtein(ref_word, spk_word) <= 1:
        return True
    if len(ref_word) >= 7 and _levenshtein(ref_word, spk_word) <= 2:
        return True
    return False


def grade_spoken_attempt(
    reference_text: str,
    candidates: Sequence[str],
    pass_threshold: int = 60,
) -> Dict[str, Any]:
    """對多組候選轉錄結果進行寬鬆可理解度評分，取最佳結果回傳。"""
    ref_tokens = normalize_spoken(reference_text)
    if not ref_tokens:
        return {"score": 0, "passed": False, "best_transcript": "", "matched_words": []}

    # 長句過濾純冠詞對分數的過度懲罰；單字題保留原詞
    eval_tokens = [t for t in ref_tokens if t not in ARTICLES] if len(ref_tokens) >= 4 else ref_tokens
    if not eval_tokens:
        eval_tokens = ref_tokens

    best_res: Dict[str, Any] = {
        "score": 0,
        "passed": False,
        "best_transcript": candidates[0] if candidates else "",
        "matched_words": [{"word": w, "ok": False} for w in eval_tokens],
    }

    for cand in candidates:
        spk_tokens = normalize_spoken(cand)
        if not spk_tokens:
            continue
        matched = []
        hits = 0
        for rw in eval_tokens:
            ok = any(words_phonetically_match(rw, sw) for sw in spk_tokens)
            if ok:
                hits += 1
            matched.append({"word": rw, "ok": ok})
        score = round((hits / len(eval_tokens)) * 100)
        if score >= best_res["score"]:
            best_res = {
                "score": score,
                "passed": score >= pass_threshold,
                "best_transcript": cand,
                "matched_words": matched,
            }

    return best_res
