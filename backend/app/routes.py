from __future__ import annotations

from fastapi import APIRouter, Header, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse

from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory
from zlib import error as ZlibError

from starlette.concurrency import run_in_threadpool

from .archive_cipher import sqlite3
from .classified_records import MAX_ARCHIVE_BYTES, restore_monthly_archive, write_classified_record
from .archive_reader import parse_archive_bytes
from .final_manager import FinalMeasurementManager, FinalSaveRejectedError, build_sim_record_write
from .report import build_report_document
from .report_chart import render_report_waveform_png
from .report_font import ReportFontMissingError
from .report_pdf import plan_pagination, render_pdf
from .schemas import (
    ReportDocument,
    API_VERSION,
    CreateFinalTaskRequest,
    CreateTaskRequest,
    FinalTaskSnapshot,
    HealthResponse,
    ParsedArchiveResponse,
    PointsSliceResponse,
    SaveSimRecordRequest,
    SaveSimRecordResponse,
    SavedSimRecordDetail,
    SimRecordListResponse,
    SimRecordWaveformResponse,
    TaskStatusResponse,
)
from .sim_store import SimRecordKeyConflictError, SimRecordStore
from .task_manager import PrescanTaskManager
from .waveform_codec import WaveformValidationError
from .workbench_config import WorkbenchConfig

router = APIRouter(prefix="/api/v1", tags=["prescan"])


def _manager(request: Request) -> PrescanTaskManager:
    return request.app.state.task_manager


def _final_manager(request: Request) -> FinalMeasurementManager:
    return request.app.state.final_manager


def _sim_store(request: Request) -> SimRecordStore:
    return request.app.state.sim_store


@router.get("/workbench-config", response_model=WorkbenchConfig)
def get_workbench_config(request: Request) -> WorkbenchConfig:
    return _sim_store(request).load_config()


@router.put("/workbench-config", response_model=WorkbenchConfig)
def save_workbench_config(request: Request, config: WorkbenchConfig) -> WorkbenchConfig:
    store = _sim_store(request)
    store.save_config(config)
    return config


@router.get("/health", response_model=HealthResponse)
async def health(request: Request) -> HealthResponse:
    mgr = _manager(request)
    return HealthResponse(
        apiVersion=API_VERSION,
        serverInstanceId=mgr.server_instance_id,
        activeTaskId=mgr.active_task_id(),
        totalTasksInMemory=mgr.total_tasks_in_memory(),
        simulationEnabled=request.app.state.simulation_enabled,
    )


@router.post("/prescan/tasks", response_model=TaskStatusResponse, status_code=201)
async def create_prescan_task(
    payload: CreateTaskRequest,
    request: Request,
) -> TaskStatusResponse:
    return await _manager(request).create_task(payload)


@router.get("/prescan/tasks/{task_id}", response_model=TaskStatusResponse)
async def get_prescan_task(task_id: str, request: Request) -> TaskStatusResponse:
    return await _manager(request).get_status(task_id)


@router.post("/prescan/tasks/{task_id}/pause", response_model=TaskStatusResponse)
async def pause_prescan_task(task_id: str, request: Request) -> TaskStatusResponse:
    return await _manager(request).pause_task(task_id)


@router.post("/prescan/tasks/{task_id}/resume", response_model=TaskStatusResponse)
async def resume_prescan_task(task_id: str, request: Request) -> TaskStatusResponse:
    return await _manager(request).resume_task(task_id)


@router.post("/prescan/tasks/{task_id}/stop", response_model=TaskStatusResponse)
async def stop_prescan_task(task_id: str, request: Request) -> TaskStatusResponse:
    return await _manager(request).stop_task(task_id)


@router.get("/prescan/tasks/{task_id}/points", response_model=PointsSliceResponse)
async def get_prescan_points(
    task_id: str,
    request: Request,
    from_index: int = Query(default=0, ge=0, description="起始原始点索引"),
    limit: int = Query(default=5000, ge=1, le=20000, description="单次最多返回点数"),
) -> PointsSliceResponse:
    return _manager(request).get_points(task_id, from_index=from_index, limit=limit)


