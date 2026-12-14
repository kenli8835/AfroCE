"""Versioned local archive library endpoints."""
from datetime import date
import io
import json
import math
from tempfile import SpooledTemporaryFile
from typing import Annotated, Literal
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field, FiniteFloat
from starlette.concurrency import run_in_threadpool

from .archive_cipher import sqlite3
from .archive_exports import MIMES, export_archive, export_batch_pdf
from .archive_library import record_docs
from .archive_limits import PRESETS
from .archive_reader import parse_archive_bytes
from .paradox_archive import import_traces
from .report_font import ReportFontMissingError
from .scan_record import ArchiveMetadata, limit_changes, limit_curve, scan_document
from .receiver_routes import local_control

router = APIRouter(prefix="/api/v1/archive-library", tags=["archive-library"])
ShortText = Annotated[str, Field(max_length=120)]


class Selection(BaseModel):
    ids: list[Annotated[str, Field(pattern=r"^[0-9a-f]{32,64}$")]] = Field(min_length=1, max_length=200)

    def unique_ids(self):
        return list(dict.fromkeys(self.ids))


class Batch(Selection):
    action: Literal["edit", "merge", "delete", "restore"]
    customer: ShortText = ""
    product: ShortText = ""
    model: ShortText = ""
    note: ShortText = ""
    operator: ShortText = ""
    limitId: ShortText = ""


class NewArchive(BaseModel):
    customer: ShortText
    date: date


class ArchiveMarkEdit(BaseModel):
    id: Annotated[str, Field(min_length=1, max_length=160)]
    freqHz: Annotated[FiniteFloat, Field(gt=0)]
    targetFreqHz: Annotated[FiniteFloat, Field(gt=0)] | None = None
    detector: Literal["PK", "QP", "AVG"]
    readingDb: FiniteFloat | None
    finalQp: bool = False
    overload: bool = False
    rawDb: FiniteFloat | None = None
    factorDb: FiniteFloat | None = None
    limitDb: FiniteFloat | None
    marginDb: FiniteFloat | None
    passed: bool
    remark: Annotated[str, Field(max_length=1000)] = ""
    checked: bool | None = None


class ArchiveRevision(ArchiveMetadata):
    limits: dict[Literal["A", "B"], Annotated[str, Field(min_length=1, max_length=120)]] = Field(default_factory=dict)
    markers: list[ArchiveMarkEdit] = Field(max_length=5000)


class SaveScan(ArchiveRevision):
    runId: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]


class SaveWaveformBody(BaseModel):
    freqHz: list[FiniteFloat] = Field(min_length=1, max_length=200_000)
    pk: list[FiniteFloat | None] = Field(min_length=1, max_length=200_000)
    avg: list[FiniteFloat | None] = Field(min_length=1, max_length=200_000)
    qp: list[FiniteFloat | None] | None = Field(default=None, max_length=200_000)
    factorDb: list[FiniteFloat | None] | None = Field(default=None, max_length=200_000)
    activeSlots: dict[str, str] | None = None
    usedFactors: list[dict[str, str]] | None = None
    markers: list[ArchiveMarkEdit] = Field(default_factory=list, max_length=5000)
    asNew: bool = False


def _library(request):
    return request.app.state.archive_library


def _safe(operation, *args, **kwargs):
    try:
        return operation(*args, **kwargs)
    except ReportFontMissingError as exc:
        raise HTTPException(503, str(exc)) from exc
    except (ValueError, TypeError, OverflowError, IndexError) as exc:
        raise HTTPException(422, str(exc)) from exc
    except KeyError as exc:
        raise HTTPException(404, str(exc).strip("'")) from exc
    except (OSError, sqlite3.DatabaseError) as exc:
        raise HTTPException(503, f"无法写入档案文件：{exc}") from exc


@router.get("")
def list_archives(request: Request, source: Literal["local", "paradox"] = "local", deleted: bool = False):
    return _library(request).list_records(source, deleted)


@router.post("/sync-local")
def sync_local_archives(request: Request):
    return _library(request).import_directory(request.app.state.local_archive_root)


@router.get("/customers")
def archive_customers(request: Request):
    return _library(request).customers(request.app.state.local_archive_root)


@router.post("/new", status_code=201)
def new_archive(request: Request, body: NewArchive):
    if not body.customer.strip():
        raise HTTPException(422, "请输入客户名称")
    return _safe(_library(request).new, body.customer.strip(), body.date.isoformat(), request.app.state.local_archive_root)


