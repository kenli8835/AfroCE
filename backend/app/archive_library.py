"""Independent, reversible working copies of historical CE records."""
from __future__ import annotations

import base64
from collections.abc import Iterable
from datetime import datetime
import hashlib
import json
import math
import os
import re
import sys
from pathlib import Path
from uuid import uuid4
import zlib

from .archive_cipher import attach_database, connect_database, migrate_plain_database, sqlite3
from .record_verdict import evaluate, final_qp, number
from .archive_reader import _apply_record_overlay, _parse_single_record, _unpack_trace_arrays


def local_archive_root(db_path: Path | None) -> Path | None:
    if configured := os.environ.get("AFROCE_ARCHIVE_ROOT"):
        return Path(configured).resolve()
    if db_path is not None:
        return db_path.resolve().parent / "CE测试档案"
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent / "CE测试档案"
    return Path(__file__).resolve().parents[2] / "CE测试档案"


def record_docs(payload):
    if not isinstance(payload, dict):
        raise ValueError("档案根节点必须是 JSON 对象")
    rows = payload.get("records")
    if rows is None and ("trace" in payload or "traceCol" in payload):
        rows = [payload]
    if not isinstance(rows, list) or not rows or not all(isinstance(row, dict) for row in rows):
        raise ValueError("未找到有效的 CE 档案记录")
    shared = {key: payload[key] for key in ("customer", "testDate", "simulated") if key in payload}
    return [{**shared, "seqNo": i + 1, **row} for i, row in enumerate(rows)]


def _verdict(doc):
    _, pk, avg, _ = _unpack_trace_arrays(doc)
    return evaluate(doc, pk, avg)[0]


def _summary(doc):
    current = _apply_record_overlay(doc)
    marks = current.get("marks") or []
    margins = [float(mark["margin"]) for mark in marks if isinstance(mark, dict) and mark.get("margin") is not None]
    return {
        **{key: str(current.get(key) or "") for key in (
            "customer", "testDate", "product", "model", "line", "note", "limitAName", "limitId", "verdict", "operator",
        )},
        "verdict": _verdict(current), "verdictVersion": 1,
        "seqNo": int(current.get("seqNo") or 0),
        "worstMargin": min(margins, default=None),
        "simulated": bool(current.get("simulated")),
        "archivePlaceholder": current.get("archivePlaceholder") is True,
        "archiveId": str(current.get("archiveId") or ""),
        "runId": str(current.get("runId") or ""),
        "received": int(current.get("received") or 0),
    }


def _encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def _merged(docs):
    if any(row.get("archivePlaceholder") for row in docs):
        raise ValueError("待测档案暂无波形，不能合并")
    baseline = docs[0]
    limit_fields = ("limitId", "limitBId", "limitAPoints", "limitBPoints", "limitAInterp", "limitBInterp", "unit")
    if any(any((row.get(k) or "") != (baseline.get(k) or "") for k in limit_fields)
           or bool(row.get("simulated")) != bool(baseline.get("simulated")) for row in docs[1:]):
        raise ValueError("合并需要相同限值、单位和模拟属性，避免混合判定")
    by_freq = {}
    marks = []
    for index, row in enumerate(docs):
        freq, pk, avg, qp, metadata = _unpack_trace_arrays(row, include_metadata=True)
        for i, (hz, *levels) in enumerate(zip(freq, pk, avg, qp)):
            mhz = hz / 1e6
            existing = by_freq.setdefault(mhz, {"f": mhz})
            factor_column = metadata.get("factor")
            factor = factor_column[i] if factor_column else None
            for key, raw_key, level in zip(("pk", "avg", "qp"), ("rawPk", "rawAvg", "rawQp"), levels):
                raw_column = metadata.get(raw_key)
                raw = raw_column[i] if raw_column else (
                    round(level - factor, 2) if factor is not None and level is not None else None
                )
                if raw is not None and (existing.get(raw_key) is None or raw > existing[raw_key]):
                    existing[raw_key] = raw
                if level is not None and (existing.get(key) is None or level > existing[key]):
                    existing[key] = level
        marks.extend({**mark, "finalQp": final_qp(mark), "id": f"mg_{index}_{number}", "line": row.get("line", "")}
                     for number, mark in enumerate(row.get("marks") or []))
    marks.sort(key=lambda mark: (mark["f"], mark.get("det", "")))
    source_results = [_verdict(row) for row in docs]
    base = {key: value for key, value in baseline.items() if key not in (
        "traceCol", "editOverlay", "revisions", "paradoxSource", "archiveId", "relPath", "recordHash", "recordId",
    )}
    return {
        **base, "line": "+".join(dict.fromkeys(str(row.get("line") or "—") for row in docs)),
        "note": "合并记录 " + " / ".join(str(row.get("seqNo") or "") for row in docs),
        "trace": [by_freq[f] for f in sorted(by_freq)], "marks": marks,
        "scanState": "stopped" if "partial" in source_results else "completed",
        "totalPoints": len(by_freq),
        "mergedEvidenceComplete": all(v == "pass" for v in source_results),
        "verdict": "partial" if "partial" in source_results else "prescan",
    }


