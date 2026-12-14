from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from .archive_library import ArchiveLibrary, local_archive_root
from .archive_routes import router as archive_router
from .final_manager import FinalMeasurementManager, FinalSaveRejectedError
from .routes import router
from .receiver_routes import ReceiverSession, router as receiver_router
from .schemas import API_VERSION, ErrorResponse
from .sim_store import SimRecordStore
from .task_manager import (
    ActiveTaskConflictError,
    InvalidTaskStateError,
    PrescanTaskManager,
    TaskNotFoundError,
)
from .waveform_codec import WaveformValidationError


def create_app(dist_dir: Path | None = None, db_path: Path | None = None, *, simulation_enabled: bool = False) -> FastAPI:
    manager = PrescanTaskManager()
    final_manager = FinalMeasurementManager()
    receiver = ReceiverSession()
    sim_store = SimRecordStore(db_path=db_path)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.task_manager = manager
        app.state.final_manager = final_manager
        app.state.sim_store = sim_store
        yield
        await asyncio.to_thread(receiver.shutdown)
        await final_manager.shutdown()
        await manager.shutdown()

    app = FastAPI(
        title="AfroCE 接收机与档案服务",
        version=API_VERSION,
        description="AfroCE 接收机预扫、终测与档案服务。",
        lifespan=lifespan,
    )
    app.state.task_manager = manager
    app.state.final_manager = final_manager
    app.state.sim_store = sim_store
    app.state.local_archive_root = local_archive_root(db_path)
    app.state.archive_library = ArchiveLibrary(sim_store.db_path, app.state.local_archive_root)
    app.state.simulation_enabled = simulation_enabled
    app.state.receiver = receiver
    app.include_router(receiver_router)
    app.include_router(router)

    if not simulation_enabled:
        @app.middleware("http")
        async def deny_simulation(request: Request, call_next):
            path = request.url.path
            for prefix in ("/api/v1/prescan", "/api/v1/final-tasks", "/api/v1/sim-records"):
                if path == prefix or path.startswith(prefix + "/"):
                    return JSONResponse(status_code=403, content={
                        "errorCode": "SIMULATION_DISABLED", "detail": "当前运行于实机模式。",
                    })
            return await call_next(request)

    app.include_router(archive_router)

    @app.exception_handler(TaskNotFoundError)
    async def _handle_not_found(_request: Request, exc: TaskNotFoundError) -> JSONResponse:
        body = ErrorResponse(
            serverInstanceId=manager.server_instance_id,
            errorCode="TASK_NOT_FOUND",
            detail=str(exc),
        )
        return JSONResponse(status_code=404, content=body.model_dump())

    @app.exception_handler(ActiveTaskConflictError)
    async def _handle_conflict(_request: Request, exc: ActiveTaskConflictError) -> JSONResponse:
        body = ErrorResponse(
            serverInstanceId=manager.server_instance_id,
            errorCode="ACTIVE_TASK_CONFLICT",
            detail=str(exc),
        )
        return JSONResponse(status_code=409, content=body.model_dump())

    @app.exception_handler(FinalSaveRejectedError)
    async def _handle_final_save_rejected(
        _request: Request, exc: FinalSaveRejectedError
    ) -> JSONResponse:
        body = ErrorResponse(
            serverInstanceId=manager.server_instance_id,
            errorCode=exc.error_code,
            detail=str(exc),
        )
        return JSONResponse(status_code=409, content=body.model_dump())

    @app.exception_handler(InvalidTaskStateError)
    async def _handle_invalid_state(_request: Request, exc: InvalidTaskStateError) -> JSONResponse:
        body = ErrorResponse(
            serverInstanceId=manager.server_instance_id,
            errorCode="INVALID_TASK_STATE",
            detail=str(exc),
        )
        return JSONResponse(status_code=409, content=body.model_dump())

    @app.exception_handler(WaveformValidationError)
    async def _handle_waveform_validation(
        _request: Request, exc: WaveformValidationError
    ) -> JSONResponse:
        body = ErrorResponse(
            serverInstanceId=manager.server_instance_id,
            errorCode=exc.error_code,
            detail=str(exc),
        )
        return JSONResponse(status_code=exc.status_code, content=body.model_dump())

    resolved_dist = dist_dir
    if resolved_dist is None:
        default_dist = Path(__file__).resolve().parents[2] / "dist"
        if default_dist.is_dir():
            resolved_dist = default_dist

    if resolved_dist is not None and resolved_dist.is_dir():
        app.mount("/", StaticFiles(directory=str(resolved_dist), html=True), name="frontend-dist")

    return app
