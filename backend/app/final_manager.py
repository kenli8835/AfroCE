from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
import math
from collections.abc import Callable

from .factor_chain import configured_factor
from .workbench_config import WorkbenchConfig
import time
import uuid

from typing import Any, Sequence

from .schemas import (
    API_VERSION,
    CreateFinalTaskRequest,
    FinalPointInput,
    FinalPointResult,
    FinalTaskSnapshot,
    SaveSimRecordRequest,
    SimRecordWrite,
    StoredWaveformWrite,
)
from .task_manager import ActiveTaskConflictError, PrescanTaskManager, TaskNotFoundError
from .waveform_codec import (
    WAVEFORM_ENCODING,
    WaveformValidationError,
    encode_trace_f64_zlib,
    validate_and_pack_offline_trace,
    validate_limit_spec,
    evaluate_snapshot_limit,
    validate_marker_structure,
)


class FinalSaveRejectedError(Exception):
    """终测任务当前不可保存（未结束或没有成功测点）。"""

    def __init__(self, message: str, error_code: str = "FINAL_SAVE_REJECTED") -> None:
        super().__init__(message)
        self.error_code = error_code


def _round2(value: float) -> float:
    return math.floor(value * 100.0 + 0.5) / 100.0


def evaluate_cispr32_b(freq_hz: float) -> tuple[float, float]:
    """与前端一致的 CISPR 32 Class B 限值计算；恰在 5 MHz 阶跃时取较低值。"""
    f = min(30_000_000.0, max(150_000.0, float(freq_hz)))
    if f <= 500_000.0:
        t = (math.log10(f) - math.log10(150_000.0)) / (
            math.log10(500_000.0) - math.log10(150_000.0)
        )
        lim_a = 66.0 + (56.0 - 66.0) * t
        lim_b = 56.0 + (46.0 - 56.0) * t
        return _round2(lim_a), _round2(lim_b)
    if f <= 5_000_000.0:
        # 含 5 MHz 阶跃边界：取较低值 56 / 46
        return 56.0, 46.0
    return 60.0, 50.0


def _simulate_point_readings(pt: FinalPointInput) -> tuple[float, float]:
    """基于频点与预扫值生成确定性模拟 QP/AVG 读数，保留预扫原值不变。"""
    seed = (int(round(pt.freqHz)) * 2654435761) & 0xFFFFFFFF
    jitter_qp = ((seed % 240) - 120) / 100.0  # -1.20 .. +1.19 dB
    jitter_avg = (((seed >> 8) % 260) - 130) / 100.0

    if pt.prescanDetector == "PK":
        qp_val = pt.prescanReadingDb - 3.6 + jitter_qp * 0.4
        avg_val = pt.prescanReadingDb - 10.4 + jitter_avg * 0.4
    elif pt.prescanDetector == "QP":
        qp_val = pt.prescanReadingDb + jitter_qp * 0.25
        avg_val = pt.prescanReadingDb - 6.8 + jitter_avg * 0.4
    else:
        qp_val = pt.prescanReadingDb + 6.4 + jitter_qp * 0.4
        avg_val = pt.prescanReadingDb + jitter_avg * 0.25

    return _round2(max(0.0, qp_val)), _round2(max(0.0, avg_val))


@dataclass
class _FinalTaskState:
    task_id: str
    request: CreateFinalTaskRequest
    results: list[FinalPointResult]
    waveform: StoredWaveformWrite | None = None
    status: str = "running"
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    cancel_requested: bool = False
    runner: asyncio.Task[None] | None = None

    def snapshot(self) -> FinalTaskSnapshot:
        completed = sum(1 for r in self.results if r.status == "completed")
        failed = sum(1 for r in self.results if r.status == "failed")
        source_mode = "service" if self.request.sourceMode == "service" else "offline"
        return FinalTaskSnapshot(
            apiVersion=API_VERSION,
            taskId=self.task_id,
            isSimulated=True,
            modeLabel="模拟终测",
            sourceMode=source_mode,
            prescanTaskId=self.request.prescanTaskId,
            detectors=self.request.detectors,
            status=self.status,  # type: ignore[arg-type]
            totalPoints=len(self.results),
            completedPoints=completed,
            failedPoints=failed,
            limitAName=self.request.limitAName,
            limitBName=self.request.limitBName,
            results=[r.model_copy() for r in self.results],
            createdAt=self.created_at,
            finishedAt=self.finished_at,
        )


