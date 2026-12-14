# -*- coding: utf-8 -*-
"""R&S ESR / ESU receiver scan-table programming."""

import math
import re
import struct
import sys
import time


SCAN_RESULTS_READY = 1 << 9
SCAN_RUNNING = 1 << 4
LAST_SUBSCAN_BLOCK = 1 << 10
LAST_SCAN_BLOCK = (1 << 11) | (1 << 12)
DETECTORS = {
    "pk_only": [("pk", "POS")],
    "pk_avg": [("pk", "POS"), ("avg", "AVER")],
    "qp_only": [("qp", "QPE")],
    "pk_qp_avg": [("pk", "POS"), ("qp", "QPE"), ("avg", "AVER")],
}


def scan_table_ranges(table):
    ranges = table.get("ranges")
    if not isinstance(ranges, list) or len(ranges) > 10 or any(not isinstance(r, dict) for r in ranges):
        raise ValueError("扫描表最多包含 10 段")
    enabled = []
    for row in ranges:
        if not row.get("enabled"):
            continue
        try:
            values = [float(row.get(key)) for key in ("startMhz", "stopMhz", "rbwKhz", "stepKhz", "dwellMs")]
            start, stop, rbw, step, dwell = values
            att = str(row.get("att") or "auto").lower()
            att = None if att == "auto" else float(att)
            if (not all(math.isfinite(n) and n > 0 for n in values)
                    or stop <= start or (stop - start) * 1e6 < 9.999999
                    or stop > 100000 or step > 100000000 or not 0.01 <= rbw <= 10000
                    or not 0.01 <= dwell <= 100000
                    or (att is not None and (not math.isfinite(att) or att < 0))):
                raise ValueError
        except (ValueError, TypeError) as exc:
            raise ValueError("启用的扫描段频率、RBW、步进、驻留时间或衰减无效") from exc
        enabled.append((start * 1e6, stop * 1e6, rbw * 1e3, step * 1e3, dwell / 1e3, att,
                        bool(row.get("preamp"))))
    if not enabled:
        raise ValueError("扫描表至少需要一个已启用的扫描段")
    enabled.sort(key=lambda row: row[0])
    if any(left[1] > right[0] for left, right in zip(enabled, enabled[1:])):
        raise ValueError("仪器扫描段不能重叠，请检查各段起止频率")
    return enabled


def _check_instrument(rx, operation):
    reply = rx.ask(":SYST:ERR?")
    if not re.match(r"^\s*\+?0(?:\s*,|\s*$)", reply):
        raise ValueError(f"{operation}：{reply or '仪器没有返回错误状态'}")


def _matches(expected, actual):
    if isinstance(expected, str):
        return actual.strip().strip("\"'").upper() == expected.strip("'").upper()
    try:
        value = float(actual.strip().upper().replace("ON", "1").replace("OFF", "0"))
    except ValueError:
        return False
    return math.isclose(value, expected, rel_tol=1e-7, abs_tol=1e-9)


def _write_and_verify(rx, settings, label):
    for command, value in settings:
        rx.send(f"{command} {value}" if isinstance(value, str) else f"{command} {value:.12g}")
    _check_instrument(rx, label)
    for command, expected in settings:
        actual = rx.ask(command + "?")
        if not _matches(expected, actual):
            raise ValueError(f"{label}回读不一致（{command}，设定 {expected}，回读 {actual or '空'}）")


def _frequency_bounds(rx, prefix, start, stop):
    settings = [(prefix + ":STAR", start), (prefix + ":STOP", stop)]
    try:
        previous_stop = float(rx.ask(prefix + ":STOP?"))
    except ValueError as exc:
        raise ValueError(f"无法读取 {prefix} 的当前停止频率") from exc
    return settings[::-1] if start >= previous_stop else settings