@router.post("/import")
async def import_archive(request: Request, filename: str, kind: Literal["json", "db"] = "json", edit_index: int | None = None):
    if len(filename) > 240 or not filename.lower().endswith("." + kind):
        raise HTTPException(422, "文件名或类型无效")
    size = 0
    cap = (512 if kind == "db" else 48) * 1024 * 1024
    with SpooledTemporaryFile(max_size=2 * 1024 * 1024, mode="w+b") as stream:
        async for chunk in request.stream():
            size += len(chunk)
            if size > cap:
                raise HTTPException(413, "档案文件超出大小上限")
            await run_in_threadpool(stream.write, chunk)
        stream.seek(0)

        def ingest():
            if kind == "db":
                docs = import_traces(stream, filename)
            else:
                payload = json.loads(stream.read().decode("utf-8-sig"))
                docs = record_docs(payload)
            source = "paradox" if kind == "db" or (
                kind == "json" and isinstance(payload, dict) and payload.get("source") == "paradox"
            ) else "local"
            if edit_index is not None:
                if kind != "json" or not 0 <= edit_index < len(docs):
                    raise ValueError("找不到要修订的旧档记录")
                docs = [docs[edit_index]]
            result = _safe(_library(request).import_docs, docs, source, filename, identify=edit_index is not None)
            if kind == "db" and not (result["imported"] or result["skipped"]):
                raise ValueError("未找到有效的传导电压迹线记录")
            return result
        return await run_in_threadpool(_safe, ingest)


@router.get("/{record_id}")
def get_archive(request: Request, record_id: str):
    row = _safe(_library(request).load, [record_id])[0]
    return _safe(parse_archive_bytes, row["body"].encode(), row["filename"])


@router.get("/{archive_id}/session")
def get_session(request: Request, archive_id: str, compact: bool = False, selected: str | None = None):
    if compact:
        filename, row, directory, index, next_seq, session_id = _safe(
            _library(request).session, archive_id, compact=True, selected=selected
        )
        result = _safe(parse_archive_bytes, row["body"].encode(), filename)
        record = result.records[0]
        record.libraryId = row["id"]
        record.recordIndex = index
        record.seqNo = directory[index]["seqNo"]
        result.nextSeqNo = next_seq
        result.archiveId = session_id
        result.recordCount = len(directory)
        return {**result.model_dump(by_alias=True), "directory": directory}
    filename, rows, next_seq, session_id = _safe(_library(request).session, archive_id)
    docs = [json.loads(row["body"]) for row in rows]
    result = _safe(parse_archive_bytes, json.dumps({"records": docs}).encode(), filename)
    result.nextSeqNo = next_seq
    result.archiveId = session_id
    for record, row in zip(result.records, rows):
        record.libraryId = row["id"]
    return result


@router.post("/{archive_id}/scan")
def save_scan(request: Request, archive_id: str, body: SaveScan):
    session = local_control(request, request.headers.get("X-AfroCE-Control"))
    snap, order, config = session.capture_archive_scan(archive_id, body.runId)
    marks = [{"id": mark.id, "f": mark.freqHz / 1e6, "det": mark.detector, "actual": mark.readingDb,
              "raw": mark.rawDb, "factor": mark.factorDb, "limit": mark.limitDb, "margin": mark.marginDb,
              "finalQp": mark.finalQp, "overload": mark.overload,
              "pass": mark.passed if mark.marginDb is not None and not mark.overload else None, "remark": mark.remark, "checked": mark.checked,
              **({"targetFreq": mark.targetFreqHz / 1e6} if mark.targetFreqHz is not None else {})}
             for mark in body.markers]
    metadata = body.model_dump(exclude={"markers", "customer", "line", "runId", "limits"})
    doc = scan_document(config, order.line, snap["points"], metadata)
    if body.limits:
        doc.update(_safe(limit_changes, request.app.state.sim_store.load_config(), body.limits))
    doc["marks"] = marks
    return _safe(_library(request).save_scan, archive_id, snap, doc)


@router.patch("/{record_id}")
def revise_archive(request: Request, record_id: str, body: ArchiveRevision):
    if len({mark.id for mark in body.markers}) != len(body.markers):
        raise HTTPException(422, "标点编号必须唯一")
    changes = body.model_dump(exclude={"markers", "temp", "limits"})
    changes["temperature"] = body.temp
    # Keep older clients that read temp instead of temperature consistent.
    changes["temp"] = body.temp
    config = request.app.state.sim_store.load_config()
    changes.update(_safe(limit_changes, config, body.limits))
    curves = {slot: _safe(limit_curve, config, id_, slot) for slot, id_ in body.limits.items()}
    verdict = _safe(_library(request).revise, record_id, changes, body.markers, curves)
    return {"id": record_id, "verdict": verdict}


