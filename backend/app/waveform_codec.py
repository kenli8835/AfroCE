from __future__ import annotations

import base64
import math
import struct
import sys
import zlib
from typing import Any, Sequence

WAVEFORM_ENCODING = "f64le_b64_v1"
_CHANNEL_COUNT = 4
_BYTES_PER_POINT = _CHANNEL_COUNT * 8  # freqHz, pk, avg, qp (IEEE-754 float64 LE)


class WaveformValidationError(ValueError):
    """预扫波形快照校验失败（对应 HTTP 4xx）。"""

    def __init__(
        self,
        message: str,
        error_code: str = "INVALID_WAVEFORM_SNAPSHOT",
        status_code: int = 422,
    ) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.status_code = status_code


def _to_float_or_nan(val: float | None) -> float:
    if val is None:
        return math.nan
    f = float(val)
    return f if math.isfinite(f) else math.nan


def encode_trace_f64_zlib(
    freq_hz: list[float],
    pk: list[float | None],
    avg: list[float | None],
    qp: list[float | None],
) -> tuple[bytes, bool, bool, bool]:
    """将 4 条等长通道无损编码为 little-endian float64 拼接字节并 zlib 压缩。"""
    n = len(freq_hz)
    if len(pk) != n or len(avg) != n or len(qp) != n:
        raise ValueError(f"波形通道长度不一致：freq={n}, pk={len(pk)}, avg={len(avg)}, qp={len(qp)}")

    buf = bytearray(n * _BYTES_PER_POINT)
    has_pk = False
    has_avg = False
    has_qp = False

    pk_off = n * 8
    avg_off = n * 16
    qp_off = n * 24

    for i in range(n):
        f_val = float(freq_hz[i])
        pk_val = _to_float_or_nan(pk[i])
        avg_val = _to_float_or_nan(avg[i])
        qp_val = _to_float_or_nan(qp[i])
        if math.isfinite(pk_val):
            has_pk = True
        if math.isfinite(avg_val):
            has_avg = True
        if math.isfinite(qp_val):
            has_qp = True
        struct.pack_into("<d", buf, i * 8, f_val)
        struct.pack_into("<d", buf, pk_off + i * 8, pk_val)
        struct.pack_into("<d", buf, avg_off + i * 8, avg_val)
        struct.pack_into("<d", buf, qp_off + i * 8, qp_val)

    compressed = zlib.compress(bytes(buf), level=6)
    return compressed, has_pk, has_avg, has_qp


def validate_and_pack_offline_trace(
    trace_b64: str,
    point_count: int,
) -> tuple[
    bytes,
    bool,
    bool,
    bool,
    Sequence[float],
    Sequence[float],
    Sequence[float],
    Sequence[float],
]:
    """严格校验前端传入的 float64 LE base64 原始字节并 zlib 压缩入库。"""
    if isinstance(point_count, bool) or not isinstance(point_count, int) or point_count <= 0:
        raise WaveformValidationError("波形快照点数 pointCount 必须大于 0", "INVALID_POINT_COUNT")
    if not isinstance(trace_b64, str) or not trace_b64.strip():
        raise WaveformValidationError("离线波形 traceB64 不能为空", "INVALID_TRACE_B64")
    try:
        raw = base64.b64decode(trace_b64.encode("ascii"), validate=True)
    except Exception as exc:
        raise WaveformValidationError(f"traceB64 base64 解码失败：{exc}", "INVALID_TRACE_B64") from exc

    expected_len = point_count * _BYTES_PER_POINT
    if len(raw) != expected_len:
        raise WaveformValidationError(
            f"traceB64 字节长度不匹配：期望 {expected_len} 字节（{point_count} 点），实际 {len(raw)} 字节",
            "INVALID_TRACE_LENGTH",
        )

    if sys.byteorder == "little":
        mv = memoryview(raw).cast("d")
        freq_seq: Sequence[float] = mv[0:point_count]
        pk_seq: Sequence[float] = mv[point_count : point_count * 2]
        avg_seq: Sequence[float] = mv[point_count * 2 : point_count * 3]
        qp_seq: Sequence[float] = mv[point_count * 3 : point_count * 4]
    else:
        unpacked = struct.unpack(f"<{point_count * _CHANNEL_COUNT}d", raw)
        freq_seq = unpacked[0:point_count]
        pk_seq = unpacked[point_count : point_count * 2]
        avg_seq = unpacked[point_count * 2 : point_count * 3]
        qp_seq = unpacked[point_count * 3 : point_count * 4]

    prev_f = -1.0
    for i in range(point_count):
        f_val = float(freq_seq[i])
        if not math.isfinite(f_val) or f_val <= 0.0:
            raise WaveformValidationError(
                f"第 {i} 点频率无效（必须为有限正数）：{f_val}",
                "INVALID_TRACE_FREQ",
            )
        if i > 0 and f_val <= prev_f:
            raise WaveformValidationError(
                f"频率数组必须严格递增：第 {i - 1} 点 {prev_f} Hz >= 第 {i} 点 {f_val} Hz",
                "NON_MONOTONIC_FREQ",
            )
        prev_f = f_val

    has_pk = False
    has_avg = False
    has_qp = False
    for i in range(point_count):
        pk_v = float(pk_seq[i])
        if math.isinf(pk_v):
            raise WaveformValidationError(f"PK 通道第 {i} 点出现非法无穷大值", "INVALID_TRACE_VALUE")
        if math.isfinite(pk_v):
            has_pk = True

        avg_v = float(avg_seq[i])
        if math.isinf(avg_v):
            raise WaveformValidationError(f"AVG 通道第 {i} 点出现非法无穷大值", "INVALID_TRACE_VALUE")
        if math.isfinite(avg_v):
            has_avg = True

        qp_v = float(qp_seq[i])
        if math.isinf(qp_v):
            raise WaveformValidationError(f"QP 通道第 {i} 点出现非法无穷大值", "INVALID_TRACE_VALUE")
        if math.isfinite(qp_v):
            has_qp = True

    return zlib.compress(raw, level=6), has_pk, has_avg, has_qp, freq_seq, pk_seq, avg_seq, qp_seq


