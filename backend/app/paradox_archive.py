"""Read-only Paradox (.DB) conducted trace archive adapter."""
from __future__ import annotations

import math
import struct

SENTINEL_I32 = -9999
SCALE_I32 = 10000.0


def import_traces(stream, filename):
    stream.seek(0, 2)
    size = stream.tell()
    stream.seek(0)
    header = stream.read(64)
    if "clamp" in filename.casefold():
        raise ValueError("请选择传导电压数据库，Clamp 功率记录不适用")
    if len(header) != 64:
        raise ValueError("Paradox 数据库表头不完整")
    row_size, header_size, file_type, block_kib = struct.unpack_from("<HHBB", header)
    field_count = struct.unpack_from("<H", header, 0x21)[0]
    version = header[0x39]
    block_size = block_kib * 1024
    if not (64 <= header_size <= size and 0 < row_size < block_size and field_count):
        raise ValueError("无效的 Paradox 数据库表头")
    stream.seek(0)
    header = stream.read(header_size)
    start = 0x78 if version >= 5 else 0x58
    names_start = start + field_count * (6 if file_type in (0, 2) else 2) + 4 + (261 if version >= 12 else 79)
    names = header[names_start:].split(b"\x00", field_count)[:field_count]
    if start + field_count * 2 > len(header):
        raise ValueError("Paradox 表头字段不完整")
    if len(names) != field_count or b"File_no" not in names or b"T_f1" not in names:
        raise ValueError("请选择包含历史传导波形的 Paradox .DB 文件")
    fields = []
    offset = 0
    for idx, name in enumerate(names):
        kind, length = header[start + idx * 2:start + idx * 2 + 2]
        fields.append((name.decode("gb18030", errors="replace"), kind, offset, offset + length))
        offset += length
    if offset > row_size:
        raise ValueError("Paradox 字段宽度超过记录尺寸")
    stream.seek(header_size)
    seq = 0
    for _ in range((size - header_size) // block_size):
        block = stream.read(block_size)
        last = struct.unpack_from("<h", block, 4)[0]
        if last < 0:
            continue
        for offset in range(6, min(len(block) - row_size + 1, last + 7), row_size):
            row = {}
            for name, kind, begin, end in fields:
                value = block[offset + begin:offset + end]
                row[name] = value.split(b"\x00", 1)[0].decode("gb18030", errors="replace").strip() if kind == 1 else value
            if not row.get("File_no"):
                continue
            seq += 1
            try:
                doc = decode_trace(row, filename)
            except (ValueError, OverflowError) as exc:
                raise ValueError(f"Paradox 数据库第 {seq} 条记录损坏") from exc
            unit = doc["unit"].casefold().replace("µ", "u").replace("μ", "u").replace(" ", "")
            if not doc["trace"] or unit != "dbuv":
                continue
            if any(right["f"] <= left["f"] for left, right in zip(doc["trace"], doc["trace"][1:])):
                continue  # Factor/Clamp tables are not conducted sweep records.
            doc["seqNo"] = int(doc["fileNo"]) if doc["fileNo"].isdigit() else seq
            doc["verdict"] = ("fail" if any(not mark["pass"] for mark in doc["marks"]) else
                              "pass" if doc["marks"] else "prescan")
            yield doc


def unpack_i32_slots(row: dict, prefix: str, count: int, scale: float = SCALE_I32) -> list[float]:
    """解包 Paradox 205 字节整数数组槽位（每槽 51 个 little-endian int32 / scale）。"""
    out: list[float] = []
    for idx in range(1, count + 1):
        raw = row.get(f"{prefix}{idx}")
        if not isinstance(raw, (bytes, bytearray)) or len(raw) < 4:
            continue
        n = min(51, len(raw) // 4)
        vals = struct.unpack_from(f"<{n}i", raw, 0)
        for v in vals:
            out.append(round(v / scale, 4) if v != SENTINEL_I32 else None)  # type: ignore[arg-type]
    return out


_DET_CODE = {"1": "PK", "2": "QP", "3": "AVG", "4": "CAV", "pk": "PK", "qp": "QP", "avg": "AVG"}


def decode_trace(target: dict, filename: str) -> dict:
    fno_s = str(target.get("File_no") or "")
    tp = int(target.get("Tp") or 0) if str(target.get("Tp") or "").isdigit() else 0
    tf = unpack_i32_slots(target, "T_f", 20)
    ta = unpack_i32_slots(target, "Ta_l", 20)
    tb = unpack_i32_slots(target, "Tb_l", 20)
    n = min(len(tf), len(ta), tp if tp > 0 else len(tf))
    factors = []
    for frequency, level, sign, slots in (
        ("Ant_", "Ant_f", 1, 8), ("Amp_", "Amp_g", -1, 2),
        ("Cab_", "Cab_l", 1, 4), ("Aux_", "Aux_f", 1, 8), ("Filter_", "Filter_f", 1, 8),
    ):
        pairs = sorted((f, sign * v) for f, v in zip(unpack_i32_slots(target, frequency, slots),
                       unpack_i32_slots(target, level, slots)) if f is not None and f > 0 and v is not None)
        if pairs:
            factors.append(pairs)

    # 限值曲线
    la_f = unpack_i32_slots(target, "LA_f", 4)
    la_l = unpack_i32_slots(target, "LA_l", 4)
    lb_f = unpack_i32_slots(target, "LB_f", 4)
    lb_l = unpack_i32_slots(target, "LB_l", 4)
    la_pts = [[la_f[i], la_l[i]] for i in range(min(len(la_f), len(la_l))) if la_f[i] and la_f[i] > 0 and la_l[i] is not None]
    lb_pts = [[lb_f[i], lb_l[i]] for i in range(min(len(lb_f), len(lb_l))) if lb_f[i] and lb_f[i] > 0 and lb_l[i] is not None]

    limit_a_interp = "LIN" if str(target.get("Limit_log") or "").upper() == "LIN" else "LOG"
    limit_b_interp = "LIN" if str(target.get("Limit1_log") or "").upper() == "LIN" else limit_a_interp

    def _eval_pts(pts, f_mhz: float, default_v: float, interp: str = "LIN") -> float:
        if not pts:
            return default_v
        if f_mhz <= pts[0][0]:
            return round(pts[0][1], 2)
        if f_mhz >= pts[-1][0]:
            return round(pts[-1][1], 2)
        for j in range(len(pts) - 1):
            f0, v0 = pts[j]
            f1, v1 = pts[j + 1]
            if f0 <= f_mhz <= f1:
                if f1 <= f0:
                    return round(v1, 2)
                axis = math.log if interp == "LOG" else float
                return round(v0 + (v1 - v0) * ((axis(f_mhz) - axis(f0)) / (axis(f1) - axis(f0))), 2)
        return default_v

    trace = []
    for i in range(n):
        fm = tf[i]
        va = ta[i]
        if fm is None or fm <= 0 or va is None:
            continue
        vb = tb[i] if i < len(tb) else None
        fac = round(sum(_eval_pts(points, fm, 0.0) for points in factors), 2)
        lq = _eval_pts(la_pts, fm, 60.0, limit_a_interp)
        la = _eval_pts(lb_pts, fm, 50.0, limit_b_interp)
        trace.append({
            "f": round(fm, 4),
            "factor": fac,
            "rawPk": round(va - fac, 2),
            "pk": round(va, 2),
            "rawAvg": round(vb - fac, 2) if vb is not None else None,
            "avg": round(vb, 2) if vb is not None else None,
            "rawQp": None,
            "qp": None,
            "limQp": lq,
            "limAv": la,
        })

    # 离散 Mark 点
    df = unpack_i32_slots(target, "Df", 2)
    da = unpack_i32_slots(target, "Da", 2)
    dets = [x.strip() for x in str(target.get("D_det") or "").split(",")]
    remarks = [x.strip() for x in str(target.get("Dc1") or "").split(",")]
    marks = []
    for i in range(min(len(df), len(da))):
        fm = df[i]
        val = da[i]
        if fm is None or fm <= 0 or val is None:
            continue
        det_raw = dets[i].lower() if i < len(dets) else "1"
        det = _DET_CODE.get(det_raw, "PK")
        fac = round(sum(_eval_pts(points, fm, 0.0) for points in factors), 2)
        is_avg = det in ("AVG", "CAV")
        lim = (_eval_pts(lb_pts, fm, 50.0, limit_b_interp) if is_avg and lb_pts
               else _eval_pts(la_pts, fm, 50.0 if is_avg else 60.0, limit_a_interp))
        margin = round(lim - val, 2)
        marks.append({
            "id": f"ezm_{i + 1}",
            "f": round(fm, 4),
            "det": det,
            "raw": round(val - fac, 2),
            "factor": fac,
            "actual": round(val, 2),
            "limit": lim,
            "margin": margin,
            "pass": margin >= 0.0,
            "remark": remarks[i] if i < len(remarks) else "",
            "checked": True,
        })

    dt_norm = str(target.get("Date") or "").replace("/", "-")
    parts = [p for p in dt_norm.split("-") if p]
    if len(parts) == 3 and all(p.isdecimal() for p in parts):
        dt_norm = "%04d-%02d-%02d" % (int(parts[0]), int(parts[1]), int(parts[2]))

    ez_used_factors = []
    for kind_label, raw_keys in (
        ("LISN", ("Antenna", "Ant", "Lisn", "LISN")),
        ("线缆", ("Cable", "Cab")),
        ("放大器", ("Pre_amp", "Amp", "Amplifier")),
        ("滤波器", ("Filter",)),
        ("其他", ("Aux", "AUX")),
    ):
        for k in raw_keys:
            val = str(target.get(k) or "").strip()
            if val and val.lower() not in ("none", "off", "0", "-"):
                ez_used_factors.append({"kind": kind_label, "id": "", "name": val})
                break

    return {
        "sourceDb": filename,
        "fileNo": fno_s,
        "usedFactors": ez_used_factors,
        "customer": str(target.get("M2") or target.get("Mode") or "Paradox导入").strip() or "Paradox导入",
        "testDate": dt_norm,
        "product": str(target.get("M1") or target.get("Eut") or "").strip(),
        "model": str(target.get("Model") or "").strip(),
        "line": str(target.get("Probe") or "L1").strip(),
        "voltage": str(target.get("Power") or "").strip(),
        "tempHum": ("%s℃ / %s%%" % (target.get("Temperature") or "", target.get("Humidity") or "")).strip(" /℃%"),
        "airPressure": str(target.get("Air_pressure") or ""),
        "operator": str(target.get("Operater") or "").strip(),
        "note": str(target.get("Mode") or "").strip(),
        "limitAName": str(target.get("LA") or ""),
        "limitBName": str(target.get("LB") or ""),
        "limitAPoints": la_pts,
        "limitBPoints": lb_pts,
        "limitAInterp": limit_a_interp,
        "limitBInterp": limit_b_interp,
        "unit": str(target.get("Unit") or "dBuV"),
        "params": {
            "startMhz": float(target.get("Start") or 0.15),
            "stopMhz": float(target.get("Stop") or 30.0),
            "rbwHz": float(target.get("Rbw") or 9.0) * 1000.0,
            "rxModel": str(target.get("Receiver") or target.get("Spectrum") or "ESR").split("_")[0],
            "refLevel": float(str(target.get("Ref_l") or "80").rstrip(".") or 80),
            "rangeDb": float(target.get("Range") or 80),
            "marginDb": float(target.get("Margin") or 6),
        },
        "trace": trace,
        "marks": marks,
    }