def apply_scan_table(rx, ranges, model, curves="pk_avg", display=None):
    detectors = DETECTORS.get(curves)
    if detectors is None:
        raise ValueError("不支持当前接收机检波组合")
    # A previous run can leave an overflow error behind. Clear old status before checking new commands.
    previous_error = rx.ask(":SYST:ERR?")
    rx.send("*CLS")
    try:
        rx.send(rx.RS_CE_COMMANDS["rcv_mode"])
        if not _matches(1, rx.ask("*OPC?")):
            raise ValueError("仪器未确认已切换接收机模式")
        _check_instrument(rx, "切换接收机模式失败")
        if model == "ESR":
            for command in (":CALC3:FEED 'NONE'", ":CALC2:FEED 'NONE'", ":CALC1:FEED 'XFR:SPEC'"):
                rx.send(command)
            _check_instrument(rx, "切换 ESR 为仅显示扫描曲线")
        if model == "ESR" or "K53" in rx.ask("*OPT?").upper():
            _write_and_verify(rx, [(":FREQ:MODE", "SCAN")], "设置接收机步进扫描模式")
        _write_and_verify(rx, [(":CALC:UNIT:POW", "DBUV")], "接收机电平单位")
        _write_and_verify(rx, [(":SWE:SPAC", "LIN"), (":SCAN:RANG:COUN", len(ranges))], "设置扫描方式和段数")
        for i, (start, stop, rbw, step, dwell, att, preamp) in enumerate(ranges, 1):
            prefix = f":SCAN{i}"
            settings = _frequency_bounds(rx, prefix, start, stop)
            settings += [(prefix + ":BAND:RES", rbw), (prefix + ":STEP", step), (prefix + ":TIME", dwell)]
            settings.append((prefix + ":INP:ATT:AUTO", int(att is None)))
            if att is not None:
                settings.append((prefix + ":INP:ATT", att))
            # The scan table exposes manual preamp control. Some ESR firmware rejects GAIN:AUTO.
            settings.append((prefix + ":INP:GAIN:STAT", int(preamp)))
            _write_and_verify(rx, settings, f"扫描段 {i}")
        _write_and_verify(rx, _frequency_bounds(rx, ":FREQ", ranges[0][0], ranges[-1][1]), "总扫描频段")
        for i, (start, stop, *_) in enumerate(ranges, 1):
            if not (_matches(start, rx.ask(f":SCAN{i}:STAR?")) and _matches(stop, rx.ask(f":SCAN{i}:STOP?"))):
                raise ValueError(f"扫描段 {i} 的频段被仪器调整")
        trace_settings = [
            (f":DISP:TRAC{i}:STAT", int(i <= len(detectors)))
            for i in range(1, 7 if model == "ESR" else 4)
        ]
        for i, (_, detector) in enumerate(detectors, 1):
            trace_settings.extend([(f":DISP:TRAC{i}:MODE", "WRIT"), (f":DET{i}", detector)])
        _write_and_verify(rx, trace_settings, "接收机扫描迹线与检波器")
        if display is not None:
            ref_level, span = display
            _write_and_verify(rx, [
                (":DISP:TRAC:Y:BOTT", ref_level - span),
                (":DISP:TRAC:Y:SCAL", span),
            ], "接收机参考电平与显示跨度")
        _check_instrument(rx, "扫描表回读")
    except Exception as exc:
        raise ValueError(f"{exc}。仪器可能已接收部分设置，请核对后重新下发") from exc
    return previous_error if not re.match(r"^\s*\+?0(?:\s*,|\s*$)", previous_error) else ""


def apply_spectrum_settings(rx, setup, display):
    start, stop, rbw, vbw, dwell = (float(setup[key]) for key in ("startMhz", "stopMhz", "rbwHz", "vbwHz", "dwellMs"))
    att = None if setup.get("att") in (None, "auto") else float(setup["att"])
    if (not all(math.isfinite(n) and n > 0 for n in (start, stop, rbw, vbw, dwell))
            or not start < stop <= 1000 or (att is not None and not 0 <= att <= 40)):
        raise ValueError("频谱频段、带宽、驻留或衰减无效")
    detectors = DETECTORS.get(setup.get("scanCurves"))
    if not detectors:
        raise ValueError("不支持当前频谱仪检波组合")
    rx.send("*CLS")
    rx.send(rx.RS_CE_COMMANDS["spa_mode"])
    wait_measurement(rx, "切换频谱仪模式")
    _write_and_verify(rx, _frequency_bounds(rx, ":FREQ", start * 1e6, stop * 1e6), "频谱仪频段")
    filter_type = "PULS" if rbw in (200, 9000, 120000) or any(det == "QPE" for _, det in detectors) else "NORM"
    settings = [(":UNIT:POW", "DBUV"), (":BAND:VID:AUTO", 0), (":BAND:VID", vbw),
                (":BAND:TYPE", filter_type), (":BAND:AUTO", 0), (":BAND", rbw),
                (":SWE:TIME:AUTO", 0), (":SWE:TIME", dwell / 1000),
                (":INP:ATT:AUTO", int(att is None))]
    if att is not None:
        settings.append((":INP:ATT", att))
    _write_and_verify(rx, settings, "频谱仪带宽、扫描时间与衰减")
    for i in range(1, 4):
        mode = "WRIT" if i <= len(detectors) else "BLAN"
        trace_settings = [(f":DISP:TRAC{i}:MODE", mode)]
        if i <= len(detectors):
            trace_settings.append((f":DET{i}", detectors[i - 1][1]))
        _write_and_verify(rx, trace_settings, f"频谱仪迹线 {i}")
    ref_level, span = display
    _write_and_verify(rx, [(":DISP:TRAC:Y:RLEV", ref_level), (":DISP:TRAC:Y:SCAL", span)], "频谱仪参考电平与显示跨度")


def apply_rf_input_settings(rx, coupling, presel, spectrum):
    if coupling not in ("AC", "DC"):
        raise ValueError("输入耦合只能选择 AC 或 DC")
    settings = [(":INP:COUP", coupling)]
    if spectrum or presel:
        settings.append((":INP:PRES", int(presel)))
    _write_and_verify(rx, settings, "输入耦合与预选器")


