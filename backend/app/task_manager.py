from __future__ import annotations

import asyncio
import json
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Callable

from .datasource import PrescanDataSource, SimulatedPrescanDataSource
from .schemas import (
    API_VERSION,
    BatchEventPayload,
    CreateTaskRequest,
    PointsSliceResponse,
    StatusEventPayload,
    TaskStatus,
    TaskStatusResponse,
    TerminalEventPayload,
)

TERMINAL_STATUSES: frozenset[TaskStatus] = frozenset({"completed", "stopped", "failed"})
ACTIVE_STATUSES: frozenset[TaskStatus] = frozenset({"pending", "running", "paused"})
MAX_HISTORY_TASKS = 16


class TaskNotFoundError(Exception):
    def __init__(self, task_id: str) -> None:
        super().__init__(f"测量任务 {task_id} 不存在或已随服务重启失效")
        self.task_id = task_id


class ActiveTaskConflictError(Exception):
    def __init__(self, active_task_id: str) -> None:
        super().__init__(f"已有运行或暂停中的测量任务（{active_task_id}），请先停止或使用 forceReplace")
        self.active_task_id = active_task_id


class InvalidTaskStateError(Exception):
    def __init__(self, message: str) -> None:
        super().__init__(message)


@dataclass(frozen=True)
class StoredEvent:
    event_seq: int
    event_type: str  # "batch" | "status" | "terminal"
    data_json: str


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass
class PrescanTask:
    task_id: str
    server_instance_id: str
    datasource: PrescanDataSource
    batch_size: int
    interval_ms: int
    fail_at_point: int | None
    created_at: str = field(default_factory=_utc_now_iso)
    started_at: str | None = None
    finished_at: str | None = None
    status: TaskStatus = "pending"
    error_code: str | None = None
    error_message: str | None = None

    freq_hz: list[float] = field(default_factory=list)
    pk: list[float] = field(default_factory=list)
    avg: list[float] = field(default_factory=list)
    qp: list[float] = field(default_factory=list)

    events: list[StoredEvent] = field(default_factory=list)
    last_event_seq: int = 0

    condition: asyncio.Condition = field(default_factory=asyncio.Condition)
    resume_event: asyncio.Event = field(default_factory=asyncio.Event)
    stop_event: asyncio.Event = field(default_factory=asyncio.Event)
    worker: asyncio.Task[None] | None = None

    def __post_init__(self) -> None:
        self.resume_event.set()

    @property
    def received_count(self) -> int:
        return len(self.freq_hz)

    @property
    def total_points(self) -> int:
        return self.datasource.total_points

    def to_status_response(self) -> TaskStatusResponse:
        return TaskStatusResponse(
            apiVersion=API_VERSION,
            serverInstanceId=self.server_instance_id,
            taskId=self.task_id,
            status=self.status,
            totalPoints=self.total_points,
            receivedCount=self.received_count,
            batchSize=self.batch_size,
            intervalMs=self.interval_ms,
            lastEventSeq=self.last_event_seq,
            sourceId=self.datasource.source_id,
            errorCode=self.error_code,
            errorMessage=self.error_message,
            createdAt=self.created_at,
            startedAt=self.started_at,
            finishedAt=self.finished_at,
        )


def format_sse_frame(event_type: str, event_seq: int, data_json: str) -> str:
    return f"id: {event_seq}\nevent: {event_type}\ndata: {data_json}\n\n"


