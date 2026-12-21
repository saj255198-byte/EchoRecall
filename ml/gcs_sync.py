"""
選配：Google Cloud Storage 輕量 SQLite 備份同步器（適用於 Cloud Run 免費層）
-------------------------------------------------------------------------
Cloud Run 容器閒置休眠後本地檔案會清空，且 GCS FUSE 不適合直接掛載 SQLite WAL。
本模組於設定環境變數 `ECHORECALL_GCS_BUCKET` 時自動啟用：
  1. 啟動時：若 GCS 已有備份檔，下載至本機 DB_PATH（一般為 /tmp/echorecall.db）。
  2. 運行中：背景每 45 秒（若有寫入）與容器關閉（SIGTERM）前，使用 `sqlite3.Connection.backup()`
     產生一致性快照再上傳至 GCS，確保 WAL 絕不損毀，且可長期維持在 GCP 免費 5GB 額度內。
"""
import logging
import os
import sqlite3
import threading
from pathlib import Path
from typing import Optional

logger = logging.getLogger("echorecall.gcs_sync")

_SYNC_LOCK = threading.Lock()
_DIRTY = False
_STOP_EVENT = threading.Event()
_BG_THREAD: Optional[threading.Thread] = None


def _gcs_config():
    bucket = (os.environ.get("ECHORECALL_GCS_BUCKET") or "").strip()
    blob_name = (os.environ.get("ECHORECALL_GCS_BLOB") or "echorecall.db").strip()
    return bucket, blob_name


def is_enabled() -> bool:
    bucket, _ = _gcs_config()
    return bool(bucket)


def mark_dirty() -> None:
    global _DIRTY
    _DIRTY = True


def restore_from_gcs(db_path: Path) -> bool:
    """容器啟動時從 GCS 下載既有 SQLite 檔案。"""
    bucket_name, blob_name = _gcs_config()
    if not bucket_name:
        return False
    try:
        from google.cloud import storage  # type: ignore

        client = storage.Client()
        bucket = client.bucket(bucket_name)
        blob = bucket.blob(blob_name)
        if not blob.exists():
            logger.info("GCS backup gs://%s/%s not found yet; starting fresh DB.", bucket_name, blob_name)
            return False
        db_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_dl = db_path.with_suffix(".dl.tmp")
        blob.download_to_filename(str(tmp_dl))
        tmp_dl.replace(db_path)
        logger.info("Restored SQLite DB from gs://%s/%s (%d bytes)", bucket_name, blob_name, db_path.stat().st_size)
        return True
    except Exception as exc:
        logger.warning("GCS restore skipped/failed: %s", exc)
        return False


def backup_to_gcs(db_path: Path, force: bool = False) -> bool:
    """使用 sqlite3 online backup API 產生一致性快照並上傳至 GCS。"""
    global _DIRTY
    bucket_name, blob_name = _gcs_config()
    if not bucket_name:
        return False
    if not force and not _DIRTY:
        return False
    if not db_path.exists():
        return False

    with _SYNC_LOCK:
        if not force and not _DIRTY:
            return False
        snap_path = db_path.with_suffix(".snap.tmp")
        try:
            src = sqlite3.connect(str(db_path), timeout=5.0)
            dst = sqlite3.connect(str(snap_path))
            try:
                src.backup(dst)
            finally:
                dst.close()
                src.close()

            from google.cloud import storage  # type: ignore

            client = storage.Client()
            bucket = client.bucket(bucket_name)
            blob = bucket.blob(blob_name)
            blob.upload_from_filename(str(snap_path), content_type="application/x-sqlite3")
            _DIRTY = False
            logger.info("Backed up SQLite DB to gs://%s/%s (%d bytes)", bucket_name, blob_name, snap_path.stat().st_size)
            return True
        except Exception as exc:
            logger.warning("GCS backup failed: %s", exc)
            return False
        finally:
            try:
                if snap_path.exists():
                    snap_path.unlink()
            except OSError:
                pass


def start_background_sync(db_path: Path, interval_sec: int = 45) -> None:
    """啟動背景定期同步執行緒（僅於設定 ECHORECALL_GCS_BUCKET 時啟動）。"""
    global _BG_THREAD
    if not is_enabled():
        return
    if _BG_THREAD and _BG_THREAD.is_alive():
        return
    _STOP_EVENT.clear()

    def _loop():
        while not _STOP_EVENT.wait(interval_sec):
            backup_to_gcs(db_path, force=False)

    _BG_THREAD = threading.Thread(target=_loop, daemon=True, name="gcs-sqlite-sync")
    _BG_THREAD.start()


def stop_and_flush(db_path: Path) -> None:
    """容器關閉前強制執行最後一次一致性備份。"""
    if not is_enabled():
        return
    _STOP_EVENT.set()
    backup_to_gcs(db_path, force=True)