def _write_numeric_data(rx, command, values, label):
    rx.send(command + " " + ",".join(f"{val:.12g}" for val in values))
    _check_instrument(rx, label)
    readback = rx.ask(command + "?").split(",")
    if len(readback) != len(values) or not all(_matches(v, r) for v, r in zip(values, readback)):
        raise ValueError(f"{label}数据回读不一致")


CE_LIMIT_NAMES = ("AFCEA", "AFCEB")
CE_FACTOR_NAME = "AFCEFAC"


def apply_ce_limits(rx, curves, *, display_only=False):
    for i, (visible, interp, points) in enumerate(curves, 1):
        prefix = f":CALC:LIM{i}"
        label = f"Limit {'AB'[i-1]}"
        rx.send(f"{prefix}:NAME '{CE_LIMIT_NAMES[i-1]}'")
        _check_instrument(rx, label)
        if not visible:
            settings = [(prefix + ":UPP:STAT", 0)]
            if not display_only:
                settings.append((prefix + ":STAT", 0))
            _write_and_verify(rx, settings, label)
            continue
        _write_and_verify(rx, [(prefix + ":CONT:DOM", "FREQ"), (prefix + ":CONT:MODE", "ABS"),
                               (prefix + ":UPP:MODE", "ABS"), (prefix + ":UNIT", "DBUV"),
                               (prefix + ":CONT:SPAC", interp)], label)
        _write_numeric_data(rx, prefix + ":CONT", [hz for hz, _ in points], label)
        _write_numeric_data(rx, prefix + ":UPP", [db for _, db in points], label)
        settings = [(prefix + ":UPP:STAT", 1)]
        if not display_only:
            settings.append((prefix + ":STAT", 1))
        _write_and_verify(rx, settings, label)


def store_ce_factors(rx, points):
    prefix = ":CORR:TRAN"
    rx.send(f"{prefix}:SEL '{CE_FACTOR_NAME}'")
    _check_instrument(rx, "选择五通道合成因子")
    _write_and_verify(rx, [(prefix + ":STAT", 0), (prefix + ":UNIT", "'DB'"),
                           (prefix + ":SCAL", "LOG")], "五通道合成因子")
    _write_numeric_data(rx, prefix + ":DATA", [v for point in points for v in point], "五通道合成因子")


def receiver_self_align(rx):
    rx.send("*CLS")
    result = str(rx.tr.query(rx.addr, ":CAL:ALL?", timeout_ms=300000)).strip()
    _check_instrument(rx, "自校")
    if not re.fullmatch(r"[+-]?\d+", result):
        raise ValueError(f"自校响应无效：{result or '仪器未返回结果'}")
    return int(result)


def receiver_alignment_results(rx):
    result = rx.ask(":CAL:RES?").strip()
    _check_instrument(rx, "读取自校结果")
    if not result or result in ('""', "''"):
        raise ValueError("仪器没有返回自校结果，请先运行接收机自校")
    return result


def _stored_names(rx, command):
    names = rx.ask(command)
    _check_instrument(rx, "查询接收机表目录")
    return {item.strip().strip("\"'").upper() for item in names.split(",")}


def receiver_preset(rx, remove_tables):
    rx.send("*CLS")
    rx.send("*RST")
    if not _matches(1, rx.tr.query(rx.addr, "*OPC?", timeout_ms=5000)):
        raise ValueError("接收机未确认 Preset 完成")
    _check_instrument(rx, "Preset")
    removed = []
    if remove_tables:
        limit_catalog = ":CALC:LIM1:CAT?"
        names = _stored_names(rx, limit_catalog)
        for i, name in enumerate(CE_LIMIT_NAMES, 1):
            if name not in names:
                continue
            prefix = f":CALC:LIM{i}"
            rx.send(f"{prefix}:NAME '{name}'")
            _check_instrument(rx, f"选择限值表 {name}")
            if not _matches(name, rx.ask(prefix + ":NAME?")):
                raise ValueError(f"限值表 {name} 回读不一致")
            rx.send(prefix + ":DEL")
            _check_instrument(rx, f"删除限值表 {name}")
            removed.append(name)
        if set(removed) & _stored_names(rx, limit_catalog):
            raise ValueError("CE 限值表删除后仍出现在仪器目录")

        factor = ":CORR:TRAN"
        if CE_FACTOR_NAME in _stored_names(rx, factor + ":CAT?"):
            mode = rx.ask(":INST:SEL?").strip().strip("\"'").upper()
            if mode not in ("SAN", "REC"):
                raise ValueError(f"无法确认当前仪器模式：{mode}")
            try:
                if mode == "REC":
                    _write_and_verify(rx, [(":INST:SEL", "SAN")], "切换至频谱仪模式")
                rx.send(f"{factor}:SEL '{CE_FACTOR_NAME}'")
                _check_instrument(rx, "选择 CE 合成因子表")
                if not _matches(CE_FACTOR_NAME, rx.ask(factor + ":SEL?")):
                    raise ValueError("CE 合成因子表回读不一致")
                rx.send(factor + ":DEL")
                _check_instrument(rx, "删除 CE 合成因子表")
                if CE_FACTOR_NAME in _stored_names(rx, factor + ":CAT?"):
                    raise ValueError("CE 合成因子表删除后仍出现在仪器目录")
                removed.append(CE_FACTOR_NAME)
            finally:
                if mode == "REC":
                    _write_and_verify(rx, [(":INST:SEL", mode)], "恢复 Preset 后的模式")

    _write_and_verify(rx, [(":CORR:TRAN:STAT", 0)], "关闭接收机修正")
    return removed


