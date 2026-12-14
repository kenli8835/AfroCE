"""Original CE A4 report layout for recorded scans."""
from io import BytesIO
from pathlib import Path
from .record_verdict import LABELS
import sys

from .report_chart import render_report_waveform_png
from .report_pdf import FONT_FAMILY, _clip, _make_pdf, _wrap

TITLE = "Conducted Emission Measurement Report"
COMPANY = "AfroCE EMC Lab"
WIDTHS = (10, 23, 22, 16, 21, 21, 19, 18, 13, 27)
HEADERS = ("No.", "Frequency\n(MHz)", "Reading\n(dBμV)", "Factor\n(dB)",
           "Level\n(dBμV)", "Limit\n(dBμV)", "Margin\n(dB)", "Detector", "P/F", "Remark")


def _cell(pdf, x, y, w, h, text, size=8, align="L"):
    value = _clip(pdf, text, w - 2, size)
    pdf.set_xy(x, y)
    pdf.cell(w, h, value, align=align)


def _row(pdf, y, widths, values, *, height=5, metadata=False, heading=False):
    x = 10
    for i, (width, value) in enumerate(zip(widths, values)):
        pdf.set_fill_color(239, 243, 247)
        pdf.set_text_color(*{"FAIL": (165, 22, 24), "PASS": (0, 104, 71)}.get(value, (15, 23, 42)))
        pdf.rect(x, y, width, height, style="DF" if heading or (metadata and i % 2 == 0) else "D")
        lines = str(value).split("\n")
        line_height = min(4, height / len(lines))
        top = y + (height - line_height * len(lines)) / 2
        for index, line in enumerate(lines):
            _cell(pdf, x, top + index * line_height, width, line_height, line, align="L" if metadata else "C")
        x += width
    return y + height


def _heading(pdf, header, record, page, total, simulated):
    root = Path(__file__).resolve().parents[2] / "src/assets"
    if getattr(sys, "frozen", False):
        root = Path(sys._MEIPASS) / "report_assets"
    logo = root / "report-logo.png"
    if logo.is_file():
        pdf.image(str(logo), x=10, y=10, w=13, h=12, keep_aspect_ratio=True)
    pdf.set_text_color(15, 23, 42)
    address = header.address or ""
    contact = f"Tel: {header.tel}" if header.tel else ""
    _cell(pdf, 24, 10, 124, 4, header.company or COMPANY, 10)
    _cell(pdf, 24, 15, 124, 4, " ".join(address.splitlines()))
    _cell(pdf, 24, 19, 124, 4, contact)
    _cell(pdf, 150, 10, 50, 4, f"Site: {record.site or header.site or 'EMC 1#'}", align="R")
    _cell(pdf, 150, 15, 50, 4, f"File: #{record.seqNo:03d} · Page {page}/{total}", align="R")
    if simulated:
        pdf.set_text_color(176, 32, 32)
        _cell(pdf, 150, 19, 50, 4, "模拟测试 · 非正式报告", align="R")
    pdf.set_text_color(15, 23, 42)
    pdf.set_draw_color(71, 85, 105)
    pdf.line(10, 25, 200, 25)
    _cell(pdf, 10, 28, 190, 7, TITLE, 15, align="C")


def _metadata(pdf, record, doc, note):
    created = str(doc.get("createdAt") or "")
    temp_hum = doc.get("tempHum") or " / ".join(filter(None, (record.temp, record.humidity)))
    ap = (record.airPress or "").strip()
    ap_str = (ap if ap.lower().endswith(("mbar", "hpa", "kpa", "pa")) else f"{ap} mbar") if ap else ""
    environment = " · ".join(filter(None, (str(temp_hum), ap_str)))
    verdict = LABELS.get(record.verdict, "—")
    y = 38
    for values in (
        ("Company:", record.customer, "Date / Time:", " ".join(filter(None, (record.testDate, created[11:])))),
        ("EUT:", record.product, "M/N:", record.model),
        ("Limit:", record.limitAName or record.limitId, "Phase / Probe:", record.line or "L 相"),
        ("Power:", record.voltage, "Env (T/H/P):", environment),
        ("Test Mode:", record.formatName, "Test Result:", verdict),
    ):
        y = _row(pdf, y, (28, 70, 28, 64), tuple(value or "—" for value in values), metadata=True)
    return _row(pdf, y, (28, 162), ("Note:", "\n".join(note)), metadata=True, height=max(5, 4 * len(note)))


def render_archive_report(entries, header):
    pdf = _make_pdf(False)
    pdf.set_title(TITLE)
    pdf.set_line_width(0.2)
    plans = []
    for record, doc, waveform in entries:
        note = [line for paragraph in (record.note or "—").splitlines() for line in _wrap(pdf, paragraph, 158, 8)]
        if len(note) > 12:
            note = note[:11] + ["…"]
        marks = list(enumerate(record.marks, 1))
        chart_height = 91 if waveform else 6
        first = (271 - 63 - max(5, 4 * len(note)) - chart_height - 8) // 5
        pages = [marks[:first]] + [marks[i:i+44] for i in range(first, len(marks), 44)]
        plans.append((record, doc, waveform, note, pages))
    total = sum(len(plan[-1]) for plan in plans)
    number = 0
    for record, doc, waveform, note, pages in plans:
        for i, marks in enumerate(pages):
            number += 1
            pdf.add_page()
            _heading(pdf, header, record, number, total, bool(doc.get("simulated")))
            y = 38
            if i == 0:
                y = _metadata(pdf, record, doc, note)
                if waveform:
                    chart = render_report_waveform_png(waveform, archive_style=True, scale=4)
                    pdf.image(BytesIO(chart), x=10, y=y + 2, w=190, h=87, keep_aspect_ratio=True)
                    y += 91
                else:
                    y = _row(pdf, y + 1, (190,), ("该记录未保存波形",))
            worst_order = -1
            worst_margin = float("inf")
            for idx_m, mk_item in enumerate(record.marks, 1):
                if mk_item.validReading and mk_item.marginDb is not None and mk_item.marginDb < worst_margin:
                    worst_margin = mk_item.marginDb
                    worst_order = idx_m
            y = _row(pdf, y, WIDTHS, HEADERS, heading=True, height=8)
            for order, mark in marks:
                values = [f"{value:.2f}" if value is not None else "—" for value in
                          (mark.rawDb, mark.factorDb, mark.readingDb if mark.readingAvailable else None,
                           mark.limitDb if mark.limitAvailable else None, mark.marginDb if mark.validReading else None)]
                mg = mark.marginDb if mark.validReading else None
                rmk = ("*" if order == worst_order else "") + (
                    "x" if (mark.validReading and not mark.pass_) or (mg is not None and mg < 0)
                    else ("!" if (mg is not None and mg < 6) else "")
                )
                y = _row(pdf, y, WIDTHS, (order, f"{mark.freqHz / 1e6:.4f}", *values,
                         mark.detector, ("PASS" if mark.pass_ else "FAIL") if mark.validReading else "—", rmk))
            if not record.marks:
                y = _row(pdf, y, (190,), ("暂无离散 Mark / 终测数据点",))
            pdf.line(10, y+4, 200, y+4)
            pdf.set_text_color(15, 23, 42)
            _cell(pdf, 10, y+5, 111, 5, "*:Maximum data    x:Over limit    !:over margin")
            _cell(pdf, 121, y+5, 79, 5, "Engineer Signature: " + (record.operator or header.engineer or "________"), align="R")
    return bytes(pdf.output())
