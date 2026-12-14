from __future__ import annotations

import base64
from bisect import bisect_left
import json
import math
import struct
import zlib
from typing import Any

from .record_verdict import evaluate, final_qp, number, point_result
from .schemas import (
    API_VERSION,
    ParsedArchiveMarker,
    ParsedArchiveRecord,
    ParsedArchiveResponse,
)


def _apply_record_overlay(doc: dict[str, Any]) -> dict[str, Any]:
    out = dict(doc)
    if out.get("paradoxSource"):
        ov = out.get("editOverlay")
        if isinstance(ov, dict):
            out.update(ov)
    for revision in out.pop("revisions", []) or []:
        if isinstance(revision, dict) and isinstance(revision.get("changes"), dict):
            out.update(revision["changes"])
    return out


def _inflate(encoded, cap):
    decoder = zlib.decompressobj()
    try:
        raw = decoder.decompress(base64.b85decode(str(encoded).encode("ascii")), cap + 1)
    except (zlib.error, ValueError) as exc:
        raise ValueError("旧档压缩迹线无效") from exc
    if len(raw) > cap or not decoder.eof or decoder.unused_data:
        raise ValueError("旧档压缩迹线长度异常")
    return raw


def _unpack_trace_arrays(
    doc: dict[str, Any], *, include_metadata: bool = False,
):
    """
    只读还原 traceCol v3 / v2 / 原始 trace 列表为 (freqHz, pk, avg, qp)。
    缺失点或未采集的检波器通道严格保留为 None。
    """
    col = doc.get("traceCol")
    if isinstance(col, dict) and col.get("v") == 3 and col.get("b"):
        n = int(col.get("n") or 0)
        if not 0 < n <= 1_000_000:
            raise ValueError("旧档迹线点数异常")
        f_mhz_arr: list[float] = []
        for seg in col.get("segs") or []:
            if not isinstance(seg, (list, tuple)) or len(seg) != 3:
                raise ValueError("旧档频率分段无效")
            f0, df, cnt = float(seg[0]), float(seg[1]), int(seg[2])
            if not 0 < cnt <= n - len(f_mhz_arr):
                raise ValueError("旧档频率分段点数异常")
            for i in range(cnt):
                f_mhz_arr.append(round(f0 + i * df, 9))
        if n <= 0 or len(f_mhz_arr) != n:
            raise ValueError(f"traceCol v3 频点数量异常：n={n}, segs_len={len(f_mhz_arr)}")

        ch = col.get("ch") or []
        if not isinstance(ch, list) or len(ch) > 32 or not all(isinstance(key, str) for key in ch):
            raise ValueError("旧档通道名称或数量无效")
        expected = len(ch) * n * 2
        raw_bytes = _inflate(col["b"], expected)
        if len(raw_bytes) != expected:
            raise ValueError(f"traceCol v3 二进制长度异常：实际 {len(raw_bytes)}，期望 {expected}")

        decoded: dict[str, list[float | None]] = {}
        offset = 0
        for key in ch:
            deltas = struct.unpack_from("<" + "h" * n, raw_bytes, offset)
            offset += n * 2
            arr: list[float | None] = []
            prev = 0
            for d in deltas:
                if d == -32768:
                    arr.append(None)
                else:
                    prev += d
                    arr.append(round(prev / 100.0, 2))
            decoded[key] = arr

        freq_hz = [round(f_mhz * 1_000_000.0, 3) for f_mhz in f_mhz_arr]
        pk = decoded.get("pk") or [None] * n
        avg = decoded.get("avg") or [None] * n
        qp = decoded.get("qp") or [None] * n
        if include_metadata:
            return freq_hz, pk, avg, qp, {"factor": decoded.get("fac") or [float(col.get("fac") or 0)] * n}
        return freq_hz, pk, avg, qp

    if isinstance(col, dict) and (col.get("z") or col.get("f")):
        if col.get("z"):
            raw = _inflate(col["z"], 96 * 1024 * 1024)
            col = json.loads(raw.decode("utf-8"))
        f_mhz_arr = [float(x) for x in (col.get("f") or [])]
        n = len(f_mhz_arr)
        if not 0 < n <= 1_000_000:
            raise ValueError("traceCol v2 频点列表为空")

        def _col_vals(key: str) -> list[float | None]:
            src = col.get(key)
            if not isinstance(src, list):
                return [None] * n
            out_arr: list[float | None] = []
            for i in range(n):
                v = src[i] if i < len(src) else None
                out_arr.append(None if v is None else float(v))
            return out_arr

        freq_hz = [round(f_mhz * 1_000_000.0, 3) for f_mhz in f_mhz_arr]
        result = (freq_hz, _col_vals("pk"), _col_vals("avg"), _col_vals("qp"))
        if include_metadata:
            fac = col.get("fac", 0)
            return (*result, {"factor": _col_vals("fac") if isinstance(fac, list) else [float(fac or 0)] * n})
        return result

    raw_trace = doc.get("trace")
    if isinstance(raw_trace, list) and len(raw_trace) > 0:
        freq_hz: list[float] = []
        pk: list[float | None] = []
        avg: list[float | None] = []
        qp: list[float | None] = []
        metadata = {key: [] for key in ("factor", "rawPk", "rawAvg", "rawQp", "limQp", "limAv")}
        for pt in raw_trace:
            if not isinstance(pt, dict):
                continue
            f_mhz = float(pt.get("f") or 0.0)
            freq_hz.append(round(f_mhz * 1_000_000.0, 3))
            pk.append(None if pt.get("pk") is None else float(pt["pk"]))
            avg.append(None if pt.get("avg") is None else float(pt["avg"]))
            qp.append(None if pt.get("qp") is None else float(pt["qp"]))
            if include_metadata:
                for key, values in metadata.items():
                    values.append(None if pt.get(key) is None else float(pt[key]))
        if freq_hz:
            return (freq_hz, pk, avg, qp, metadata) if include_metadata else (freq_hz, pk, avg, qp)
    if raw_trace == [] and doc.get("archivePlaceholder") is True:
        return ([], [], [], [], {}) if include_metadata else ([], [], [], [])

    raise ValueError("记录中未包含有效的 traceCol 或 trace 波形数据")