def decode_scan_block(response, model):
    """Decode a definite-length IEEE 488.2 block with trace-major samples."""
    if len(response) < 3 or response[:1] != b"#" or not b"1" <= response[1:2] <= b"9":
        raise ValueError("接收机返回了无效的二进制扫描块")
    head = 2 + int(response[1:2])
    size = response[2:head]
    if not size.isdigit():
        raise ValueError("接收机扫描块长度无效")
    end = head + int(size)
    if end > len(response) or response[end:] not in (b"", b"\n", b"\r\n"):
        raise ValueError("接收机扫描块不完整")
    data = memoryview(response)[head:end]
    # ESU revisions document either three trace flags or a four-slot legacy header.
    headers = (6,) if model == "ESR" else (5, 6)
    for order in ("<", ">"):
        for words in headers:
            if len(data) < words * 4:
                continue
            status, count, *flags = struct.unpack_from(f"{order}{words}I", data)
            active = [i for i, flag in enumerate(flags, 1) if flag & 1]
            if len(flags) == 4 and model == "ESR":
                active.extend(i + 5 for i, flag in enumerate(flags[:2]) if flag & 0x100)
            if (status > 0x1FFF or not 0 < count <= 20000 or not active
                    or any(flag & ~0x101 for flag in flags)
                    or len(data) != words * 4 + count * (4 * len(active) + 1)):
                continue
            traces = {
                slot: struct.unpack_from(f"{order}{count}f", data, words * 4 + i * count * 4)
                for i, slot in enumerate(active)
            }
            if any(value & 4 for value in data[-count:]):
                raise ValueError("接收机扫描出现过载，请提高衰减后重试")
            return status, count, traces
    raise ValueError("无法识别接收机扫描数据头或迹线长度")


def _capture_frequencies(rx, model, receiver, slot, count, max_points):
    if not receiver and model == "ESR":
        return [float(v) for v in rx.ask(f":TRAC:DATA:X? TRACE{slot}").split(",")]

    start = float(rx.ask(":FREQ:STAR?"))
    stop = float(rx.ask(":FREQ:STOP?"))
    if not (math.isfinite(start) and math.isfinite(stop) and 0 < start < stop):
        raise ValueError("仪器当前没有有效的频率扫描范围")
    spacing = rx.ask(":SWE:SPAC?").strip().upper()
    if not receiver:
        if spacing.startswith("LOG"):
            return [start * (stop / start) ** (i / (count - 1)) for i in range(count)]
        if not spacing.startswith("LIN"):
            raise ValueError(f"无法识别仪器当前频率步进方式：{spacing}")
        return [start + (stop - start) * i / (count - 1) for i in range(count)]

    if not spacing.startswith("LIN"):
        raise ValueError("当前接收机迹线没有可核对的线性扫描频点")
    ranges = int(rx.ask(":SCAN:RANG:COUN?"))
    if not 0 <= ranges <= 10:
        raise ValueError("仪器扫描段数无效")
    grid = []
    last_stop = None
    for slot in range(1, ranges + 1) if ranges else (0,):
        if slot:
            left = max(start, float(rx.ask(f":SCAN{slot}:STAR?")))
            right = min(stop, float(rx.ask(f":SCAN{slot}:STOP?")))
            step = float(rx.ask(f":SCAN{slot}:STEP?"))
        else:
            left, right, step = start, stop, float(rx.ask(":FREQ:CENT:STEP?"))
        if not all(math.isfinite(v) for v in (left, right, step)) or step <= 0:
            raise ValueError("仪器扫描段的起止频率或步进无效")
        if left > right:
            continue
        steps = math.floor((right - left) / step + 1e-8)
        if len(grid) + steps + 1 > max_points:
            raise ValueError(f"仪器的当前扫描表超过 {max_points} 点")
        grid.extend(left + i * step for i in range(steps + 1))
        last_stop = right
    # A stepped scan on these receivers may include one final clipped endpoint.
    if len(grid) + 1 == count and grid and grid[-1] + 1e-6 < last_stop:
        grid.append(last_stop)
    if len(grid) != count:
        raise ValueError(f"接收机返回 {count} 个幅值，扫描设置对应 {len(grid)} 个频点")
    return grid


