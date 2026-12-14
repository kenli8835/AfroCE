"""Adapter for the original CE VISA/NI and receiver commands."""
from __future__ import annotations

from functools import lru_cache
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import re
import sys
from threading import Event

from .esw import MAX_POINTS, MeasurementStopped, ReceiverScpi


VISA_TRANSPORTS = ("visa", "visa32", "ni48832")
GPIB_TRANSPORTS = ("auto", *VISA_TRANSPORTS, "serial")
LEGACY_MODELS = ("ESR", "ESU", "ESCI")
DEFAULT_PEAK_HOLD_S = 5.0


@lru_cache
def legacy_module(name):
    frozen = getattr(sys, "_MEIPASS", None)
    source = Path(frozen) / "receiver_legacy" if frozen else Path(__file__).resolve().parents[1] / "receiver_legacy"
    spec = spec_from_file_location(f"afroce_legacy_{name}", source / f"{name}.py")
    if spec is None or spec.loader is None:
        raise ValueError("找不到旧版接收机驱动，请重新构建 AfroCE")
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class GpibIO:
    def __init__(self, transport, address):
        self.transport = transport
        self.address = address

    def write(self, command):
        self.transport.write(self.address, command)

    def query(self, command, timeout_ms=3500):
        response = self.transport.query(self.address, command, timeout_ms=timeout_ms)
        if not response:
            raise ValueError(f"接收机未响应 {command}")
        return response

    def block(self, command):
        response = self.transport.query_bytes(self.address, command, timeout_ms=3500)
        match = re.match(rb"#([1-9])", response)
        if not match:
            raise ValueError("接收机未返回有效的 IEEE 488.2 二进制块")
        head = 2 + int(match[1])
        width = response[2:head]
        if not width.isdigit() or len(response) < head + int(width):
            raise ValueError("接收机返回的二进制块不完整")
        end = head + int(width)
        if response[end:] not in (b"", b"\n", b"\r\n"):
            raise ValueError("接收机返回的二进制块尾部无效")
        return response[head:end]

    def close(self):
        self.transport.close()


def validate_connection(config):
    if config.transport == "tcp":
        if config.model in LEGACY_MODELS:
            raise ValueError("此版 ESR、ESU、ESCI 请使用 VISA/GPIB 或 USB-GPIB")
        if not config.host.strip():
            raise ValueError("请填写仪器 IP 或主机名")
        return
    if config.transport not in GPIB_TRANSPORTS:
        raise ValueError("请选择有效的通信接口")
    if config.transport == "serial":
        if not re.fullmatch(r"COM[1-9][0-9]*", config.serial.strip(), re.I):
            raise ValueError("请输入 USB-GPIB 适配器的 COM 口，例如 COM3")
    elif not re.fullmatch(r"GPIB[0-9]{1,3}", config.resource.strip() or "GPIB0", re.I):
        raise ValueError("GPIB 接口名格式为 GPIB0、GPIB1 等")


def open_gpib(config, identify):
    gpib = legacy_module("gpib")
    interfaces = VISA_TRANSPORTS if config.transport == "auto" else (config.transport,)
    errors = []
    for interface in interfaces:
        tr = None
        try:
            tr = gpib.create({
                "transport": interface, "visaPrefix": config.resource.strip().upper() or "GPIB0",
                "serialPort": config.serial.strip().upper(), "timeout": 3500,
            })
            io = GpibIO(tr, config.address)
            identity = identify(io)
        except (gpib.TransportError, OSError, ValueError) as exc:
            if tr is not None:
                tr.close()
            errors.append(f"{interface}：{exc}")
        else:
            return io, identity
    raise ValueError("；".join(errors))


def legacy_scan_mode(detectors):
    curves = {
        frozenset(("PK",)): "pk_only", frozenset(("QP",)): "qp_only",
        frozenset(("PK", "AVG")): "pk_avg", frozenset(("PK", "QP", "AVG")): "pk_qp_avg",
    }
    mode = curves.get(frozenset(name for name, _ in detectors))
    if mode is not None:
        return mode
    raise ValueError("旧版接收机预扫支持 PK、QP、PK + AVG、PK + QP + AVG")