def pack_raw_f64_b64_to_zlib(
    trace_b64: str,
    point_count: int,
) -> tuple[bytes, bool, bool, bool]:
    """校验前端传入的 float64 LE base64 原始字节并 zlib 压缩入库。"""
    blob, has_pk, has_avg, has_qp, _, _, _, _ = validate_and_pack_offline_trace(trace_b64, point_count)
    return blob, has_pk, has_avg, has_qp


def decode_trace_zlib_to_b64(blob: bytes, point_count: int) -> str:
    """将 SQLite 中存储的 zlib 压缩字节解压并转为 base64（原始 float64 LE 拼接）。"""
    if not 0 < point_count <= 200_000:
        raise ValueError("波形点数超出保存范围")
    expected_len = point_count * _BYTES_PER_POINT
    decoder = zlib.decompressobj()
    raw = decoder.decompress(blob, max_length=expected_len + 1)
    if len(raw) != expected_len or not decoder.eof or decoder.unused_data:
        raise ValueError(
            f"波形数据损坏：期望 {expected_len} 字节（{point_count} 点），实际 {len(raw)} 字节"
        )
    return base64.b64encode(raw).decode("ascii")


def _is_finite_number(val: Any) -> bool:
    return not isinstance(val, bool) and isinstance(val, (int, float)) and math.isfinite(float(val))


def _validate_single_curve(curve: Any, field_name: str) -> None:
    if not isinstance(curve, dict):
        raise WaveformValidationError(f"limitSpec.{field_name} 必须为对象", "INVALID_LIMIT_SPEC")
    if not isinstance(curve.get("id"), str) or not curve["id"].strip():
        raise WaveformValidationError(f"limitSpec.{field_name}.id 必须为非空字符串", "INVALID_LIMIT_SPEC")
    if not isinstance(curve.get("name"), str):
        raise WaveformValidationError(f"limitSpec.{field_name}.name 必须为字符串", "INVALID_LIMIT_SPEC")
    segments = curve.get("segments")
    if not isinstance(segments, list):
        raise WaveformValidationError(f"limitSpec.{field_name}.segments 必须为数组", "INVALID_LIMIT_SPEC")
    for idx, seg in enumerate(segments):
        if not isinstance(seg, dict):
            raise WaveformValidationError(
                f"limitSpec.{field_name}.segments[{idx}] 必须为对象",
                "INVALID_LIMIT_SPEC",
            )
        f0 = seg.get("f0Hz")
        f1 = seg.get("f1Hz")
        if not _is_finite_number(f0) or float(f0) <= 0.0:
            raise WaveformValidationError(
                f"limitSpec.{field_name}.segments[{idx}].f0Hz 必须为有限正数",
                "INVALID_LIMIT_SPEC",
            )
        if not _is_finite_number(f1) or float(f1) <= 0.0 or float(f1) < float(f0):
            raise WaveformValidationError(
                f"limitSpec.{field_name}.segments[{idx}].f1Hz 必须为有限正数且 >= f0Hz",
                "INVALID_LIMIT_SPEC",
            )
        for key in ("val0", "val1"):
            if not _is_finite_number(seg.get(key)):
                raise WaveformValidationError(
                    f"limitSpec.{field_name}.segments[{idx}].{key} 必须为有限数值",
                    "INVALID_LIMIT_SPEC",
                )
        interp = seg.get("interp")
        if not isinstance(interp, str) or interp not in ("LOG", "LIN"):
            raise WaveformValidationError(
                f"limitSpec.{field_name}.segments[{idx}].interp 必须为 'LOG' 或 'LIN'",
                "INVALID_LIMIT_SPEC",
            )


