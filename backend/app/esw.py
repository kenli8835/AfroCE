"""ESW-compatible receiver SCPI over a direct TCP socket."""
from __future__ import annotations

import math
import os
import re
import socket
import struct
import sys
import tempfile
import time
from collections import deque
from dataclasses import dataclass
from threading import Event

from .workbench_config import WorkbenchConfig

MAX_POINTS = 20000
DETECTORS = {"PK": "POS", "AVG": "CAV", "QP": "QPE"}


class MeasurementStopped(Exception):
    pass


class ScpiResponseError(ValueError):
    pass


class ScpiSocket:
    def __init__(self, host: str, port: int):
        self.sock = socket.create_connection((host, port), timeout=3)
        self.sock.settimeout(3)
        self.buffer = self.sock.makefile("rb")
        self.trace_enabled = os.environ.get("AFROCE_SCPI_DIAGNOSTICS") == "1"
        self.trace_port = self.sock.getsockname()[1] if self.trace_enabled else None
        self.trace("connected")

    def trace(self, message):
        if not self.trace_enabled:
            return
        try:
            path = os.path.join(tempfile.gettempdir(), "afroce_scpi.log")
            with open(path, "a", encoding="utf-8") as fp:
                fp.write(f"unix={time.time():.6f} monotonic={time.monotonic():.6f} port={self.trace_port} {message}\n")
        except OSError:
            pass

    def close(self):
        try:
            self.buffer.close()
        finally:
            self.sock.close()

    def write(self, command: str):
        self.trace(f"send {command!r}")
        self.sock.sendall((command + "\n").encode("ascii"))
        self.trace(f"sent {command!r}")

    def query(self, command: str, timeout_ms: int | None = None) -> str:
        previous = self.sock.gettimeout()
        try:
            if timeout_ms is not None:
                self.sock.settimeout(timeout_ms / 1000)
            self.write(command)
            self.trace(f"wait {command!r} timeout={self.sock.gettimeout()}s")
            response = self.buffer.readline(16384)
        except OSError as exc:
            self.trace(f"error {command!r}: {exc!r}")
            raise
        finally:
            if timeout_ms is not None:
                self.sock.settimeout(previous)
        self.trace(f"receive {command!r}: {response[:256]!r}")
        if not response.endswith(b"\n") or not response.isascii():
            raise ScpiResponseError("接收机未返回完整的 SCPI ASCII 响应")
        return response.decode("ascii").strip()

    def block(self, command: str) -> bytes:
        self.write(command)
        header = self.buffer.read(2)
        if len(header) != 2 or header[0] != 35 or not 49 <= header[1] <= 57:
            raise ValueError("接收机未返回有效的 IEEE 488.2 二进制块")
        size_text = self.buffer.read(header[1] - 48)
        if not size_text.isdigit() or not (size := int(size_text)) <= 24 + MAX_POINTS * 25:
            raise ValueError("接收机返回的数据块长度无效")
        data = self.buffer.read(size)
        terminator = self.buffer.read(1)
        if terminator == b"\r":
            terminator = self.buffer.read(1)
        if len(data) != size or terminator != b"\n":
            raise ValueError("接收机返回的二进制数据块不完整")
        return data


@dataclass(frozen=True)
class ScanBand:
    start: float
    stop: float
    rbw: float
    step: float
    dwell: float
    attenuation: float | None
    preamp: bool

    @property
    def grid_count(self):
        return math.floor((self.stop - self.start) / self.step + 1e-8) + 1

    @property
    def max_count(self):
        return math.ceil((self.stop - self.start) / self.step - 1e-8) + 1


def attenuation(text: str):
    value = None if text.strip().lower() == "auto" else float(text)
    if value is not None and not 0 <= value <= 80:
        raise ValueError("请输入 Auto 或 0–80 dB 的输入衰减")
    return value


