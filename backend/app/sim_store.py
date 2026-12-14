from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import threading
import typing
import uuid

from .archive_cipher import connect_database, migrate_plain_database, sqlite3
from .schemas import (
    API_VERSION,
    FinalPointResult,
    PrescanWaveformMeta,
    ReportWaveformInfo,
    EutEnvironment,
    SavedSimRecordDetail,
    SavedSimRecordSummary,
    SimRecordWaveformResponse,
    SimRecordWrite,
)
from .waveform_codec import (
    WAVEFORM_ENCODING,
    WaveformValidationError,
    decode_trace_zlib_to_b64,
    validate_limit_spec,
    validate_marker_structure,
)
from .configure_files import load_configure_folder, sync_configure_folder
from .curve_files import load_curve_folder, merge_paired_limits, resolve_curve_root, sync_curve_folder
from .workbench_config import ReportHeader, WorkbenchConfig


def resolve_default_sim_db_path() -> Path:
    override = os.environ.get("AFROCE_DB_PATH", "").strip()
    if override:
        return Path(override)
    local_app = os.environ.get("LOCALAPPDATA") or str(Path.home())
    return Path(local_app) / "AfroCE" / "sim_records.sqlite3"


class SimRecordKeyConflictError(Exception):
    """同一个保存键已被其他终测任务使用。"""