def capture_current_trace(rx, model, max_points):
    """Read existing instrument data without initiating a sweep or selecting a mode."""
    mode = rx.ask(":INST:SEL?").strip().strip("'\"").upper()
    receiver = mode.startswith("REC")
    if not receiver and not mode.startswith(("SAN", "SPECTRUM")):
        raise ValueError(f"当前仪器模式没有可抓取的频域迹线：{mode}")
    unit = rx.ask(":CALC:UNIT:POW?" if receiver or model == "ESU" else ":UNIT:POW?").strip().upper()
    offsets = {"DBUV": 0.0, "DBMV": 60.0}
    if unit == "DBM":
        impedance = float(rx.ask(":INP:IMP?"))
        if impedance not in (50, 75):
            raise ValueError("无法确认仪器输入阻抗，不能将 dBm 换算为 dBµV")
        offsets["DBM"] = 90 + 10 * math.log10(impedance)
    if unit not in offsets:
        raise ValueError(f"当前迹线单位为 {unit}，请在仪器上改为 dBµV 或 dBm 后抓取")
    current_format = rx.ask(":FORM?").strip().upper()
    was_binary = bool(re.fullmatch(r"REAL(?:\s*,\s*(?:32|64))?", current_format))
    if not was_binary and current_format not in ("ASC", "ASCII"):
        raise ValueError(f"无法识别仪器当前的迹线传输格式：{current_format}")
    trace_by_hz = {}
    observed = set()
    if was_binary:
        rx.send(":FORM ASC")
    try:
        for slot in range(1, 7 if model == "ESR" else 4):
            if model == "ESU":
                mode_reply = rx.ask(f":DISP:TRAC{slot}:MODE?").strip().upper()
                if mode_reply.startswith("BLAN"):
                    continue
            elif not _matches(1, rx.ask(f":DISP:TRAC{slot}:STAT?")):
                continue
            detector = rx.ask(f":DET{slot}?").strip().upper()
            if detector.startswith(("POS", "APE", "MAXP")):
                det = "pk"
            elif detector.startswith(("AVER", "CAV")):
                det = "avg"
            elif detector.startswith(("QPE", "QUAS")):
                det = "qp"
            else:
                continue
            if det in observed:
                continue
            levels = [float(v) for v in rx.ask(f":TRAC? TRACE{slot}").split(",")]
            if not 2 <= len(levels) <= max_points:
                raise ValueError(f"仪器迹线 {slot} 的数据点数超出支持范围")
            freqs = _capture_frequencies(rx, model, receiver, slot, len(levels), max_points)
            if (len(freqs) != len(levels) or any(not math.isfinite(f) or f <= 0 for f in freqs)
                    or any(a > b for a, b in zip(freqs, freqs[1:]))):
                raise ValueError(f"仪器迹线 {slot} 的频率轴无效")
            valid = False
            for hz, level in zip(freqs, levels):
                if math.isfinite(level) and abs(level) <= 1000:
                    trace_by_hz.setdefault(round(hz, 3), {})[det] = level + offsets[unit]
                    valid = True
            if valid:
                observed.add(det)
        _check_instrument(rx, "读取仪器当前迹线")
    finally:
        if was_binary:
            capture_failed = sys.exc_info()[0] is not None
            try:
                rx.send(f":FORM {current_format}")
            except Exception:
                if not capture_failed:
                    raise
    if not 2 <= len(trace_by_hz) <= max_points:
        raise ValueError("仪器没有可抓取的 PK、AVG 或 QP 频域数据")
    return sorted(trace_by_hz.items()), receiver


def wait_measurement(rx, operation, timeout_ms=15000):
    try:
        reply = rx.tr.query(rx.addr, "*OPC?", timeout_ms=timeout_ms)
    except Exception as exc:
        raise ValueError(f"{operation}未完成（*OPC?）：{exc}") from exc
    if not _matches(1, reply):
        raise ValueError(f"{operation}未确认完成：{reply}")
    _check_instrument(rx, operation)


def setup_peak_spectrum(rx, center_hz, span_khz, rbw_hz, attenuation, preamp):
    rx.send("*CLS")
    rx.send(":INST:SEL SAN")
    wait_measurement(rx, "切换终测窄带频谱仪模式")
    rx.send(":UNIT:POW DBUV")
    rx.send(":FORM ASC")
    rx.send(":INIT:CONT OFF")
    rx.send(":SWE:COUN 1")
    rx.send(":SWE:TIME:AUTO ON")
    rx.set_atten(attenuation, force=True)
    rx.send(f":INP:GAIN:STAT {'ON' if preamp else 'OFF'}")
    span_hz = span_khz * 1000
    rx.send(f":FREQ:CENT {max(center_hz, 9000 + span_hz / 2):.12g}")
    rx.send(f":FREQ:SPAN {span_hz:.12g}")
    rx.send(f":BAND:RES {rbw_hz:.12g}")
    rx.send(":DISP:TRAC1:MODE WRIT")
    rx.send(":DET1 POS")
    rx.send(":DISP:TRAC1:MODE MAXH")
    start, stop = float(rx.ask(":FREQ:STAR?")), float(rx.ask(":FREQ:STOP?"))
    _check_instrument(rx, "配置窄带寻峰")
    if not 0 < start < stop < math.inf:
        raise ValueError("接收机返回的窄带寻峰频率范围无效")
    return start, stop