def _find_freq_index(freq_hz: list[float], target_hz: float) -> int:
    if not freq_hz:
        return -1
    idx = bisect_left(freq_hz, target_hz - 1e-3)
    if idx < len(freq_hz) and abs(freq_hz[idx] - target_hz) <= 1.0:
        return idx
    if idx > 0 and abs(freq_hz[idx - 1] - target_hz) <= 1.0:
        return idx - 1
    return -1


def _has_finite_values(arr: list[float | None]) -> bool:
    return any(v is not None and math.isfinite(v) for v in arr)


def _parse_single_record(raw_doc: dict[str, Any], index: int) -> ParsedArchiveRecord:
    doc = _apply_record_overlay(raw_doc)
    freq_hz, pk, avg, qp, metadata = _unpack_trace_arrays(doc, include_metadata=True)
    raw_fac = metadata.get("factor") if isinstance(metadata, dict) else None
    factor_db: list[float | None] = (
        [None if v is None or not math.isfinite(float(v)) else round(float(v), 2) for v in raw_fac]
        if isinstance(raw_fac, list) and len(raw_fac) == len(freq_hz)
        else []
    )
    raw_slots = doc.get("activeSlots")
    active_slots = (
        {str(k): str(v) for k, v in raw_slots.items() if isinstance(k, str) and isinstance(v, str) and v}
        if isinstance(raw_slots, dict)
        else {}
    )
    raw_used = doc.get("usedFactors")
    used_factors: list[dict[str, str]] = []
    if isinstance(raw_used, list):
        for item in raw_used:
            if isinstance(item, dict) and item.get("kind") and (item.get("name") or item.get("id")):
                used_factors.append({
                    "kind": str(item.get("kind") or ""),
                    "id": str(item.get("id") or ""),
                    "name": str(item.get("name") or item.get("id") or ""),
                })
    if (any(not math.isfinite(f) or f <= 0 for f in freq_hz)
            or any(a > b for a, b in zip(freq_hz, freq_hz[1:]))
            or any(v is not None and not math.isfinite(v) for ch in (pk, avg, qp) for v in ch)):
        raise ValueError("旧档含无效频率或非有限读数")

    parsed_marks: list[ParsedArchiveMarker] = []
    for m_idx, mk in enumerate(doc.get("marks") or []):
        if not isinstance(mk, dict):
            continue
        f_mhz = float(mk.get("f") or 0.0)
        mk_hz = round(f_mhz * 1_000_000.0, 3)
        det_raw = str(mk.get("det") or "PK").upper()
        det = "AVG" if det_raw in ("AVG", "CAV") else ("QP" if det_raw == "QP" else "PK")
        slot = "B" if det == "AVG" else "A"
        actual = number(mk.get("actual"))
        limit_val = number(mk.get("limit"))
        passed = point_result(mk)
        margin_val = limit_val - actual if passed is not None else None
        raw_db = None if mk.get("raw") is None else float(mk["raw"])
        fac_db = None if mk.get("factor") is None else float(mk["factor"])
        try:
            target_hz = round(float(mk["targetFreq"]) * 1e6, 3)
        except (KeyError, TypeError, ValueError, OverflowError):
            target_hz = 0
        parsed_marks.append(
            ParsedArchiveMarker(
                id=str(mk.get("id") or f"legacy-mk-{m_idx}"),
                rawIndex=_find_freq_index(freq_hz, mk_hz),
                freqHz=mk_hz,
                targetFreqHz=target_hz if math.isfinite(target_hz) and target_hz > 0 else None,
                detector=det,  # type: ignore[arg-type]
                readingDb=actual if actual is not None else 0.0,
                overload=bool(mk.get("overload")), validReading=passed is not None, finalQp=final_qp(mk),
                readingAvailable=actual is not None, limitAvailable=limit_val is not None,
                limitDb=limit_val if limit_val is not None else 0.0,
                limitSlot=slot,  # type: ignore[arg-type]
                marginDb=margin_val if margin_val is not None else 0.0,
                pass_=passed is True,
                rawDb=raw_db,
                factorDb=fac_db,
                remark=str(mk.get("remark") or ""),
                checked=mk.get("checked") if isinstance(mk.get("checked"), bool) else None,
            )
        )

    col = doc.get("traceCol")
    trace_format = "trace"
    if isinstance(col, dict):
        if col.get("v") == 3:
            trace_format = "traceCol_v3"
        elif col.get("z") or col.get("f"):
            trace_format = "traceCol_v2"

    def _parse_lim_pts(raw_pts: Any) -> list[list[float]]:
        out: list[list[float]] = []
        if not isinstance(raw_pts, list):
            return out
        for row in raw_pts:
            if isinstance(row, (list, tuple)) and len(row) >= 2:
                try:
                    out.append([float(row[0]), float(row[1])])
                except (TypeError, ValueError):
                    continue
        return out

    verdict, complete, channels = evaluate(doc, pk, avg)
    return ParsedArchiveRecord(
        archivePlaceholder=doc.get("archivePlaceholder") is True,
        recordIndex=index,
        seqNo=int(doc.get("seqNo") or (index + 1)),
        line=str(doc.get("line") or ""),
        customer=str(doc.get("customer") or ""),
        product=str(doc.get("product") or ""),
        model=str(doc.get("model") or ""),
        testDate=str(doc.get("testDate") or ""),
        temp=str(doc.get("temperature") or doc.get("temp") or ""),
        humidity=str(doc.get("humidity") or ""),
        airPress=str(doc.get("airPress") or ""),
        operator=str(doc.get("operator") or ""),
        site=str(doc.get("site") or ""),
        voltage=str(doc.get("voltage") or ""),
        formatName=str(doc.get("formatName") or ""),
        note=str(doc.get("note") or ""),
        verdict=verdict, scanComplete=complete, channelsComplete=channels,
        mergedEvidenceComplete=bool(doc.get("mergedEvidenceComplete", not doc.get("mergedFrom"))),
        limitId=str(doc.get("limitId") or ""),
        limitBId=str(doc.get("limitBId") or ""),
        limitAName=str(doc.get("limitAName") or ""),
        limitBName=str(doc.get("limitBName") or ""),
        limitAPoints=_parse_lim_pts(doc.get("limitAPoints")),
        limitAInterp=str(doc.get("limitAInterp") or "LOG"),
        limitBPoints=_parse_lim_pts(doc.get("limitBPoints")),
        limitBInterp=str(doc.get("limitBInterp") or "LOG"),
        traceFormat=trace_format,
        pointCount=len(freq_hz),
        hasPk=_has_finite_values(pk),
        hasAvg=_has_finite_values(avg),
        hasQp=_has_finite_values(qp),
        freqHz=freq_hz,
        pk=pk,
        avg=avg,
        qp=qp,
        factorDb=factor_db,
        activeSlots=active_slots,
        usedFactors=used_factors,
        marks=parsed_marks,
    )