@router.get("/prescan/tasks/{task_id}/events")
async def stream_prescan_events(
    task_id: str,
    request: Request,
    after_seq: int | None = Query(default=None, ge=0, description="从此事件序号之后增量补发"),
    from_index: int | None = Query(default=None, ge=0, description="从此原始点索引开始补发"),
    simulate_drop_after: int | None = Query(
        default=None,
        ge=1,
        description="测试用：推送指定数量事件后主动断开连接",
    ),
    last_event_id: str | None = Header(default=None, alias="Last-Event-ID"),
) -> StreamingResponse:
    effective_after_seq = 0
    if after_seq is not None:
        effective_after_seq = after_seq
    elif last_event_id is not None and last_event_id.isdigit():
        effective_after_seq = int(last_event_id)

    mgr = _manager(request)
    # 若任务不存在，提前抛出 TaskNotFoundError 返回标准 404 JSON
    await mgr.get_status(task_id)

    return StreamingResponse(
        mgr.iter_sse_frames(
            task_id=task_id,
            after_seq=effective_after_seq,
            from_index=from_index,
            simulate_drop_after=simulate_drop_after,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/archives/parse", response_model=ParsedArchiveResponse)
async def parse_legacy_archive(
    request: Request,
    filename: str = Query(default="", description="旧档文件名（仅用于展示）"),
) -> ParsedArchiveResponse:
    raw = await request.body()
    if not raw:
        raise HTTPException(status_code=400, detail="请上传非空的旧档 JSON 文件")
    try:
        def read():
            library = request.app.state.archive_library
            with library.connect() as conn:
                return parse_archive_bytes(raw, file_name=filename, resolve_copy=lambda doc: library.known_copy(doc, conn))
        return await run_in_threadpool(read)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/final-tasks", response_model=FinalTaskSnapshot, status_code=201)
async def create_final_task(
    payload: CreateFinalTaskRequest,
    request: Request,
) -> FinalTaskSnapshot:
    if payload.sourceMode == "archive":
        raise HTTPException(
            status_code=403,
            detail="正式客户档案为只读模式，禁止发起模拟终测",
        )
    return await _final_manager(request).create_task(
        payload,
        task_manager=_manager(request),
        factor_config=_sim_store(request).load_config() if payload.prescanSnapshot and payload.prescanSnapshot.factorLine else None,
    )


@router.get("/final-tasks/{task_id}", response_model=FinalTaskSnapshot)
async def get_final_task(task_id: str, request: Request) -> FinalTaskSnapshot:
    return await _final_manager(request).get_task(task_id)


@router.post("/final-tasks/{task_id}/cancel", response_model=FinalTaskSnapshot)
async def cancel_final_task(task_id: str, request: Request) -> FinalTaskSnapshot:
    return await _final_manager(request).cancel_task(task_id)


@router.post("/sim-records", response_model=SaveSimRecordResponse, status_code=201)
async def save_sim_record(
    payload: SaveSimRecordRequest,
    request: Request,
    response: Response,
) -> SaveSimRecordResponse:
    if payload.sourceMode == "archive":
        raise HTTPException(
            status_code=403,
            detail="正式客户档案为只读模式，禁止保存或修改",
        )

    store = _sim_store(request)

    async def classified_path(detail):
        try:
            return str(await run_in_threadpool(write_classified_record, store, detail))
        except (OSError, ValueError, sqlite3.DatabaseError) as exc:
            raise HTTPException(503, f'模拟记录已保存，月档写入失败，请核对目录后重试。{exc}') from exc

    # 已落库的终测任务直接原样返回：服务重启后、并发点击、响应丢失后重试都命中这里。
    existing = store.find_by_final_task(payload.finalTaskId)
    if existing is not None:
        response.status_code = 200
        return SaveSimRecordResponse(
            apiVersion=API_VERSION,
            isSimulated=True,
            duplicate=True,
            record=existing,
            classifiedPath=await classified_path(existing),
        )

    # 未落库的任务必须由服务端终测快照背书：未知任务 404，未结束/无成功测点 409。
    final_mgr = _final_manager(request)
    snapshot = await final_mgr.get_task(payload.finalTaskId)
    waveform = final_mgr.get_task_waveform(payload.finalTaskId)
    write = build_sim_record_write(snapshot, payload, waveform=waveform)
    try:
        detail, duplicate = store.save_record(write)
    except SimRecordKeyConflictError as exc:
        raise FinalSaveRejectedError(str(exc), "IDEMPOTENCY_KEY_CONFLICT") from exc
    if duplicate:
        response.status_code = 200
    return SaveSimRecordResponse(
        apiVersion=API_VERSION,
        isSimulated=True,
        duplicate=duplicate,
        record=detail,
        classifiedPath=await classified_path(detail),
    )


def _parse_iso_date(value: str, field: str) -> str | None:
    text = (value or "").strip()
    if not text:
        return None
    try:
        return date.fromisoformat(text).isoformat()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"{field} 必须是 YYYY-MM-DD 日期") from exc


@router.get("/sim-records", response_model=SimRecordListResponse)
async def list_sim_records(
    request: Request,
    limit: int = Query(default=50, ge=1, le=200),
    page: int = Query(default=1, ge=1, description="页码，从 1 开始"),
    page_size: int = Query(default=0, ge=0, le=200, alias="pageSize", description="每页条数，0 表示沿用 limit"),
    date_from: str = Query(default="", alias="dateFrom", description="保存日期下限 YYYY-MM-DD"),
    date_to: str = Query(default="", alias="dateTo", description="保存日期上限 YYYY-MM-DD"),
    product: str = Query(default="", description="产品名称包含匹配"),
    model: str = Query(default="", description="型号包含匹配"),
) -> SimRecordListResponse:
    """历史列表：筛选作用于整个模拟库，records 只返回当前页。"""
    from_date = _parse_iso_date(date_from, "dateFrom")
    to_date = _parse_iso_date(date_to, "dateTo")
    if from_date and to_date and from_date > to_date:
        raise HTTPException(status_code=400, detail="dateFrom 不能晚于 dateTo")
    effective_size = page_size if page_size > 0 else limit
    rows, total = _sim_store(request).query_records(
        page=page,
        page_size=effective_size,
        date_from=from_date,
        date_to=to_date,
        product=product,
        model=model,
    )
    return SimRecordListResponse(
        apiVersion=API_VERSION,
        records=rows,
        total=total,
        page=page,
        pageSize=effective_size,
    )


@router.post("/sim-records/monthly-archive")
async def open_sim_monthly_archive(request: Request):
    with TemporaryDirectory(prefix="afroce-monthly-") as folder:
        source = Path(folder) / "source.db"
        try:
            size = 0
            with source.open("wb") as stream:
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > MAX_ARCHIVE_BYTES:
                        raise HTTPException(413, "月档超过 512 MiB")
                    await run_in_threadpool(stream.write, chunk)
            return await run_in_threadpool(restore_monthly_archive, _sim_store(request), source)
        except (sqlite3.IntegrityError, ValueError, TypeError, KeyError, OverflowError, ZlibError) as exc:
            raise HTTPException(422, f"无法打开月档。{exc}") from exc
        except sqlite3.OperationalError as exc:
            if exc.sqlite_errorcode not in (sqlite3.SQLITE_ERROR, sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB):
                raise HTTPException(503, "本地档案库暂不可写，请稍后重试") from exc
            raise HTTPException(422, "月档结构无效") from exc
        except sqlite3.DatabaseError as exc:
            raise HTTPException(422, "月档数据库格式无效或已损坏") from exc
        except OSError as exc:
            raise HTTPException(503, "无法写入本地档案目录，请检查权限或磁盘空间") from exc


@router.get("/sim-records/{record_id}", response_model=SavedSimRecordDetail)
async def get_sim_record(record_id: str, request: Request) -> SavedSimRecordDetail:
    detail = _sim_store(request).get_record(record_id)
    if detail is None:
        raise HTTPException(status_code=404, detail=f"未找到模拟记录 {record_id}")
    return detail


@router.get("/sim-records/{record_id}/waveform", response_model=SimRecordWaveformResponse)
async def get_sim_record_waveform(record_id: str, request: Request) -> SimRecordWaveformResponse:
    exists, waveform = _sim_store(request).get_waveform(record_id)
    if not exists:
        raise HTTPException(status_code=404, detail=f"未找到模拟记录 {record_id}")
    if waveform is None:
        raise HTTPException(status_code=404, detail="该记录未保存波形")
    return waveform


def _require_detail(request: Request, record_id: str) -> SavedSimRecordDetail:
    detail = _sim_store(request).get_record(record_id)
    if detail is None:
        raise HTTPException(status_code=404, detail=f"未找到模拟记录 {record_id}")
    return detail


@router.get("/sim-records/{record_id}/report", response_model=ReportDocument)
def get_sim_record_report(record_id: str, request: Request) -> ReportDocument:
    """报告快照（JSON）：与 PDF 同一份数据、同一套分页计划（不解压迹线）。"""
    detail = _require_detail(request, record_id)
    waveform_info = _sim_store(request).inspect_waveform_for_report(record_id)
    doc = build_report_document(detail, waveform_info=waveform_info)
    try:
        doc.pagination = plan_pagination(doc)
    except ReportFontMissingError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return doc


@router.get("/sim-records/{record_id}/report-chart.png")
def get_sim_record_report_chart(record_id: str, request: Request) -> Response:
    """按需渲染报告附带预扫波形图 PNG（与 PDF 波形页共用同一张图）。"""
    detail = _require_detail(request, record_id)
    exists, waveform = _sim_store(request).get_waveform(record_id)
    if not exists:
        raise HTTPException(status_code=404, detail=f"未找到模拟记录 {record_id}")
    if waveform is None:
        raise HTTPException(status_code=404, detail="该记录未保存波形")
    try:
        png_bytes = render_report_waveform_png(waveform, detail_points=detail.points)
    except ReportFontMissingError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )


@router.get("/sim-records/{record_id}/report.pdf")
def get_sim_record_report_pdf(record_id: str, request: Request) -> Response:
    detail = _require_detail(request, record_id)
    store = _sim_store(request)
    waveform_info = store.inspect_waveform_for_report(record_id)
    waveform = None
    if waveform_info.status == "available":
        try:
            _, waveform = store.get_waveform(record_id)
        except WaveformValidationError:
            waveform_info = waveform_info.model_copy(
                update={"notice": "历史波形快照已损坏，波形图不可用。原记录已保留。"},
            )
    doc = build_report_document(detail, waveform_info=waveform_info)
    try:
        payload = render_pdf(
            doc, waveform=waveform, detail_points=detail.points,
            header=store.get_report_header(record_id) or store.load_config().report,
        )
    except ReportFontMissingError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return Response(
        content=payload,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'inline; filename="sim-report-{record_id}.pdf"',
            "Cache-Control": "no-store",
        },
    )
