"""Two-stage ESR/ESU/ESCI live measurement & shared CISPR SAN/REC helpers.

Aligned with R&S ESR / ESU / ESCI SCPI behavior (verified against EZ_EMC.exe):
- CISPR 16-1-1 band-edge clipping (9 kHz / 150 kHz / 30 MHz / 1 GHz) so narrowband
  SAN zoom never crosses a filter-band boundary unnecessarily.
- Note: Do NOT send :DISP:TRAC:X:SPAC LIN in SAN mode — R&S ESR7 rejects it with
  -200,"Execution error;Function not available" (SAN swept axis is already linear).
- Stage 1 (SAN): Clear/Write (:DISP:TRAC1:MODE WRIT) + software MaxHold envelope so
  both live and MaxHold traces are genuine; supports live Span/RBW/VBW/SWT & recenter.
- Stage 2 (REC): Supports both:
  * 'dual' mode (:INIT1:CONT OFF + back-to-back :INIT1/*OPC? without resetting PHOL)
    returning simultaneous live (:TRAC? SING) and hardware MaxHold (:TRAC? PHOLD);
  * 'hw_cont' mode (native receiver :INIT1:CONT ON + :DISP:BARG:PHOL ON, polling
    :TRAC? PHOLD at ~5 Hz without querying :TRAC? SING) for zero-deadtime peak capture.
- Built-in smart settling detector (MaxHold delta < 0.2 dB over consecutive cycles / >= 3s).
"""
from __future__ import annotations

from math import isclose, isfinite
from time import monotonic

from .esw import MeasurementStopped
from .gpib_receiver import legacy_module

_MAX_TRACE_POINTS = 501
_STABLE_DELTA_DB = 0.2
_FLUCT_DELTA_DB = 1.5
_OVERLOAD_MASK = 13  # R&S STAT:QUES:POW bit 0 (RF OVL) | bit 2 (IF OVL) | bit 3 (Overrange), excl. bit 1 (Underload)
CISPR15_WAIT_S = 15.0


