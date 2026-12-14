"""Historical record export formats with measurements preserved."""
import base64
import csv
import io
import json
import math
from pathlib import Path
import re
import sys
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

_BUILTIN_LIMIT_NAMES = {
    "cispr32_b": "CISPR 32 / GB 9254.1 Class B",
    "cispr32_a": "CISPR 32 / GB 9254.1 Class A",
    "cispr11_b": "CISPR 11 / GB 4824 Class B",
    "cispr11_a": "CISPR 11 / GB 4824 Class A",
    "cispr14_1": "CISPR 14-1 / GB 4343.1",
    "cispr15": "CISPR 15 / GB/T 17743",
    "fcc15_b": "FCC Part 15 Class B",
    "fcc15_a": "FCC Part 15 Class A",
}


def _resolve_limit_label(raw_name: str) -> str:
    text = str(raw_name or "").strip()
    if not text:
        return ""
    stripped = re.sub(r"\s*\((?:QP|AVG|PK)\)\s*$", "", text, flags=re.IGNORECASE).strip()
    return _BUILTIN_LIMIT_NAMES.get(stripped.lower()) or _BUILTIN_LIMIT_NAMES.get(text.lower()) or stripped


def _resolve_report_logo_path() -> str:
    root = Path(__file__).resolve().parents[2] / "src/assets"
    if getattr(sys, "frozen", False):
        root = Path(sys._MEIPASS) / "report_assets"
    logo = root / "report-logo.png"
    return str(logo) if logo.is_file() else ""

from .archive_docx import render_ce_docx
from .archive_reader import _apply_record_overlay, _parse_single_record, _unpack_trace_arrays
from .archive_library import _limit_value
from .report_chart import render_report_waveform_png
from .archive_report_pdf import render_archive_report
from .schemas import SimRecordWaveformResponse
from .waveform_codec import decode_trace_zlib_to_b64, encode_trace_f64_zlib

MIMES = {
    "pdf": "application/pdf", "png": "image/png", "txt": "text/plain",
    "csv": "text/csv", "json": "application/json", "zip": "application/zip",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}


def _curve(points, interpolation, id_):
    if not points:
        return None
    if min(float(p[0]) for p in points) <= 0:
        return None
    points = sorted(points, key=lambda point: point[0])
    pairs = list(zip(points, points[1:])) or [(points[0], points[0])]
    return {"id": id_, "name": id_, "segments": [
        {"f0Hz": a[0] * 1e6, "f1Hz": b[0] * 1e6, "val0": a[1], "val1": b[1], "interp": interpolation}
        for a, b in pairs
    ]}


def _chart_data(row, record, resolve_limits, doc):
    points_a, points_b = record.limitAPoints, record.limitBPoints
    interp_a, interp_b = record.limitAInterp, record.limitBInterp
    if not points_a:
        points_a, interp_a = resolve_limits(record.limitId, "A")
    if not points_b:
        points_b, interp_b = resolve_limits(record.limitBId or record.limitId, "B")
    curve_a = _curve(points_a, interp_a, "A")
    curve_b = _curve(points_b, interp_b, "B")
    blob, _, _, _ = encode_trace_f64_zlib(record.freqHz, record.pk, record.avg, record.qp)
    return SimRecordWaveformResponse(
        recordId=row["id"], sourceMode="offline", finalTaskId="", isSimulated=False, modeLabel="历史档案",
        pointCount=record.pointCount, totalPoints=max(record.pointCount, int(doc.get("totalPoints") or 0)),
        prescanStatus=doc.get("scanState") or ("stopped" if record.scanComplete is False else "completed"), prescanComplete=record.scanComplete is True,
        hasPk=record.hasPk, hasAvg=record.hasAvg, hasQp=record.hasQp, storedBytes=len(blob),
        traceB64=decode_trace_zlib_to_b64(blob, record.pointCount),
        limitSpec={"curveA": curve_a, "curveB": curve_b, "missingLimitA": not curve_a, "missingLimitB": not curve_b,
                   "hideLimitName": bool(doc.get("hideLimitName")),
                   "line": record.line or "L1",
                   "nameA": _resolve_limit_label(record.limitAName or record.limitId),
                   "nameB": _resolve_limit_label(record.limitBName or record.limitBId or record.limitAName or record.limitId)},
        markers=[{"freqHz": mark.freqHz, "readingDb": mark.readingDb} for mark in record.marks if mark.readingAvailable],
    )


