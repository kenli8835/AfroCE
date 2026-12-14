"""Single local receiver session and cancellable hardware jobs."""
from __future__ import annotations

from copy import deepcopy
from threading import Event, RLock, Thread
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, Field, FiniteFloat, field_validator

from .esw import ReceiverScpi, MeasurementStopped, ScpiResponseError, ScpiSocket, attenuation, make_scan_plan

from .gpib_receiver import DEFAULT_PEAK_HOLD_S, LEGACY_MODELS, LegacyReceiver, legacy_module, legacy_scan_mode, open_gpib, validate_connection

from .live_final import LiveFinal
from .receiver_macro import ReceiverMacro
from .scan_record import ArchiveMetadata, limit_curve
from .workbench_config import MacroEntry, normalize_phase, resolve_lisn_model

router = APIRouter(prefix="/api/v1/receiver")


class FinalPointItem(BaseModel):
    frequencyHz: FiniteFloat = Field(ge=1, le=44e9)
    detectors: Literal["qp", "avg", "qp_avg"]


class PointOrder(BaseModel):
    frequenciesHz: list[FiniteFloat] = Field(default_factory=list, max_length=240)
    detectors: Literal["qp", "avg", "qp_avg"] = "qp_avg"
    items: list[FinalPointItem] | None = Field(default=None, max_length=240)
    line: str = Field(default="L1", max_length=40)
    settleMode: Literal["smart", "fixed", "cispr15"] = "smart"
    peakMode: Literal["narrow", "off"] = "narrow"
    mtS: FiniteFloat | None = Field(default=None, ge=0.001, le=100)
    maxWaitS: FiniteFloat | None = Field(default=None, ge=0.1, le=120)
    peakHoldS: FiniteFloat | None = Field(default=None, ge=0.1, le=30)
    spanKhz: FiniteFloat | None = Field(default=None, gt=0, le=500_000)

    @field_validator("frequenciesHz")
    @classmethod
    def check_frequencies(cls, values):
        if len(set(values)) != len(values) or any(not 1 <= hz <= 44e9 for hz in values):
            raise ValueError("终测频率须为范围内的唯一频点")
        return values


class LiveFinalOrder(BaseModel):
    frequencyHz: FiniteFloat = Field(ge=1, le=44e9)
    line: str = Field(default="L1", max_length=40)
    spanKhz: FiniteFloat | None = Field(default=None, gt=0, le=500_000)
    rbwKhz: FiniteFloat | None = Field(default=None, ge=0.001, le=10_000)
    vbwKhz: FiniteFloat | None = Field(default=None, ge=0.001, le=50_000)
    swtMs: FiniteFloat | None = Field(default=None, ge=0.1, le=600_000)
    mtS: FiniteFloat | None = Field(default=None, ge=0.001, le=100)
    recMode: Literal["dual", "hw_cont"] = "dual"


class LiveFinalAction(BaseModel):
    jobId: str
    action: Literal["lock", "search", "reset", "stop", "commit", "config", "recenter"]
    frequencyHz: FiniteFloat | None = Field(default=None, ge=1, le=44e9)
    spanKhz: FiniteFloat | None = Field(default=None, gt=0, le=500_000)
    rbwKhz: FiniteFloat | None = Field(default=None, ge=0.001, le=10_000)
    vbwKhz: FiniteFloat | None = Field(default=None, ge=0.001, le=50_000)
    swtMs: FiniteFloat | None = Field(default=None, ge=0.1, le=600_000)
    mtS: FiniteFloat | None = Field(default=None, ge=0.001, le=100)
    recMode: Literal["dual", "hw_cont"] | None = None


class ScanTableOrder(BaseModel):
    scanTableId: str = Field(min_length=1, max_length=120)


class ScanOrder(BaseModel):
    archiveId: str = ""
    line: str = Field(default="L1", max_length=40)


class MacroOrder(ScanOrder):
    macro: MacroEntry
    archiveId: str = Field(min_length=1, max_length=120)
    eut: ArchiveMetadata = Field(default_factory=ArchiveMetadata)