def downsample_san_trace(
    start_hz: float,
    stop_hz: float,
    levels: list[float],
    spectrum: list[float],
    max_points: int = _MAX_TRACE_POINTS,
) -> list[list[float]]:
    """Peak-preserving fixed-grid decimation for SAN live + MaxHold traces.

    Uses deterministic frequency buckets and takes per-bucket max for both
    live and MaxHold so the X-grid never shifts across sweeps and every
    MaxHold vertex is strictly monotonically non-decreasing.
    """
    n = min(len(levels), len(spectrum))
    if n <= 0:
        return []
    last = max(1, n - 1)
    if n <= max_points:
        return [
            [start_hz + (stop_hz - start_hz) * i / last, levels[i], spectrum[i]]
            for i in range(n)
        ]
    out: list[list[float]] = []
    for k in range(max_points):
        b0 = (k * n) // max_points
        b1 = max(b0 + 1, ((k + 1) * n) // max_points)
        mid = (b0 + b1 - 1) * 0.5
        hz = start_hz + (stop_hz - start_hz) * mid / last
        live_v = max(levels[b0:b1])
        hold_v = max(spectrum[b0:b1])
        out.append([hz, live_v, hold_v])
    return out
_CISPR_BANDS = (
    (9_000.0, 150_000.0),
    (150_000.0, 30_000_000.0),
    (30_000_000.0, 1_000_000_000.0),
    (1_000_000_000.0, 44_000_000_000.0),
)


def auto_cispr_rbw_hz(freq_hz: float) -> float:
    """Return CISPR 16-1-1 standard bandwidth for the given frequency."""
    if freq_hz < 150_000:
        return 200.0
    if freq_hz < 30_000_000:
        return 9_000.0
    if freq_hz < 1_000_000_000:
        return 120_000.0
    return 1_000_000.0


def auto_vbw_hz(rbw_hz: float) -> float:
    """Return a clean VBW (~3x RBW) suitable for peak spectrum sweeps."""
    if rbw_hz <= 200:
        return 1_000.0
    if rbw_hz <= 1_000:
        return 3_000.0
    if rbw_hz <= 10_000:
        return 30_000.0
    if rbw_hz <= 30_000:
        return 100_000.0
    if rbw_hz <= 120_000:
        return 300_000.0
    return min(10_000_000.0, round(rbw_hz * 3.0))


def auto_span_khz(freq_hz: float) -> float:
    """Return an appropriate narrowband SAN span (kHz) around the target frequency."""
    if freq_hz < 150_000:
        return 10.0
    if freq_hz < 500_000:
        return 50.0
    if freq_hz < 5_000_000:
        return 100.0
    if freq_hz < 30_000_000:
        return 200.0
    return 1_000.0


def auto_batch_span_khz(freq_hz: float) -> float:
    """Return anti-jump narrowband frequency-adjustment span (kHz) for unattended batch final.

    Band A (<150 kHz, RBW 200 Hz): 2 kHz (±1 kHz).
    Band B (150 kHz-30 MHz, RBW 9 kHz, step 4.5 kHz): 30 kHz (±15 kHz, ~±3.3 steps).
    Band C/D (>=30 MHz, RBW 120 kHz): 200 kHz (±100 kHz).
    """
    if freq_hz < 150_000:
        return 2.0
    if freq_hz < 30_000_000:
        return 30.0
    return 200.0


def check_receiver_overload(rx) -> bool:
    """Query latched RF/IF overload bits (:STAT:QUES:POW:EVEN?) on R&S ESR/ESU/ESCI.

    Returns True only when overload bits (mask 13) are set; degrades gracefully to False
    on instruments or mock transports that do not implement the status register query.
    """
    try:
        raw = rx.ask(":STAT:QUES:POW:EVEN?")
        bits = int(float(str(raw).strip()))
        return bool(bits & _OVERLOAD_MASK)
    except Exception:
        try:
            rx.ask(":SYST:ERR?")
        except Exception:
            pass
        return False


def clip_span_to_cispr_band(center_hz: float, span_khz: float) -> tuple[float, float]:
    """Clip (center_hz, span_khz) to stay within the CISPR frequency band of center_hz.

    Returns (clipped_center_hz, clipped_span_hz). Matches EZ_EMC set_mark_ciClick
    band-boundary protection (9 kHz / 150 kHz / 30 MHz / 1 GHz) while preserving
    the requested span width whenever possible.
    """
    span_hz = max(100.0, float(span_khz) * 1000.0)
    band_lo, band_hi = 9_000.0, 44_000_000_000.0
    for lo, hi in _CISPR_BANDS:
        if lo <= center_hz < hi or (center_hz == hi and hi == 44_000_000_000.0):
            band_lo, band_hi = lo, hi
            break
    if center_hz < 9_000.0:
        band_lo, band_hi = 1.0, 150_000.0

    band_width = max(100.0, band_hi - band_lo)
    eff_span = min(span_hz, band_width)
    half = eff_span / 2.0
    start = max(band_lo, center_hz - half)
    stop = min(band_hi, center_hz + half)
    if stop - start < eff_span:
        if start <= band_lo:
            stop = min(band_hi, start + eff_span)
        elif stop >= band_hi:
            start = max(band_lo, stop - eff_span)
    final_span = max(100.0, stop - start)
    final_center = (start + stop) / 2.0
    return final_center, final_span


def _query_timeout(rx, command: str, timeout_ms: int) -> str:
    try:
        response = rx.tr.query(rx.addr, command, timeout_ms=timeout_ms)
    except Exception as exc:
        raise ValueError(f"{command}：{exc}") from exc
    if not response:
        raise ValueError(f"接收机未响应 {command}")
    return response


def setup_live_spectrum(rx, scpi, center_hz: float, span_khz: float, rbw_hz: float,
                        vbw_hz: float, swt_ms: float | None, attenuation, preamp: bool,
                        *, coupling: str | None = None, detector: str = "POS"):
    rx.send("*CLS")
    rx.send(":INST:SEL SAN")
    scpi.wait_measurement(rx, "切换终测窄带频谱仪模式")
    rx.send(":UNIT:POW DBUV")
    rx.send(":FORM ASC")
    rx.send(":INIT:CONT OFF")
    rx.send(":SWE:COUN 1")
    # Note: SAN mode swept X-axis is already linear on ESR/ESU/ESCI; sending
    # :DISP:TRAC:X:SPAC LIN raises -200 "Function not available" on R&S ESR7.
    if swt_ms is None:
        rx.send(":SWE:TIME:AUTO ON")
    else:
        rx.send(":SWE:TIME:AUTO OFF")
        rx.send(f":SWE:TIME {swt_ms / 1000.0:.12g}")
    coup = coupling.strip().upper() if coupling else None
    if coup in ("AC", "DC"):
        rx.send(f":INP:COUP {coup}")
    rx.set_atten(attenuation, force=True)
    rx.send(f":INP:GAIN:STAT {'ON' if preamp else 'OFF'}")
    clipped_center, clipped_span = clip_span_to_cispr_band(center_hz, span_khz)
    rx.send(f":FREQ:CENT {clipped_center:.12g}")
    rx.send(f":FREQ:SPAN {clipped_span:.12g}")
    rx.send(f":BAND:RES {rbw_hz:.12g}")
    rx.send(":BAND:VID:AUTO OFF")
    rx.send(f":BAND:VID {vbw_hz:.12g}")
    # Clear/Write on TRACE1 returns the genuine real-time sweep on every poll;
    # MaxHold envelope is accumulated in software so both live & maxHold are true.
    rx.send(":DISP:TRAC1:MODE WRIT")
    det_code = "AVER" if str(detector).strip().upper() in ("AVER", "AVG") else "POS"
    rx.send(f":DET1 {det_code}")
    start, stop = float(rx.ask(":FREQ:STAR?")), float(rx.ask(":FREQ:STOP?"))
    actual_swt_ms = swt_ms
    if actual_swt_ms is None:
        try:
            raw_swt = float(rx.ask(":SWE:TIME?"))
            if isfinite(raw_swt) and raw_swt > 0:
                actual_swt_ms = round(raw_swt * 1000.0, 3)
        except Exception:
            actual_swt_ms = None
    scpi._check_instrument(rx, "配置窄带频谱仪模式")
    if not 0 < start < stop < float("inf"):
        raise ValueError("接收机返回的窄带寻峰频率范围无效")
    return start, stop, actual_swt_ms


def read_live_spectrum(rx, scpi, swt_ms: float | None):
    timeout_ms = max(15_000, int((swt_ms or 0) + 10_000))
    rx.send(":INIT:IMM")
    scpi.wait_measurement(rx, "终测窄带扫频", timeout_ms=timeout_ms)
    try:
        levels = [float(v) for v in rx.ask(":TRAC:DATA? TRACE1").split(",")]
    except (TypeError, ValueError) as exc:
        raise ValueError("读取终测窄带迹线失败") from exc
    scpi._check_instrument(rx, "读取终测窄带迹线")
    if len(levels) < 2 or any(not isfinite(v) or abs(v) > 1000 for v in levels):
        raise ValueError("终测窄带迹线没有有效的电平数据")
    return levels


def setup_live_receiver(rx, scpi, locked_hz: float, rbw_hz: float, mt_s: float,
                        attenuation, preamp: bool, detectors=("PK", "QP", "AVG"),
                        *, continuous_hw: bool = False, coupling: str | None = None) -> list[str]:
    rx.send("*CLS")
    rx.send(rx.RS_CE_COMMANDS["rcv_mode"])
    scpi.wait_measurement(rx, "切换接收机终测模式")
    if rx.model == "ESR":
        rx.send(":CALC1:FEED 'XTIM:BARG'")
        rx.send(":DISP:BARG:TCO OFF")
    # Note: ESU/ESCI reject :DISP:WIND1:SEL in Receiver mode (-200 Function not available).
    rx.send(":CALC:UNIT:POW DBUV")
    rx.send(":FORM ASC")
    rx.send(":INIT1:CONT OFF")
    coup = coupling.strip().upper() if coupling else None
    if coup in ("AC", "DC"):
        rx.send(f":INP:COUP {coup}")
    rx.set_atten(attenuation, force=True)
    rx.send(f":INP:GAIN:STAT {'ON' if preamp else 'OFF'}")
    ordered_pairs = [(label, code) for label, code in (("PK", "POS"), ("QP", "QPE"), ("AVG", "AVER"))
                     if label in detectors]
    if not ordered_pairs:
        ordered_pairs = [("PK", "POS"), ("QP", "QPE"), ("AVG", "AVER")]
    rx.send(":DET:REC " + ",".join(code for _, code in ordered_pairs))
    rx.send(f":FREQ:CENT {locked_hz:.12g}")
    actual_rbw = rx.ask(":BAND?")
    if not scpi._matches(rbw_hz, actual_rbw):
        rx.send(":BAND:AUTO OFF")
        scpi._write_and_verify(rx, [(":BAND", rbw_hz)], "设置单点终测带宽")
    # MT (Measurement Time) sets the receiver detector integration time.
    rx.send(f":SWE:TIME {mt_s:.12g}")
    rx.send(":DISP:BARG:PHOL ON")
    rx.send(":DISP:BARG:PHOL:RES")
    scpi._check_instrument(rx, "配置接收机连续单点终测")
    rx.receiver.check_transducer()
    if continuous_hw:
        # Native continuous bargraph mode: receiver runs continuously
        # without stopping; only :TRAC? PHOLD is queried (never :TRAC? SING).
        rx.send(":INIT1:CONT ON")
    return [label for label, _ in ordered_pairs]


def _parse_phold(raw_phold: str, ordered: list[str], locked_hz: float) -> dict[str, float]:
    phold_data = [float(v) for v in raw_phold.split(",")]
    if len(phold_data) != 2 * len(ordered):
        return {}
    levels = phold_data[::2]
    freqs = phold_data[1::2]
    if not (all(isfinite(v) and abs(v) <= 1000 for v in levels)
            and all(isclose(locked_hz, f, rel_tol=1e-5, abs_tol=10.0) for f in freqs)):
        return {}
    return dict(zip(ordered, levels))


def read_live_receiver_dual(rx, scpi, ordered: list[str], locked_hz: float, mt_s: float,
                            prev_max_hold: dict[str, float]) -> tuple[dict[str, float], dict[str, float]]:
    timeout_ms = max(8_000, int(mt_s * 1000) + 5_000)
    # R&S ESR/ESU/ESCI require :INIT1 + *OPC? in :INIT1:CONT OFF mode for :TRAC? SING.
    # PHOL is NOT reset here so hardware bargraph MaxHold accumulates across cycles.
    rx.send(":INIT1")
    scpi.wait_measurement(rx, "接收机单点终测", timeout_ms)
    raw_sing = _query_timeout(rx, ":TRAC? SING", timeout_ms)
    try:
        sing_vals = [float(v) for v in raw_sing.split(",")]
    except (TypeError, ValueError) as exc:
        raise ValueError(f"读取接收机实时电平失败（:TRAC? SING）：{exc}") from exc
    scpi._check_instrument(rx, "读取接收机单点实时电平")
    if len(sing_vals) != len(ordered) or any(not isfinite(v) or abs(v) > 1000 for v in sing_vals):
        raise ValueError("接收机返回的实时电平数据与检波器配置不一致")
    live = dict(zip(ordered, sing_vals))

    hw_hold: dict[str, float] = {}
    try:
        hw_hold = _parse_phold(_query_timeout(rx, ":TRAC? PHOLD", timeout_ms), ordered, locked_hz)
    except Exception:
        hw_hold = {}

    max_hold: dict[str, float] = {}
    for name in ordered:
        candidates = [live[name]]
        if name in prev_max_hold:
            candidates.append(prev_max_hold[name])
        if name in hw_hold:
            candidates.append(hw_hold[name])
        max_hold[name] = max(candidates)
    return live, max_hold


def read_live_receiver_hw_cont(rx, ordered: list[str], locked_hz: float, mt_s: float,
                               prev_max_hold: dict[str, float]) -> tuple[dict[str, float], dict[str, float]]:
    """Poll hardware bargraph MaxHold (:TRAC? PHOLD) in :INIT1:CONT ON mode."""
    timeout_ms = max(5_000, int(mt_s * 1000) + 4_000)
    raw_phold = _query_timeout(rx, ":TRAC? PHOLD", timeout_ms)
    try:
        hw_hold = _parse_phold(raw_phold, ordered, locked_hz)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"读取接收机硬件 MaxHold 失败（:TRAC? PHOLD）：{exc}") from exc
    if not hw_hold:
        raise ValueError("接收机返回的硬件 MaxHold 数据（:TRAC? PHOLD）与检波器配置不一致")
    max_hold = {name: max(hw_hold[name], prev_max_hold.get(name, hw_hold[name])) for name in ordered}
    return {}, max_hold