def _excel(sheets):
    ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    pkg = "http://schemas.openxmlformats.org/package/2006/relationships"
    base = "application/vnd.openxmlformats-officedocument.spreadsheetml."
    stream = io.BytesIO()
    with ZipFile(stream, "w", ZIP_DEFLATED) as z:
        types = "".join(f'<Override PartName="/xl/worksheets/s{i}.xml" ContentType="{base}worksheet+xml"/>'
                        for i in range(1, len(sheets) + 1))
        z.writestr("[Content_Types].xml", f'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   f'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                   f'<Override PartName="/xl/workbook.xml" ContentType="{base}sheet.main+xml"/>{types}</Types>')
        z.writestr("_rels/.rels", f'<Relationships xmlns="{pkg}"><Relationship Id="r1" Type="{rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        names = "".join(f'<sheet name="{escape(name)}" sheetId="{i}" r:id="r{i}"/>' for i, name in enumerate(sheets, 1))
        z.writestr("xl/workbook.xml", f'<workbook xmlns="{ns}" xmlns:r="{rel}"><sheets>{names}</sheets></workbook>')
        links = "".join(f'<Relationship Id="r{i}" Type="{rel}/worksheet" Target="worksheets/s{i}.xml"/>'
                        for i in range(1, len(sheets) + 1))
        z.writestr("xl/_rels/workbook.xml.rels", f'<Relationships xmlns="{pkg}">{links}</Relationships>')
        for i, rows in enumerate(sheets.values(), 1):
            body = []
            for r, values in enumerate(rows, 1):
                body.append(f'<row r="{r}">')
                for c, value in enumerate(values):
                    cell = f"{chr(65+c)}{r}"
                    if isinstance(value, (int, float)):
                        body.append(f'<c r="{cell}"><v>{value}</v></c>')
                    elif value is not None:
                        txt = escape("".join(ch for ch in str(value) if ord(ch) >= 32 or ch in "\\n\\t"))
                        body.append(f'<c r="{cell}" t="inlineStr"><is><t xml:space="preserve">{txt}</t></is></c>')
                body.append("</row>")
            z.writestr(f"xl/worksheets/s{i}.xml", f'<worksheet xmlns="{ns}"><sheetData>{"".join(body)}</sheetData></worksheet>')
    return stream.getvalue()


def _csv(rows, separator=","):
    s = io.StringIO()
    writer = csv.writer(s, delimiter=separator)
    for row in rows:
        writer.writerow(["'" + v if isinstance(v, str) and v.startswith(("=", "+", "-", "@", "\\t", "\\r")) else v for v in row])
    return s.getvalue().encode("utf-8-sig" if separator == "," else "utf-8")


def export_batch_pdf(rows, header, resolve_limits):
    entries = []
    for row in rows:
        raw = json.loads(row["body"])
        doc = _apply_record_overlay(raw)
        record = _parse_single_record(raw, 0)
        wave = _chart_data(row, record, resolve_limits, doc) if record.pointCount else None
        entries.append((record, doc, wave))
    return render_archive_report(entries, header)


def export_archive(row, fmt, header, resolve_limits):
    raw = json.loads(row["body"])
    doc = _apply_record_overlay(raw)
    record = _parse_single_record(raw, 0)
    simulated = bool(doc.get("simulated"))
    if fmt == "json":
        return row["body"].encode()
    if fmt in ("pdf", "png", "docx"):
        wave = _chart_data(row, record, resolve_limits, doc) if record.pointCount else None
        if wave and simulated:
            wave.modeLabel = "模拟测试"
        if fmt == "pdf":
            return render_archive_report([(record, doc, wave)], header)
        png = render_report_waveform_png(wave, archive_style=True, scale=4) if wave else b""
        if fmt == "png":
            if not png:
                raise ValueError("该档案没有频谱数据")
            return png
        meta = header.model_dump()
        if not (meta.get("company") or "").strip():
            meta["company"] = "AfroCE EMC Lab"
        doc["limitAName"] = _resolve_limit_label(record.limitAName or record.limitId) or doc.get("limitAName") or doc.get("limitId") or ""
        doc["verdict"] = record.verdict
        if simulated and not str(doc.get("note") or "").startswith("模拟测试"):
            doc["note"] = "模拟测试 · " + str(doc.get("note") or "")
        plots = ["data:image/png;base64," + base64.b64encode(png).decode()] if png else []
        return render_ce_docx([doc], meta, plots, logo_path=_resolve_report_logo_path())
    unit = str(doc.get("unit") or "dBμV")
    suffix = " (" + unit + ")"
    if fmt == "csv":
        marks = [("频率 MHz", "检波", "读数", "因子", "实际值", "限值", "余量", "判定", "备注")]
        marks.extend((mark.freqHz / 1e6, mark.detector, mark.rawDb, mark.factorDb, mark.readingDb if mark.readingAvailable else None,
                      mark.limitDb if mark.limitAvailable else None, mark.marginDb if mark.validReading else None,
                      ("PASS" if mark.pass_ else "FAIL") if mark.validReading else "—", mark.remark)
                     for mark in record.marks)
        return _csv(marks)
    freq, pk, avg, qp, metadata = _unpack_trace_arrays(doc, include_metadata=True)
    points_a, interp_a = (record.limitAPoints, record.limitAInterp) if record.limitAPoints else resolve_limits(record.limitId, "A")
    points_b, interp_b = (record.limitBPoints, record.limitBInterp) if record.limitBPoints else resolve_limits(record.limitBId or record.limitId, "B")
    points_a, points_b = sorted(points_a or [], key=lambda p: p[0]), sorted(points_b or [], key=lambda p: p[0])

    def metadata_at(key, index):
        values = metadata.get(key)
        value = values[index] if values else None
        return value if value is not None and math.isfinite(value) else None

    def limit_at(key, index, points, interpolation, mhz):
        saved = metadata_at(key, index)
        if saved is not None:
            return saved
        if points and points[0][0] > 0:
            return round(_limit_value(points, mhz, interpolation), 2)
        return None

    def raw_at(key, index, corrected, factor):
        saved = metadata_at(key, index)
        return saved if saved is not None else (
            round(corrected - factor, 2) if corrected is not None and factor is not None else None
        )

    def rows(text=False):
        for i, hz in enumerate(freq):
            mhz = hz / 1e6
            factor = metadata_at("factor", i)
            a = limit_at("limQp", i, points_a, interp_a, mhz)
            b = limit_at("limAv", i, points_b, interp_b, mhz)
            if text:
                yield (mhz, factor, pk[i], avg[i], qp[i], a, b)
            else:
                yield (mhz, factor, raw_at("rawPk", i, pk[i], factor), pk[i],
                       raw_at("rawAvg", i, avg[i], factor), avg[i], raw_at("rawQp", i, qp[i], factor), qp[i], a, b)

    if fmt == "txt":
        header_text = (f"# AfroCE CE Trace Export\n# Customer: {record.customer}\n"
                       f"# EUT: {record.product} ({record.model})\n# Line: {record.line}\n")
        return header_text.encode() + _csv(
            [("Freq(MHz)", "Factor(dB)", *[key + suffix for key in ("PK", "AVG", "QP", "LimA", "LimB")]), *rows(True)], "\t"
        )
    worst_idx = -1
    worst_mg = float("inf")
    for idx_m, mk_item in enumerate(record.marks, 1):
        if mk_item.validReading and mk_item.marginDb is not None and mk_item.marginDb < worst_mg:
            worst_mg = mk_item.marginDb
            worst_idx = idx_m
    marks = [("No.", "Frequency (MHz)", "Detector", "Reading" + suffix, "Factor (dB)", "Level" + suffix,
              "Limit" + suffix, "Margin (dB)", "P/F", "Remark")]
    for i, mark in enumerate(record.marks, 1):
        mg = mark.marginDb if mark.validReading else None
        rmk = ("*" if i == worst_idx else "") + (
            "x" if (mark.validReading and not mark.pass_) or (mg is not None and mg < 0)
            else ("!" if (mg is not None and mg < 6) else "")
        )
        marks.append((i, mark.freqHz / 1e6, mark.detector, mark.rawDb, mark.factorDb, mark.readingDb if mark.readingAvailable else None,
                      mark.limitDb if mark.limitAvailable else None, mg,
                      ("PASS" if mark.pass_ else "FAIL") if mark.validReading else "—", rmk))
    return _excel({
        "Summary": [("Company", record.customer), ("EUT", record.product), ("Model", record.model),
                    ("Test Mode", record.formatName), ("Date", record.testDate), ("Phase / Probe", record.line),
                    ("Power", record.voltage), ("Temp / Hum / Pressure", " ".join(filter(None, (record.temp, record.humidity, record.airPress)))),
                    ("Limit A", record.limitAName or record.limitId), ("Limit B", record.limitBName or record.limitBId),
                    ("Unit", unit), ("Operator", record.operator), ("Note", record.note),
                    ("Source", "模拟档案" if simulated else "历史档案")],
        "Discrete": marks,
        "Trace": [("Frequency (MHz)", "Factor (dB)", *[key + suffix for key in (
            "PK Raw", "PK Actual", "AVG Raw", "AVG Actual", "QP Raw", "QP Actual", "Limit A", "Limit B")]), *rows()],
    })