def validate_limit_spec(limit_spec: Any) -> None:
    """校验限值定义 limitSpec 的结构与字段类型（保留同频阶跃与自定义 curveA/curveB）。"""
    if not isinstance(limit_spec, dict):
        raise WaveformValidationError("limitSpec 必须为对象", "INVALID_LIMIT_SPEC")

    spec_id = limit_spec.get("id")
    if not isinstance(spec_id, str) or not spec_id.strip():
        raise WaveformValidationError("limitSpec.id 必须为非空字符串", "INVALID_LIMIT_SPEC")

    for str_key in ("name", "labelA", "labelB"):
        if str_key in limit_spec and not isinstance(limit_spec[str_key], str):
            raise WaveformValidationError(f"limitSpec.{str_key} 必须为字符串", "INVALID_LIMIT_SPEC")

    segments = limit_spec.get("segments")
    if not isinstance(segments, list):
        raise WaveformValidationError("limitSpec.segments 必须为数组", "INVALID_LIMIT_SPEC")

    for idx, seg in enumerate(segments):
        if not isinstance(seg, dict):
            raise WaveformValidationError(
                f"limitSpec.segments[{idx}] 必须为对象",
                "INVALID_LIMIT_SPEC",
            )
        f0 = seg.get("f0Hz")
        f1 = seg.get("f1Hz")
        if not _is_finite_number(f0) or float(f0) <= 0.0:
            raise WaveformValidationError(
                f"limitSpec.segments[{idx}].f0Hz 必须为有限正数",
                "INVALID_LIMIT_SPEC",
            )
        if not _is_finite_number(f1) or float(f1) <= 0.0 or float(f1) < float(f0):
            raise WaveformValidationError(
                f"limitSpec.segments[{idx}].f1Hz 必须为有限正数且 >= f0Hz",
                "INVALID_LIMIT_SPEC",
            )
        for key in ("limitA0", "limitA1", "limitB0", "limitB1"):
            if not _is_finite_number(seg.get(key)):
                raise WaveformValidationError(
                    f"limitSpec.segments[{idx}].{key} 必须为有限数值",
                    "INVALID_LIMIT_SPEC",
                )
        interp = seg.get("interp")
        if not isinstance(interp, str) or interp not in ("LOG", "LIN"):
            raise WaveformValidationError(
                f"limitSpec.segments[{idx}].interp 必须为 'LOG' 或 'LIN'",
                "INVALID_LIMIT_SPEC",
            )

    for curve_key in ("curveA", "curveB"):
        if curve_key in limit_spec and limit_spec[curve_key] is not None:
            _validate_single_curve(limit_spec[curve_key], curve_key)

    for bool_key in ("missingLimitA", "missingLimitB"):
        if bool_key in limit_spec and not isinstance(limit_spec[bool_key], bool):
            raise WaveformValidationError(f"limitSpec.{bool_key} 必须为布尔值", "INVALID_LIMIT_SPEC")

    if "missingNotice" in limit_spec and limit_spec["missingNotice"] is not None:
        if not isinstance(limit_spec["missingNotice"], str):
            raise WaveformValidationError("limitSpec.missingNotice 必须为字符串或 null", "INVALID_LIMIT_SPEC")