def stop_continuous_receiver(rx) -> None:
    try:
        rx.send(":INIT1:CONT OFF")
    except Exception:
        pass


class LiveFinal:
    DEFAULT_MT_S = 1.0
    DWELL_S = DEFAULT_MT_S

    def __init__(self, center, rbw, att, preamp, lock, line, lisn, *,
                 dwell=DEFAULT_MT_S, span_khz=None, rbw_khz=None, vbw_khz=None,
                 swt_ms=None, rec_mode="dual", coupling=None):
        self.lock = lock
        self.default_rbw = float(rbw) if rbw else auto_cispr_rbw_hz(center)
        self.att, self.preamp = att, preamp
        self.line, self.lisn = line, lisn
        self.coupling = coupling.strip().upper() if coupling else None
        self.mt_s = float(dwell) if dwell and 0.001 <= float(dwell) <= 100 else self.DEFAULT_MT_S
        self.span_khz_input = float(span_khz) if span_khz is not None else None
        self.rbw_khz_input = float(rbw_khz) if rbw_khz is not None else None
        self.vbw_khz_input = float(vbw_khz) if vbw_khz is not None else None
        self.swt_ms_input = float(swt_ms) if swt_ms is not None else None
        self.rec_mode = "hw_cont" if rec_mode == "hw_cont" else "dual"
        self.lock_frequency = None
        self.recenter_frequency = None
        self.pending_config: dict | None = None
        self.last_seen = monotonic()
        eff = self._effective_params(center)
        self.state = dict(
            revision=0,
            stage="san",
            centerHz=float(center),
            spanKhzInput=self.span_khz_input,
            rbwKhzInput=self.rbw_khz_input,
            vbwKhzInput=self.vbw_khz_input,
            swtMsInput=self.swt_ms_input,
            mtS=self.mt_s,
            recMode=self.rec_mode,
            **eff,
            pending=None,
            trace=None,
            peakHz=None,
            peakRaw=None,
            livePeakHz=None,
            livePeakRaw=None,
            lockedHz=None,
            sampleCount=0,
            recElapsedS=0.0,
            settled=False,
            fluctuating=False,
            overload=False,
            stableDurationS=0.0,
            live={},
            maxHold={},
            history=[],
        )

    def _effective_params(self, freq_hz: float) -> dict:
        eff_span = self.span_khz_input if self.span_khz_input is not None else auto_span_khz(freq_hz)
        eff_rbw = self.rbw_khz_input * 1000.0 if self.rbw_khz_input is not None else auto_cispr_rbw_hz(freq_hz)
        eff_vbw = self.vbw_khz_input * 1000.0 if self.vbw_khz_input is not None else auto_vbw_hz(eff_rbw)
        rec_rbw = self.rbw_khz_input * 1000.0 if self.rbw_khz_input is not None else auto_cispr_rbw_hz(freq_hz)
        return dict(
            spanKhz=eff_span,
            rbwHz=eff_rbw,
            vbwHz=eff_vbw,
            swtMs=self.swt_ms_input,
            recRbwHz=rec_rbw,
        )

    def snapshot(self):
        self.last_seen = monotonic()
        return self.state

    def command(self, action, frequency=None, config=None):
        trace = self.state["trace"]
        if self.state["pending"]:
            return False
        if action == "lock" and (
            self.state["stage"] != "san" or not trace or frequency is None
            or not trace[0][0] - 0.001 <= frequency <= trace[-1][0] + 0.001
        ):
            return False
        if action == "recenter" and (
            self.state["stage"] != "san" or frequency is None or not 1 <= frequency <= 44e9
        ):
            return False
        if action == "config" and not config:
            return False
        self.state = {**self.state, "pending": action, "revision": self.state["revision"] + 1}
        self.lock_frequency = frequency if action == "lock" else self.lock_frequency
        self.recenter_frequency = frequency if action == "recenter" else None
        self.pending_config = dict(config) if config else None
        return True

    def _apply_config_update(self, cfg: dict, stage_now: str) -> tuple[dict, bool]:
        if "spanKhz" in cfg:
            self.span_khz_input = float(cfg["spanKhz"]) if cfg["spanKhz"] is not None else None
        if "rbwKhz" in cfg:
            self.rbw_khz_input = float(cfg["rbwKhz"]) if cfg["rbwKhz"] is not None else None
        if "vbwKhz" in cfg:
            self.vbw_khz_input = float(cfg["vbwKhz"]) if cfg["vbwKhz"] is not None else None
        if "swtMs" in cfg:
            self.swt_ms_input = float(cfg["swtMs"]) if cfg["swtMs"] is not None else None
        if "mtS" in cfg and cfg["mtS"] is not None:
            self.mt_s = float(cfg["mtS"])
        if "recMode" in cfg and cfg["recMode"] in ("dual", "hw_cont"):
            self.rec_mode = cfg["recMode"]

        ref_hz = self.state["lockedHz"] if stage_now == "rec" and self.state["lockedHz"] else self.state["centerHz"]
        eff = self._effective_params(ref_hz)
        patch = dict(
            spanKhzInput=self.span_khz_input,
            rbwKhzInput=self.rbw_khz_input,
            vbwKhzInput=self.vbw_khz_input,
            swtMsInput=self.swt_ms_input,
            mtS=self.mt_s,
            recMode=self.rec_mode,
            **eff,
        )
        if stage_now == "san":
            patch.update(trace=None, peakHz=None, peakRaw=None, livePeakHz=None, livePeakRaw=None)
        else:
            patch.update(sampleCount=0, recElapsedS=0.0, settled=False, fluctuating=False,
                         overload=False, stableDurationS=0.0,
                         live={}, maxHold={}, history=[])
        return patch, True

    def run(self, rx, stop, _publish):
        scpi = legacy_module("ce_scpi")
        if self.lisn:
            scpi.switch_lisn_phase(rx, self.line, lisn_model=self.lisn)
        stage = None
        spectrum = None
        ordered: list[str] = ["PK", "QP", "AVG"]
        rec_started_at = 0.0
        stable_since: float | None = None
        last_hold_ref: dict[str, float] = {}
        start = stop_hz = 0.0
        actual_swt_ms = self.swt_ms_input
        try:
            while not stop.is_set():
                reset_hw_phold = False
                with self.lock:
                    if monotonic() - self.last_seen > 120:
                        raise MeasurementStopped()
                    state = self.state
                    action = state["pending"]
                    if action == "lock":
                        eff = self._effective_params(self.lock_frequency)
                        state = {**state, **eff, "stage": "rec", "lockedHz": self.lock_frequency,
                                 "sampleCount": 0, "recElapsedS": 0.0, "settled": False,
                                 "fluctuating": False, "overload": False, "stableDurationS": 0.0,
                                 "live": {}, "maxHold": {}, "history": []}
                        stage = None
                        stable_since = None
                        last_hold_ref = {}
                    elif action == "recenter":
                        new_center = float(self.recenter_frequency)
                        eff = self._effective_params(new_center)
                        state = {**state, **eff, "centerHz": new_center, "trace": None,
                                 "peakHz": None, "peakRaw": None, "livePeakHz": None, "livePeakRaw": None}
                        spectrum = None
                        stage = None
                    elif action == "search":
                        eff = self._effective_params(state["centerHz"])
                        state = {**state, **eff, "stage": "san", "trace": None, "peakHz": None,
                                 "peakRaw": None, "livePeakHz": None, "livePeakRaw": None,
                                 "lockedHz": None, "sampleCount": 0, "recElapsedS": 0.0,
                                 "settled": False, "fluctuating": False, "overload": False,
                                 "stableDurationS": 0.0, "live": {}, "maxHold": {}, "history": []}
                        if stage == "rec":
                            stop_continuous_receiver(rx)
                        stage = None
                        stable_since = None
                        last_hold_ref = {}
                    elif action == "reset" and state["stage"] == "san":
                        state = {**state, "peakHz": None, "peakRaw": None}
                        spectrum = None
                    elif action == "reset" and state["stage"] == "rec":
                        state = {**state, "sampleCount": 0, "recElapsedS": 0.0, "settled": False,
                                 "fluctuating": False, "overload": False,
                                 "stableDurationS": 0.0, "maxHold": {}, "history": []}
                        rec_started_at = monotonic()
                        stable_since = None
                        last_hold_ref = {}
                        reset_hw_phold = True
                    elif action == "config":
                        patch, need_reinit = self._apply_config_update(self.pending_config or {}, state["stage"])
                        self.pending_config = None
                        state = {**state, **patch}
                        if need_reinit:
                            if stage == "rec":
                                stop_continuous_receiver(rx)
                            spectrum = None
                            stage = None
                            stable_since = None
                            last_hold_ref = {}
                    if action:
                        self.state = {**state, "pending": None, "revision": state["revision"] + 1}

                if state["stage"] == "san":
                    if stage != "san":
                        start, stop_hz, actual_swt_ms = setup_live_spectrum(
                            rx, scpi, state["centerHz"], state["spanKhz"],
                            state["rbwHz"], state["vbwHz"], self.swt_ms_input,
                            self.att, self.preamp, coupling=self.coupling)
                        spectrum = None
                        stage = "san"
                    levels = read_live_spectrum(rx, scpi, actual_swt_ms)
                    spectrum = list(levels) if spectrum is None or len(levels) != len(spectrum) else [
                        max(old, new) for old, new in zip(spectrum, levels)]
                    last = len(spectrum) - 1
                    peak = max(range(len(spectrum)), key=spectrum.__getitem__)
                    live_peak = max(range(len(levels)), key=levels.__getitem__)
                    peak_hz = start + (stop_hz - start) * peak / last
                    live_peak_hz = start + (stop_hz - start) * live_peak / last
                    if not isfinite(peak_hz) or not 1 <= peak_hz <= 44e9:
                        raise ValueError("接收机返回的寻峰频点超出范围")
                    update = dict(
                        swtMs=actual_swt_ms,
                        peakHz=peak_hz,
                        peakRaw=spectrum[peak],
                        livePeakHz=live_peak_hz,
                        livePeakRaw=levels[live_peak],
                        trace=downsample_san_trace(start, stop_hz, levels, spectrum),
                    )
                else:
                    if stage != "rec":
                        ordered = setup_live_receiver(
                            rx, scpi, state["lockedHz"], state["recRbwHz"],
                            self.mt_s, self.att, self.preamp,
                            continuous_hw=(self.rec_mode == "hw_cont"),
                            coupling=self.coupling,
                        )
                        rec_started_at = monotonic()
                        stable_since = None
                        last_hold_ref = {}
                        stage = "rec"
                        if self.rec_mode == "hw_cont":
                            stop.wait(0.20)
                            if stop.is_set():
                                break
                    elif reset_hw_phold:
                        rx.send("*CLS")
                        rx.send(":DISP:BARG:PHOL:RES")
                        if self.rec_mode == "hw_cont":
                            stop.wait(0.20)
                            if stop.is_set():
                                break
                    if self.rec_mode == "hw_cont":
                        try:
                            live, max_hold = read_live_receiver_hw_cont(
                                rx, ordered, state["lockedHz"], self.mt_s, state["maxHold"])
                        except ValueError:
                            # Right after :DISP:BARG:PHOL:RES + :INIT1:CONT ON, the first MT
                            # integration may not have populated PHOLD yet; wait before failing.
                            if state["sampleCount"] == 0 and (monotonic() - rec_started_at) < max(2.5, self.mt_s * 2.5):
                                stop.wait(0.20)
                                continue
                            raise
                    else:
                        live, max_hold = read_live_receiver_dual(
                            rx, scpi, ordered, state["lockedHz"], self.mt_s, state["maxHold"])
                    overload_now = check_receiver_overload(rx)
                    overload = bool(state.get("overload")) or overload_now
                    now = monotonic()
                    elapsed = round(max(0.0, now - rec_started_at), 1)
                    # Smart settling tracker on QP & AVG MaxHold (< 0.2 dB change AND live within 1.5 dB for >= 3.0s)
                    watched = [k for k in ("QP", "AVG") if k in max_hold] or list(max_hold.keys())
                    fluctuating = any(
                        (max_hold[k] - live[k]) > _FLUCT_DELTA_DB for k in watched if k in live
                    )
                    hold_jumped = not last_hold_ref or any(
                        abs(max_hold[k] - last_hold_ref.get(k, -999.0)) >= _STABLE_DELTA_DB for k in watched
                    )
                    if hold_jumped or fluctuating or overload:
                        last_hold_ref = {k: max_hold[k] for k in watched}
                        stable_since = now
                    stable_dur = round(max(0.0, now - (stable_since or now)), 1)
                    samples_now = state["sampleCount"] + 1
                    min_samples = 4 if self.rec_mode == "hw_cont" else 3
                    settled = (not overload) and (not fluctuating) and samples_now >= min_samples and stable_dur >= 3.0
                    hist = list(state.get("history") or [])
                    hist.append({
                        "t": elapsed,
                        "live": live,
                        "hold": max_hold,
                    })
                    if len(hist) > 40:
                        hist = hist[-40:]
                    update = dict(
                        sampleCount=samples_now,
                        recElapsedS=elapsed,
                        settled=settled,
                        fluctuating=fluctuating,
                        overload=overload,
                        stableDurationS=stable_dur,
                        live=live,
                        maxHold=max_hold,
                        history=hist,
                    )

                with self.lock:
                    if not stop.is_set() and self.state["pending"] is None:
                        self.state = {**self.state, **update, "revision": self.state["revision"] + 1}
                wait_s = 0.20 if (stage == "rec" and self.rec_mode == "hw_cont") else (0.02 if stage == "rec" else 0.15)
                stop.wait(wait_s)
        finally:
            if stage == "rec":
                stop_continuous_receiver(rx)
        raise MeasurementStopped()