def setup_final_receiver(rx, model, detectors, dwell_s, attenuation, preamp, *, max_hold=False):
    scpi = legacy_module("ce_scpi")
    rx.send("*CLS")
    rx.send(rx.RS_CE_COMMANDS["rcv_mode"])
    scpi.wait_measurement(rx, "切换接收机终测模式")
    if model == "ESR":
        rx.send(":CALC1:FEED 'XTIM:BARG'")
        rx.send(":DISP:BARG:TCO OFF")
    # R&S ESU rejects :DISP:WIND1:SEL in Receiver mode (-200 Function not available);
    # single-point :DET:REC / :INIT1 / :TRAC? SING does not require split-screen display commands.
    rx.send(":CALC:UNIT:POW DBUV")
    rx.send(":FORM ASC")
    rx.send(":INIT1:CONT OFF")
    rx.set_atten(attenuation, force=True)
    rx.send(f":INP:GAIN:STAT {'ON' if preamp else 'OFF'}")
    rx.send(f":SWE:TIME {dwell_s:.12g}")
    if max_hold:
        rx.send(":DISP:BARG:PHOL ON")
    ordered = [(label, code) for label, code in (("PK", "POS"), ("QP", "QPE"), ("AVG", "AVER"))
               if label in detectors]
    rx.send(":DET:REC " + ",".join(code for _, code in ordered))
    scpi._check_instrument(rx, "配置接收机单点终测")
    return [label for label, _ in ordered]