def parse_archive_bytes(raw_bytes: bytes, file_name: str = "", resolve_copy=None) -> ParsedArchiveResponse:
    try:
        payload = json.loads(raw_bytes.decode("utf-8-sig"))
    except Exception as exc:
        raise ValueError(f"旧档 JSON 解析失败：{exc}") from exc

    if not isinstance(payload, dict):
        raise ValueError("旧档根节点必须是 JSON 对象")

    def parse_record(doc, idx):
        if resolve_copy is None:
            return _parse_single_record(doc, idx)
        normalized = {**{key: payload[key] for key in ("customer", "testDate", "simulated") if key in payload},
                      "seqNo": idx + 1, **doc}
        library_id, source = resolve_copy(normalized)
        record = _parse_single_record(source, idx)
        record.libraryId = library_id
        return record

    if isinstance(payload.get("records"), list):
        raw_records = payload["records"]
        if not raw_records:
            raise ValueError("旧档记录列表为空")
        customer = str(payload.get("customer") or "")
        test_date = str(payload.get("testDate") or "")
        archive_format = str(payload.get("format") or "ce_archive_v2")
        records = [parse_record(r, idx) for idx, r in enumerate(raw_records) if isinstance(r, dict)]
    elif isinstance(payload.get("traceCol"), dict) or isinstance(payload.get("trace"), list):
        customer = str(payload.get("customer") or "")
        test_date = str(payload.get("testDate") or "")
        archive_format = "ce_single_record"
        records = [parse_record(payload, 0)]
    else:
        raise ValueError("不支持的旧档结构：未找到 records、traceCol 或 trace 字段")

    if not records:
        raise ValueError("未解析出任何有效旧档记录")

    return ParsedArchiveResponse(
        apiVersion=API_VERSION,
        readOnly=True,
        fileName=file_name,
        archiveFormat=archive_format,
        customer=customer or records[0].customer,
        testDate=test_date or records[0].testDate,
        recordCount=len(records),
        records=records,
    )