class MacroSave(BaseModel):
    jobId: str = Field(pattern=r"^[0-9a-f]{32}$")


class MacroControl(MacroSave):
    action: Literal["pause", "resume"]


class DiagnosticQuery(BaseModel):
    field: Literal["identity", "status", "frequency", "bandwidth"]


class ReceiverSession:
    def __init__(self, open_socket=ScpiSocket, open_gpib_connection=open_gpib):
        self.open_socket = open_socket
        self.open_gpib_connection = open_gpib_connection
        self.lock = RLock()
        self.io = None
        self.identity = ""
        self.endpoint = None
        self.applied_scan_table = ""
        self.job = None
        self.scan_job = None
        self.scan_order = None
        self.scan_config = None
        self.worker = None
        self.stop = Event()

    def _idle(self):
        if self.worker and self.worker.is_alive():
            raise HTTPException(409, "接收机正在工作，请等待完成或停止")

    def _close(self):
        io, self.io = self.io, None
        self.identity, self.endpoint = "", None
        self.applied_scan_table = ""
        if io is not None:
            io.close()

    def connect(self, config):
        receiver = config.receiver if hasattr(config, "receiver") else config
        try:
            validate_connection(receiver)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        with self.lock:
            self._idle()
            self._close()
            io = None
            try:
                if receiver.transport == "tcp":
                    io = self.open_socket(receiver.host.strip(), receiver.port)
                    self.identity = ReceiverScpi(io).identify(receiver.model)
                else:
                    io, self.identity = self.open_gpib_connection(
                        receiver, lambda connection: ReceiverScpi(connection).identify(receiver.model))
            except (OSError, ValueError) as exc:
                if io is not None:
                    io.close()
                raise HTTPException(502, f"无法识别 {receiver.model}：{exc}") from exc
            self.io = io
            self.endpoint = receiver
            self.applied_scan_table = ""
            return self.snapshot()

    def disconnect(self):
        with self.lock:
            self._idle()
            self._close()
            return self.snapshot()

    def diagnostic(self, field):
        with self.lock:
            self._idle()
            if self.io is None or self.endpoint is None:
                raise HTTPException(409, "请先连接接收机")
            command = {
                "identity": "*IDN?",
                "status": ":STAT:OPER:COND?",
                "frequency": ":FREQ:CENT?",
                "bandwidth": ":BAND?",
            }[field]
            try:
                response = self.io.query(command, timeout_ms=2000).strip()
                if not response:
                    raise ValueError("接收机返回空响应")
            except (OSError, ValueError, legacy_module("gpib").TransportError) as exc:
                self._close()
                raise HTTPException(502, f"{command} 查询失败：{exc}。请重新连接接收机。") from exc
            return {"command": command, "response": response}

    def snapshot(self, from_index=0):
        with self.lock:
            info = {"identity": self.identity, "job": None, "appliedScanTable": self.applied_scan_table}
            if self.job:
                job = self.job
                info["job"] = {**job, "received": len(job["points"]), "startIndex": from_index,
                               "points": job["points"][from_index:]}
                if job["kind"] == "live-final":
                    info["job"]["liveFinal"] = self.live_final.snapshot()
                if job["kind"] == "macro":
                    info["job"]["macroProgress"] = deepcopy(job["macroProgress"])
            return info

    def _measurement_driver(self, receiver, scanning):
        self._idle()
        if self.job and self.job["kind"] == "macro" and self.macro.pending:
            raise HTTPException(409, "请先保存当前全自动任务的待存相线")
        if self.io is None or self.endpoint != receiver:
            raise HTTPException(409, "请先在设置中连接当前配置的接收机")
        if receiver.transport == "serial" and (scanning or receiver.model not in LEGACY_MODELS):
            raise HTTPException(422, "此 USB-GPIB 串口支持连接识别和 ESR/ESU/ESCI 单点终测。接收机扫描请使用 VISA/GPIB")
        if receiver.model in LEGACY_MODELS:
            return LegacyReceiver(self.io, receiver.model)
        return ReceiverScpi(self.io)

    def apply_limits(self, config):
        with self.lock:
            self._idle()
            if self.io is None or self.endpoint != config.receiver:
                raise HTTPException(409, "请先连接当前配置的接收机")
            try:
                if config.scan.hideLimits:
                    curves = [(False, "LOG", [])] * 2
                else:
                    curves = []
                    for slot, id_ in (("A", config.scan.limitA), ("B", config.scan.limitB)):
                        _, interp, points = limit_curve(config, id_, slot)
                        curves.append((True, interp, [(freq * 1e6, db) for freq, db in points]))
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc
            try:
                io = self.io
                class LimitIO:
                    send = staticmethod(io.write)
                    ask = staticmethod(io.query)

                legacy_module("ce_scpi").apply_ce_limits(
                    LimitIO(), curves,
                    display_only=config.receiver.model == "ESR" and config.scan.scanKind == "receiver",
                )
            except Exception as exc:
                raise HTTPException(502, f"接收机限值下发未确认：{exc}。请核对仪器限值后重试。") from exc
            return self.snapshot(len(self.job["points"]) if self.job else 0)

    def apply_scan_table(self, config, table_id):
        with self.lock:
            driver = self._measurement_driver(config.receiver, scanning=True)
            scan = config.scan.model_copy(update={"scanKind": "receiver", "scanTableId": table_id})
            try:
                plan = make_scan_plan(config.model_copy(update={"scan": scan}))
                if config.receiver.model in LEGACY_MODELS:
                    legacy_scan_mode(plan[1])
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc

            self.applied_scan_table = ""
            try:
                driver.apply_scan_table(
                    plan, Event(),
                    ref_level=config.scan.referenceLevel,
                    display_range=config.scan.displayRange,
                )
            except Exception as exc:
                self._close()
                raise HTTPException(502, f"下发未确认：{exc}。部分参数可能已写入，请在仪器面板核对后重新连接。") from exc
            table = plan[2]
            self.applied_scan_table = f"{table.name} · {len(plan[0])} 段已下发并回读核对"
            return self.snapshot()

    def start(self, config, kind, order: PointOrder | None = None, scan_order: ScanOrder | None = None):
        with self.lock:
            driver = self._measurement_driver(config.receiver, scanning=order is None)
            try:
                if order is None:
                    plan = make_scan_plan(config)
                    if config.receiver.model in LEGACY_MODELS:
                        legacy_scan_mode(plan[1])
                    total = sum(band.max_count for band in plan[0])
                    operation = lambda rx, stop, publish: rx.scan(
                        plan, stop, publish,
                        ref_level=config.scan.referenceLevel,
                        display_range=config.scan.displayRange,
                    )
                else:
                    point_items = [item.model_dump() for item in order.items] if order.items else None
                    freqs = [item["frequencyHz"] for item in point_items] if point_items else list(order.frequenciesHz)
                    if not freqs:
                        raise ValueError("请至少选择一个终测频点")
                    total = len(freqs)
                    table = next((item for item in config.scanTables if item.id == config.scan.scanTableId), None)
                    base_dwell = table.measTimeS if table and 0.001 <= table.measTimeS <= 100 else 1.0
                    dwell = float(order.mtS) if order.mtS is not None else base_dwell
                    if not 0.001 <= dwell <= 100 or not 1 <= config.scan.rbw * 1e3 <= 10e6:
                        raise ValueError("单点终测的测量时间或带宽超出范围")
                    att = attenuation(config.scan.attenuation)

                    def on_progress(info):
                        with self.lock:
                            if self.job and self.job["kind"] == "final":
                                self.job["finalProgress"] = info

                    if isinstance(driver, LegacyReceiver):
                        line = normalize_phase(order.line) or "L1"
                        alias = {"L": "L1", "L1": "L"}.get(line, line)
                        factors = {item.id: item for item in config.factors if item.kind == "LISN"}
                        primary = factors.get(config.slots.get("LISN"))
                        factor = primary if primary and primary.linePoints else next(
                            (factors[config.slots[key]] for key in (f"LISN:{line}", f"LISN:{alias}", "LISN:all")
                             if config.slots.get(key) in factors), primary)
                        lisn = resolve_lisn_model(factor.name, factor.lisnControl) if factor and factor.lisnAuto else None
                        if order.settleMode == "cispr15":
                            max_wait = max(15.0, float(order.maxWaitS or 15.0))
                        else:
                            max_wait = float(order.maxWaitS) if order.maxWaitS is not None else (6.0 if order.settleMode == "smart" else dwell)
                        peak_hold = float(order.peakHoldS) if order.peakHoldS is not None else DEFAULT_PEAK_HOLD_S

                        def _run_legacy_final(rx, stop, publish):
                            rx.final(
                                freqs, order.detectors, dwell, config.scan.rbw * 1e3, att, stop, publish,
                                peak_mode=order.peakMode, span_khz=order.spanKhz, point_orders=point_items,
                                settle_mode=order.settleMode, max_wait_s=max_wait,
                                peak_hold_s=peak_hold, preamp=bool(table and table.preamp),
                                line=line, lisn=lisn, coupling=(table.coupling if table else None),
                                on_progress=on_progress,
                            )
                        operation = _run_legacy_final
                    else:
                        eff_dwell = max(15.0, dwell) if order.settleMode == "cispr15" else dwell
                        operation = lambda rx, stop, publish: rx.final(
                            freqs, order.detectors, eff_dwell, config.scan.rbw * 1e3, att, stop, publish,
                            point_orders=point_items, settle_mode=order.settleMode, on_progress=on_progress)
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc

            return self._start_job(driver, operation, kind, total, scan_order, config)

    def start_macro(self, config, order, library):
        with self.lock:
            driver = self._measurement_driver(config.receiver, scanning=True)
            try:
                self.macro = ReceiverMacro(config, order, library, self.lock)
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc
            return self._start_job(driver, self.macro.run, "macro", self.macro.total, job=self.macro.job)

    def save_macro(self, job_id):
        with self.lock:
            self._idle()
            if not self.job or self.job["kind"] != "macro" or self.job["id"] != job_id:
                raise HTTPException(409, "自动化任务已切换，请重新核对当前档案")
            try:
                self.macro.save_pending()
            except Exception as exc:
                raise HTTPException(503, f"保存相线记录失败：{exc}") from exc
            if (len(self.macro.lines) == len(self.macro.progress["completedLines"])
                    and not self.macro.pending):
                self.job.update(status="completed", error="", total=len(self.job["points"]))
                self.macro.progress["stage"] = "completed"
            return self.snapshot()

    def control_macro(self, order):
        with self.lock:
            job = self.job
            if (not job or job["id"] != order.jobId or job["kind"] != "macro"
                    or job["status"] != "running" or self.stop.is_set()):
                raise HTTPException(409, "自动化任务已结束或正在停止")
            progress = job["macroProgress"]
            if order.action == "resume":
                progress["control"] = "running"
            elif progress["control"] == "running":
                progress["control"] = "pausing"
            return self.snapshot()

    def _start_job(self, driver, operation, kind, total, scan_order=None, config=None, job=None):
        if job is None:
            job = {"id": uuid4().hex, "kind": kind, "status": "running", "total": total,
                   "points": [], "error": ""}
        job["identity"] = self.identity
        stop = Event()
        self.job, self.stop = job, stop
        if kind == "scan":
            self.scan_job, self.scan_order, self.scan_config = job, scan_order, config
        self.applied_scan_table = ""
        self.worker = Thread(target=self._run, args=(driver, operation, job, stop), daemon=True)
        self.worker.start()
        return self.snapshot()

    def start_live(self, config, order):
        with self.lock:
            driver = self._measurement_driver(config.receiver, scanning=False)
            if not isinstance(driver, LegacyReceiver):
                raise HTTPException(422, "实时找峰终测适用于 ESR / ESU / ESCI")
            scan = config.scan
            table = next((item for item in config.scanTables if item.id == scan.scanTableId), None)
            rbw = scan.rbw * 1e3
            try:
                att = attenuation(scan.attenuation)
                if not 1 <= rbw <= 10e6:
                    raise ValueError("终测带宽超出范围")
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc
            line = normalize_phase(order.line) or "L1"
            alias = {"L": "L1", "L1": "L"}.get(line, line)
            factors = {item.id: item for item in config.factors if item.kind == "LISN"}
            primary = factors.get(config.slots.get("LISN"))
            factor = primary if primary and primary.linePoints else next(
                (factors[config.slots[key]] for key in (f"LISN:{line}", f"LISN:{alias}", "LISN:all")
                 if config.slots.get(key) in factors), primary)
            lisn = resolve_lisn_model(factor.name, factor.lisnControl) if factor and factor.lisnAuto else None
            dwell = order.mtS if order.mtS is not None else (
                table.measTimeS if table and 0.001 <= table.measTimeS <= 100 else LiveFinal.DEFAULT_MT_S
            )
            self.live_final = LiveFinal(
                order.frequencyHz, rbw, att, bool(table and table.preamp), self.lock, line, lisn,
                dwell=dwell, span_khz=order.spanKhz, rbw_khz=order.rbwKhz,
                vbw_khz=order.vbwKhz, swt_ms=order.swtMs, rec_mode=order.recMode,
                coupling=(table.coupling if table else None),
            )
            return self._start_job(driver, self.live_final.run, "live-final", 0)

    def live_action(self, order):
        with self.lock:
            if not self.job or self.job["kind"] != "live-final" or self.job["id"] != order.jobId:
                raise HTTPException(409, "实时终测会话已结束")
            status = self.job["status"]
            if order.action in ("stop", "commit"):
                if order.action == "commit":
                    state = self.live_final.state
                    if status == "failed" or state["pending"] or not state["sampleCount"]:
                        raise HTTPException(409, "当前没有可写入的实时终测结果")
                    if state.get("overload"):
                        raise HTTPException(409, "接收机检测到输入过载（Overload），请增大衰减并重置 MaxHold 后再写入")
                self.stop.set()
            else:
                config_patch = None
                if order.action == "config":
                    config_patch = {
                        key: getattr(order, key)
                        for key in ("spanKhz", "rbwKhz", "vbwKhz", "swtMs", "mtS", "recMode")
                        if key in order.model_fields_set
                    }
                if status != "running" or self.stop.is_set() or not self.live_final.command(
                    order.action, order.frequencyHz, config_patch
                ):
                    raise HTTPException(409, "当前实时终测阶段不能执行此操作")
            return self.snapshot()

    def capture_archive_scan(self, archive_id, run_id):
        with self.lock:
            job = self.scan_job
            order = self.scan_order
            if not job or job["id"] != run_id or not order or order.archiveId != archive_id:
                raise HTTPException(409, "该预扫不属于当前档案，请先选择档案再启动预扫")
            if not job["points"]:
                raise HTTPException(409, "尚未收到可保存的扫描数据")
            return {**job, "points": list(job["points"])}, order, self.scan_config

    def _run(self, rx, operation, job, stop):
        def publish(points):
            with self.lock:
                job["points"].extend(points)
        try:
            operation(rx, stop, publish)
        except MeasurementStopped:
            with self.lock:
                job["status"] = "stopped"
        except Exception as exc:
            with self.lock:
                job["status"] = "failed"
                if job["kind"] == "scan":
                    job["error"] = f"{exc}。请在接收机面板核对状态，重新连接后再试。"
                    self._close()
                else:
                    reasons = [str(exc)]
                    while exc.__cause__ is not None:
                        exc = exc.__cause__
                        if str(exc) and all(str(exc) not in reason for reason in reasons):
                            reasons.append(str(exc))
                    job["error"] = " · ".join(reasons)
        else:
            with self.lock:
                job["status"] = "completed"
                job["total"] = len(job["points"])

    def cancel(self):
        with self.lock:
            if self.job and self.job["status"] == "running":
                if self.job["kind"] == "macro":
                    self.job["macroProgress"]["control"] = "stopping"
                self.stop.set()
            return self.snapshot()

    def shutdown(self):
        self.cancel()
        if self.worker:
            self.worker.join(timeout=10)
        if not self.worker or not self.worker.is_alive():
            with self.lock:
                self._close()


