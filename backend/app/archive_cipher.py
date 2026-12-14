"""AfroCE SQLite database storage (plaintext by default, optional SQLCipher via AFROCE_ARCHIVE_KEY)."""
from __future__ import annotations

from contextlib import closing
import os
from pathlib import Path
import sqlite3 as _std_sqlite3
from tempfile import TemporaryDirectory
from threading import Lock

try:
    from sqlcipher3 import dbapi2 as _cipher_sqlite3  # type: ignore[import-not-found]
except ImportError:
    _cipher_sqlite3 = None

sqlite3 = _cipher_sqlite3 if (os.environ.get("AFROCE_ARCHIVE_KEY", "").strip() and _cipher_sqlite3 is not None) else _std_sqlite3

_PLAIN_HEADER = b"SQLite format 3\x00"
_migration_lock = Lock()


def _configured_key() -> str:
    return os.environ.get("AFROCE_ARCHIVE_KEY", "").strip()


def _db_module(encrypted: bool):
    if not encrypted:
        return _std_sqlite3
    if _cipher_sqlite3 is None:
        raise _std_sqlite3.DatabaseError("AFROCE_ARCHIVE_KEY is set, but sqlcipher3 is not installed")
    return _cipher_sqlite3


def is_plain_database(path: Path) -> bool:
    try:
        with path.open("rb") as file:
            return file.read(16) == _PLAIN_HEADER
    except FileNotFoundError:
        return False


def connect_database(path: Path, *, readonly: bool = False, allow_legacy: bool = False):
    path = Path(path)
    key = _configured_key()
    use_cipher = bool(key) and not (allow_legacy and readonly and is_plain_database(path))
    mod = _db_module(use_cipher)
    location = path.resolve().as_uri() + ("?mode=ro" if readonly else "")
    conn = mod.connect(location, uri=True, timeout=10)
    try:
        if use_cipher:
            escaped = key.replace('"', '""')
            conn.execute(f'PRAGMA key = "{escaped}"')
            if not conn.execute("PRAGMA cipher_version").fetchone():
                raise mod.DatabaseError("SQLCipher runtime unavailable")
        conn.execute("PRAGMA trusted_schema = OFF")
        conn.execute("PRAGMA temp_store = MEMORY")
        conn.row_factory = mod.Row
        return conn
    except BaseException:
        conn.close()
        raise


def attach_database(conn, path: Path, schema: str):
    key = _configured_key()
    if key:
        conn.execute(f"ATTACH DATABASE ? AS {schema} KEY ?", (str(path), key))
    else:
        conn.execute(f"ATTACH DATABASE ? AS {schema}", (str(path),))


def migrate_plain_database(path: Path, required_table: str) -> None:
    """When AFROCE_ARCHIVE_KEY is set, encrypt a plaintext SQLite database in place; otherwise no-op."""
    key = _configured_key()
    if not key:
        return
    path = Path(path).resolve()
    mod = _db_module(True)
    with _migration_lock:
        if not is_plain_database(path):
            return
        with TemporaryDirectory(prefix=".afroce-migrate-", dir=path.parent) as temp:
            encrypted = Path(temp) / path.name
            with closing(mod.connect(path.as_uri() + "?mode=rw", uri=True, timeout=10)) as old:
                old.execute("PRAGMA trusted_schema = OFF")
                old.execute("PRAGMA temp_store = MEMORY")
                if not old.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
                                   (required_table,)).fetchone():
                    raise mod.DatabaseError("Unexpected AfroCE database schema")
                if old.execute("PRAGMA journal_mode=DELETE").fetchone()[0] != "delete":
                    raise mod.OperationalError("Could not checkpoint the original database")
                attach_database(old, encrypted, "encrypted")
                with old:
                    old.execute("BEGIN EXCLUSIVE")
                    original = path.stat()
                    old.execute("SELECT sqlcipher_export('encrypted')").fetchone()
                    for pragma in ("application_id", "user_version"):
                        value = old.execute(f"PRAGMA {pragma}").fetchone()[0]
                        old.execute(f"PRAGMA encrypted.{pragma} = {int(value)}")
            with closing(connect_database(encrypted, readonly=True)) as check:
                if (check.execute("PRAGMA quick_check").fetchone()[0] != "ok"
                        or check.execute("PRAGMA cipher_integrity_check").fetchone() is not None):
                    raise mod.DatabaseError("Encrypted archive integrity check failed")
            current = path.stat()
            if (original.st_mtime_ns, original.st_size, original.st_ino) != (
                    current.st_mtime_ns, current.st_size, current.st_ino):
                raise mod.OperationalError("Original database changed during migration")
            os.replace(encrypted, path)
