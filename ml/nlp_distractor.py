"""
NLP 智慧干擾項引擎 (TF-IDF + Cosine Similarity)
-------------------------------------------------------------------------
結合兩種 NLP 特徵空間：
  1. 語意特徵 (Word TF-IDF on English Definition + Exam Sentence)
  2. 字形拼寫特徵 (Character 2~4-gram TF-IDF on Word Spelling)
計算所有單字之間的混合餘弦相似度矩陣 (Hybrid Cosine Similarity Matrix)，
並依據使用者對該單字的記憶穩定度 (Stability) 動態調整干擾項難度：
  - 初學期 (S < 2.5天)：挑選語意距離較遠的選項，幫助建立清晰概念邊界。
  - 進階期 (S >= 2.5天)：挑選高餘弦相似度的近義／形似陷阱字，模擬高考實戰！
"""
from typing import Any, Dict, List

import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics.pairwise import cosine_similarity


class NLPDistractorEngine:
    def __init__(self, words: List[Dict[str, Any]]) -> None:
        self.words = words
        self.id_to_idx: Dict[str, int] = {w["id"]: i for i, w in enumerate(words)}
        self.sim_matrix = np.zeros((len(words), len(words)), dtype=np.float64)
        self._fit()

    def _fit(self) -> None:
        if len(self.words) < 2:
            return

        # 1. 語意向量：結合英英釋義 + 詞性 + 原句語境
        sem_docs = [
            f"{w.get('pos', '')} {w.get('enHint', '')} {w.get('sentence', '')}"
            for w in self.words
        ]
        sem_vec = TfidfVectorizer(stop_words="english", ngram_range=(1, 2), max_features=1200)
        X_sem = sem_vec.fit_transform(sem_docs)
        sim_sem = cosine_similarity(X_sem)

        # 2. 字形拼寫向量：char 2-4 gram，捕捉 auction/audition、persecute/prosecute 等形似干擾
        char_docs = [w.get("word", "").lower() for w in self.words]
        char_vec = TfidfVectorizer(analyzer="char_wb", ngram_range=(2, 4))
        X_char = char_vec.fit_transform(char_docs)
        sim_char = cosine_similarity(X_char)

        # 混合權重：65% 語意相似度 + 35% 字形相似度
        self.sim_matrix = 0.65 * sim_sem + 0.35 * sim_char
        np.fill_diagonal(self.sim_matrix, -1.0)

    def pick_adaptive_distractors(
        self,
        word_id: str,
        stability_days: float = 1.0,
        k: int = 3,
        strategy_id: str = "balanced",
    ) -> List[Dict[str, Any]]:
        idx = self.id_to_idx.get(word_id)
        if idx is None or len(self.words) <= k:
            return []

        target = self.words[idx]
        scores = self.sim_matrix[idx]

        # 優先同軌道候選字
        same_track_indices = [
            i for i, w in enumerate(self.words)
            if i != idx and w.get("track") == target.get("track")
        ]
        if len(same_track_indices) < k:
            same_track_indices = [i for i in range(len(self.words)) if i != idx]

        # 依相似度由高到低排序
        ranked = sorted(same_track_indices, key=lambda i: float(scores[i]), reverse=True)
        rng = np.random.default_rng()

        if strategy_id == "conservative":
            # 基礎模式：固定從語意/字形距離最遠的後 40% 選字，避免混淆建立信心
            tail_start = max(0, int(len(ranked) * 0.6))
            pool = ranked[tail_start:]
            if len(pool) < k:
                pool = ranked[-k:]
            chosen = list(rng.choice(pool, size=min(k, len(pool)), replace=False))
            level = "easy_distinct"
        elif strategy_id == "intensive" or stability_days >= 2.5:
            # 魔鬼考場模式（或高穩定度）：直接從最相似的前 4~5 個陷阱字中挑選
            top_n = 4 if strategy_id == "intensive" else 6
            pool = ranked[: max(k, top_n)]
            chosen = list(rng.choice(pool, size=min(k, len(pool)), replace=False))
            level = "hard_semantic_trap"
        else:
            # 均衡模式（初學階段）：從中段相似度挑選，既不會太離譜也不至於過早陷入混淆
            mid_start = max(0, int(len(ranked) * 0.3))
            mid_end = max(mid_start + k, int(len(ranked) * 0.75))
            pool = ranked[mid_start:mid_end]
            if len(pool) < k:
                pool = ranked[mid_start:]
            chosen = list(rng.choice(pool, size=min(k, len(pool)), replace=False))
            level = "medium_adaptive"

        return [
            {
                "id": self.words[i]["id"],
                "word": self.words[i]["word"],
                "blankWord": self.words[i].get("blankWord", self.words[i]["word"]),
                "pos": self.words[i]["pos"],
                "phonetic": self.words[i].get("phonetic", ""),
                "zh": self.words[i]["zh"],
                "cosine_similarity": round(float(scores[i]), 3),
                "selection_strategy": level,
            }
            for i in chosen
        ]

    def get_top_similar_pairs(self, limit: int = 8) -> List[Dict[str, Any]]:
        """輸出語意／字形相似度最高的代表詞對，供專題儀表板展示 NLP 向量檢索效果。"""
        pairs = []
        n = len(self.words)
        for i in range(n):
            for j in range(i + 1, n):
                sim = float(self.sim_matrix[i, j])
                if sim > 0.12:
                    pairs.append((sim, i, j))
        pairs.sort(key=lambda x: x[0], reverse=True)
        out = []
        for sim, i, j in pairs[:limit]:
            out.append(
                {
                    "word_a": self.words[i]["word"],
                    "zh_a": self.words[i]["zh"].split("；")[0],
                    "word_b": self.words[j]["word"],
                    "zh_b": self.words[j]["zh"].split("；")[0],
                    "cosine_similarity": round(sim, 3),
                }
            )
        return out
