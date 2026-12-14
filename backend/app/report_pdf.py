"""已保存模拟记录的 A4 报告 PDF。

布局与分页在同一处定义：plan_pagination() 只做测量（不落笔），render_pdf() 按同一份计划绘制。
预览接口拿到的 pagination 与导出的 PDF 完全一致——每页的表头、水印、页码都对得上。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from io import BytesIO
from typing import Sequence

from fpdf import FPDF

from .report import watermarked_footer_text
from .report_chart import render_report_waveform_png
from .workbench_config import ReportHeader
from .report_font import resolve_report_font
from .schemas import (
    FinalPointResult,
    ReportDocument,
    ReportPage,
    ReportPagination,
    ReportPointRow,
    SimRecordWaveformResponse,
)

FONT_FAMILY = "cjk"

MARGIN_X = 10.0
MARGIN_TOP = 10.0
MARGIN_BOTTOM = 14.0
HEADER_H = 24.0
CHART_H = 108.0
CHART_SLOT_H = CHART_H + 4.0

GROUP_H = 6.0
HEAD_H = 8.0
BODY_SIZE = 6.8
HEAD_SIZE = 6.0
ROW_MIN_H = 5.6
LINE_H = 4.3
ROW_PAD = 1.4

GROUP_FILL = (232, 240, 238)
HEAD_FILL = (241, 245, 249)
BORDER = (150, 160, 170)
MUTED = (95, 105, 115)
SIM_RED = (176, 32, 32)
FAIL_RED = (176, 32, 32)
WATERMARK_GRAY = (227, 232, 230)

# (key, 表头, 宽度mm)
COLUMNS: tuple[tuple[str, str, float], ...] = (
    ("order", "序号", 7.0),
    ("freq", "频率 MHz", 19.0),
    ("p_read", "读数", 11.0),
    ("p_limit", "限值", 11.0),
    ("p_margin", "余量", 11.0),
    ("p_verdict", "判定", 12.0),
    ("qp_read", "读数", 11.0),
    ("qp_limit", "限值", 11.0),
    ("qp_margin", "余量", 11.0),
    ("qp_verdict", "判定", 12.0),
    ("avg_read", "读数", 11.0),
    ("avg_limit", "限值", 11.0),
    ("avg_margin", "余量", 11.0),
    ("avg_verdict", "判定", 12.0),
    ("reason", "未完成原因", 29.0),
)

TABLE_W = sum(width for _, _, width in COLUMNS)


@dataclass
class _Plan:
    pages: list[ReportPage] = field(default_factory=list)
    page_rows: list[list[ReportPointRow]] = field(default_factory=list)

    def as_pagination(self, rows_per_full_page: int) -> ReportPagination:
        return ReportPagination(
            pageCount=max(1, len(self.pages)),
            rowsPerFullPage=rows_per_full_page,
            pages=self.pages,
        )


def _make_pdf(is_simulated: bool = True) -> FPDF:
    font_path = resolve_report_font()
    pdf = FPDF(orientation="P", unit="mm", format="A4")
    pdf.set_auto_page_break(False)
    pdf.set_margins(MARGIN_X, MARGIN_TOP, MARGIN_X)
    pdf.add_font(FONT_FAMILY, "", str(font_path))
    try:
        pdf.set_title("模拟测试报告" if is_simulated else "CE 历史档案报告")
        pdf.set_subject("CE 传导骚扰测试 · 模拟测试（非正式报告）" if is_simulated else "CE 传导骚扰 · 历史档案")
        pdf.set_author("AfroCE")
        pdf.set_creator("AfroCE")
        pdf.set_keywords("模拟测试;CE;传导骚扰" if is_simulated else "历史档案;CE;传导骚扰")
    except Exception:  # 元数据写不进去不影响正文
        pass
    return pdf


def _text_width(pdf: FPDF, text: str, size: float = BODY_SIZE) -> float:
    pdf.set_font(FONT_FAMILY, size=size)
    return float(pdf.get_string_width(text))


def _clip(pdf: FPDF, text: str, width: float, size: float = BODY_SIZE) -> str:
    if not text:
        return ""
    if _text_width(pdf, text, size) <= width:
        return text
    ellipsis = "…"
    keep = text
    while keep and _text_width(pdf, keep + ellipsis, size) > width:
        keep = keep[:-1]
    return (keep + ellipsis) if keep else ellipsis


def _wrap(pdf: FPDF, text: str, width: float, size: float = BODY_SIZE) -> list[str]:
    if not text:
        return [""]
    pdf.set_font(FONT_FAMILY, size=size)
    lines: list[str] = []
    buf = ""
    for ch in text:
        trial = buf + ch
        if not buf or pdf.get_string_width(trial) <= width:
            buf = trial
        else:
            lines.append(buf)
            buf = ch
    if buf:
        lines.append(buf)
    return lines


def _row_height(lines: int) -> float:
    if lines <= 1:
        return ROW_MIN_H
    return max(ROW_MIN_H, ROW_PAD * 2 + lines * LINE_H)


def _blocks_height(doc: ReportDocument) -> float:
    height = 6.4 * 6
    if doc.eut.note.strip():
        height += 6.4
    if doc.waveform.status in ("missing", "corrupted"):
        height += 8.0
    if not doc.complete:
        height += 14.0
    if doc.issues:
        height += 5.5 + 5.0 * min(len(doc.issues), 6)
        if len(doc.issues) > 6:
            height += 5.0
    return height


def _table_top(page_no: int, doc: ReportDocument) -> float:
    base = MARGIN_TOP + HEADER_H
    if page_no == 1:
        chart_space = CHART_SLOT_H if doc.waveform.status == "available" else 0.0
        return base + _blocks_height(doc) + chart_space + 1.0
    return base + 2.0


def _compute_plan(pdf: FPDF, doc: ReportDocument) -> tuple[_Plan, list[int]]:
    reason_width = next(width for key, _, width in COLUMNS if key == "reason") - 2.0
    bottom = pdf.h - MARGIN_BOTTOM
    plan = _Plan()
    line_counts: list[int] = []
    page_no = 1
    current = ReportPage(
        pageNo=1, pageType="points_with_waveform" if doc.waveform.status == "available" else "points"
    )
    y = _table_top(1, doc) + GROUP_H + HEAD_H
    rows_on_page = 0

    for row in doc.rows:
        lines = max(1, len(_wrap(pdf, row.reason, reason_width)))
        line_counts.append(lines)
        height = _row_height(lines)
        if y + height > bottom and rows_on_page > 0:
            current.rowCount = rows_on_page
            plan.pages.append(current)
            plan.page_rows.append([])
            page_no += 1
            current = ReportPage(pageNo=page_no)
            y = _table_top(page_no, doc) + GROUP_H + HEAD_H
            rows_on_page = 0
        y += height
        rows_on_page += 1

    current.rowCount = rows_on_page
    plan.pages.append(current)
    plan.page_rows.append([])

    # 每页的行归属
    idx = 0
    for page_index, page in enumerate(plan.pages):
        count = page.rowCount
        chunk = doc.rows[idx : idx + count]
        plan.page_rows[page_index] = list(chunk)
        if chunk:
            page.firstOrder = chunk[0].order
            page.lastOrder = chunk[-1].order
        idx += count
    if not plan.pages:
        plan.pages.append(ReportPage(pageNo=1))
        plan.page_rows.append([])

    return plan, line_counts


def plan_pagination(doc: ReportDocument) -> ReportPagination:
    """只测量不落笔：给预览接口返回与 PDF 一致的分页计划。"""
    pdf = _make_pdf()
    plan, line_counts = _compute_plan(pdf, doc)
    for row, lines in zip(doc.rows, line_counts):
        row.lines = lines
    body_rows = [p.rowCount for p in plan.pages[1:] if p.pageType == "points"]
    return plan.as_pagination(max(body_rows) if body_rows else plan.pages[0].rowCount)


def _draw_watermark(pdf: FPDF) -> None:
    width, height = pdf.w, pdf.h
    with pdf.rotation(45, x=width / 2, y=height / 2):
        pdf.set_font(FONT_FAMILY, size=46)
        pdf.set_text_color(*WATERMARK_GRAY)
        text = "模拟测试"
        text_width = pdf.get_string_width(text)
        pdf.text(width / 2 - text_width / 2, height / 2 - 4, text)
    pdf.set_text_color(0, 0, 0)


def _draw_page_header(pdf: FPDF, doc: ReportDocument, header: ReportHeader) -> None:
    pdf.set_xy(MARGIN_X, MARGIN_TOP)
    pdf.set_font(FONT_FAMILY, size=14)
    pdf.set_text_color(20, 30, 40)
    pdf.cell(150, 7, _clip(pdf, header.company or "AfroCE", 149, 14), align="L")

    pdf.set_font(FONT_FAMILY, size=7.4)
    pdf.set_text_color(*MUTED)
    pdf.set_xy(MARGIN_X, MARGIN_TOP + 7.4)
    subtitle = f"记录编号 {doc.recordId} · 保存时间 {doc.createdAt} · {doc.sourceLabel} · 检波 {doc.detectorsLabel}"
    pdf.cell(155, 4.6, _clip(pdf, subtitle, 153, 7.4), align="L")

    # 醒目模拟标识（每页右上角）
    badge_w = 30.0
    badge_x = pdf.w - MARGIN_X - badge_w
    badge_y = MARGIN_TOP - 0.4
    pdf.set_draw_color(*SIM_RED)
    pdf.set_line_width(0.6)
    pdf.rect(badge_x, badge_y, badge_w, 9.0)
    pdf.set_text_color(*SIM_RED)
    pdf.set_font(FONT_FAMILY, size=9.5)
    pdf.set_xy(badge_x, badge_y + 1.3)
    pdf.cell(badge_w, 6.2, doc.watermark, align="C")
    pdf.set_line_width(0.2)
    pdf.set_draw_color(*BORDER)
    pdf.set_text_color(0, 0, 0)

    pdf.line(MARGIN_X, MARGIN_TOP + 12.5, pdf.w - MARGIN_X, MARGIN_TOP + 12.5)
    pdf.set_font(FONT_FAMILY, size=12)
    pdf.set_xy(MARGIN_X, MARGIN_TOP + 14)
    pdf.cell(TABLE_W, 8, "Conducted Emission Measurement Report", align="C")


def _kv_row(pdf: FPDF, y: float, pairs: list[tuple[str, str]]) -> float:
    """一行两列「标签：值」，返回本行高度。"""
    col_w = TABLE_W / 2
    pdf.set_fill_color(*HEAD_FILL)
    for i, (label, value) in enumerate(pairs):
        x = MARGIN_X + i * col_w
        pdf.rect(x, y, 18, 6.4, style="DF")
        pdf.rect(x + 18, y, col_w - 18, 6.4)
        pdf.set_font(FONT_FAMILY, size=7.4)
        pdf.set_text_color(*MUTED)
        pdf.set_xy(x, y)
        pdf.cell(18, 5.6, label, align="L")
        pdf.set_text_color(20, 30, 40)
        pdf.set_xy(x + 18, y)
        pdf.cell(col_w - 18, 5.6, _clip(pdf, value, col_w - 20), align="L")
    pdf.set_text_color(0, 0, 0)
    return 6.4


def _draw_blocks(pdf: FPDF, doc: ReportDocument) -> float:
    y = MARGIN_TOP + HEADER_H
    eut = doc.eut
    stats = (
        f"共 {doc.totalPoints} 点 · 完成 {doc.completedPoints} · 失败 {doc.failedPoints}"
        f" · 取消 {doc.cancelledPoints} · 未测 {doc.notMeasuredPoints}"
    )
    y += _kv_row(pdf, y, [("记录编号", doc.recordId), ("保存时间", doc.createdAt)])
    y += _kv_row(pdf, y, [("来源", doc.sourceLabel), ("检波方式", doc.detectorsLabel)])
    y += _kv_row(pdf, y, [("产品", eut.product or "—"), ("型号", eut.model or "—")])
    y += _kv_row(pdf, y, [("线缆/工况", eut.line or "—"), ("终测状态", doc.finalStatusLabel)])
    y += _kv_row(pdf, y, [
        ("限值 A", doc.limitAName.removeprefix("限值 A ") or "—"),
        ("限值 B", doc.limitBName.removeprefix("限值 B ") or "—"),
    ])
    y += _kv_row(pdf, y, [("测点统计", stats), ("预扫任务", doc.prescanTaskId or "—")])
    if eut.note.strip():
        y += _kv_row(pdf, y, [("备注", eut.note.strip()), ("", "")])

    if doc.waveform.status in ("missing", "corrupted"):
        is_corrupted = doc.waveform.status == "corrupted"
        pdf.set_fill_color(*(254, 242, 242) if is_corrupted else (248, 250, 252))
        pdf.set_draw_color(*(FAIL_RED if is_corrupted else BORDER))
        pdf.rect(MARGIN_X, y + 0.6, TABLE_W, 6.4, style="DF")
        pdf.set_font(FONT_FAMILY, size=7.4)
        pdf.set_text_color(*(FAIL_RED if is_corrupted else MUTED))
        pdf.set_xy(MARGIN_X + 3, y + 1.3)
        notice_text = doc.waveform.notice or ("历史波形快照损坏，波形不可用" if is_corrupted else "该记录未保存波形")
        pdf.cell(TABLE_W - 6, 5.0, _clip(pdf, f"预扫波形：{notice_text}", TABLE_W - 6, 7.4), align="L")
        pdf.set_text_color(0, 0, 0)
        pdf.set_draw_color(*BORDER)
        y += 8.0

    if not doc.complete:
        box_h = 11.0
        pdf.set_fill_color(253, 240, 240)
        pdf.set_draw_color(*FAIL_RED)
        pdf.set_line_width(0.5)
        pdf.rect(MARGIN_X, y + 1.0, TABLE_W, box_h, style="DF")
        pdf.set_line_width(0.2)
        pdf.set_text_color(*FAIL_RED)
        pdf.set_font(FONT_FAMILY, size=10)
        pdf.set_xy(MARGIN_X + 3, y + 1.8)
        pdf.cell(40, 6.0, doc.incompleteTitle or "测量未完成", align="L")
        pdf.set_font(FONT_FAMILY, size=7.6)
        pdf.set_text_color(120, 24, 24)
        pdf.set_xy(MARGIN_X + 44, y + 2.0)
        pdf.cell(TABLE_W - 50, 5.6, _clip(pdf, doc.incompleteSummary, TABLE_W - 50, 7.6), align="L")
        pdf.set_text_color(0, 0, 0)
        pdf.set_draw_color(*BORDER)
        y += 14.0

    if doc.issues:
        pdf.set_font(FONT_FAMILY, size=8)
        pdf.set_text_color(20, 30, 40)
        pdf.set_xy(MARGIN_X, y + 0.6)
        pdf.cell(60, 5.0, f"未完成测点（共 {len(doc.issues)} 条）", align="L")
        y += 5.5
        pdf.set_font(FONT_FAMILY, size=7.2)
        for issue in doc.issues[:6]:
            pdf.set_text_color(*MUTED)
            pdf.set_xy(MARGIN_X, y)
            pdf.cell(14, 5.0, f"#{issue.order}", align="L")
            pdf.set_xy(MARGIN_X + 14, y)
            pdf.cell(22, 5.0, f"{issue.freqLabel} MHz", align="L")
            pdf.set_text_color(*FAIL_RED if issue.kind != "not_measured" else (150, 110, 20))
            pdf.set_xy(MARGIN_X + 36, y)
            pdf.cell(16, 5.0, issue.kindLabel, align="L")
            pdf.set_text_color(30, 40, 50)
            pdf.set_xy(MARGIN_X + 52, y)
            pdf.cell(TABLE_W - 52, 5.0, _clip(pdf, issue.reason, TABLE_W - 52, 7.2), align="L")
            y += 5.0
        if len(doc.issues) > 6:
            pdf.set_text_color(*MUTED)
            pdf.set_xy(MARGIN_X, y)
            pdf.cell(TABLE_W, 5.0, f"…… 其余 {len(doc.issues) - 6} 条未完成原因见下方明细「未完成原因」列", align="L")
            y += 5.0
    pdf.set_text_color(0, 0, 0)
    pdf.set_draw_color(*BORDER)
    return y


def _draw_table_header(pdf: FPDF, y0: float) -> float:
    # 分组头
    pdf.set_fill_color(*GROUP_FILL)
    pdf.set_text_color(30, 40, 50)
    pdf.set_font(FONT_FAMILY, size=7.2)
    groups = [
        ("序号", 0, 1),
        ("频率 MHz", 1, 1),
        ("预扫标点 (dBμV / dB)", 2, 4),
        ("QP 终测 (dBμV / dB)", 6, 4),
        ("AVG 终测 (dBμV / dB)", 10, 4),
        ("状态", 14, 1),
    ]
    for label, start, span in groups:
        x = MARGIN_X + sum(w for _, _, w in COLUMNS[:start])
        w = sum(w for _, _, w in COLUMNS[start : start + span])
        pdf.rect(x, y0, w, GROUP_H, style="DF")
        pdf.set_xy(x, y0 + 0.9)
        pdf.cell(w, GROUP_H - 1.8, label, align="C")

    y1 = y0 + GROUP_H
    pdf.set_fill_color(*HEAD_FILL)
    x = MARGIN_X
    for _, label, width in COLUMNS:
        pdf.rect(x, y1, width, HEAD_H, style="DF")
        pdf.set_xy(x, y1 + 1.4)
        pdf.set_font(FONT_FAMILY, size=HEAD_SIZE)
        pdf.cell(width, HEAD_H - 2.8, label, align="C")
        x += width
    pdf.set_text_color(0, 0, 0)
    return y1 + HEAD_H


def _draw_row(pdf: FPDF, row: ReportPointRow, y: float, height: float) -> None:
    cells = [
        (str(row.order), "C"),
        (row.freqLabel, "C"),
        (f"{row.prescan.readingDb:.2f}" if row.prescan.readingDb is not None else "—", "C"),
        (f"{row.prescan.limitDb:.2f}" if row.prescan.limitDb is not None else "—", "C"),
        (f"{row.prescan.marginDb:+.2f}" if row.prescan.marginDb is not None else "—", "C"),
        (row.prescan.verdictLabel, "C"),
        (f"{row.qp.readingDb:.2f}" if row.qp.readingDb is not None else "—", "C"),
        (f"{row.qp.limitDb:.2f}" if row.qp.limitDb is not None else "—", "C"),
        (f"{row.qp.marginDb:+.2f}" if row.qp.marginDb is not None else "—", "C"),
        (row.qp.verdictLabel, "C"),
        (f"{row.avg.readingDb:.2f}" if row.avg.readingDb is not None else "—", "C"),
        (f"{row.avg.limitDb:.2f}" if row.avg.limitDb is not None else "—", "C"),
        (f"{row.avg.marginDb:+.2f}" if row.avg.marginDb is not None else "—", "C"),
        (row.avg.verdictLabel, "C"),
    ]
    pdf.set_font(FONT_FAMILY, size=BODY_SIZE)
    x = MARGIN_X
    for idx, (text, align) in enumerate(cells):
        width = COLUMNS[idx][2]
        red = text in ("超限", "失败") or text == "取消"
        pdf.set_text_color(*(FAIL_RED if red else (25, 35, 45)))
        pdf.rect(x, y, width, height)
        pdf.set_xy(x, y + (height - 4.4) / 2)
        pdf.cell(width, 4.4, _clip(pdf, text, width - 1.2), align=align)
        x += width

    reason_width = COLUMNS[-1][2]
    pdf.set_text_color(70, 80, 90)
    pdf.rect(x, y, reason_width, height)
    lines = _wrap(pdf, row.reason, reason_width - 2.0)
    if len(lines) == 1:
        pdf.set_xy(x, y + (height - 4.4) / 2)
        pdf.cell(reason_width, 4.4, _clip(pdf, lines[0], reason_width - 1.6), align="L")
    else:
        for i, line in enumerate(lines):
            pdf.set_xy(x, y + ROW_PAD + i * LINE_H)
            pdf.cell(reason_width, LINE_H, line, align="L")
    pdf.set_text_color(0, 0, 0)
    pdf.set_draw_color(*BORDER)


def _draw_footer(pdf: FPDF, doc: ReportDocument, page_no: int, total_pages: int) -> None:
    y = pdf.h - MARGIN_BOTTOM + 2.0
    pdf.set_draw_color(*BORDER)
    pdf.line(MARGIN_X, y - 1.6, pdf.w - MARGIN_X, y - 1.6)
    pdf.set_font(FONT_FAMILY, size=7.2)
    pdf.set_text_color(*SIM_RED)
    pdf.set_xy(MARGIN_X, y)
    pdf.cell(60, 4.6, watermarked_footer_text(doc), align="L")
    pdf.set_text_color(*MUTED)
    pdf.set_xy(MARGIN_X + 60, y)
    pdf.cell(86, 4.6, f"生成时间 {doc.generatedAt}", align="L")
    pdf.set_xy(pdf.w - MARGIN_X - 40, y)
    pdf.cell(40, 4.6, f"第 {page_no} / {total_pages} 页", align="R")
    pdf.set_text_color(0, 0, 0)


def _draw_waveform(
    pdf: FPDF,
    y: float,
    doc: ReportDocument,
    waveform: SimRecordWaveformResponse | None,
    detail_points: Sequence[FinalPointResult] | None,
) -> None:
    if waveform is None:
        pdf.set_fill_color(254, 242, 242)
        pdf.set_draw_color(*FAIL_RED)
        pdf.rect(MARGIN_X, y + 8.0, TABLE_W, 24.0, style="DF")
        pdf.set_font(FONT_FAMILY, size=10)
        pdf.set_text_color(*FAIL_RED)
        pdf.set_xy(MARGIN_X + 6, y + 14.0)
        pdf.cell(
            TABLE_W - 12,
            8.0,
            _clip(pdf, doc.waveform.notice or "波形不可用：未能读取预扫波形快照", TABLE_W - 12, 10),
            align="L",
        )
        pdf.set_text_color(0, 0, 0)
        pdf.set_draw_color(*BORDER)
        return
    try:
        png_bytes = render_report_waveform_png(waveform, detail_points=detail_points)
        pdf.image(BytesIO(png_bytes), x=MARGIN_X, y=y, w=TABLE_W, h=CHART_H, keep_aspect_ratio=True)
    except Exception as exc:
        pdf.set_fill_color(254, 242, 242)
        pdf.set_draw_color(*FAIL_RED)
        pdf.rect(MARGIN_X, y + 8.0, TABLE_W, 24.0, style="DF")
        pdf.set_font(FONT_FAMILY, size=10)
        pdf.set_text_color(*FAIL_RED)
        pdf.set_xy(MARGIN_X + 6, y + 14.0)
        pdf.cell(TABLE_W - 12, 8.0, _clip(pdf, f"波形不可用：{exc}", TABLE_W - 12, 10), align="L")
        pdf.set_text_color(0, 0, 0)
        pdf.set_draw_color(*BORDER)


ARCHIVE_COLUMNS = (12, 23, 15, 25, 23, 22, 20, 50)


def _archive_cells(pdf, y, height, values, heading=False):
    pdf.set_font(FONT_FAMILY, size=7.4)
    pdf.set_fill_color(*HEAD_FILL)
    pdf.set_draw_color(*BORDER)
    x = MARGIN_X
    for width, value in zip(ARCHIVE_COLUMNS, values):
        pdf.set_xy(x, y)
        pdf.cell(width, height, _clip(pdf, str(value), width - 2, 7.4),
                 border=1, align="C", fill=heading)
        x += width


def _draw_archive_table_header(pdf, y):
    height = GROUP_H + HEAD_H
    _archive_cells(pdf, y, height, ("序号", "频率 MHz", "检波", "实际值 dBμV",
                                   "限值 dBμV", "余量 dB", "判定", "备注"), True)
    return y + height


def _draw_archive_row(pdf, row, y, height):
    cell = row.prescan
    numbers = [f"{val:.2f}" if val is not None else "—"
               for val in (cell.readingDb, cell.limitDb, cell.marginDb)]
    _archive_cells(pdf, y, height, (row.order, row.freqLabel, row.statusLabel, *numbers, cell.verdictLabel, row.reason))


def render_pdf(
    doc: ReportDocument,
    waveform: SimRecordWaveformResponse | None = None,
    detail_points: Sequence[FinalPointResult] | None = None,
    header: ReportHeader | None = None,
) -> bytes:
    return render_pdf_batch([(doc, waveform, detail_points)], header)


def render_pdf_batch(entries, header: ReportHeader | None = None) -> bytes:
    pdf = _make_pdf(entries[0][0].isSimulated)
    header = header or ReportHeader()
    plans = []
    for doc, waveform, detail_points in entries:
        plan, line_counts = _compute_plan(pdf, doc)
        for row, lines in zip(doc.rows, line_counts):
            row.lines = lines
        plans.append((doc, waveform, detail_points, plan))
    total_pages = sum(len(plan.pages) for _, _, _, plan in plans)
    page_offset = 0
    for doc, waveform, detail_points, plan in plans:
        _draw_document(pdf, header, doc, waveform, detail_points, plan, page_offset, total_pages)
        page_offset += len(plan.pages)
    return bytes(pdf.output())


def _draw_document(pdf, header, doc, waveform, detail_points, plan, page_offset, total_pages):
    for page_index, page in enumerate(plan.pages, start=1):
        pdf.add_page()
        if doc.isSimulated:
            _draw_watermark(pdf)
        _draw_page_header(pdf, doc, header)
        if page.pageType == "points_with_waveform":
            _draw_blocks(pdf, doc)
            _draw_waveform(pdf, _table_top(1, doc) - CHART_SLOT_H + 1, doc, waveform, detail_points)
        elif page_index == 1:
            _draw_blocks(pdf, doc)
        y = (_draw_archive_table_header(pdf, _table_top(page_index, doc)) if not doc.isSimulated
             else _draw_table_header(pdf, _table_top(page_index, doc)))
        for row in plan.page_rows[page_index - 1]:
            height = _row_height(row.lines)
            if doc.isSimulated:
                _draw_row(pdf, row, y, height)
            else:
                _draw_archive_row(pdf, row, y, height)
            y += height
        _draw_footer(pdf, doc, page_offset + page_index, total_pages)
        contact = " · ".join(value for value in [header.site, header.address, header.tel, header.engineer] if value)
        if contact:
            pdf.set_font(FONT_FAMILY, size=6.5)
            pdf.set_xy(MARGIN_X, pdf.h - 7)
            pdf.cell(TABLE_W, 4, _clip(pdf, contact, TABLE_W - 2, 6.5), align="L")