def read_peak_spectrum(rx):
    rx.send(":INIT:IMM")
    wait_measurement(rx, "终测窄带扫频")
    try:
        levels = [float(v) for v in rx.ask(":TRAC:DATA? TRACE1").split(",")]
    except (TypeError, ValueError) as exc:
        raise ValueError("读取终测窄带迹线失败") from exc
    _check_instrument(rx, "读取终测窄带迹线")
    if len(levels) < 2 or any(not math.isfinite(v) or abs(v) > 1000 for v in levels):
        raise ValueError("终测窄带迹线没有有效的电平数据")
    return levels


def find_final_peak(rx, center_hz, span_khz, rbw_hz, attenuation, preamp, hold_s, stop_event):
    start, stop = setup_peak_spectrum(rx, center_hz, span_khz, rbw_hz, attenuation, preamp)
    deadline = time.monotonic() + hold_s
    best_level = -math.inf
    best_hz = center_hz
    while not stop_event.is_set():
        levels = read_peak_spectrum(rx)
        index, level = max(enumerate(levels), key=lambda point: point[1])
        if level > best_level:
            best_level = level
            best_hz = start + (stop - start) * index / (len(levels) - 1)
        remaining = deadline - time.monotonic()
        if remaining <= 0 or stop_event.wait(min(0.02, remaining)):
            break
        if time.monotonic() >= deadline:
            break
    return None if stop_event.is_set() else best_hz


def setup_final_receiver(rx, model, detectors, dwell_s, attenuation, preamp, *, max_hold=False):
    rx.send("*CLS")
    rx.send(rx.RS_CE_COMMANDS["rcv_mode"])
    wait_measurement(rx, "切换接收机终测模式")
    if model == "ESR":
        rx.send(":CALC1:FEED 'XTIM:BARG'")
        rx.send(":DISP:BARG:TCO OFF")
    else:
        rx.send(":DISP:FORM SPL")
        rx.send(":DISP:WIND1:SEL")
    rx.send(":CALC:UNIT:POW DBUV")
    rx.send(":FORM ASC")
    rx.send(":INIT1:CONT OFF")
    rx.set_atten(attenuation, force=True)
    rx.send(f":INP:GAIN:STAT {'ON' if preamp else 'OFF'}")
    rx.send(f":SWE:TIME {dwell_s:.12g}")
    if max_hold:
        rx.send(":DISP:BARG:PHOL ON")
    # Both SINGLE and PHOLD use active detector order POS, QPE, AVER.
    ordered = [(label, code) for label, code in (("PK", "POS"), ("QP", "QPE"), ("AVG", "AVER"))
               if label in detectors]
    rx.send(":DET:REC " + ",".join(code for _, code in ordered))
    _check_instrument(rx, "配置接收机单点终测")
    return [label for label, _ in ordered]


def measure_final_point(rx, hz, detectors, dwell_s, rbw_hz, *, max_hold=False):
    rx.send(f":FREQ:CENT {hz:.12g}")
    _check_instrument(rx, "设置单点终测频率")
    # QP can couple the RBW to the tuned frequency, rejecting a redundant SET.
    actual_rbw = rx.ask(":BAND?")
    _check_instrument(rx, "读取单点终测带宽")
    if not _matches(rbw_hz, actual_rbw):
        rx.send(":BAND:AUTO OFF")
        _check_instrument(rx, "解除单点终测 CISPR 带宽联动")
        _write_and_verify(rx, [(":BAND", rbw_hz)], "设置单点终测带宽")
    if max_hold:
        rx.send(":DISP:BARG:PHOL:RES")
    rx.send(":INIT1")
    wait_measurement(rx, "接收机单点终测", max(8000, int(dwell_s * 1000) + 5000))
    query = ":TRAC? PHOLD" if max_hold else ":TRAC? SING"
    try:
        data = [float(v) for v in rx.ask(query).split(",")]
    except Exception as exc:
        raise ValueError(f"读取单点终测数据（{query}）：{exc}") from exc
    _check_instrument(rx, "读取接收机单点终测数据")
    if max_hold and (len(data) != 2 * len(detectors)
                     or any(not math.isclose(hz, f, rel_tol=1e-7, abs_tol=1) for f in data[1::2])):
        raise ValueError("接收机 Max Hold 返回的频率与终测频点不一致")
    levels = data[::2] if max_hold else data
    if len(levels) != len(detectors) or any(not math.isfinite(v) or abs(v) > 1000 for v in levels):
        raise ValueError("接收机返回的单点终测数据与所选检波器不一致")
    return dict(zip(detectors, levels))