def make_scan_plan(config: WorkbenchConfig):
    scan = config.scan
    if scan.scanKind != "receiver":
        raise ValueError("实机预扫请在 Configure 选择「接收机扫描」")
    table = next((item for item in config.scanTables if item.id == scan.scanTableId), None)
    if scan.scanTableId and table is None:
        raise ValueError("所选扫描表不存在，请在 Configure 重新选择")
    if table:
        bands = [
            ScanBand(row.startMhz * 1e6, row.stopMhz * 1e6, row.rbwKhz * 1e3,
                     row.stepKhz * 1e3, row.dwellMs / 1e3, attenuation(row.att), row.preamp)
            for row in table.ranges
            if row.enabled and row.startMhz is not None and row.stopMhz is not None
        ]
    else:
        bands = [ScanBand(scan.start * 1e6, scan.stop * 1e6, scan.rbw * 1e3,
                          scan.step * 1e3, scan.dwell / 1e3, attenuation(scan.attenuation), False)]
    bands.sort(key=lambda band: band.start)
    if not bands or any(
        not (1 <= band.start < band.stop <= 44e9 and band.stop - band.start >= 10
             and 1 <= band.rbw <= 10e6 and 1 <= band.step <= band.stop - band.start
             and 0.000001 <= band.dwell <= 100)
        for band in bands
    ):
        raise ValueError("扫描段的频率、步进、带宽或驻留时间无效")
    if any(left.stop >= right.start for left, right in zip(bands, bands[1:])):
        raise ValueError("扫描段相互重叠或端点同频，请配置为不重叠的频段")
    if sum(band.max_count for band in bands) > MAX_POINTS:
        raise ValueError("扫描超过 20,000 点，请增大步进或缩小频段")
    coupling = table.coupling.upper() if table else None
    if coupling not in (None, "AC", "DC"):
        raise ValueError("扫描表的输入耦合必须为 AC 或 DC")
    if table and any(row.enabled and row.rfInput.strip().lower() not in ("", "input 1")
                     for row in table.ranges):
        raise ValueError("当前扫描仅支持 Input 1，请确认接线和扫描表")
    detectors = scan.detectors.split(" + ")
    if table:
        aliases = {"PEAK": "PK", "PK": "PK", "POS": "PK", "QP": "QP", "QPE": "QP",
                   "AVG": "AVG", "AVER": "AVG", "CAV": "AVG", "OFF": None, "NONE": None}
        labels = [table.traDet.strip().upper(), table.trbDet.strip().upper()]
        if any(label not in aliases for label in labels):
            raise ValueError("扫描表含有不支持的检波器：" + " / ".join(labels))
        detectors = list(dict.fromkeys(aliases[label] for label in labels if aliases[label]))
        if not detectors:
            raise ValueError("扫描表须启用至少一个预扫检波器")
    return bands, [(name, DETECTORS[name]) for name in detectors], table


def decode_scan_block(data: bytes, expected_slots: int, allow_empty: bool = False):
    if allow_empty and len(data) == 0:
        return 0, 0, []
    if len(data) < 24:
        raise ValueError("接收机返回的扫描块头不完整")
    expected_flags = [int(i < expected_slots) for i in range(4)]
    for format_code in ("<", ">"):
        status, count, *flags = struct.unpack_from(format_code + "6I", data)
        active_flags = [flag & 1 for flag in flags]
        if (allow_empty and count == 0 and status <= 0xFFFF
                and active_flags in (expected_flags, [0, 0, 0, 0])):
            return status, 0, []
        if status > 0x1FFF or not 0 < count <= MAX_POINTS or active_flags != expected_flags:
            continue
        payload_len = count * (4 * expected_slots + 1)
        if len(data) == 24 + payload_len:
            data_offset = 24
        elif allow_empty and len(data) == 32 + payload_len:
            if data[-8:] == bytes(8):
                data_offset = 24
            elif data[24:32] == bytes(8):
                data_offset = 32
            else:
                continue
        else:
            continue
        status_start = data_offset + count * 4 * expected_slots
        if any(value & 4 for value in data[status_start:status_start + count]):
            raise ValueError("接收机报告输入过载，请检查仪器保护、链路和衰减")
        rows = [struct.unpack_from(f"{format_code}{count}f", data, data_offset + i * count * 4)
                for i in range(expected_slots)]
        if any(not math.isfinite(value) or abs(value) > 1000 for row in rows for value in row):
            raise ValueError("接收机返回无效电平")
        return status, count, rows
    le_head = struct.unpack_from("<6I", data)
    raise ValueError(
        f"接收机扫描块的长度或迹线通道与配置不符（len={len(data)}, head={le_head}, slots={expected_slots}, hex={data[:48].hex()}）"
    )