def local_control(request: Request, header: str | None):
    if not request.client or request.client.host not in ("127.0.0.1", "::1", "localhost") or header != "AfroCE":
        raise HTTPException(403, "实机控制仅供本机 AfroCE 界面使用")
    return request.app.state.receiver


@router.get("")
def status(request: Request, from_index: int = 0, job_id: str = "", macro_line_index: int | None = None):
    session = request.app.state.receiver
    with session.lock:
        matches = session.job and session.job["id"] == job_id
        if matches and session.job["kind"] == "macro":
            matches = session.job["macroProgress"]["lineIndex"] == macro_line_index
        return session.snapshot(max(0, from_index) if matches else 0)


@router.post("/connect")
def connect(request: Request, x_afroce_control: str | None = Header(default=None)):
    return local_control(request, x_afroce_control).connect(request.app.state.sim_store.load_config())


@router.post("/disconnect")
def disconnect(request: Request, x_afroce_control: str | None = Header(default=None)):
    return local_control(request, x_afroce_control).disconnect()


@router.post("/diagnostic")
def diagnostic(order: DiagnosticQuery, request: Request, x_afroce_control: str | None = Header(default=None)):
    return local_control(request, x_afroce_control).diagnostic(order.field)


@router.post("/apply-limits")
def apply_limits(request: Request, x_afroce_control: str | None = Header(default=None)):
    receiver = local_control(request, x_afroce_control)
    return receiver.apply_limits(request.app.state.sim_store.load_config())