class LegacyReceiver:
    # The reused CE scan and point-measurement helpers consume this interface.
    RS_CE_COMMANDS = {"rcv_mode": ":INST:SEL REC"}

    def __init__(self, io, model):
        self.tr = io.transport
        self.addr = io.address
        self.io = io
        self.send = io.write
        self.model = model
        self.receiver = ReceiverScpi(io)

    def ask(self, command):
        try:
            if command == "*OPC?":
                return self.io.query(command, timeout_ms=15000)
            return self.io.query(command)
        except Exception as exc:
            raise ValueError(f"{command}：{exc}") from exc

    def set_atten(self, value, *, force=False):
        self.send(f":INP:ATT:AUTO {'ON' if value is None else 'OFF'}")
        if value is not None:
            self.send(f":INP:ATT {value:.12g}")

    def _apply_coupling_and_display(self, scpi, table, ref_level=None, display_range=None):
        if self.model == "ESU":
            scpi._write_and_verify(self, [(":SYST:DISP:UPD", 1)], "ESU 面板显示刷新")
        coupling = table.coupling.strip().upper() if table and getattr(table, "coupling", None) else None
        if coupling in ("AC", "DC"):
            scpi._write_and_verify(self, [(":INP:COUP", coupling)], "接收机输入耦合")
        if ref_level is not None and display_range is not None:
            span = float(display_range)
            bottom = float(ref_level) - span
            scpi._write_and_verify(
                self,
                [(":DISP:TRAC:Y:SCAL", span), (":DISP:TRAC:Y:BOTT", bottom)],
                "接收机参考电平与显示跨度",
            )

    def apply_scan_table(self, plan, stop, *, ref_level=None, display_range=None):
        bands, detectors, table = plan
        scpi = legacy_module("ce_scpi")
        mode = legacy_scan_mode(detectors)
        self.receiver.checkpoint(stop)
        ranges = [(b.start, b.stop, b.rbw, b.step, b.dwell, b.attenuation, b.preamp) for b in bands]
        scpi.apply_scan_table(self, ranges, self.model, mode)
        self.receiver.check_transducer()
        self._apply_coupling_and_display(scpi, table, ref_level, display_range)

    def scan(self, plan, stop, publish, *, ref_level=None, display_range=None):
        bands, detectors, table = plan
        scpi = legacy_module("ce_scpi")
        mode = legacy_scan_mode(detectors)
        ranges = [(b.start, b.stop, b.rbw, b.step, b.dwell, b.attenuation, b.preamp) for b in bands]
        running = Event()
        running.set()

        def progress(rows, _total):
            publish([{"freqHz": hz, "pk": levels.get("pk"), "avg": levels.get("avg"),
                      "qp": levels.get("qp")} for hz, levels in rows])

        if stop.is_set():
            raise MeasurementStopped()

        # ce_scpi.native_scan calls apply_scan_table(..., display=None) then sends ":SWE:COUN 1"
        # before starting :INIT2. Apply input coupling (DC/AC) and Y-axis Ref Level / Range right
        # after apply_scan_table completes so ESR/ESU/ESCI are already in REC + XFR:SPEC + DBUV.
        raw_send = self.send
        applied = False

        def _send_with_prep(command):
            nonlocal applied
            if not applied and command == ":SWE:COUN 1":
                applied = True
                self.send = raw_send
                self.receiver.check_transducer()
                self._apply_coupling_and_display(scpi, table, ref_level, display_range)
            raw_send(command)

        self.send = _send_with_prep
        try:
            rows, _ = scpi.native_scan(self, ranges, self.model, mode, stop, running, progress, MAX_POINTS, lambda _: None)
        finally:
            self.send = raw_send
        if stop.is_set():
            raise MeasurementStopped()

    def final(self, frequencies, mode, dwell, rbw, att, stop, publish, *,
              auto_peak=True, peak_mode="narrow", span_khz=None, point_orders=None,
              settle_mode="smart", max_wait_s=6.0, peak_hold_s=DEFAULT_PEAK_HOLD_S,
              preamp=False, line=None, lisn=None, coupling=None, on_progress=None):
        from time import monotonic
        from .live_final import (
            CISPR15_WAIT_S, _FLUCT_DELTA_DB, _STABLE_DELTA_DB,
            auto_batch_span_khz, auto_cispr_rbw_hz, auto_vbw_hz,
            check_receiver_overload, read_live_receiver_dual, read_live_spectrum,
            setup_live_receiver, setup_live_spectrum, stop_continuous_receiver,
        )

        scpi = legacy_module("ce_scpi")
        if stop.is_set():
            raise MeasurementStopped()
        if lisn and line:
            scpi.switch_lisn_phase(self, line, lisn_model=lisn)
        self.receiver.check_transducer()

        # Build per-point order list: supports mixed PK (qp/qp_avg) & AVG (avg) points in one batch.
        if point_orders:
            plan = [(float(item["frequencyHz"]), item["detectors"]) for item in point_orders]
        else:
            plan = [(float(hz), mode) for hz in frequencies]

        det_map = {"qp": ["QP"], "avg": ["AVG"], "qp_avg": ["QP", "AVG"]}
        eff_peak_mode = "off" if (not auto_peak or peak_mode == "off") else "narrow"
        total = len(plan)
        in_rec = False

        def emit_progress(**info):
            if on_progress:
                on_progress(info)

        try:
            for idx, (target_hz, det_mode) in enumerate(plan):
                if stop.is_set():
                    raise MeasurementStopped()
                detectors = det_map[det_mode]
                eff_span = float(span_khz) if span_khz is not None else auto_batch_span_khz(target_hz)
                eff_rbw = auto_cispr_rbw_hz(target_hz)
                eff_vbw = auto_vbw_hz(eff_rbw)
                peak_hz = target_hz
                # Detector-matched narrowband peak adjustment: pure AVG points use AVER
                # so nearby high-PK / low-AVG impulsive spikes never drag the AVG frequency off-peak.
                san_det = "AVER" if det_mode == "avg" else "POS"

                if eff_peak_mode != "off":
                    emit_progress(
                        index=idx, total=total, stage="san",
                        targetFreqHz=target_hz, peakHz=None, detectors=detectors,
                        elapsedS=0.0, maxWaitS=peak_hold_s, settled=False,
                        fluctuating=False, overload=False,
                        peakMode=eff_peak_mode, sanDetector=san_det,
                        live={}, maxHold={},
                    )
                    if in_rec:
                        stop_continuous_receiver(self)
                        in_rec = False
                    start_f, stop_f, actual_swt = setup_live_spectrum(
                        self, scpi, target_hz, eff_span, eff_rbw, eff_vbw, None, att, preamp,
                        coupling=coupling, detector=san_det,
                    )
                    deadline = monotonic() + max(0.2, float(peak_hold_s))
                    spectrum = None
                    san_t0 = monotonic()
                    while not stop.is_set():
                        levels = read_live_spectrum(self, scpi, actual_swt)
                        spectrum = list(levels) if spectrum is None or len(levels) != len(spectrum) else [
                            max(old, new) for old, new in zip(spectrum, levels)
                        ]
                        last = len(spectrum) - 1
                        peak_i = max(range(len(spectrum)), key=spectrum.__getitem__)
                        peak_hz = start_f + (stop_f - start_f) * peak_i / last
                        emit_progress(
                            index=idx, total=total, stage="san",
                            targetFreqHz=target_hz, peakHz=peak_hz, detectors=detectors,
                            elapsedS=round(monotonic() - san_t0, 1), maxWaitS=peak_hold_s,
                            settled=False, fluctuating=False, overload=False,
                            peakMode=eff_peak_mode, sanDetector=san_det,
                            live={}, maxHold={},
                        )
                        remaining = deadline - monotonic()
                        if remaining <= 0 or stop.wait(min(0.05, remaining)):
                            break
                    if stop.is_set():
                        raise MeasurementStopped()

                # Stage 2: Receiver mode with MT (= dwell) + hardware PHOL ON
                rec_rbw = auto_cispr_rbw_hz(peak_hz)
                ordered = setup_live_receiver(
                    self, scpi, peak_hz, rec_rbw, dwell, att, preamp,
                    continuous_hw=False, coupling=coupling,
                )
                in_rec = True
                rec_t0 = monotonic()
                max_hold: dict[str, float] = {}
                live: dict[str, float] = {}
                sample_count = 0
                stable_hits = 0
                prev_hold_ref: dict[str, float] = {}
                settled = False
                ever_fluctuated = False
                overload = False
                if settle_mode == "cispr15":
                    limit_wait = max(CISPR15_WAIT_S, float(max_wait_s), float(dwell))
                else:
                    limit_wait = max(float(dwell), float(max_wait_s))

                while not stop.is_set():
                    live, max_hold = read_live_receiver_dual(self, scpi, ordered, peak_hz, dwell, max_hold)
                    sample_count += 1
                    if check_receiver_overload(self):
                        overload = True
                    cur_fluct = any(
                        (max_hold[k] - live[k]) > _FLUCT_DELTA_DB for k in detectors if k in live
                    )
                    ever_fluctuated = ever_fluctuated or cur_fluct
                    elapsed = round(monotonic() - rec_t0, 1)
                    if settle_mode == "smart":
                        hold_stable = bool(prev_hold_ref) and all(
                            abs(max_hold[k] - prev_hold_ref.get(k, -999.0)) < _STABLE_DELTA_DB for k in detectors
                        )
                        if hold_stable and not cur_fluct:
                            stable_hits += 1
                        else:
                            stable_hits = 0
                        prev_hold_ref = dict(max_hold)
                        # Require >= 3 full MT cycles and 2 consecutive steady transitions without live fluctuation
                        settled = (not overload) and sample_count >= 3 and stable_hits >= 2
                    else:
                        settled = (not overload) and elapsed >= limit_wait

                    emit_progress(
                        index=idx, total=total, stage="rec",
                        targetFreqHz=target_hz, peakHz=peak_hz, detectors=ordered,
                        elapsedS=elapsed, maxWaitS=limit_wait, settled=settled,
                        fluctuating=ever_fluctuated, overload=overload,
                        peakMode=eff_peak_mode, sanDetector=san_det,
                        live=live, maxHold=max_hold,
                    )
                    if overload:
                        raise ValueError(
                            f"接收机在 {peak_hz / 1e6:.4f} MHz 报告输入过载（Overload），终测结果已拒绝，请增大衰减后重试"
                        )
                    if settle_mode == "smart":
                        if settled or elapsed >= limit_wait:
                            break
                    else:
                        if elapsed >= limit_wait:
                            break
                    if stop.wait(0.02):
                        break

                if stop.is_set():
                    raise MeasurementStopped()
                publish([{
                    "freqHz": peak_hz,
                    "targetFreqHz": target_hz,
                    "settled": settled,
                    "fluctuating": ever_fluctuated,
                    "overload": overload,
                    "elapsedS": round(monotonic() - rec_t0, 1),
                    "mtS": float(dwell),
                    "driftHz": round(peak_hz - target_hz, 1),
                    "settleMode": settle_mode,
                    "peakMode": eff_peak_mode,
                    **{key.lower(): max_hold[key] for key in detectors},
                }])
        finally:
            if in_rec:
                stop_continuous_receiver(self)