class ReceiverScpi:
    def __init__(self, io: ScpiSocket):
        self.io = io

    def query(self, command: str, phase: str = "读取接收机", *, timeout_ms: int | None = None) -> str:
        try:
            if timeout_ms is not None:
                return self.io.query(command, timeout_ms=timeout_ms)
            return self.io.query(command)
        except TimeoutError as exc:
            raise TimeoutError(f"{phase}，指令 {command} 等待响应超时") from exc
        except (OSError, ValueError) as exc:
            raise ValueError(f"{phase}，指令 {command} 失败：{exc}") from exc

    def identify(self, expected_model):
        reply = self.query("*IDN?", "识别接收机")
        parts = [part.strip() for part in reply.split(",")]
        model = parts[1].upper() if len(parts) == 4 and parts[0] else ""
        if expected_model in ("ESW", "ESR", "ESU", "ESCI"):
            vendor = parts[0].lower()
            suffix = r"(?:8|26|44)?" if expected_model == "ESW" else r"[0-9]*"
            matches = bool(re.fullmatch(expected_model + r"[\s-]*" + suffix, model)
                           and "rohde" in vendor and "schwarz" in vendor)
        else:
            matches = False
        if not matches:
            raise ValueError(f"连接目标与选定型号 {expected_model} 不符：{reply or '空响应'}")
        return reply

    def check(self, phase: str):
        reply = self.query(":SYST:ERR?", f"{phase}后检查仪器错误")
        if not re.match(r"^\s*\+?0(?:\s*,|\s*$)", reply):
            raise ValueError(f"{phase}：{reply}")

    @staticmethod
    def checkpoint(stop: Event):
        if stop.is_set():
            raise MeasurementStopped()

    def set_checked(self, command: str, value):
        wire = value if isinstance(value, str) else format(value, ".12g")
        try:
            self.io.write(f"{command} {wire}")
        except (OSError, ValueError) as exc:
            raise ValueError(f"写入 {command} {wire} 失败：{exc}") from exc
        self.check(command)
        actual = self.query(command + "?", "参数回读").strip().strip('"').upper()
        if command in (":INPut:TYPE", ":INPut:COUPling"):
            matches = actual == wire
        elif isinstance(value, str):
            matches = actual.startswith(wire.upper()) or (wire == "FIX" and actual == "CW")
            matches = matches or (wire == "SCAN" and actual.startswith("SWE"))
        else:
            actual = {"ON": "1", "OFF": "0"}.get(actual, actual)
            matches = math.isclose(float(actual), value, rel_tol=1e-9, abs_tol=1e-6)
        if not matches:
            raise ValueError(f"{command} 回读不一致：设置 {wire}，收到 {actual}")

    def select_receiver(self):
        self.io.write("*CLS")
        self.io.write(":INST:SEL REC")
        if self.query("*OPC?", "切换接收机模式（:INST:SEL REC）") != "1":
            raise ValueError("接收机模式切换未得到确认")
        self.check("切换接收机模式")
        self.set_checked(":CALC:UNIT:POW", "DBUV")

    def check_transducer(self):
        # Software factor correction requires raw, uncorrected receiver readings.
        transducer = self.query(":CORR:TRAN:STAT?", "采集前核对仪器因子状态").upper()
        self.check("读取仪器因子状态")
        if transducer not in ("0", "OFF"):
            raise ValueError("请先在接收机关闭仪器端 Transducer 因子，避免重复补偿")

    def apply_scan_table(self, plan, stop: Event, ref_level: float | None = None, display_range: float | None = None):
        bands, detectors, table = plan
        self.checkpoint(stop)
        self.select_receiver()
        self.set_checked(":FREQ:MODE", "SCAN")
        self.set_checked(":SWE:SPAC", "LIN")
        self.set_checked(":SCAN:RANG:COUN", len(bands))
        bounds = [(":FREQ:STAR", bands[0].start), (":FREQ:STOP", bands[-1].stop)]
        if bands[0].start >= float(self.query(":FREQ:STOP?", "读取当前截止频率")):
            bounds.reverse()
        for command, value in bounds:
            self.set_checked(command, value)
        if table:
            self.set_checked(":INP:COUP", table.coupling.upper())
            self.set_checked(":INP:PRES", int(table.preselector))
        for i, band in enumerate(bands, 1):
            self.checkpoint(stop)
            prefix = f":SCAN{i}"
            start = (":STAR", band.start)
            end = (":STOP", band.stop)
            current_stop = float(self.query(prefix + ":STOP?", f"读取第 {i} 段截止频率"))
            bounds = [end, start] if band.start >= current_stop else [start, end]
            for key, value in bounds + [(":BAND:RES", band.rbw), (":STEP", band.step), (":TIME", band.dwell),
                                         (":INP:ATT:AUTO", int(band.attenuation is None)),
                                         (":INP:TYPE", "INPUT1"), (":INP:GAIN:AUTO", 0),
                                         (":INP:GAIN:STAT", int(band.preamp))]:
                self.set_checked(prefix + key, value)
            if band.attenuation is not None:
                self.set_checked(prefix + ":INP:ATT", band.attenuation)
        for slot in range(1, 7):
            self.checkpoint(stop)
            self.set_checked(f":DISP:TRAC{slot}:STAT", int(slot <= len(detectors)))
            if slot <= len(detectors):
                self.set_checked(f":DISP:TRAC{slot}:MODE", "WRIT")
                self.set_checked(f":DET{slot}", detectors[slot - 1][1])
        if ref_level is not None and display_range is not None:
            span = float(display_range)
            self.set_checked(":DISP:TRAC:Y:SCAL", span)
            self.set_checked(":DISP:TRAC:Y:BOTT", float(ref_level) - span)

    def scan(self, plan, stop: Event, publish, ref_level: float | None = None, display_range: float | None = None):
        bands, detectors, _ = plan
        self.apply_scan_table(plan, stop, ref_level=ref_level, display_range=display_range)
        self.checkpoint(stop)
        self.check_transducer()
        self.set_checked(":SWE:COUN", 1)
        self.set_checked(":INIT2:CONT", 0)
        self.io.write(f":TRAC:POIN LIM,{max(1, min(32, int(0.25 / max(b.dwell for b in bands))))}")
        self.check("设置扫描分块")
        index = consumed = 0
        range_origin = None
        started = completed = False
        try:
            self.io.write(":TRAC:FEED:CONT ALW")
            self.check("设置扫描数据流")
            self.checkpoint(stop)
            started = True
            self.io.write(":INIT2:IMM")
            self.check("启动扫描")
            deadline = time.monotonic() + max(30, 25 + 3 * sum(b.max_count * b.dwell for b in bands))
            while time.monotonic() < deadline:
                self.checkpoint(stop)
                if not int(self.io.query(":STAT:OPER:COND?")) & (1 << 9):
                    stop.wait(0.07)
                    continue
                status, count, rows = decode_scan_block(self.io.block(":TRAC? SCAN"), len(detectors))
                range_number = status & 1023
                if range_origin is None:
                    range_origin = range_number
                if range_origin not in (0, 1) or range_number - range_origin != index or index >= len(bands):
                    raise ValueError("接收机返回的扫描段顺序与下发扫描表不一致")
                band = bands[index]
                last_band_block = bool(status & (1 << 10))
                if consumed + count > band.max_count or (last_band_block and consumed + count < band.grid_count):
                    raise ValueError("接收机返回的频点数与下发扫描表不一致")
                points = []
                for offset in range(count):
                    frequency = band.start + (consumed + offset) * band.step
                    if frequency > band.stop + 1e-6 and (offset != count - 1 or not last_band_block):
                        raise ValueError("接收机返回的扫描块超出设定频段")
                    point = {"freqHz": min(frequency, band.stop), "pk": None, "avg": None, "qp": None}
                    for (channel, _), values in zip(detectors, rows):
                        point[channel.lower()] = values[offset]
                    points.append(point)
                publish(points)
                consumed += count
                if last_band_block:
                    index += 1
                    consumed = 0
                if status & ((1 << 11) | (1 << 12)):
                    if index != len(bands):
                        raise ValueError("接收机扫描提前结束")
                    self.check("扫描结束")
                    completed = True
                    return
            raise ValueError("等待 接收机扫描数据超时")
        finally:
            try:
                if started and not completed:
                    self.abort()
            finally:
                self.io.write(":TRAC:FEED:CONT NEV")

    def abort(self):
        self.io.write(":ABOR")
        if self.io.query("*OPC?") != "1":
            raise ValueError("接收机未确认停止，请在仪器面板核对")
        self.check("停止测量")

    def final(self, frequencies, mode, dwell, rbw, att, stop: Event, publish, *,
              point_orders=None, settle_mode="smart", on_progress=None):
        self.checkpoint(stop)
        self.select_receiver()
        self.check_transducer()
        code_map = {"qp": "QPE", "avg": "CAV", "qp_avg": "QPE,CAV"}
        name_map = {"qp": ("qp",), "avg": ("avg",), "qp_avg": ("qp", "avg")}
        label_map = {"qp": ["QP"], "avg": ["AVG"], "qp_avg": ["QP", "AVG"]}
        plan = (
            [(float(item["frequencyHz"]), item["detectors"]) for item in point_orders]
            if point_orders else [(float(hz), mode) for hz in frequencies]
        )
        self.set_checked(":FREQ:MODE", "FIX")
        self.set_checked(":FORM", "ASC")
        self.set_checked(":INIT1:CONT", 0)
        self.set_checked(":INP:TYPE", "INPUT1")
        self.set_checked(":SWE:TIME", dwell)
        self.set_checked(":INP:ATT:AUTO", int(att is None))
        if att is not None:
            self.set_checked(":INP:ATT", att)
        self.set_checked(":INP:GAIN:AUTO", 0)
        self.set_checked(":INP:GAIN:STAT", 0)
        current_mode = None
        total = len(plan)
        for idx, (frequency, det_mode) in enumerate(plan):
            self.checkpoint(stop)
            codes = code_map[det_mode]
            names = name_map[det_mode]
            labels = label_map[det_mode]
            if det_mode != current_mode:
                self.io.write(f":DET:REC {codes}")
                self.check("选择终测检波器")
                current_mode = det_mode
            self.set_checked(":FREQ:CENT", frequency)
            if not math.isclose(float(self.io.query(":BAND?")), rbw, abs_tol=1e-6):
                self.set_checked(":BAND:AUTO", 0)
                self.set_checked(":BAND", rbw)
            if on_progress:
                on_progress({
                    "index": idx, "total": total, "stage": "rec",
                    "targetFreqHz": frequency, "peakHz": frequency, "detectors": labels,
                    "elapsedS": 0.0, "maxWaitS": float(dwell), "settled": False,
                    "fluctuating": False, "overload": False, "peakMode": "off",
                    "live": {}, "maxHold": {},
                })
            self.io.write("*CLS")
            if int(self.io.query(":STAT:QUES:POW:COND?")) & 13:
                raise ValueError("接收机输入已处于过载状态")
            complete = False
            try:
                self.io.write(":INIT1:IMM;*OPC")
                deadline = time.monotonic() + dwell + 12
                while time.monotonic() < deadline:
                    self.checkpoint(stop)
                    status = int(self.io.query("*ESR?"))
                    if status & 60:
                        self.check("终测")
                        raise ValueError("接收机报告终测命令错误")
                    if status & 1:
                        complete = True
                        break
                    stop.wait(0.08)
                if not complete:
                    raise ValueError("等待接收机单点终测超时")
                row = [float(value) for value in self.io.query(":TRAC? SING").split(",")]
                power = int(self.io.query(":STAT:QUES:POW:EVEN?"))
                self.check("读取终测结果")
                if power & 13:
                    raise ValueError("接收机报告输入过载，终测结果已拒绝")
                if len(row) != len(names) or any(not math.isfinite(v) or abs(v) > 1000 for v in row):
                    raise ValueError("终测返回的检波器数量或电平不符")
                vals = dict(zip(names, row))
                if on_progress:
                    upper_vals = {k.upper(): v for k, v in vals.items()}
                    on_progress({
                        "index": idx, "total": total, "stage": "rec",
                        "targetFreqHz": frequency, "peakHz": frequency, "detectors": labels,
                        "elapsedS": round(float(dwell), 1), "maxWaitS": float(dwell), "settled": True,
                        "fluctuating": False, "overload": False, "peakMode": "off",
                        "live": upper_vals, "maxHold": upper_vals,
                    })
                if point_orders:
                    publish([{
                        "freqHz": frequency, "targetFreqHz": frequency,
                        "settled": True, "fluctuating": False, "overload": False,
                        "elapsedS": round(float(dwell), 1), "mtS": float(dwell),
                        "driftHz": 0.0, "settleMode": settle_mode, "peakMode": "off",
                        **vals,
                    }])
                else:
                    publish([{"freqHz": frequency, **vals}])
            finally:
                if not complete:
                    self.abort()