def native_scan(rx, ranges, model, curves, stop_event, resume_event, progress, max_points, log):
    if rx.tr.kind not in ("visa", "visa32", "ni48832"):
        raise ValueError("原生接收机扫描请选择 VISA 或 NI-488.2 接口")
    counts = [math.ceil((stop - start) / step) + 1 for start, stop, _, step, *_ in ranges]
    total = sum(counts)
    if total > max_points:
        raise ValueError(f"扫描计划超过 {max_points} 点，请增大步进或缩小频段")
    previous_error = apply_scan_table(rx, ranges, model, curves)
    if stop_event.is_set():
        return [], previous_error
    detectors = DETECTORS[curves]
    results = []
    range_index = 0
    origin = None
    samples = 0
    timeout = max(30, 25 + 3 * sum(n * row[4] for n, row in zip(counts, ranges)))
    deadline = time.monotonic() + timeout
    feed_enabled = False
    scan_started = False
    complete = False
    idle_since = None
    read_before_pause = False
    try:
        # An idle ESR can reject ABOR. Only use it to cancel a scan we started.
        rx.send(":SWE:COUN 1")
        if model == "ESU":
            rx.send(":FORM REAL,32")
        # ESR's TRAC? SCAN always returns binary regardless of FORMat.
        rx.send(":TRAC:FEED:CONT ALW")
        feed_enabled = True
        _check_instrument(rx, "准备接收机原生扫描")
        # Keep the expected acquisition time per block near a quarter of a second.
        block_points = max(1, min(32, int(0.25 / max(row[4] for row in ranges))))
        rx.send(f":TRAC:POIN LIM, {block_points}")
        reply = rx.ask(":SYST:ERR?")
        if not _matches(0, reply.partition(",")[0]):
            # Some ESR firmware omits the optional block-size command.
            if not re.match(r"^\s*(?:-113\s*,|-200\s*,.*Function not available.*TRAC.*POIN)", reply, re.I):
                raise ValueError(f"设置扫描数据块长度：{reply}")
            log(f"接收机使用默认分块长度，首次波形可能延迟：{reply}")
        if stop_event.is_set():
            return [], previous_error
        rx.send(":INIT2:CONT OFF")
        rx.send(":INIT2")
        scan_started = True
        _check_instrument(rx, "启动接收机原生扫描")
        started_at = time.monotonic()
        progress([], total)
        while not stop_event.is_set():
            current_status = int(rx.ask(":STAT:OPER:COND?"))
            if not resume_event.is_set() and (read_before_pause or not current_status & SCAN_RESULTS_READY):
                rx.send("HOLD")
                _check_instrument(rx, "暂停接收机扫描")
                paused = time.monotonic()
                while not stop_event.is_set() and not resume_event.wait(0.1):
                    pass
                if stop_event.is_set():
                    break
                rx.send(":TRAC:FEED:CONT ALW")
                _check_instrument(rx, "恢复接收机扫描数据回传")
                rx.send(":INIT2")
                _check_instrument(rx, "继续接收机扫描")
                log(f"接收机继续扫描，已接收 {len(results)} / {total} 点")
                deadline += time.monotonic() - paused
                idle_since = None
                read_before_pause = False
                continue
            if time.monotonic() >= deadline:
                _check_instrument(rx, "接收机扫描等待超时")
                raise ValueError("接收机扫描等待超时，未收到完整扫描结果")
            if not current_status & SCAN_RESULTS_READY:
                now = time.monotonic()
                # ESR firmware need not expose the ESU's running bit.
                idle_since = None if model == "ESR" or current_status & SCAN_RUNNING else (idle_since or now)
                if idle_since is not None and now - idle_since > 5:
                    _check_instrument(rx, "接收机扫描中断")
                    raise ValueError("接收机已停止扫描，未返回完整数据")
                stop_event.wait(0.1)
                continue
            idle_since = None
            read_before_pause = not resume_event.is_set()
            status, count, traces = decode_scan_block(rx.tr.query_bytes(rx.addr, ":TRAC? SCAN"), model)
            subscan = status & 0x3FF
            if origin is None:
                origin = subscan
            if origin not in (0, 1) or subscan - origin != range_index or range_index >= len(ranges):
                raise ValueError("接收机返回的扫描段顺序与设定不符")
            if samples + count > counts[range_index] or len(results) + count > max_points:
                raise ValueError("接收机返回的扫描点数超过设定")
            first_block = not results
            start, stop, _, step, *_ = ranges[range_index]
            for i in range(count):
                hz = start + (samples + i) * step
                if hz > stop and not (i == count - 1 and status & LAST_SUBSCAN_BLOCK):
                    raise ValueError("接收机返回的频点超出扫描段")
                levels = {name: traces[slot][i] for slot, (name, _) in enumerate(detectors, 1) if slot in traces}
                if len(levels) != len(detectors) or any(not math.isfinite(v) or abs(v) > 1000 for v in levels.values()):
                    raise ValueError("接收机返回的检波迹线缺失或电平无效")
                results.append((min(hz, stop), levels))
            samples += count
            if status & LAST_SUBSCAN_BLOCK:
                if samples < math.floor((stop - start) / step + 1e-8) + 1:
                    raise ValueError("接收机返回的扫描点数不足")
                range_index += 1
                samples = 0
            progress(results[-count:], total)
            if first_block:
                log(f"收到首批接收机扫描数据：{count} 点，启动后 {time.monotonic() - started_at:.2f} 秒")
            if status & LAST_SCAN_BLOCK:
                if range_index != len(ranges):
                    raise ValueError("接收机未返回全部扫描段")
                _check_instrument(rx, "接收机扫描结束")
                if model == "ESU":
                    # The last data block can precede the ESU leaving its running state.
                    idle_deadline = time.monotonic() + 3
                    while int(rx.ask(":STAT:OPER:COND?")) & SCAN_RUNNING:
                        if stop_event.wait(0.05):
                            return [], previous_error
                        if time.monotonic() >= idle_deadline:
                            raise ValueError("ESU 已返回最后一块数据，但未退出扫描状态")
                complete = True
                return results, previous_error
        return [], previous_error
    finally:
        if feed_enabled:
            cleanup = [":TRAC:FEED:CONT NEV"]
            if scan_started and not complete:
                cleanup.insert(0, ":ABOR")
            if model == "ESU":
                cleanup.append(":FORM ASC")
            for command in cleanup:
                try:
                    rx.send(command)
                except Exception:
                    if complete:
                        raise
            if model == "ESU" and complete:
                _check_instrument(rx, "ESU 扫描收尾")


