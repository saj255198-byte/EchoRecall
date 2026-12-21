"""
EchoRecall 離線多口音音檔包建置工具 (WP4.1)
-------------------------------------------------------------------------
用途：
  於建置機／開發端批次呼叫 Azure Neural TTS，將題庫單字、例句與雙人對話
  預先轉為低位元率 MP3 並產出 `static/audio/manifest.json`。
  - Azure 金鑰僅從環境變數讀取（AZURE_SPEECH_KEY / AZURE_SPEECH_REGION），絕不進程式碼。
  - 以文字＋聲優 SHA-256 雜湊比對，未變動項目自動跳過（增量建置）。
  - 支援多國口音（美 US / 英 UK / 澳 AU / 加 CA），TOEIC 軌道自動混搭四國口音。

使用方式：
  AZURE_SPEECH_KEY=xxx AZURE_SPEECH_REGION=eastus .venv/bin/python tools/build_audio_pack.py
  # 僅預覽 manifest 結構而不呼叫 Azure：
  .venv/bin/python tools/build_audio_pack.py --dry-run
"""
import argparse
import hashlib
import json
import os
import sys
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Tuple

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
AUDIO_DIR = BASE_DIR / "static" / "audio"
MANIFEST_PATH = AUDIO_DIR / "manifest.json"

ACCENT_VOICES: Dict[str, List[Tuple[str, str]]] = {
    "US": [("en-US-JennyNeural", "🇺🇸 US"), ("en-US-GuyNeural", "🇺🇸 US")],
    "UK": [("en-GB-SoniaNeural", "🇬🇧 UK"), ("en-GB-RyanNeural", "🇬🇧 UK")],
    "AU": [("en-AU-NatashaNeural", "🇦🇺 AU"), ("en-AU-WilliamNeural", "🇦🇺 AU")],
    "CA": [("en-CA-ClaraNeural", "🇨🇦 CA"), ("en-CA-LiamNeural", "🇨🇦 CA")],
}

TRACK_ACCENT_POOL = {
    "gov_real": ["US", "UK"],
    "toeic_new": ["US", "UK", "AU", "CA"],
}


def _text_hash(voice: str, rate: str, text: str) -> str:
    return hashlib.sha256(f"{voice}|{rate}|{text}".encode("utf-8")).hexdigest()[:16]


def _escape_ssml(text: str) -> str:
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


def synthesize_azure_mp3(key: str, region: str, voice: str, text: str, rate: str = "-6%") -> bytes:
    ssml = (
        f"<speak version='1.0' xml:lang='en-US'>"
        f"<voice name='{voice}'><prosody rate='{rate}'>{_escape_ssml(text)}</prosody></voice>"
        f"</speak>"
    ).encode("utf-8")
    url = f"https://{region}.tts.speech.microsoft.com/cognitiveservices/v1"
    req = urllib.request.Request(
        url,
        data=ssml,
        method="POST",
        headers={
            "Ocp-Apim-Subscription-Key": key,
            "Content-Type": "application/ssml+xml",
            "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3",
            "User-Agent": "EchoRecall-AudioPackBuilder/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.read()


def build_pack(dry_run: bool = False) -> Dict[str, Any]:
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    key = (os.getenv("AZURE_SPEECH_KEY") or "").strip()
    region = (os.getenv("AZURE_SPEECH_REGION") or "eastus").strip()
    if not dry_run and not key:
        raise RuntimeError("請設定環境變數 AZURE_SPEECH_KEY（或加上 --dry-run 預覽清單）")

    existing_manifest: Dict[str, Any] = {}
    if MANIFEST_PATH.exists():
        try:
            existing_manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        except Exception:
            existing_manifest = {}

    items: Dict[str, Dict[str, Any]] = {}
    generated = 0
    skipped = 0

    for track, fname in [("gov_real", "vocab_gov_real_111_114.json"), ("toeic_new", "vocab_toeic_new.json")]:
        path = DATA_DIR / fname
        if not path.exists():
            continue
        words = json.loads(path.read_text(encoding="utf-8"))
        accents = TRACK_ACCENT_POOL.get(track, ["US"])
        for idx, w in enumerate(words):
            acc = accents[idx % len(accents)]
            voice, label = ACCENT_VOICES[acc][idx % 2]
            for kind, text in [("word", w["word"]), ("sentence", w["sentence"])]:
                h = _text_hash(voice, "-6%", text)
                rel_file = f"{track}_{w['id']}_{kind}_{h}.mp3"
                out_path = AUDIO_DIR / rel_file
                items[f"{w['id']}:{kind}"] = {
                    "url": f"/static/audio/{rel_file}",
                    "hash": h,
                    "voice": voice,
                    "accent": acc,
                    "accent_label": label,
                    "track": track,
                }
                if dry_run or out_path.exists():
                    skipped += 1
                    continue
                mp3 = synthesize_azure_mp3(key, region, voice, text, "-6%")
                out_path.write_bytes(mp3)
                generated += 1

    dlg_path = DATA_DIR / "dialogues.json"
    if dlg_path.exists():
        dlgs = json.loads(dlg_path.read_text(encoding="utf-8"))
        for idx, dlg in enumerate(dlgs):
            track = dlg.get("track", "gov_real")
            accents = TRACK_ACCENT_POOL.get(track, ["US", "UK"])
            acc_a = accents[idx % len(accents)]
            acc_b = accents[(idx + 1) % len(accents)]
            voice_a, label_a = ACCENT_VOICES[acc_a][0]
            voice_b, label_b = ACCENT_VOICES[acc_b][1]
            for t_idx, turn in enumerate(dlg.get("turns", [])):
                voice, label, acc = (voice_a, label_a, acc_a) if turn.get("speaker") == "A" else (voice_b, label_b, acc_b)
                h = _text_hash(voice, "-8%", turn["text"])
                rel_file = f"dlg_{dlg['id']}_t{t_idx}_{h}.mp3"
                out_path = AUDIO_DIR / rel_file
                items[f"dlg:{dlg['id']}:{t_idx}"] = {
                    "url": f"/static/audio/{rel_file}",
                    "hash": h,
                    "voice": voice,
                    "accent": acc,
                    "accent_label": label,
                    "track": track,
                }
                if dry_run or out_path.exists():
                    skipped += 1
                    continue
                mp3 = synthesize_azure_mp3(key, region, voice, turn["text"], "-8%")
                out_path.write_bytes(mp3)
                generated += 1

    manifest = {
        "version": int(existing_manifest.get("version", 0)) + (1 if generated > 0 else 0),
        "total_items": len(items),
        "items": items,
    }
    if not dry_run:
        MANIFEST_PATH.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"generated": generated, "skipped": skipped, "total": len(items), "dry_run": dry_run}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build EchoRecall multi-accent offline audio pack")
    parser.add_argument("--dry-run", action="store_true", help="Preview item count without calling Azure")
    args = parser.parse_args()
    try:
        summary = build_pack(dry_run=args.dry_run)
        print(json.dumps(summary, ensure_ascii=False))
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)