def _pack_trace_col_v2(freq_hz, pk, avg, qp, fac=None):
    n = len(freq_hz)
    if n <= 0 or n > 1_000_000:
        raise ValueError("波形频点数量无效")

    def _clean(arr):
        if arr is None:
            return [None] * n
        out = []
        for i in range(n):
            v = arr[i] if i < len(arr) else None
            out.append(None if v is None else round(float(v), 2))
        return out

    payload = {
        "f": [round(float(hz) / 1_000_000.0, 9) for hz in freq_hz],
        "pk": _clean(pk),
        "avg": _clean(avg),
        "qp": _clean(qp),
    }
    if fac is not None and len(fac) == n:
        payload["fac"] = _clean(fac)
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    encoded = base64.b85encode(zlib.compress(raw, level=6)).decode("ascii")
    return {"v": 2, "z": encoded}


def _limit_value(points, freq, interpolation):
    for (start, low), (end, high) in zip(points, points[1:]):
        if freq == end:
            return min(value for f, value in points if f == end)
        if freq < end and end > start:
            x = max(start, freq)
            axis = math.log if interpolation == "LOG" else float
            return low + (high - low) * (axis(x) - axis(start)) / (axis(end) - axis(start))
    return points[-1][1]


class ArchiveLibrary:
    def __init__(self, db_path: Path, root: Path):
        self.db_path = db_path
        self.root = root
        migrate_plain_database(self.db_path, "legacy_archive_records")
        with self.connect() as conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS legacy_archive_records (
                    id TEXT PRIMARY KEY, source TEXT NOT NULL, filename TEXT NOT NULL,
                    body TEXT NOT NULL, summary TEXT NOT NULL, revision_log TEXT NOT NULL DEFAULT '[]',
                    deleted INTEGER NOT NULL DEFAULT 0
                );
            """)

    def connect(self):
        from contextlib import closing, contextmanager

        @contextmanager
        def connection():
            with closing(connect_database(self.db_path)) as conn, conn:
                yield conn

        return connection()

    @staticmethod
    def import_id(doc, source):
        return hashlib.sha256(source.encode() + b":" +
                              json.dumps(doc, sort_keys=True, ensure_ascii=False).encode()).hexdigest()

    def known_copy(self, doc, conn):
        record_id = self.import_id(doc, "local")
        row = conn.execute("SELECT body FROM legacy_archive_records WHERE id=? AND deleted=0", (record_id,)).fetchone()
        return (record_id, json.loads(row["body"])) if row is not None else (None, doc)

    def import_docs(self, docs: Iterable[dict], source: str, filename: str, *, identify=False):
        imported = skipped = 0
        record_ids = []
        with self.connect() as conn:
            for doc in docs:
                doc = {key: value for key, value in doc.items() if key != "archiveFile"}
                rec = _parse_single_record(doc, 0)
                if rec.pointCount == 0:
                    continue
                body = _encode(doc)
                record_id = self.import_id(doc, source)
                record_ids.append(record_id)
                res = conn.execute("INSERT OR IGNORE INTO legacy_archive_records(id, source, filename, body, summary) "
                                   "VALUES (?, ?, ?, ?, ?)", (record_id, source, filename, body, _encode(_summary(doc))))
                imported += res.rowcount
                skipped += 1 - res.rowcount
        result = {"imported": imported, "skipped": skipped}
        return {**result, "recordIds": record_ids} if identify else result

    def import_directory(self, root: Path | None):
        counts = {"imported": 0, "skipped": 0, "failed": 0}
        if root is None or not root.is_dir():
            return counts
        for file in sorted(root.glob("*/*/*/*.json")):
            try:
                relative = file.resolve().relative_to(root)
                if len(relative.parts) != 4 or file.stat().st_size > 48 * 1024 * 1024:
                    raise ValueError("档案路径或大小无效")
                payload = json.loads(file.read_text(encoding="utf-8-sig"))
                docs = record_docs(payload)
                for doc in docs:
                    if not doc.get("customer"):
                        doc["customer"] = relative.parts[0]
                stats = self.import_docs(docs, "local", file.name)
                for key in ("imported", "skipped"):
                    counts[key] += stats[key]
            except (OSError, ValueError, TypeError, IndexError, KeyError, OverflowError):
                counts["failed"] += 1
        for file in sorted(root.glob("*/*/*/*.db")):
            try:
                relative = file.resolve().relative_to(root).as_posix()
                from contextlib import closing

                with closing(connect_database(file, readonly=True, allow_legacy=True)) as portable:
                    rows = portable.execute("SELECT id, source, filename, body, summary, revision_log, deleted "
                                            "FROM afroce_records").fetchall()
                for row in rows:
                    doc = json.loads(row[3])
                    if doc.get("archiveFile") != relative:
                        raise ValueError("Invalid archive location")
                migrate_plain_database(file, "afroce_records")
                with self.connect() as conn:
                    changes = conn.total_changes
                    conn.executemany("INSERT OR IGNORE INTO legacy_archive_records VALUES (?, ?, ?, ?, ?, ?, ?)", rows)
                    imported = conn.total_changes - changes
                counts["imported"] += imported
                counts["skipped"] += len(rows) - imported
            except (OSError, ValueError, sqlite3.Error):
                counts["failed"] += 1
        return counts

    def _mirror(self, conn, record_id, relative):
        if not relative:
            return
        file = (self.root / relative).resolve()
        if len(file.relative_to(self.root).parts) != 4 or file.suffix != ".db":
            raise ValueError("档案文件路径无效")
        file.parent.mkdir(parents=True, exist_ok=True)
        attached = {Path(row[2]).resolve(): row[1] for row in conn.execute("PRAGMA database_list") if row[2]}
        alias = attached.get(file)
        if alias is None:
            if len(attached) > 10:
                raise ValueError("请分批处理，单次操作最多涉及 10 个档案文件")
            alias = "archive_" + str(len(attached))
            migrate_plain_database(file, "afroce_records")
            attach_database(conn, file, alias)
        conn.execute(f"""CREATE TABLE IF NOT EXISTS {alias}.afroce_records (
            id TEXT PRIMARY KEY, source TEXT NOT NULL, filename TEXT NOT NULL, body TEXT NOT NULL,
            summary TEXT NOT NULL, revision_log TEXT NOT NULL, deleted INTEGER NOT NULL)""")
        conn.execute(f"INSERT OR REPLACE INTO {alias}.afroce_records "
                     "SELECT id, source, filename, body, summary, revision_log, deleted "
                     "FROM legacy_archive_records WHERE id=?", (record_id,))

    def list_records(self, source, deleted=False):
        with self.connect() as conn:
            # Refresh only stale index entries. Original records and portable archives retain their history.
            stale = conn.execute("SELECT id, body FROM legacy_archive_records WHERE source=? AND deleted=? "
                                 "AND json_extract(summary, '$.verdictVersion') IS NOT 1", (source, deleted))
            for row in stale:
                conn.execute("UPDATE legacy_archive_records SET summary=? WHERE id=?",
                             (_encode(_summary(json.loads(row["body"]))), row["id"]))
            rows = conn.execute("SELECT id, filename, summary FROM legacy_archive_records "
                                "WHERE source=? AND deleted=? ORDER BY rowid DESC", (source, deleted))
            return [{"id": row["id"], "filename": row["filename"], **json.loads(row["summary"])} for row in rows]

    def load(self, ids, conn=None, *, deleted=False):
        if conn is None:
            with self.connect() as connection:
                return self.load(ids, connection, deleted=deleted)
        placeholders = ",".join("?" for _ in ids)
        rows = {row["id"]: row for row in conn.execute(
            f"SELECT * FROM legacy_archive_records WHERE deleted=? AND id IN ({placeholders})", (deleted, *ids))}
        if len(rows) != len(ids):
            raise KeyError("所选档案已变化，请刷新后重试")
        return [rows[id_] for id_ in ids]

    def customers(self, root):
        with self.connect() as conn:
            names = {row[0].strip() for row in conn.execute(
                "SELECT DISTINCT json_extract(summary, '$.customer') FROM legacy_archive_records "
                "WHERE source='local' AND deleted=0") if row[0] and row[0].strip()}
        if root and root.is_dir():
            names.update(path.name for path in root.iterdir() if path.is_dir() and not path.name.startswith("."))
        return sorted(names, key=str.casefold)

    def new(self, customer, date, root):
        if (not customer or customer.endswith(".") or re.search(r'[<>:"/\\|?*\x00-\x1f]', customer)
                or re.fullmatch(r"(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?", customer, re.I)):
            raise ValueError("请输入符合 Windows 命名规则的客户名称")
        record_id = uuid4().hex
        base = f"{customer}_{date}"
        year, month, _ = date.split("-")
        folder = root / customer / year / month if root else None
        doc = {"customer": customer, "testDate": date, "verdict": "", "trace": [], "marks": [], "archivePlaceholder": True}
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute(
                "SELECT filename FROM legacy_archive_records WHERE deleted=0 AND source='local' "
                "AND lower(json_extract(summary, '$.customer'))=lower(?) "
                "AND json_extract(summary, '$.testDate')=? LIMIT 1",
                (customer, date),
            ).fetchone()
            disk_exists = bool(folder and (folder / f"{base}.db").exists())
            if existing or disk_exists:
                existing_name = re.sub(r"\.(?:json|db)$", "", existing[0], flags=re.I) if existing else base
                raise ValueError(
                    f"客户「{customer}」在 {date} 的档案（{existing_name}）已存在，同一客户同一日期只允许一个档案，请通过 OPEN 打开继续测试"
                )
            name = base
            doc.update(archiveId=record_id, archiveFile=f"{customer}/{year}/{month}/{name}.db")
            conn.execute("INSERT INTO legacy_archive_records(id, source, filename, body, summary) VALUES (?, 'local', ?, ?, ?)",
                         (record_id, name, _encode(doc), _encode(_summary(doc))))
            self._mirror(conn, record_id, doc["archiveFile"])
        return {"id": record_id, "name": name, "customer": customer, "date": date, "nextSeqNo": 1,
                "filePath": str(self.root / doc["archiveFile"])}

    def check_session(self, archive_id):
        try:
            row = self.load([archive_id])[0]
        except KeyError:
            return False
        return json.loads(row["summary"]).get("archivePlaceholder") is True

    def session(self, archive_id, *, compact=False, selected=None):
        with self.connect() as conn:
            if compact:
                conn.execute("BEGIN")
            header = self.load([archive_id], conn)[0]
            meta = json.loads(header["body"])
            next_seq = None
            session_id = None
            if not meta.get("archivePlaceholder") and meta.get("archiveId"):
                parent_id = str(meta["archiveId"])
                parent_row = conn.execute(
                    "SELECT id, filename, body, summary, source FROM legacy_archive_records WHERE id=? AND deleted=0",
                    (parent_id,),
                ).fetchone()
                if parent_row and json.loads(parent_row["summary"]).get("archivePlaceholder") is True:
                    archive_id = parent_id
                    header = dict(parent_row)
                    meta = json.loads(header["body"])
            if meta.get("archivePlaceholder"):
                session_id = archive_id
                if compact:
                    siblings = conn.execute(
                        "SELECT id, summary, deleted, CAST(json_extract(summary, '$.seqNo') AS INTEGER) AS seq_no "
                        "FROM legacy_archive_records WHERE json_extract(summary, '$.archiveId')=? AND id<>? "
                        "ORDER BY rowid DESC", (archive_id, archive_id),
                    ).fetchall()
                    maximum = max((row["seq_no"] for row in siblings if row["seq_no"] is not None), default=0)
                    rows = [row for row in siblings if not row["deleted"]]
                    return self._compact_session(conn, header, rows, (maximum or 0) + 1, archive_id, selected)
                maximum = conn.execute("SELECT MAX(CAST(json_extract(summary, '$.seqNo') AS INTEGER)) "
                                       "FROM legacy_archive_records WHERE json_extract(summary, '$.archiveId')=? AND id<>?",
                                       (archive_id, archive_id)).fetchone()[0]
                next_seq = (maximum or 0) + 1
                rows = conn.execute("SELECT id, body FROM legacy_archive_records WHERE deleted=0 "
                                    "AND json_extract(summary, '$.archiveId')=? AND id<>? ORDER BY rowid DESC",
                                    (archive_id, archive_id)).fetchall()
            else:
                projection = "summary" if compact else "body"
                rows = conn.execute(f"SELECT id, {projection} FROM legacy_archive_records WHERE deleted=0 "
                                    "AND source=? AND filename=? AND json_extract(summary, '$.customer')=? "
                                    "AND json_extract(summary, '$.testDate')=? ORDER BY json_extract(summary, '$.seqNo') DESC",
                                    (header["source"], header["filename"], meta.get("customer", ""),
                                     meta.get("testDate", ""))).fetchall()
                if compact:
                    return self._compact_session(conn, header, rows, next_seq, session_id, selected)
            return header["filename"], rows or [header], next_seq, session_id

    def _compact_session(self, conn, header, rows, next_seq, session_id, selected):
        directory = []
        for index, row in enumerate(rows or [header]):
            summary = json.loads(row["summary"])
            directory.append({"libraryId": row["id"], "seqNo": int(summary.get("seqNo") or (index + 1)),
                              "line": str(summary.get("line") or "")})
        index = next((i for i, row in enumerate(directory) if row["libraryId"] == selected), 0)
        record_id = directory[index]["libraryId"]
        row = header if record_id == header["id"] else self.load([record_id], conn)[0]
        return header["filename"], row, directory, index, next_seq, session_id

    def save_scan(self, archive_id, snapshot, doc):
        run_id, state, points = snapshot["id"], snapshot["status"], snapshot["points"]
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            header = self.load([archive_id], conn)[0]
            meta = json.loads(header["body"])
            if not meta.get("archivePlaceholder"):
                raise ValueError("请选择要保存到的测试档案")
            rows = conn.execute("SELECT id, summary FROM legacy_archive_records WHERE "
                                "json_extract(summary, '$.archiveId')=? AND id<>?", (archive_id, archive_id)).fetchall()
            seq = max((json.loads(row["summary"])["seqNo"] for row in rows), default=0) + 1
            for row in rows:
                prior = json.loads(row["summary"])
                if (prior.get("runId"), prior.get("received"), prior.get("verdict") == "partial") == (
                        run_id, len(points), state != "completed"):
                    return {"id": row["id"], "seqNo": prior["seqNo"], "partial": state != "completed",
                            "status": state, "received": len(points), "nextSeqNo": seq}
            if not meta.get("archiveFile"):
                year, month, _ = meta["testDate"].split("-")
                meta["archiveFile"] = f'{meta["customer"]}/{year}/{month}/{header["filename"]}.db'
                meta["archiveId"] = archive_id
                conn.execute("UPDATE legacy_archive_records SET body=?, summary=? WHERE id=?",
                             (_encode(meta), _encode(_summary(meta)), archive_id))
                self._mirror(conn, archive_id, meta["archiveFile"])
            record_id = uuid4().hex
            doc.update(archiveId=archive_id, archiveFile=meta.get("archiveFile"), customer=meta["customer"],
                       testDate=meta["testDate"], seqNo=seq, runId=run_id, received=len(points),
                       scanState=state, totalPoints=snapshot["total"], simulated=False, rxIdn=snapshot["identity"])
            doc["verdict"] = _verdict(doc)
            _parse_single_record(doc, 0)
            conn.execute("INSERT INTO legacy_archive_records(id, source, filename, body, summary) VALUES (?, 'local', ?, ?, ?)",
                         (record_id, header["filename"], _encode(doc), _encode(_summary(doc))))
            self._mirror(conn, record_id, doc.get("archiveFile"))
        return {"id": record_id, "seqNo": seq, "partial": state != "completed",
                "status": state, "received": len(points), "nextSeqNo": seq + 1}

    def revise(self, record_id, updates, marks, curves=None):
        now = datetime.now().astimezone().isoformat(timespec="seconds")
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = self.load([record_id], conn)[0]
            doc = json.loads(row["body"])
            current = _apply_record_overlay(doc)
            original = {str(mark.get("id") or f"legacy-mk-{i}"): mark
                        for i, mark in enumerate(current.get("marks") or []) if isinstance(mark, dict)}
            revised = []
            for mark in marks:
                previous = original.get(mark.id)
                checked = {"checked": mark.checked} if mark.checked is not None else {}
                if previous is not None:
                    # Archived readings and calibration details are retained for existing markers.
                    revised.append({**previous, "id": mark.id, "remark": mark.remark, **checked})
                else:
                    revised.append({"id": mark.id, "f": mark.freqHz / 1e6, "det": mark.detector,
                                    "actual": mark.readingDb, "raw": mark.rawDb,
                                    "factor": mark.factorDb, "limit": mark.limitDb,
                                    "margin": mark.marginDb, "pass": mark.passed if mark.marginDb is not None and not mark.overload else None,
                                    "finalQp": mark.finalQp, "overload": mark.overload,
                                    "remark": mark.remark, **checked,
                                    **({"targetFreq": mark.targetFreqHz / 1e6} if mark.targetFreqHz is not None else {})})
            if curves:
                if "A" in curves and "B" not in curves and not current.get("limitBId"):
                    updates["limitBId"] = current.get("limitId") or ""
                for mark in revised:
                    slot = "B" if str(mark.get("det", "")).upper() in ("AVG", "CAV") else "A"
                    if slot in curves:
                        _, interp, points = curves[slot]
                        limit = _limit_value(points, float(mark.get("f") or 0), interp)
                        actual = number(mark.get("actual"))
                        margin = limit - actual if actual is not None else None
                        mark.update(limit=limit, margin=margin, **{"pass": margin >= 0 if margin is not None else None})
                        mark["limAv" if slot == "B" else "limQp"] = limit
            current_marks = current.get("marks") or []
            if revised != current_marks:
                updates["marks"] = revised
                updates["verdict"] = _verdict({**current, **updates})
            changes = {key: value for key, value in updates.items() if value != current.get(key, "")}
            if not changes:
                return _verdict(current)
            doc.setdefault("revisions", []).append({"at": now, "actor": "本机档案库", "changes": changes})
            _parse_single_record(doc, 0)
            audit = json.loads(row["revision_log"])
            audit.append({"at": now, "action": "revise", "fields": list(changes)})
            conn.execute("UPDATE legacy_archive_records SET body=?, summary=?, revision_log=? WHERE id=?",
                         (_encode(doc), _encode(_summary(doc)), _encode(audit), record_id))
            self._mirror(conn, record_id, doc.get("archiveFile"))
            return _verdict(_apply_record_overlay(doc))

    def save_waveform(
        self,
        record_id,
        freq_hz,
        pk,
        avg,
        qp,
        marks,
        as_new=False,
        factor_db=None,
        active_slots=None,
        used_factors=None,
    ):
        now = datetime.now().astimezone().isoformat(timespec="seconds")
        trace_col = _pack_trace_col_v2(freq_hz, pk, avg, qp, fac=factor_db)
        revised_marks = [
            {
                "id": mark.id,
                "f": mark.freqHz / 1e6,
                "det": mark.detector,
                "actual": mark.readingDb,
                "raw": mark.rawDb,
                "factor": mark.factorDb,
                "limit": mark.limitDb,
                "margin": mark.marginDb,
                "pass": mark.passed if mark.marginDb is not None and not mark.overload else None,
                "finalQp": mark.finalQp,
                "overload": mark.overload,
                "remark": mark.remark,
                **({"checked": mark.checked} if mark.checked is not None else {}),
                **({"targetFreq": mark.targetFreqHz / 1e6} if mark.targetFreqHz is not None else {}),
            }
            for mark in marks
        ]
        factor_meta = {}
        if active_slots is not None:
            factor_meta["activeSlots"] = active_slots
        if used_factors is not None:
            factor_meta["usedFactors"] = used_factors
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = self.load([record_id], conn)[0]
            doc = json.loads(row["body"])
            current = _apply_record_overlay(doc)
            if current.get("archivePlaceholder"):
                raise ValueError("待测档案暂无波形，无法保存曲线修改")
            verdict = _verdict({**current, "traceCol": trace_col, "marks": revised_marks})
            if not as_new:
                changes = {
                    "traceCol": trace_col,
                    "marks": revised_marks,
                    "verdict": verdict,
                    "totalPoints": len(freq_hz),
                    **factor_meta,
                }
                doc.setdefault("revisions", []).append({"at": now, "actor": "曲线工具", "changes": changes})
                _parse_single_record(doc, 0)
                audit = json.loads(row["revision_log"])
                audit.append({"at": now, "action": "waveform_edit", "fields": list(changes)})
                conn.execute(
                    "UPDATE legacy_archive_records SET body=?, summary=?, revision_log=? WHERE id=?",
                    (_encode(doc), _encode(_summary(doc)), _encode(audit), record_id),
                )
                self._mirror(conn, record_id, doc.get("archiveFile"))
                return {"id": record_id, "seqNo": int(current.get("seqNo") or 1), "verdict": verdict}

            archive_id = current.get("archiveId")
            if archive_id:
                max_seq = conn.execute(
                    "SELECT MAX(CAST(json_extract(summary, '$.seqNo') AS INTEGER)) "
                    "FROM legacy_archive_records WHERE json_extract(summary, '$.archiveId')=? AND id<>?",
                    (archive_id, archive_id),
                ).fetchone()[0]
            else:
                max_seq = conn.execute(
                    "SELECT MAX(CAST(json_extract(summary, '$.seqNo') AS INTEGER)) "
                    "FROM legacy_archive_records WHERE deleted=0 AND source=? AND filename=? "
                    "AND json_extract(summary, '$.customer')=? AND json_extract(summary, '$.testDate')=?",
                    (row["source"], row["filename"], current.get("customer", ""), current.get("testDate", "")),
                ).fetchone()[0]
            next_seq = int(max_seq or 0) + 1
            new_doc = {
                key: value
                for key, value in current.items()
                if key not in ("trace", "traceCol", "editOverlay", "revisions", "recordHash", "recordId")
            }
            new_doc.update(
                seqNo=next_seq,
                traceCol=trace_col,
                marks=revised_marks,
                verdict=verdict,
                totalPoints=len(freq_hz),
                received=len(freq_hz),
                **factor_meta,
            )
            _parse_single_record(new_doc, 0)
            new_id = uuid4().hex
            audit = [{"at": now, "action": "waveform_save_as_new", "fromId": record_id}]
            conn.execute(
                "INSERT INTO legacy_archive_records(id, source, filename, body, summary, revision_log) VALUES (?, ?, ?, ?, ?, ?)",
                (new_id, row["source"], row["filename"], _encode(new_doc), _encode(_summary(new_doc)), _encode(audit)),
            )
            self._mirror(conn, new_id, new_doc.get("archiveFile"))
            return {"id": new_id, "seqNo": next_seq, "verdict": verdict}

    def batch(self, action, ids, updates, curve):
        now = datetime.now().astimezone().isoformat(timespec="seconds")
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            rows = self.load(ids, conn, deleted=action == "restore")
            raw = [json.loads(row["body"]) for row in rows]
            if action == "merge":
                doc = _merged([_apply_record_overlay(row) for row in raw])
                doc["mergedFrom"] = ids
                existing_seq = conn.execute(
                    "SELECT MAX(CAST(json_extract(summary, '$.seqNo') AS INTEGER)) FROM legacy_archive_records WHERE source=?",
                    (rows[0]["source"],),
                ).fetchone()[0]
                doc["seqNo"] = (existing_seq or 0) + 1
                record_id = uuid4().hex
                conn.execute("INSERT INTO legacy_archive_records(id, source, filename, body, summary) VALUES (?, ?, ?, ?, ?)",
                             (record_id, rows[0]["source"], "MergeRec", _encode(doc), _encode(_summary(doc))))
                return record_id
            for row, doc in zip(rows, raw):
                audit = json.loads(row["revision_log"])
                audit.append({"at": now, "action": action, "changes": updates, "limit": curve})
                if action == "edit":
                    changes = dict(updates)
                    if curve:
                        current = _apply_record_overlay(doc)
                        changes.update(limitId=curve["id"], limitAName=curve["name"], limitAPoints=curve["points"],
                                       limitAInterp=curve["interpolation"])
                        prior = current.get("limitId") or ""
                        if prior and not current.get("limitBId") and not current.get("limitBPoints"):
                            changes["limitBId"] = prior
                        marks = [dict(mark) for mark in current.get("marks") or []]
                        for mark in marks:
                            if str(mark.get("det") or "").upper() in ("AVG", "CAV"):
                                continue
                            limit = _limit_value(curve["points"], float(mark["f"]), curve["interpolation"])
                            actual = number(mark.get("actual"))
                            margin = round(limit - actual, 2) if actual is not None else None
                            mark.update(limit=round(limit, 2), limQp=round(limit, 2), margin=margin, **{"pass": margin >= 0 if margin is not None else None})
                        changes["marks"] = marks
                        changes["verdict"] = _verdict({**current, **changes})
                    doc.setdefault("revisions", []).append({"at": now, "actor": "本机档案库", "changes": changes})
                conn.execute("UPDATE legacy_archive_records SET body=?, summary=?, revision_log=?, deleted=? WHERE id=?",
                             (_encode(doc), _encode(_summary(doc)), _encode(audit), action == "delete", row["id"]))
                self._mirror(conn, row["id"], doc.get("archiveFile"))
        return None