def evaluate_snapshot_limit(spec: dict, slot: str, freq_hz: float) -> float | None:
    """Evaluate the frozen curve, using the lower endpoint at a vertical step."""
    curve_key = f"curve{slot}"
    if curve_key in spec:
        curve = spec[curve_key]
        segments = curve["segments"] if curve else []
        low, high = "val0", "val1"
    else:
        segments = spec["segments"]
        low, high = f"limit{slot}0", f"limit{slot}1"
    freq_hz = max(1, freq_hz)
    for idx, segment in enumerate(segments):
        f0, f1 = segment["f0Hz"], segment["f1Hz"]
        if idx + 1 < len(segments) and freq_hz == f1 == segments[idx + 1]["f0Hz"]:
            left = segment[low] if f0 == freq_hz else segment[high]
            right = left
            for idx_right in range(idx + 1, len(segments)):
                subsequent = segments[idx_right]
                if subsequent["f0Hz"] != freq_hz:
                    break
                if subsequent["f1Hz"] != freq_hz:
                    right = subsequent[low]
                    break
                right = subsequent[high]
            return min(left, right)
        if freq_hz <= f1 or idx == len(segments) - 1:
            f0 = max(1, f0)
            f1 = max(f0 + 1e-6, f1)
            f = max(f0, min(freq_hz, f1))
            if segment["interp"] == "LOG":
                f, f0, f1 = math.log(f), math.log(f0), math.log(f1)
            return segment[low] + (segment[high] - segment[low]) * (f - f0) / (f1 - f0)
    return None


def validate_marker_structure(mk: Any, idx: int) -> None:
    """校验标点对象字段类型（先判 isinstance 再判枚举，防止 unhashable 类型引发 500）。"""
    if not isinstance(mk, dict):
        raise WaveformValidationError(f"标点[{idx}] 格式必须为对象", "INVALID_MARKER_FORMAT")

    if "id" in mk and not isinstance(mk["id"], str):
        raise WaveformValidationError(f"标点[{idx}].id 必须为字符串", "INVALID_MARKER_FORMAT")

    raw_idx = mk.get("rawIndex")
    if isinstance(raw_idx, bool) or not isinstance(raw_idx, int):
        raise WaveformValidationError(f"标点[{idx}].rawIndex 必须为整数", "MARKER_INDEX_OUT_OF_RANGE")

    freq_val = mk.get("freqHz")
    if not _is_finite_number(freq_val) or float(freq_val) <= 0.0:
        raise WaveformValidationError(f"标点[{idx}].freqHz 必须为有限正数", "MARKER_FREQ_MISMATCH")

    detector = mk.get("detector")
    if detector is not None:
        if not isinstance(detector, str) or detector not in ("PK", "AVG", "QP"):
            raise WaveformValidationError(
                f"标点[{idx}].detector={detector!r} 无效（必须为 'PK'/'AVG'/'QP'）",
                "INVALID_MARKER_DETECTOR",
            )

    reading_val = mk.get("readingDb")
    if reading_val is not None:
        if detector is None:
            raise WaveformValidationError(
                f"标点[{idx}] 提供 readingDb 时必须指定 detector",
                "INVALID_MARKER_DETECTOR",
            )
        if not _is_finite_number(reading_val):
            raise WaveformValidationError(f"标点[{idx}].readingDb 必须为有限数值", "MARKER_READING_MISMATCH")

    for num_key in ("limitDb", "marginDb", "rawDb", "factorDb"):
        if num_key in mk and mk[num_key] is not None and not _is_finite_number(mk[num_key]):
            raise WaveformValidationError(f"标点[{idx}].{num_key} 必须为有限数值", "INVALID_MARKER_FORMAT")

    if "limitSlot" in mk and mk["limitSlot"] is not None:
        slot = mk["limitSlot"]
        if not isinstance(slot, str) or slot not in ("A", "B"):
            raise WaveformValidationError(f"标点[{idx}].limitSlot 必须为 'A' 或 'B'", "INVALID_MARKER_FORMAT")

    if "pass" in mk and mk["pass"] is not None and not isinstance(mk["pass"], bool):
        raise WaveformValidationError(f"标点[{idx}].pass 必须为布尔值", "INVALID_MARKER_FORMAT")

    for str_key in ("pickMode", "remark"):
        if str_key in mk and mk[str_key] is not None and not isinstance(mk[str_key], str):
            raise WaveformValidationError(f"标点[{idx}].{str_key} 必须为字符串", "INVALID_MARKER_FORMAT")