LISN_VALID_PHASES = ("L1", "L2", "L3", "N")
LISN_MODELS = {
    "8129RC": ("ESH2Z5", "FOUR"),
    "ENV216": ("ENV216",),
    "ENV4200": ("ENV4200",),
    "ENV432": ("ENV432",),
    "ESH2Z5": ("ESH2Z5", "FOUR"),
    "ESH3Z5": ("ESH3Z5", "TWO"),
}


def normalize_lisn_phase(line: str) -> str | None:
    """将相线文本规范化为 4 线 LISN (8129RC) 支持的 L1/L2/L3/N，其余返回 None。"""
    u = str(line or "").strip().upper()
    if u in ("L 相", "L1", "L", "L相"):
        return "L1"
    if u in ("L2", "L2相", "L2 相"):
        return "L2"
    if u in ("L3", "L3相", "L3 相"):
        return "L3"
    if u in ("N 相", "N", "N相"):
        return "N"
    return None


def switch_lisn_phase(rx, phase: str, lisn_model: str = "8129RC", settle_ms: int = 300) -> dict:
    """通过 R&S 接收机 USER PORT 切换 LISN，并核对仪器选中的相线。"""
    norm_phase = normalize_lisn_phase(phase)
    candidates = LISN_MODELS.get(lisn_model)
    phases = ("L1", "N") if lisn_model in ("ENV216", "ESH3Z5") else LISN_VALID_PHASES
    if not candidates or norm_phase not in phases:
        raise ValueError(f"LISN {lisn_model} 不支持远控相线 {phase}")

    enter = ":INST:SEL REC"
    rx.send("*CLS")
    rx.send(enter)
    sent_cmds = [enter]
    _check_instrument(rx, "进入接收机模式")
    active_type = str(rx.ask(":INP:LISN:TYPE?")).strip().strip('"').upper().replace("-", "")
    active_type = {"FOURPHASE": "FOUR", "TWOPHASE": "TWO"}.get(active_type, active_type)
    if active_type not in candidates:
        for candidate in candidates:
            cmd_type = ":INP:LISN:TYPE " + candidate
            rx.send(cmd_type)
            sent_cmds.append(cmd_type)
            reply = str(rx.ask(":SYST:ERR?"))
            if re.match(r"^\s*\+?0(?:\s*,|\s*$)", reply):
                active_type = candidate
                break
        else:
            raise RuntimeError(f"LISN {lisn_model} 类型下发失败：{reply}")
    cmd_phase = ":INP:LISN:PHAS " + norm_phase
    rx.send(cmd_phase)
    sent_cmds.append(cmd_phase)
    wait_measurement(rx, f"切换 LISN ({lisn_model}) 至 {norm_phase}", timeout_ms=5000)
    if settle_ms and settle_ms > 0:
        time.sleep(settle_ms / 1000.0)

    queried = str(rx.ask(":INP:LISN:PHAS?")).strip().strip('"')
    if normalize_lisn_phase(queried) != norm_phase:
        raise RuntimeError(f"LISN {lisn_model} 相线回读不一致：设定 {norm_phase}，回读 {queried}")

    return {
        "ok": True,
        "phase": norm_phase,
        "actualPhase": norm_phase,
        "lisnModel": str(lisn_model or "8129RC"),
        "lisnType": active_type,
        "sent": sent_cmds,
    }