@router.post("/apply-scan-table")
def apply_scan_table(order: ScanTableOrder, request: Request, x_afroce_control: str | None = Header(default=None)):
    receiver = local_control(request, x_afroce_control)
    return receiver.apply_scan_table(request.app.state.sim_store.load_config(), order.scanTableId)


@router.post("/scan")
def start_scan(request: Request, order: ScanOrder | None = None, x_afroce_control: str | None = Header(default=None)):
    session = local_control(request, x_afroce_control)
    if order and order.archiveId and not request.app.state.archive_library.check_session(order.archiveId):
        raise HTTPException(404, "所选测试档案不存在")
    return session.start(request.app.state.sim_store.load_config(), "scan", scan_order=order)


@router.post("/final")
def start_final(order: PointOrder, request: Request, x_afroce_control: str | None = Header(default=None)):
    return local_control(request, x_afroce_control).start(request.app.state.sim_store.load_config(), "final", order)


@router.post("/macro")
def start_macro(order: MacroOrder, request: Request, x_afroce_control: str | None = Header(default=None)):
    receiver = local_control(request, x_afroce_control)
    library = request.app.state.archive_library
    if not library.check_session(order.archiveId):
        raise HTTPException(404, "所选本机测试档案不存在")
    return receiver.start_macro(request.app.state.sim_store.load_config(), order, library)


@router.post("/macro-save")
def save_macro(order: MacroSave, request: Request, x_afroce_control: str | None = Header(default=None)):
    return local_control(request, x_afroce_control).save_macro(order.jobId)


@router.post("/macro-control")
def control_macro(order: MacroControl, request: Request, x_afroce_control: str | None = Header(default=None)):
    return local_control(request, x_afroce_control).control_macro(order)


@router.post("/stop")
def stop(request: Request, x_afroce_control: str | None = Header(default=None)):
    return local_control(request, x_afroce_control).cancel()


@router.post("/live-final")
def start_live_final(order: LiveFinalOrder, request: Request, x_afroce_control: str | None = Header(default=None)):
    return local_control(request, x_afroce_control).start_live(request.app.state.sim_store.load_config(), order)


@router.post("/live-final-action")
def live_final_action(order: LiveFinalAction, request: Request, x_afroce_control: str | None = Header(default=None)):
    return local_control(request, x_afroce_control).live_action(order)