@router.patch("/{record_id}/waveform")
def save_edited_waveform(request: Request, record_id: str, body: SaveWaveformBody):
    if len(body.pk) != len(body.freqHz) or len(body.avg) != len(body.freqHz):
        raise HTTPException(422, "波形通道点数与频点数量不一致")
    if body.qp is not None and len(body.qp) != len(body.freqHz):
        raise HTTPException(422, "QP 通道点数与频点数量不一致")
    if body.factorDb is not None and len(body.factorDb) != len(body.freqHz):
        raise HTTPException(422, "因子通道点数与频点数量不一致")
    return _safe(
        _library(request).save_waveform,
        record_id,
        body.freqHz,
        body.pk,
        body.avg,
        body.qp,
        body.markers,
        as_new=body.asNew,
        factor_db=body.factorDb,
        active_slots=body.activeSlots,
        used_factors=body.usedFactors,
    )


def _curve(request, id_):
    config = request.app.state.sim_store.load_config()
    custom = next((curve for curve in config.limits if curve.id == id_), None)
    if custom:
        points = sorted(custom.points, key=lambda point: point[0])
        if not points or any(f <= 0 or not math.isfinite(f) or not math.isfinite(v) for f, v in points):
            raise HTTPException(422, "所选自定义限值没有有效频点")
        return {"id": id_, "name": custom.name, "points": points, "interpolation": custom.interpolation}
    if id_ not in PRESETS:
        raise HTTPException(422, "未找到要使用的限值")
    interpolation, points, _ = PRESETS[id_]
    return {"id": id_, "name": id_, "points": points, "interpolation": interpolation}


@router.post("/batch")
def batch_archives(request: Request, body: Batch):
    ids = body.unique_ids()
    updates = {key: val.strip() for key, val in body.model_dump(exclude={"action", "ids", "limitId"}).items() if val.strip()}
    if body.action == "merge" and len(ids) < 2:
        raise HTTPException(422, "至少勾选两条记录")
    curve = _curve(request, body.limitId) if body.action == "edit" and body.limitId else None
    if body.action == "edit" and not (updates or curve):
        raise HTTPException(422, "请输入要修改的信息")
    result = _safe(_library(request).batch, body.action, ids, updates, curve)
    return {"affected": len(ids), "id": result}


def _report_config(request):
    config = request.app.state.sim_store.load_config()

    def limits(id_, slot):
        custom = next((curve for curve in config.limits if curve.id == id_), None)
        if custom:
            pts = custom.avgPoints if (slot == "B" and custom.avgPoints) else custom.points
            return pts, custom.interpolation
        interp, a, b = PRESETS.get(id_, ("LOG", None, None))
        return (a if slot == "A" else b), interp

    return config.report, limits


def _export_record(request, row, format):
    return _safe(export_archive, row, format, *_report_config(request))


@router.post("/export-open")
async def export_opened_archive(request: Request,
                                format: Literal["pdf", "docx", "xlsx", "txt", "png", "json", "csv"],
                                index: Annotated[int, Field(ge=0)] = 0):
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 48 * 1024 * 1024:
            raise HTTPException(413, "档案文件超出大小上限")
        raw.extend(chunk)

    def render():
        docs = record_docs(json.loads(raw.decode("utf-8-sig")))
        if index >= len(docs):
            raise HTTPException(404, "找不到打开的档案记录")
        row = {"id": "opened", "body": json.dumps(docs[index], ensure_ascii=False)}
        return _export_record(request, row, format)

    return Response(await run_in_threadpool(_safe, render), media_type=MIMES[format])


@router.post("/export")
def export_archives(request: Request, body: Selection,
                    format: Literal["pdf", "docx", "xlsx", "txt", "png", "json", "csv"]):
    ids = body.unique_ids()
    if len(ids) > 50:
        raise HTTPException(422, "一次最多导出 50 条档案")
    found = _safe(_library(request).load, ids)
    if len(found) > 1 and format == "pdf":
        return Response(_safe(export_batch_pdf, found, *_report_config(request)), media_type=MIMES["pdf"])

    def generate(row):
        return _export_record(request, row, format)

    if len(found) == 1:
        return Response(generate(found[0]), media_type=MIMES[format])

    output = io.BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        for idx, row in enumerate(found, 1):
            archive.writestr(f"CE-{idx:03}-{row['id'][:10]}.{format}", generate(row))
    return Response(output.getvalue(), media_type=MIMES["zip"])