class FinalMeasurementManager:
    """模拟 QP/AVG 终测任务管理器。"""

    def __init__(self) -> None:
        self._tasks: dict[str, _FinalTaskState] = {}
        self._active_task_id: str | None = None
        self._lock = asyncio.Lock()

    @staticmethod
    def _validate_points_and_markers(
        points: Sequence[FinalPointInput],
        markers: Sequence[dict[str, Any]],
        freq_seq: Sequence[float],
        pk_seq: Sequence[float],
        avg_seq: Sequence[float],
        qp_seq: Sequence[float],
        correction: Callable[[float], float] | None = None,
    ) -> None:
        """校验终测点与快照标点索引、频率及通道读数与原始迹线一致。"""
        n = len(freq_seq)
        if n <= 0:
            raise WaveformValidationError("波形快照点数必须大于 0", "INVALID_POINT_COUNT")

        channel_map: dict[str, Sequence[float]] = {
            "PK": pk_seq,
            "AVG": avg_seq,
            "QP": qp_seq,
        }

        def _check_point_ref(
            label: str,
            raw_idx: Any,
            freq_val: Any,
            detector: Any,
            reading_val: Any,
            require_reading: bool,
            marker: dict[str, Any] | None = None,
        ) -> None:
            if isinstance(raw_idx, bool) or not isinstance(raw_idx, int) or raw_idx < 0 or raw_idx >= n:
                raise WaveformValidationError(
                    f"{label} rawIndex={raw_idx} 越界（有效范围 0..{n - 1}）",
                    "MARKER_INDEX_OUT_OF_RANGE",
                )
            if isinstance(freq_val, bool) or not isinstance(freq_val, (int, float)):
                raise WaveformValidationError(
                    f"{label} 缺少有效 freqHz",
                    "MARKER_FREQ_MISMATCH",
                )
            f_num = float(freq_val)
            raw_f = float(freq_seq[raw_idx])
            tol = max(1e-3, abs(raw_f) * 1e-6)
            if not math.isfinite(f_num) or f_num <= 0.0 or abs(f_num - raw_f) > tol:
                raise WaveformValidationError(
                    f"{label} freqHz={f_num} 与原始第 {raw_idx} 点频率 {raw_f} 不一致",
                    "MARKER_FREQ_MISMATCH",
                )

            if detector is None and not require_reading:
                return
            if not isinstance(detector, str) or detector not in channel_map:
                raise WaveformValidationError(
                    f"{label} detector={detector!r} 无效",
                    "INVALID_MARKER_DETECTOR",
                )
            if reading_val is None:
                if require_reading:
                    raise WaveformValidationError(
                        f"{label} 缺少读数 readingDb",
                        "MARKER_READING_MISMATCH",
                    )
                return
            if isinstance(reading_val, bool) or not isinstance(reading_val, (int, float)):
                raise WaveformValidationError(
                    f"{label} readingDb={reading_val!r} 无效",
                    "MARKER_READING_MISMATCH",
                )
            r_num = float(reading_val)
            raw_v = float(channel_map[detector][raw_idx])
            if not math.isfinite(raw_v):
                raise WaveformValidationError(
                    f"{label} 所指第 {raw_idx} 点 {detector} 通道为缺失值(NaN)",
                    "MARKER_CHANNEL_MISSING",
                )
            factor = correction(raw_f) if correction else 0
            expected = raw_v + factor
            if marker and marker.get("factorDb") is not None:
                for key, correct in (("rawDb", raw_v), ("factorDb", factor)):
                    supplied = marker.get(key)
                    if type(supplied) not in (int, float) or not math.isfinite(supplied) or abs(supplied - correct) > 0.02:
                        raise WaveformValidationError(f"{label} {key} 与原始迹线或本机因子不一致", "MARKER_READING_MISMATCH")
            if not math.isfinite(r_num) or abs(r_num - expected) > 0.02:
                raise WaveformValidationError(
                    f"{label} 读数 {r_num} 与原始第 {raw_idx} 点 {detector}={raw_v} 不一致",
                    "MARKER_READING_MISMATCH",
                )

        for idx, pt in enumerate(points):
            _check_point_ref(
                f"终测点[{idx}]({pt.markerId})",
                pt.rawIndex,
                pt.freqHz,
                pt.prescanDetector,
                pt.prescanReadingDb,
                require_reading=True,
            )

        for idx, mk in enumerate(markers):
            validate_marker_structure(mk, idx)
            _check_point_ref(
                f"标点[{idx}]({mk.get('id', '')})",
                mk.get("rawIndex"),
                mk.get("freqHz"),
                mk.get("detector"),
                mk.get("readingDb"),
                require_reading=False,
                marker=mk,
            )

    @classmethod
    def _freeze_waveform(
        cls,
        req: CreateFinalTaskRequest,
        task_manager: PrescanTaskManager | None,
        factor_config: WorkbenchConfig | None = None,
    ) -> StoredWaveformWrite | None:
        snap_in = req.prescanSnapshot
        if snap_in is None:
            return None
        correction = configured_factor(factor_config, snap_in.factorLine) if factor_config and snap_in.factorLine else None
        validate_limit_spec(snap_in.limitSpec)
        limit_json = json.dumps(snap_in.limitSpec, ensure_ascii=False)
        markers_json = json.dumps(snap_in.markers, ensure_ascii=False)

        if req.sourceMode == "service":
            if snap_in.traceB64 is not None:
                raise WaveformValidationError(
                    "服务模式禁止提交离线波形 traceB64，原始迹线必须由服务端预扫任务抽取",
                    "SERVICE_MODE_FORBIDS_TRACE_B64",
                )
            prescan_task_id = (req.prescanTaskId or "").strip()
            if not prescan_task_id:
                raise WaveformValidationError(
                    "服务模式提交波形快照时必须绑定有效的 prescanTaskId",
                    "MISSING_PRESCAN_TASK_ID",
                )
            if task_manager is None:
                raise WaveformValidationError(
                    "服务端预扫任务管理器不可用",
                    "PRESCAN_TASK_MANAGER_UNAVAILABLE",
                )

            p_status, p_total, server_received, freq, pk, avg, qp = (
                task_manager.capture_trace_snapshot_checked(
                    prescan_task_id,
                    snap_in.pointCount,
                )
            )
            if snap_in.pointCount <= 0 or snap_in.pointCount > p_total:
                raise WaveformValidationError(
                    f"服务模式快照点数 pointCount={snap_in.pointCount} 超出总点数范围 1..{p_total}",
                    "INVALID_POINT_COUNT",
                )
            if snap_in.totalPoints != p_total:
                raise WaveformValidationError(
                    f"服务模式快照 totalPoints={snap_in.totalPoints} 与任务总点数 {p_total} 不一致",
                    "TOTAL_POINTS_MISMATCH",
                )
            if snap_in.pointCount > server_received:
                raise WaveformValidationError(
                    f"服务模式快照点数 pointCount={snap_in.pointCount} 大于服务端已确认点数 {server_received}",
                    "POINT_COUNT_EXCEEDS_RECEIVED",
                )

            cls._validate_points_and_markers(req.points, snap_in.markers, freq, pk, avg, qp, correction)
            blob, has_pk, has_avg, has_qp = encode_trace_f64_zlib(freq, pk, avg, qp)
            pt_cnt = len(freq)
            complete = pt_cnt == p_total and p_status == "completed"
            return StoredWaveformWrite(
                encoding=WAVEFORM_ENCODING,
                pointCount=pt_cnt,
                totalPoints=p_total,
                prescanStatus=p_status,
                prescanComplete=complete,
                hasPk=has_pk,
                hasAvg=has_avg,
                hasQp=has_qp,
                limitSpecJson=limit_json,
                markersJson=markers_json,
                traceBlob=blob,
                storedBytes=len(blob),
            )

        if req.sourceMode == "offline":
            if snap_in.traceB64 is None or not snap_in.traceB64.strip():
                raise WaveformValidationError(
                    "离线模式提交波形快照时必须提供 traceB64",
                    "MISSING_TRACE_B64",
                )
            if snap_in.pointCount <= 0 or snap_in.pointCount > snap_in.totalPoints:
                raise WaveformValidationError(
                    f"离线模式快照点数 pointCount={snap_in.pointCount} 超出 totalPoints={snap_in.totalPoints} 范围",
                    "INVALID_POINT_COUNT",
                )

            blob, has_pk, has_avg, has_qp, freq_seq, pk_seq, avg_seq, qp_seq = (
                validate_and_pack_offline_trace(
                    snap_in.traceB64,
                    snap_in.pointCount,
                )
            )
            cls._validate_points_and_markers(
                req.points, snap_in.markers, freq_seq, pk_seq, avg_seq, qp_seq, correction
            )
            complete = (
                snap_in.pointCount == snap_in.totalPoints
                and snap_in.prescanStatus == "completed"
            )
            return StoredWaveformWrite(
                encoding=WAVEFORM_ENCODING,
                pointCount=snap_in.pointCount,
                totalPoints=snap_in.totalPoints,
                prescanStatus=snap_in.prescanStatus,
                prescanComplete=complete,
                hasPk=has_pk,
                hasAvg=has_avg,
                hasQp=has_qp,
                limitSpecJson=limit_json,
                markersJson=markers_json,
                traceBlob=blob,
                storedBytes=len(blob),
            )

        raise WaveformValidationError(
            f"当前来源模式 {req.sourceMode!r} 不支持保存预扫波形快照",
            "UNSUPPORTED_SOURCE_MODE",
        )

    async def create_task(
        self,
        req: CreateFinalTaskRequest,
        task_manager: PrescanTaskManager | None = None,
        factor_config: WorkbenchConfig | None = None,
    ) -> FinalTaskSnapshot:
        async with self._lock:
            if self._active_task_id is not None:
                active = self._tasks.get(self._active_task_id)
                if active and active.status == "running":
                    raise ActiveTaskConflictError(
                        f"已有运行中的模拟终测任务 {active.task_id}，请先等待完成或取消"
                    )

            if req.retestLimitSpec is not None:
                validate_limit_spec(req.retestLimitSpec)
            frozen_waveform = self._freeze_waveform(req, task_manager, factor_config)
            task_id = f"final_{uuid.uuid4().hex[:10]}"
            results = [
                FinalPointResult(
                    markerId=pt.markerId,
                    rawIndex=pt.rawIndex,
                    freqHz=pt.freqHz,
                    isSimulated=True,
                    prescanDetector=pt.prescanDetector,
                    prescanReadingDb=pt.prescanReadingDb,
                    prescanLimitDb=pt.prescanLimitDb,
                    prescanMarginDb=pt.prescanMarginDb,
                    prescanPass=pt.prescanPass,
                    prescanPickMode=pt.prescanPickMode,
                    status="pending",
                )
                for pt in req.points
            ]
            state = _FinalTaskState(
                task_id=task_id,
                request=req,
                results=results,
                waveform=frozen_waveform,
            )
            self._tasks[task_id] = state
            self._active_task_id = task_id
            state.runner = asyncio.create_task(self._run_task(state))
            return state.snapshot()

    async def _run_task(self, state: _FinalTaskState) -> None:
        fail_set = set(state.request.failIndices)
        delay_s = max(0.0, state.request.stepDelayMs / 1000.0)
        det = state.request.detectors

        try:
            for idx, pt in enumerate(state.request.points):
                if state.cancel_requested:
                    for j in range(idx, len(state.results)):
                        if state.results[j].status in ("pending", "measuring"):
                            state.results[j].status = "cancelled"
                    state.status = "cancelled"
                    state.finished_at = time.time()
                    return

                state.results[idx].status = "measuring"
                if delay_s > 0:
                    await asyncio.sleep(delay_s)

                if state.cancel_requested:
                    for j in range(idx, len(state.results)):
                        if state.results[j].status in ("pending", "measuring"):
                            state.results[j].status = "cancelled"
                    state.status = "cancelled"
                    state.finished_at = time.time()
                    return

                if idx in fail_set:
                    state.results[idx].status = "failed"
                    state.results[idx].error = "模拟接收机单点读数超时"
                    state.results[idx].measuredAt = time.time()
                    continue

                qp_db, avg_db = _simulate_point_readings(pt)
                spec = (state.request.prescanSnapshot.limitSpec if state.request.prescanSnapshot
                        else state.request.retestLimitSpec)
                if spec is None:
                    lim_a, lim_b = evaluate_cispr32_b(pt.freqHz)
                else:
                    lim_a = evaluate_snapshot_limit(spec, "A", pt.freqHz)
                    lim_b = evaluate_snapshot_limit(spec, "B", pt.freqHz)
                cur = state.results[idx]
                if det in ("qp_avg", "qp"):
                    cur.qpDb = qp_db
                    cur.qpLimitDb = lim_a
                    if lim_a is not None:
                        cur.qpMarginDb = _round2(lim_a - qp_db)
                        cur.qpPass = lim_a >= qp_db
                if det in ("qp_avg", "avg"):
                    cur.avgDb = avg_db
                    cur.avgLimitDb = lim_b
                    if lim_b is not None:
                        cur.avgMarginDb = _round2(lim_b - avg_db)
                        cur.avgPass = lim_b >= avg_db
                cur.status = "completed"
                cur.measuredAt = time.time()

            failed_count = sum(1 for r in state.results if r.status == "failed")
            completed_count = sum(1 for r in state.results if r.status == "completed")
            if failed_count == 0:
                state.status = "completed"
            elif completed_count > 0:
                state.status = "partial_failed"
            else:
                state.status = "failed"
            state.finished_at = time.time()
        finally:
            if self._active_task_id == state.task_id:
                self._active_task_id = None

    async def get_task(self, task_id: str) -> FinalTaskSnapshot:
        state = self._tasks.get(task_id)
        if state is None:
            raise TaskNotFoundError(f"模拟终测任务 {task_id} 不存在或服务已重启")
        return state.snapshot()

    def get_task_waveform(self, task_id: str) -> StoredWaveformWrite | None:
        state = self._tasks.get(task_id)
        if state is None:
            return None
        return state.waveform

    async def cancel_task(self, task_id: str) -> FinalTaskSnapshot:
        state = self._tasks.get(task_id)
        if state is None:
            raise TaskNotFoundError(f"模拟终测任务 {task_id} 不存在或服务已重启")
        state.cancel_requested = True
        if state.runner is not None and not state.runner.done():
            await asyncio.wait_for(state.runner, timeout=5.0)
        return state.snapshot()

    async def shutdown(self) -> None:
        for state in list(self._tasks.values()):
            state.cancel_requested = True
            if state.runner is not None and not state.runner.done():
                state.runner.cancel()
        self._active_task_id = None


