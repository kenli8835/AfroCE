"""Portable monthly SQLite copies of the workbench's simulated measurements."""
from contextlib import closing
from datetime import datetime
from itertools import chain
import hashlib
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from threading import Lock

from .archive_cipher import connect_database
from .sim_store import SimRecordStore
from .waveform_codec import decode_trace_zlib_to_b64, validate_limit_spec, validate_marker_structure
from .workbench_config import ReportHeader

APPLICATION_ID = 0x41464345  # AFCE
VERSION = 1
MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
_archive_lock = Lock()
TABLES = ("sim_records", "sim_record_points", "sim_record_waveforms", "sim_record_report_headers")


def customer_directory(name: str) -> str:
    name = name.strip()
    if not name:
        return "未填写客户"
    safe = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).rstrip(" .")[:60].rstrip(" .")
    reserved = re.fullmatch(r"(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?", safe, re.I)
    if not safe or safe != name or reserved or safe == "未填写客户":
        suffix = hashlib.sha256(name.encode()).hexdigest()[:10]
        return f"{safe or '客户'}_{suffix}"
    return safe


def _group(record):
    return (record["eut_customer"].strip(), datetime.fromisoformat(record["created_at"]).date().strftime("%Y-%m"))


def _path(store, customer, month):
    directory = customer_directory(customer)
    root = store.db_path.parent.resolve() / "模拟测试档案"
    target = root / directory / month[:4] / month[5:] / f"{directory}_{month}.db"
    if root.resolve() != root or not target.resolve().is_relative_to(root):
        raise OSError("月档路径超出本地分类目录")
    return target


def _read_rows(conn, record_id):
    records = {}
    for table in TABLES:
        cols = " ORDER BY point_order" if table == "sim_record_points" else ""
        rows = conn.execute(f"SELECT * FROM {table} WHERE record_id = ?{cols}", (record_id,))
        records[table] = [{k: row[k] for k in row.keys() if k != "id"} for row in rows]
    return records


def _copy_rows(conn, records) -> bool:
    record = records["sim_records"][0]
    record_id = record["record_id"]
    local = _read_rows(conn, record_id)
    if local["sim_records"]:
        if local != records:
            raise ValueError("存在相同记录编号但内容不同的档案，已保留原记录")
        return False
    for table, rows in records.items():
        columns = [row["name"] for row in conn.execute(f"PRAGMA table_info({table})") if row["name"] != "id"]
        for row in rows:
            if set(columns) != row.keys():
                raise ValueError("月档字段与版本不匹配")
            params = ", ".join("?" for _ in columns)
            conn.execute(f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({params})",
                         tuple(row[key] for key in columns))
    return True


def _validate_rows(records):
    record = records["sim_records"][0]
    points = records["sim_record_points"]
    if (record["is_simulated"] != 1 or not re.fullmatch(r"sim_[a-zA-Z0-9_]{1,64}", record["record_id"])
            or record["total_points"] != len(points)
            or any(point["is_simulated"] != 1 or point["point_order"] != i for i, point in enumerate(points))):
        raise ValueError("月档记录或测点不完整")
    for header in records["sim_record_report_headers"]:
        ReportHeader.model_validate_json(header["header_json"])
    for waveform in records["sim_record_waveforms"]:
        count = waveform["point_count"]
        if not 0 < count <= waveform["total_points"] <= 200_000:
            raise ValueError("波形点数无效")
        if waveform["stored_bytes"] != len(waveform["trace_blob"]):
            raise ValueError("波形压缩数据长度不匹配")
        decode_trace_zlib_to_b64(waveform["trace_blob"], count)
        validate_limit_spec(json.loads(waveform["limit_spec_json"]))
        markers = json.loads(waveform["markers_json"])
        if not isinstance(markers, list):
            raise ValueError("波形标点结构损坏")
        for i, marker in enumerate(markers):
            validate_marker_structure(marker, i)
            if not 0 <= marker["rawIndex"] < count:
                raise ValueError("波形标点索引超出范围")


def _check_format(conn):
    if (conn.execute("PRAGMA application_id").fetchone()[0] != APPLICATION_ID
            or conn.execute("PRAGMA user_version").fetchone()[0] != VERSION):
        raise ValueError("请选择 AfroCE 生成的月档 DB；传统 Paradox .DB 档案请从其专用入口导入")
    tables = {row["name"] for row in conn.execute("PRAGMA table_list")
              if row["schema"] == "main" and row["type"] == "table"}
    if not set(TABLES).issubset(tables):
        raise ValueError("月档缺少数据表")


def _open_readonly(path):
    return connect_database(path, readonly=True, allow_legacy=True)


def _archive_records(store, group, rows):
    def write(path):
        archive = SimRecordStore(path, portable=True, file_identity=(APPLICATION_ID, VERSION))
        with archive._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            first = conn.execute("SELECT eut_customer, created_at FROM sim_records LIMIT 1").fetchone()
            if first is not None and _group(first) != group:
                raise ValueError("不同客户或月份的档案路径冲突，已保留原档")
            for record in rows:
                _copy_rows(conn, record)

    with _archive_lock:
        target = _path(store, *group)
        if target.exists():
            # Preserve foreign files that happen to use the same archive path.
            with closing(_open_readonly(target)) as conn:
                _check_format(conn)
            write(target)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            with TemporaryDirectory(dir=target.parent) as temp:
                staged = Path(temp) / target.name
                write(staged)
                # A concurrent instance must never be able to overwrite a completed archive.
                if os.name == "nt":
                    staged.rename(target)
                else:
                    os.link(staged, target)
    return target


def write_classified_record(store, detail) -> Path:
    with store._connect() as conn:
        conn.execute("BEGIN")
        rows = _read_rows(conn, detail.recordId)
    return _archive_records(store, _group(rows["sim_records"][0]), [rows])


def restore_monthly_archive(store, source: Path) -> dict:
    with closing(_open_readonly(source)) as incoming, store._connect() as local:
        _check_format(incoming)
        if incoming.execute("PRAGMA quick_check(1)").fetchone()[0] != "ok":
            raise ValueError("月档数据库损坏")
        if incoming.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise ValueError("月档包含缺少主记录的测点或波形")
        records = incoming.execute("SELECT record_id, eut_customer, created_at FROM sim_records ORDER BY record_id")
        first = records.fetchone()
        if first is None:
            raise ValueError("月档没有测量记录")
        group = _group(first)
        local.execute("BEGIN IMMEDIATE")
        imported = skipped = 0

        def records_to_copy():
            nonlocal imported, skipped
            for header in chain((first,), records):
                if _group(header) != group:
                    raise ValueError("月档中混有其他客户或月份")
                record_id = header["record_id"]
                rows = _read_rows(incoming, record_id)
                _validate_rows(rows)
                if _copy_rows(local, rows):
                    imported += 1
                    store._fetch_detail(local, record_id)
                else:
                    skipped += 1
                yield rows

        target = _archive_records(store, group, records_to_copy())
    return {"imported": imported, "skipped": skipped, "path": str(target)}