class SimRecordStore:
    """独立 SQLite 模拟终测记录存储；与正式客户档案完全隔离。"""

    def __init__(self, db_path: Path | None = None, *, portable: bool = False,
                 file_identity: tuple[int, int] | None = None) -> None:
        self.db_path = Path(db_path) if db_path is not None else resolve_default_sim_db_path()
        self.curve_root = resolve_curve_root(Path(db_path) if db_path is not None else None)
        self.limits_dir = self.curve_root / "limits"
        self.factors_dir = self.curve_root / "factors"
        self.configures_dir = self.curve_root / "configures"
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._portable = portable
        migrate_plain_database(self.db_path, "sim_records")
        self._init_schema(file_identity)

    @contextmanager
    def _connect(self) -> typing.Iterator[sqlite3.Connection]:
        conn = connect_database(self.db_path)
        try:
            conn.execute("PRAGMA foreign_keys = ON")
            conn.execute("PRAGMA journal_mode = " + ("DELETE" if self._portable else "WAL"))
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_schema(self, file_identity: tuple[int, int] | None) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS sim_records (
                    record_id TEXT PRIMARY KEY,
                    idempotency_key TEXT NOT NULL UNIQUE,
                    is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated = 1),
                    mode_label TEXT NOT NULL DEFAULT '模拟',
                    source_mode TEXT NOT NULL,
                    prescan_task_id TEXT,
                    final_task_id TEXT NOT NULL,
                    detectors TEXT NOT NULL,
                    final_status TEXT NOT NULL,
                    eut_customer TEXT NOT NULL DEFAULT '',
                    eut_product TEXT NOT NULL DEFAULT '',
                    eut_model TEXT NOT NULL DEFAULT '',
                    eut_line TEXT NOT NULL DEFAULT 'L1',
                    eut_note TEXT NOT NULL DEFAULT '',
                    eut_environment TEXT NOT NULL DEFAULT '{}',
                    limit_a_name TEXT NOT NULL DEFAULT '',
                    limit_b_name TEXT NOT NULL DEFAULT '',
                    total_points INTEGER NOT NULL,
                    completed_points INTEGER NOT NULL,
                    failed_points INTEGER NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS workbench_config (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sim_record_points (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    record_id TEXT NOT NULL REFERENCES sim_records(record_id) ON DELETE CASCADE,
                    point_order INTEGER NOT NULL,
                    marker_id TEXT NOT NULL,
                    raw_index INTEGER NOT NULL,
                    freq_hz REAL NOT NULL,
                    is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated = 1),
                    prescan_detector TEXT NOT NULL,
                    prescan_reading_db REAL NOT NULL,
                    prescan_limit_db REAL,
                    prescan_margin_db REAL,
                    prescan_pass INTEGER,
                    prescan_pick_mode TEXT NOT NULL DEFAULT 'nearest',
                    status TEXT NOT NULL,
                    qp_db REAL,
                    qp_limit_db REAL,
                    qp_margin_db REAL,
                    qp_pass INTEGER,
                    avg_db REAL,
                    avg_limit_db REAL,
                    avg_margin_db REAL,
                    avg_pass INTEGER,
                    error TEXT,
                    measured_at REAL
                );
                CREATE TABLE IF NOT EXISTS sim_record_report_headers (
                    record_id TEXT PRIMARY KEY REFERENCES sim_records(record_id) ON DELETE CASCADE,
                    header_json TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sim_record_waveforms (
                    record_id TEXT PRIMARY KEY REFERENCES sim_records(record_id) ON DELETE CASCADE,
                    encoding TEXT NOT NULL,
                    point_count INTEGER NOT NULL,
                    total_points INTEGER NOT NULL,
                    prescan_status TEXT NOT NULL,
                    prescan_complete INTEGER NOT NULL,
                    has_pk INTEGER NOT NULL,
                    has_avg INTEGER NOT NULL,
                    has_qp INTEGER NOT NULL,
                    limit_spec_json TEXT NOT NULL,
                    markers_json TEXT NOT NULL,
                    trace_blob BLOB NOT NULL,
                    stored_bytes INTEGER NOT NULL,
                    created_at TEXT NOT NULL
                );
                """
            )
            if file_identity is not None:
                application_id, version = file_identity
                conn.execute(f"PRAGMA application_id = {application_id}")
                conn.execute(f"PRAGMA user_version = {version}")
            self._ensure_final_task_index(conn)
            columns = {row[1] for row in conn.execute("PRAGMA table_info(sim_records)")}
            if "eut_customer" not in columns:
                conn.execute("ALTER TABLE sim_records ADD COLUMN eut_customer TEXT NOT NULL DEFAULT ''")
            if "eut_environment" not in columns:
                conn.execute("ALTER TABLE sim_records ADD COLUMN eut_environment TEXT NOT NULL DEFAULT '{}'")
            # 历史列表默认按保存时间倒序并支持日期区间过滤，给 created_at 建索引。
            conn.execute(
                "CREATE INDEX IF NOT EXISTS ix_sim_records_created ON sim_records(created_at)"
            )

    def load_config(self) -> WorkbenchConfig:
        with self._connect() as conn:
            row = conn.execute("SELECT value FROM workbench_config WHERE id=1").fetchone()
        cfg = WorkbenchConfig.model_validate_json(row["value"]) if row else WorkbenchConfig()
        self.limits_dir.mkdir(parents=True, exist_ok=True)
        self.factors_dir.mkdir(parents=True, exist_ok=True)

        disk_limits = load_curve_folder(self.limits_dir, is_limit=True)
        if disk_limits or cfg.limits:
            cfg.limits, id_remap = merge_paired_limits(disk_limits or cfg.limits)
            cfg.remap_limit_ids(id_remap)
            if not disk_limits:
                sync_curve_folder(self.limits_dir, cfg.limits, is_limit=True)

        disk_factors = load_curve_folder(self.factors_dir, is_limit=False)
        if disk_factors:
            cfg.factors = disk_factors
        elif cfg.factors:
            sync_curve_folder(self.factors_dir, cfg.factors, is_limit=False)

        disk_profiles = load_configure_folder(self.configures_dir)
        if disk_profiles:
            cfg.configureProfiles = disk_profiles
        elif cfg.configureProfiles:
            sync_configure_folder(self.configures_dir, cfg.configureProfiles)
        return cfg

    def get_report_header(self, record_id: str) -> ReportHeader | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT header_json FROM sim_record_report_headers WHERE record_id = ?", (record_id,),
            ).fetchone()
        return ReportHeader.model_validate_json(row["header_json"]) if row else None

    def save_config(self, config: WorkbenchConfig) -> None:
        with self._lock:
            merged_limits, id_remap = merge_paired_limits(config.limits)
            if id_remap:
                config.limits = merged_limits
                config.remap_limit_ids(id_remap)
            sync_curve_folder(self.limits_dir, config.limits, is_limit=True)
            sync_curve_folder(self.factors_dir, config.factors, is_limit=False)
            sync_configure_folder(self.configures_dir, config.configureProfiles)
            with self._connect() as conn:
                conn.execute(
                    "INSERT INTO workbench_config(id, value) VALUES (1, ?) "
                    "ON CONFLICT(id) DO UPDATE SET value=excluded.value",
                    (config.model_dump_json(),),
                )

    @staticmethod
    def _ensure_final_task_index(conn: sqlite3.Connection) -> None:
        """让 final_task_id 唯一：同一终测任务只能产生一条记录。

        旧版本允许同一任务写多条，历史库可能已有重复行。这里不删任何数据：唯一索引建
        不起来时退回普通索引，由 save_record 的查询去重继续保证「返回原记录」。
        """
        try:
            conn.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS ux_sim_records_final_task "
                "ON sim_records(final_task_id)"
            )
        except sqlite3.IntegrityError:
            conn.execute(
                "CREATE INDEX IF NOT EXISTS ix_sim_records_final_task "
                "ON sim_records(final_task_id)"
            )

    @staticmethod
    def _row_to_point(row: sqlite3.Row) -> FinalPointResult:
        return FinalPointResult(
            markerId=str(row["marker_id"]),
            rawIndex=int(row["raw_index"]),
            freqHz=float(row["freq_hz"]),
            isSimulated=bool(row["is_simulated"]),
            prescanDetector=row["prescan_detector"],
            prescanReadingDb=float(row["prescan_reading_db"]),
            prescanLimitDb=row["prescan_limit_db"],
            prescanMarginDb=row["prescan_margin_db"],
            prescanPass=None if row["prescan_pass"] is None else bool(row["prescan_pass"]),
            prescanPickMode=str(row["prescan_pick_mode"]),
            status=row["status"],
            qpDb=row["qp_db"],
            qpLimitDb=row["qp_limit_db"],
            qpMarginDb=row["qp_margin_db"],
            qpPass=None if row["qp_pass"] is None else bool(row["qp_pass"]),
            avgDb=row["avg_db"],
            avgLimitDb=row["avg_limit_db"],
            avgMarginDb=row["avg_margin_db"],
            avgPass=None if row["avg_pass"] is None else bool(row["avg_pass"]),
            error=row["error"],
            measuredAt=row["measured_at"],
        )

    @staticmethod
    def _row_to_summary(row: sqlite3.Row) -> SavedSimRecordSummary:
        keys = row.keys()
        has_wf = "wf_point_count" in keys and row["wf_point_count"] is not None
        wf_meta = (
            PrescanWaveformMeta(
                pointCount=int(row["wf_point_count"]),
                totalPoints=int(row["wf_total_points"]),
                prescanStatus=str(row["wf_prescan_status"]),
                prescanComplete=bool(row["wf_prescan_complete"]),
                hasPk=bool(row["wf_has_pk"]),
                hasAvg=bool(row["wf_has_avg"]),
                hasQp=bool(row["wf_has_qp"]),
                storedBytes=int(row["wf_stored_bytes"]),
            )
            if has_wf
            else None
        )
        return SavedSimRecordSummary(
            recordId=str(row["record_id"]),
            idempotencyKey=str(row["idempotency_key"]),
            isSimulated=True,
            modeLabel=str(row["mode_label"] or "模拟"),
            sourceMode=row["source_mode"],
            prescanTaskId=row["prescan_task_id"],
            finalTaskId=str(row["final_task_id"]),
            detectors=row["detectors"],
            finalStatus=row["final_status"],
            eutCustomer=str(row["eut_customer"]),
            eutProduct=str(row["eut_product"]),
            eutModel=str(row["eut_model"]),
            eutLine=str(row["eut_line"]),
            limitAName=str(row["limit_a_name"]),
            limitBName=str(row["limit_b_name"]),
            totalPoints=int(row["total_points"]),
            completedPoints=int(row["completed_points"]),
            failedPoints=int(row["failed_points"]),
            createdAt=str(row["created_at"]),
            hasWaveform=has_wf,
            waveformMeta=wf_meta,
        )

    _SUMMARY_SELECT = """
        SELECT
            r.*,
            w.point_count AS wf_point_count,
            w.total_points AS wf_total_points,
            w.prescan_status AS wf_prescan_status,
            w.prescan_complete AS wf_prescan_complete,
            w.has_pk AS wf_has_pk,
            w.has_avg AS wf_has_avg,
            w.has_qp AS wf_has_qp,
            w.stored_bytes AS wf_stored_bytes
        FROM sim_records r
        LEFT JOIN sim_record_waveforms w ON w.record_id = r.record_id
    """

    def _fetch_detail(self, conn: sqlite3.Connection, record_id: str) -> SavedSimRecordDetail | None:
        head = conn.execute(
            f"{self._SUMMARY_SELECT} WHERE r.record_id = ?",
            (record_id,),
        ).fetchone()
        if head is None:
            return None
        pt_rows = conn.execute(
            "SELECT * FROM sim_record_points WHERE record_id = ? ORDER BY point_order ASC",
            (record_id,),
        ).fetchall()
        summary = self._row_to_summary(head)
        return SavedSimRecordDetail(
            **summary.model_dump(),
            eutNote=str(head["eut_note"]),
            eutEnvironment=EutEnvironment.model_validate_json(head["eut_environment"]),
            points=[self._row_to_point(r) for r in pt_rows],
        )

    @staticmethod
    def _find_record_id(
        conn: sqlite3.Connection,
        final_task_id: str,
    ) -> str | None:
        row = conn.execute(
            "SELECT record_id FROM sim_records WHERE final_task_id = ? "
            "ORDER BY created_at ASC, rowid ASC LIMIT 1",
            (final_task_id,),
        ).fetchone()
        return str(row["record_id"]) if row is not None else None

    def find_by_final_task(self, final_task_id: str) -> SavedSimRecordDetail | None:
        """已落库的终测任务记录；服务重启后仍可命中。"""
        with self._lock, self._connect() as conn:
            record_id = self._find_record_id(conn, final_task_id=final_task_id)
            if record_id is None:
                return None
            return self._fetch_detail(conn, record_id)

    def save_record(self, req: SimRecordWrite) -> tuple[SavedSimRecordDetail, bool]:
        """一个终测任务只落一条记录；重复请求（含并发、写入后重试）返回原记录。"""
        with self._lock, self._connect() as conn:
            # 旧库可能无法建立唯一索引，跨实例的查重与写入仍需串行执行。
            conn.execute("BEGIN IMMEDIATE")
            existing_id = self._find_record_id(conn, req.finalTaskId)
            if existing_id is not None:
                detail = self._fetch_detail(conn, existing_id)
                assert detail is not None
                return detail, True
            key_owner = conn.execute(
                "SELECT 1 FROM sim_records WHERE idempotency_key = ?",
                (req.idempotencyKey,),
            ).fetchone()
            if key_owner is not None:
                raise SimRecordKeyConflictError("保存键已被另一项终测任务使用")

            record_id = f"sim_{uuid.uuid4().hex[:12]}"
            created_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
            source_mode = "service" if req.sourceMode == "service" else "offline"
            completed_pts = sum(1 for p in req.points if p.status == "completed")
            failed_pts = sum(1 for p in req.points if p.status == "failed")

            conn.execute(
                """
                INSERT INTO sim_records (
                    record_id, idempotency_key, is_simulated, mode_label,
                    source_mode, prescan_task_id, final_task_id, detectors, final_status,
                    eut_customer, eut_product, eut_model, eut_line, eut_note, eut_environment, limit_a_name, limit_b_name,
                    total_points, completed_points, failed_points, created_at
                ) VALUES (?, ?, 1, '模拟', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    record_id,
                    req.idempotencyKey,
                    source_mode,
                    req.prescanTaskId,
                    req.finalTaskId,
                    req.detectors,
                    req.finalStatus,
                    req.eutCustomer,
                    req.eutProduct,
                    req.eutModel,
                    req.eutLine,
                    req.eutNote,
                    req.eutEnvironment.model_dump_json(),
                    req.limitAName,
                    req.limitBName,
                    len(req.points),
                    completed_pts,
                    failed_pts,
                    created_at,
                ),
            )

            config = conn.execute("SELECT value FROM workbench_config WHERE id=1").fetchone()
            header = WorkbenchConfig.model_validate_json(config["value"]).report if config else ReportHeader()
            conn.execute(
                "INSERT INTO sim_record_report_headers VALUES (?, ?)",
                (record_id, header.model_dump_json()),
            )

            for idx, pt in enumerate(req.points):
                conn.execute(
                    """
                    INSERT INTO sim_record_points (
                        record_id, point_order, marker_id, raw_index, freq_hz, is_simulated,
                        prescan_detector, prescan_reading_db, prescan_limit_db,
                        prescan_margin_db, prescan_pass, prescan_pick_mode,
                        status, qp_db, qp_limit_db, qp_margin_db, qp_pass,
                        avg_db, avg_limit_db, avg_margin_db, avg_pass, error, measured_at
                    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        record_id,
                        idx,
                        pt.markerId,
                        pt.rawIndex,
                        pt.freqHz,
                        pt.prescanDetector,
                        pt.prescanReadingDb,
                        pt.prescanLimitDb,
                        pt.prescanMarginDb,
                        None if pt.prescanPass is None else (1 if pt.prescanPass else 0),
                        pt.prescanPickMode,
                        pt.status,
                        pt.qpDb,
                        pt.qpLimitDb,
                        pt.qpMarginDb,
                        None if pt.qpPass is None else (1 if pt.qpPass else 0),
                        pt.avgDb,
                        pt.avgLimitDb,
                        pt.avgMarginDb,
                        None if pt.avgPass is None else (1 if pt.avgPass else 0),
                        pt.error,
                        pt.measuredAt,
                    ),
                )

            if req.waveform is not None:
                wf = req.waveform
                conn.execute(
                    """
                    INSERT INTO sim_record_waveforms (
                        record_id, encoding, point_count, total_points, prescan_status,
                        prescan_complete, has_pk, has_avg, has_qp, limit_spec_json,
                        markers_json, trace_blob, stored_bytes, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        record_id,
                        wf.encoding,
                        wf.pointCount,
                        wf.totalPoints,
                        wf.prescanStatus,
                        1 if wf.prescanComplete else 0,
                        1 if wf.hasPk else 0,
                        1 if wf.hasAvg else 0,
                        1 if wf.hasQp else 0,
                        wf.limitSpecJson,
                        wf.markersJson,
                        sqlite3.Binary(wf.traceBlob),
                        wf.storedBytes,
                        created_at,
                    ),
                )

            detail = self._fetch_detail(conn, record_id)
            assert detail is not None
            return detail, False

    @staticmethod
    def _like_pattern(term: str) -> str:
        escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        return f"%{escaped}%"

    def query_records(
        self,
        *,
        page: int = 1,
        page_size: int = 20,
        date_from: str | None = None,
        date_to: str | None = None,
        product: str = "",
        model: str = "",
    ) -> tuple[list[SavedSimRecordSummary], int]:
        """按日期区间/产品/型号过滤整个模拟库，返回当前页与全库命中数。

        created_at 是带本地时区偏移的 ISO 字符串，日期比较统一取前 10 位（本地日期），
        避免跨时区偏移的字符串比较错位。
        """
        where: list[str] = []
        params: list[object] = []
        if date_from:
            where.append("substr(created_at, 1, 10) >= ?")
            params.append(date_from)
        if date_to:
            where.append("substr(created_at, 1, 10) <= ?")
            params.append(date_to)
        product_term = product.strip()
        if product_term:
            where.append("eut_product LIKE ? ESCAPE '\\'")
            params.append(self._like_pattern(product_term))
        model_term = model.strip()
        if model_term:
            where.append("eut_model LIKE ? ESCAPE '\\'")
            params.append(self._like_pattern(model_term))

        clause = (" WHERE " + " AND ".join(where).replace("created_at", "r.created_at").replace("eut_product", "r.eut_product").replace("eut_model", "r.eut_model")) if where else ""
        safe_page = max(1, int(page))
        safe_size = max(1, min(int(page_size), 200))
        offset = (safe_page - 1) * safe_size

        with self._lock, self._connect() as conn:
            total_row = conn.execute(
                f"SELECT COUNT(*) AS n FROM sim_records r{clause}",
                tuple(params),
            ).fetchone()
            total = int(total_row["n"]) if total_row is not None else 0
            rows = conn.execute(
                f"{self._SUMMARY_SELECT}{clause} "
                "ORDER BY r.created_at DESC, r.rowid DESC LIMIT ? OFFSET ?",
                (*params, safe_size, offset),
            ).fetchall()
            return [self._row_to_summary(r) for r in rows], total

    def list_records(self, limit: int = 50) -> list[SavedSimRecordSummary]:
        rows, _ = self.query_records(page=1, page_size=max(1, min(limit, 200)))
        return rows

    def get_waveform(self, record_id: str) -> tuple[bool, SimRecordWaveformResponse | None]:
        """按需读取完整波形快照；返回 (record_exists, waveform_response_or_none)。"""
        with self._lock, self._connect() as conn:
            rec = conn.execute(
                "SELECT record_id, source_mode, prescan_task_id, final_task_id FROM sim_records WHERE record_id = ?",
                (record_id,),
            ).fetchone()
            if rec is None:
                return False, None
            wf = conn.execute(
                "SELECT * FROM sim_record_waveforms WHERE record_id = ?",
                (record_id,),
            ).fetchone()
            if wf is None:
                return True, None
            point_count = int(wf["point_count"])
            try:
                trace_b64 = decode_trace_zlib_to_b64(bytes(wf["trace_blob"]), point_count)
                limit_spec = json.loads(str(wf["limit_spec_json"] or "{}"))
                markers = json.loads(str(wf["markers_json"] or "[]"))
                validate_limit_spec(limit_spec)
                if not isinstance(markers, list):
                    raise WaveformValidationError("markers 必须为数组", "INVALID_MARKER_FORMAT")
                for idx, mk in enumerate(markers):
                    validate_marker_structure(mk, idx)
                    raw_idx = mk["rawIndex"]
                    if raw_idx < 0 or raw_idx >= point_count:
                        raise WaveformValidationError(
                            f"标点[{idx}].rawIndex={raw_idx} 越界（0..{point_count - 1}）",
                            "MARKER_INDEX_OUT_OF_RANGE",
                        )
            except WaveformValidationError as exc:
                raise WaveformValidationError(
                    f"历史波形快照已损坏（{exc}）。原记录已保留，未使用默认限值替代。",
                    error_code="CORRUPTED_WAVEFORM_SNAPSHOT",
                    status_code=422,
                ) from exc
            except Exception as exc:
                raise WaveformValidationError(
                    f"历史波形快照解析失败（{exc}）。原记录已保留，未使用默认限值替代。",
                    error_code="CORRUPTED_WAVEFORM_SNAPSHOT",
                    status_code=422,
                ) from exc
            return True, SimRecordWaveformResponse(
                apiVersion=API_VERSION,
                recordId=str(rec["record_id"]),
                isSimulated=True,
                modeLabel="模拟测试",
                sourceMode=rec["source_mode"],
                prescanTaskId=rec["prescan_task_id"],
                finalTaskId=str(rec["final_task_id"]),
                pointCount=point_count,
                totalPoints=int(wf["total_points"]),
                prescanStatus=str(wf["prescan_status"]),
                prescanComplete=bool(wf["prescan_complete"]),
                hasPk=bool(wf["has_pk"]),
                hasAvg=bool(wf["has_avg"]),
                hasQp=bool(wf["has_qp"]),
                storedBytes=int(wf["stored_bytes"]),
                encoding=str(wf["encoding"] or WAVEFORM_ENCODING),
                traceB64=trace_b64,
                limitSpec=limit_spec,
                markers=markers,
            )

    def get_record(self, record_id: str) -> SavedSimRecordDetail | None:
        with self._lock, self._connect() as conn:
            return self._fetch_detail(conn, record_id)

    def inspect_waveform_for_report(self, record_id: str) -> ReportWaveformInfo:
        """轻量探测报告波形可用性（不解压 trace_blob，仅校验元数据、限值与标点）。"""
        with self._lock, self._connect() as conn:
            wf = conn.execute(
                """
                SELECT point_count, total_points, prescan_status, prescan_complete,
                       has_pk, has_avg, has_qp, limit_spec_json, markers_json,
                       length(trace_blob) AS blob_len
                FROM sim_record_waveforms
                WHERE record_id = ?
                """,
                (record_id,),
            ).fetchone()
            if wf is None:
                return ReportWaveformInfo(
                    status="missing",
                    notice="该记录未保存波形",
                )
            point_count = int(wf["point_count"])
            total_points = int(wf["total_points"])
            prescan_status = str(wf["prescan_status"] or "")
            prescan_complete = bool(wf["prescan_complete"])
            has_pk = bool(wf["has_pk"])
            has_avg = bool(wf["has_avg"])
            has_qp = bool(wf["has_qp"])
            blob_len = int(wf["blob_len"] or 0)
            try:
                if point_count <= 0 or blob_len <= 0:
                    raise WaveformValidationError("波形字节为空", "INVALID_TRACE_LENGTH")
                limit_spec = json.loads(str(wf["limit_spec_json"] or "{}"))
                markers = json.loads(str(wf["markers_json"] or "[]"))
                validate_limit_spec(limit_spec)
                if not isinstance(markers, list):
                    raise WaveformValidationError("markers 必须为数组", "INVALID_MARKER_FORMAT")
                for idx, mk in enumerate(markers):
                    validate_marker_structure(mk, idx)
                    raw_idx = mk["rawIndex"]
                    if raw_idx < 0 or raw_idx >= point_count:
                        raise WaveformValidationError(
                            f"标点[{idx}].rawIndex={raw_idx} 越界（0..{point_count - 1}）",
                            "MARKER_INDEX_OUT_OF_RANGE",
                        )
            except Exception as exc:
                return ReportWaveformInfo(
                    status="corrupted",
                    notice=f"历史波形快照已损坏，波形图不可用（{exc}）。原记录已保留，未使用默认限值替代。",
                    pointCount=point_count,
                    totalPoints=total_points,
                    prescanStatus=prescan_status,
                    prescanComplete=prescan_complete,
                    hasPk=has_pk,
                    hasAvg=has_avg,
                    hasQp=has_qp,
                )

            notice = (
                ""
                if prescan_complete
                else f"预扫未完成（已采集 {point_count} / {total_points} 点）"
            )
            return ReportWaveformInfo(
                status="available",
                notice=notice,
                pointCount=point_count,
                totalPoints=total_points,
                prescanStatus=prescan_status,
                prescanComplete=prescan_complete,
                hasPk=has_pk,
                hasAvg=has_avg,
                hasQp=has_qp,
                chartUrl=f"/api/v1/sim-records/{record_id}/report-chart.png",
            )