def build_sim_record_write(
    snapshot: FinalTaskSnapshot,
    request: SaveSimRecordRequest,
    waveform: StoredWaveformWrite | None = None,
) -> SimRecordWrite:
    """以服务端终测快照为准组装落库内容。

    客户端只能决定幂等键与 EUT 元数据；任务来源、预扫任务、检波器、状态、限值、读数
    及冻结的预扫波形全部取自服务端快照，因此伪造的 finalTaskId/status/qpDb 无法进入数据库。
    """
    if snapshot.status == "running":
        raise FinalSaveRejectedError(
            f"模拟终测任务 {snapshot.taskId} 尚未结束，请等待完成或取消后再保存",
            error_code="FINAL_TASK_NOT_FINISHED",
        )
    completed = sum(1 for r in snapshot.results if r.status == "completed")
    if completed == 0:
        raise FinalSaveRejectedError(
            f"模拟终测任务 {snapshot.taskId} 没有成功测点，不构成可保存的终测结果",
            error_code="FINAL_TASK_NO_SUCCESS",
        )
    return SimRecordWrite(
        idempotencyKey=request.idempotencyKey,
        finalTaskId=snapshot.taskId,
        sourceMode=snapshot.sourceMode,
        prescanTaskId=snapshot.prescanTaskId,
        detectors=snapshot.detectors,
        finalStatus=snapshot.status,
        eutCustomer=request.eutCustomer,
        eutProduct=request.eutProduct,
        eutModel=request.eutModel,
        eutLine=request.eutLine,
        eutNote=request.eutNote,
        eutEnvironment=request.eutEnvironment,
        limitAName=snapshot.limitAName,
        limitBName=snapshot.limitBName,
        points=[r.model_copy() for r in snapshot.results],
        waveform=waveform,
    )