class PrescanTaskManager:
    """进程内存任务生命周期管理器：负责创建、互斥、分批生产、暂停/继续/停止与 SSE 游标回放。"""

    def __init__(
        self,
        datasource_factory: Callable[[int], PrescanDataSource] | None = None,
    ) -> None:
        self.server_instance_id = uuid.uuid4().hex[:12]
        self._datasource_factory = datasource_factory or (
            lambda seed: SimulatedPrescanDataSource(seed=seed)
        )
        self._tasks: dict[str, PrescanTask] = {}
        self._lock = asyncio.Lock()

    def active_task_id(self) -> str | None:
        for tid, task in self._tasks.items():
            if task.status in ACTIVE_STATUSES:
                return tid
        return None

    def total_tasks_in_memory(self) -> int:
        return len(self._tasks)

    def _get_task_or_raise(self, task_id: str) -> PrescanTask:
        task = self._tasks.get(task_id)
        if task is None:
            raise TaskNotFoundError(task_id)
        return task

    def _prune_history(self) -> None:
        if len(self._tasks) <= MAX_HISTORY_TASKS:
            return
        removable = [
            tid for tid, t in self._tasks.items() if t.status in TERMINAL_STATUSES
        ]
        while len(self._tasks) > MAX_HISTORY_TASKS and removable:
            old_id = removable.pop(0)
            self._tasks.pop(old_id, None)

    async def create_task(self, req: CreateTaskRequest) -> TaskStatusResponse:
        old_to_stop: PrescanTask | None = None

        async with self._lock:
            active_id = self.active_task_id()
            if active_id is not None:
                if not req.forceReplace:
                    raise ActiveTaskConflictError(active_id)
                old_to_stop = self._tasks.get(active_id)

        if old_to_stop is not None:
            await self.stop_task(old_to_stop.task_id)

        async with self._lock:
            active_id = self.active_task_id()
            if active_id is not None:
                raise ActiveTaskConflictError(active_id)

            task_id = f"ce_{uuid.uuid4().hex[:10]}"
            ds = self._datasource_factory(req.seed)
            task = PrescanTask(
                task_id=task_id,
                server_instance_id=self.server_instance_id,
                datasource=ds,
                batch_size=req.batchSize,
                interval_ms=req.intervalMs,
                fail_at_point=req.failAtPoint,
            )
            self._tasks[task_id] = task
            self._prune_history()
            task.worker = asyncio.create_task(self._run_task(task), name=f"prescan-{task_id}")
            return task.to_status_response()

    async def get_status(self, task_id: str) -> TaskStatusResponse:
        task = self._get_task_or_raise(task_id)
        return task.to_status_response()

    async def pause_task(self, task_id: str) -> TaskStatusResponse:
        task = self._get_task_or_raise(task_id)
        async with task.condition:
            if task.status == "paused":
                return task.to_status_response()
            if task.status != "running":
                raise InvalidTaskStateError(f"任务当前状态为 {task.status}，无法暂停")
            task.resume_event.clear()
            task.status = "paused"
            self._append_status_event_locked(task, "预扫已暂停")
            task.condition.notify_all()
            return task.to_status_response()

    async def resume_task(self, task_id: str) -> TaskStatusResponse:
        task = self._get_task_or_raise(task_id)
        async with task.condition:
            if task.status == "running":
                return task.to_status_response()
            if task.status != "paused":
                raise InvalidTaskStateError(f"任务当前状态为 {task.status}，无法继续")
            task.status = "running"
            task.resume_event.set()
            self._append_status_event_locked(task, "预扫继续运行")
            task.condition.notify_all()
            return task.to_status_response()

    async def stop_task(self, task_id: str) -> TaskStatusResponse:
        task = self._get_task_or_raise(task_id)
        async with task.condition:
            if task.status in TERMINAL_STATUSES:
                return task.to_status_response()
            task.stop_event.set()
            task.resume_event.set()
            task.condition.notify_all()

        if task.worker is not None:
            try:
                await asyncio.wait_for(asyncio.shield(task.worker), timeout=2.0)
            except asyncio.TimeoutError:
                task.worker.cancel()

        return task.to_status_response()

    async def shutdown(self) -> None:
        active_ids = [
            tid for tid, t in self._tasks.items() if t.status in ACTIVE_STATUSES
        ]
        for tid in active_ids:
            try:
                await self.stop_task(tid)
            except Exception:
                pass

    def get_points(
        self,
        task_id: str,
        from_index: int = 0,
        limit: int = 5000,
    ) -> PointsSliceResponse:
        task = self._get_task_or_raise(task_id)
        safe_from = max(0, from_index)
        safe_limit = max(1, min(20_000, limit))
        received = task.received_count
        end_index = min(received, safe_from + safe_limit)
        if safe_from >= received:
            freq_slice: list[float] = []
            pk_slice: list[float] = []
            avg_slice: list[float] = []
            qp_slice: list[float] = []
            count = 0
        else:
            freq_slice = task.freq_hz[safe_from:end_index]
            pk_slice = task.pk[safe_from:end_index]
            avg_slice = task.avg[safe_from:end_index]
            qp_slice = task.qp[safe_from:end_index]
            count = end_index - safe_from

        return PointsSliceResponse(
            apiVersion=API_VERSION,
            serverInstanceId=self.server_instance_id,
            taskId=task.task_id,
            status=task.status,
            startIndex=safe_from,
            count=count,
            receivedCount=received,
            totalPoints=task.total_points,
            lastEventSeq=task.last_event_seq,
            freqHz=freq_slice,
            pk=pk_slice,
            avg=avg_slice,
            qp=qp_slice,
        )

    def capture_trace_snapshot(
        self,
        task_id: str,
        max_points: int | None = None,
    ) -> tuple[str, int, list[float], list[float], list[float], list[float]]:
        """冻结指定预扫任务此刻已确认的原始迹线，不受后续增长影响。"""
        task = self._get_task_or_raise(task_id)
        received = task.received_count
        if max_points is not None:
            received = min(received, max(0, max_points))
        return (
            task.status,
            task.total_points,
            list(task.freq_hz[:received]),
            list(task.pk[:received]),
            list(task.avg[:received]),
            list(task.qp[:received]),
        )

    def capture_trace_snapshot_checked(
        self,
        task_id: str,
        point_count: int,
    ) -> tuple[str, int, int, list[float], list[float], list[float], list[float]]:
        """冻结指定预扫任务的原始迹线，并返回服务端真实已确认点数供上层严格校验。"""
        task = self._get_task_or_raise(task_id)
        server_received = task.received_count
        take = min(server_received, max(0, point_count))
        return (
            task.status,
            task.total_points,
            server_received,
            list(task.freq_hz[:take]),
            list(task.pk[:take]),
            list(task.avg[:take]),
            list(task.qp[:take]),
        )

    def _append_status_event_locked(self, task: PrescanTask, message: str) -> None:
        task.last_event_seq += 1
        payload = StatusEventPayload(
            serverInstanceId=task.server_instance_id,
            taskId=task.task_id,
            eventSeq=task.last_event_seq,
            status=task.status,
            receivedCount=task.received_count,
            totalPoints=task.total_points,
            message=message,
        )
        task.events.append(
            StoredEvent(
                event_seq=task.last_event_seq,
                event_type="status",
                data_json=payload.model_dump_json(),
            )
        )

    def _append_terminal_event_locked(self, task: PrescanTask) -> None:
        if task.status not in TERMINAL_STATUSES:
            return
        task.last_event_seq += 1
        payload = TerminalEventPayload(
            serverInstanceId=task.server_instance_id,
            taskId=task.task_id,
            eventSeq=task.last_event_seq,
            status=task.status,  # type: ignore[arg-type]
            receivedCount=task.received_count,
            totalPoints=task.total_points,
            errorCode=task.error_code,
            errorMessage=task.error_message,
        )
        task.events.append(
            StoredEvent(
                event_seq=task.last_event_seq,
                event_type="terminal",
                data_json=payload.model_dump_json(),
            )
        )

    async def _run_task(self, task: PrescanTask) -> None:
        try:
            async with task.condition:
                task.started_at = _utc_now_iso()
                task.status = "running"
                self._append_status_event_locked(task, "预扫已启动")
                task.condition.notify_all()

            while True:
                if task.stop_event.is_set():
                    async with task.condition:
                        task.status = "stopped"
                        task.finished_at = _utc_now_iso()
                        self._append_terminal_event_locked(task)
                        task.condition.notify_all()
                    return

                if not task.resume_event.is_set():
                    await task.resume_event.wait()
                    continue

                if task.stop_event.is_set():
                    continue

                async with task.condition:
                    if task.status == "paused":
                        continue
                    current = task.received_count
                    total = task.total_points
                    if current >= total:
                        task.status = "completed"
                        task.finished_at = _utc_now_iso()
                        self._append_terminal_event_locked(task)
                        task.condition.notify_all()
                        return

                    if task.fail_at_point is not None and current >= task.fail_at_point:
                        task.status = "failed"
                        task.error_code = "SIMULATED_ACQUISITION_ERROR"
                        task.error_message = (
                            f"模拟采集在 {current} 点处触发故障（保留已接收的 {current} 个原始点）"
                        )
                        task.finished_at = _utc_now_iso()
                        self._append_terminal_event_locked(task)
                        task.condition.notify_all()
                        return

                    want = min(task.batch_size, total - current)
                    if task.fail_at_point is not None and current < task.fail_at_point:
                        want = min(want, task.fail_at_point - current)

                    raw = task.datasource.read_slice(current, want)
                    if raw.count <= 0:
                        task.status = "failed"
                        task.error_code = "EMPTY_SLICE_ERROR"
                        task.error_message = "数据源未返回有效采样切片"
                        task.finished_at = _utc_now_iso()
                        self._append_terminal_event_locked(task)
                        task.condition.notify_all()
                        return

                    task.freq_hz.extend(raw.freq_hz)
                    task.pk.extend(raw.pk)
                    task.avg.extend(raw.avg)
                    task.qp.extend(raw.qp)

                    task.last_event_seq += 1
                    batch_payload = BatchEventPayload(
                        serverInstanceId=task.server_instance_id,
                        taskId=task.task_id,
                        eventSeq=task.last_event_seq,
                        startIndex=raw.start_index,
                        count=raw.count,
                        receivedCount=task.received_count,
                        totalPoints=total,
                        status=task.status,
                        freqHz=raw.freq_hz,
                        pk=raw.pk,
                        avg=raw.avg,
                        qp=raw.qp,
                    )
                    task.events.append(
                        StoredEvent(
                            event_seq=task.last_event_seq,
                            event_type="batch",
                            data_json=batch_payload.model_dump_json(),
                        )
                    )

                    if task.received_count >= total:
                        task.status = "completed"
                        task.finished_at = _utc_now_iso()
                        self._append_terminal_event_locked(task)
                        task.condition.notify_all()
                        return

                    task.condition.notify_all()

                if task.interval_ms > 0:
                    await asyncio.sleep(task.interval_ms / 1000.0)
                else:
                    await asyncio.sleep(0)

        except asyncio.CancelledError:
            async with task.condition:
                if task.status not in TERMINAL_STATUSES:
                    task.status = "stopped"
                    task.finished_at = _utc_now_iso()
                    self._append_terminal_event_locked(task)
                    task.condition.notify_all()
        except Exception as exc:
            async with task.condition:
                task.status = "failed"
                task.error_code = "INTERNAL_TASK_ERROR"
                task.error_message = str(exc)
                task.finished_at = _utc_now_iso()
                self._append_terminal_event_locked(task)
                task.condition.notify_all()

    async def iter_sse_frames(
        self,
        task_id: str,
        after_seq: int = 0,
        from_index: int | None = None,
        simulate_drop_after: int | None = None,
    ) -> AsyncIterator[str]:
        """按游标补发或实时订阅任务 SSE 事件流，支持终端状态重连查询与可选断流模拟。"""
        task = self._get_task_or_raise(task_id)
        emitted_count = 0
        cursor_seq = max(0, after_seq)

        # 若显式指定 from_index，先合成一段从 from_index 到当前 receivedCount 的补发批次（不重不漏）
        if from_index is not None:
            async with task.condition:
                safe_from = max(0, from_index)
                received = task.received_count
                cursor_seq = task.last_event_seq
                if safe_from < received:
                    replay_chunk_size = max(task.batch_size, 1000)
                    pos = safe_from
                    while pos < received:
                        end = min(received, pos + replay_chunk_size)
                        payload = BatchEventPayload(
                            serverInstanceId=task.server_instance_id,
                            taskId=task.task_id,
                            eventSeq=cursor_seq,
                            startIndex=pos,
                            count=end - pos,
                            receivedCount=end,
                            totalPoints=task.total_points,
                            status=task.status,
                            freqHz=task.freq_hz[pos:end],
                            pk=task.pk[pos:end],
                            avg=task.avg[pos:end],
                            qp=task.qp[pos:end],
                        )
                        yield format_sse_frame("batch", cursor_seq, payload.model_dump_json())
                        emitted_count += 1
                        pos = end
                        if simulate_drop_after is not None and emitted_count >= simulate_drop_after:
                            return

                if task.status in TERMINAL_STATUSES:
                    term_ev = next(
                        (e for e in reversed(task.events) if e.event_type == "terminal"),
                        None,
                    )
                    if term_ev is not None:
                        yield format_sse_frame(term_ev.event_type, term_ev.event_seq, term_ev.data_json)
                    return

        while True:
            async with task.condition:
                pending = [e for e in task.events if e.event_seq > cursor_seq]
                is_terminal = task.status in TERMINAL_STATUSES

                if not pending and not is_terminal:
                    try:
                        await asyncio.wait_for(task.condition.wait(), timeout=15.0)
                    except asyncio.TimeoutError:
                        yield ": keepalive\n\n"
                        continue
                    pending = [e for e in task.events if e.event_seq > cursor_seq]
                    is_terminal = task.status in TERMINAL_STATUSES

            for ev in pending:
                cursor_seq = ev.event_seq
                yield format_sse_frame(ev.event_type, ev.event_seq, ev.data_json)
                emitted_count += 1
                if simulate_drop_after is not None and emitted_count >= simulate_drop_after:
                    return
                if ev.event_type == "terminal":
                    return

            if is_terminal and not pending:
                # 已处于终态且无更多未发事件，确保重连客户端也能收到终态
                term_ev = next(
                    (e for e in reversed(task.events) if e.event_type == "terminal"),
                    None,
                )
                if term_ev is not None:
                    yield format_sse_frame(term_ev.event_type, term_ev.event_seq, term_ev.data_json)
                return
