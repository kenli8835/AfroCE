"""已保存模拟记录的报告快照构建。

预览接口（JSON）与 PDF 导出共用同一份 ReportDocument：数据、判定、分页计划都只算一次，
保证「屏幕上看到的」和「导出的 PDF」逐行一致。
"""
from __future__ import annotations

from datetime import datetime

from .schemas import (
    FinalPointResult,
    ReportDetectorCell,
    ReportDocument,
    ReportEut,
    ReportIssue,
    ReportPage,
    ReportPagination,
    ReportPointRow,
    ReportWaveformInfo,
    SavedSimRecordDetail,
)

WATERMARK_TEXT = "模拟测试"
REPORT_TITLE = "CE 传导骚扰测试 · 模拟测试报告"
INCOMPLETE_TITLE = "测量未完成"

SOURCE_LABELS = {"offline": "离线模拟", "service": "服务模拟"}
DETECTOR_LABELS = {"qp_avg": "QP + AVG", "qp": "仅 QP", "avg": "仅 AVG"}
FINAL_STATUS_LABELS = {
    "running": "模拟终测进行中",
    "completed": "模拟终测已完成",
    "partial_failed": "部分测点失败",
    "cancelled": "已取消",
    "failed": "终测失败",
}
POINT_STATUS_LABELS = {
    "pending": "未测",
    "measuring": "测量中",
    "completed": "完成",
    "failed": "失败",
    "cancelled": "取消",
}
# 未完成清单里的分类标签：kind 用判定口径（not_measured 不是测点状态）
ISSUE_KIND_LABELS = {
    "failed": "失败",
    "cancelled": "取消",
    "not_measured": "未测",
}
VERDICT_LABELS = {
    "pass": "合格",
    "fail": "超限",
    "not_selected": "未选测",
    "not_measured": "未测",
    "failed": "失败",
    "cancelled": "取消",
    "unknown": "—",
}


def watermarked_footer_text(doc: ReportDocument) -> str:
    """页脚固定提示：每一页都要能一眼看出这是模拟测试。"""
    return f"{doc.watermark} · 非正式报告"


def freq_label(freq_hz: float) -> str:
    """MHz，4 位小数去尾零：150 kHz -> 0.15，1 GHz -> 1000。"""
    return f"{freq_hz / 1_000_000:.4f}".rstrip("0").rstrip(".") or "0"


def db_label(value: float | None, signed: bool = False) -> str:
    if value is None:
        return "—"
    return f"{value:+.2f}" if signed else f"{value:.2f}"


def _verdict(passed: bool | None, status: str, selected: bool, reading: float | None) -> str:
    if not selected:
        return "not_selected"
    if status == "failed":
        return "failed"
    if status == "cancelled":
        return "cancelled"
    if status in ("pending", "measuring"):
        return "not_measured"
    if reading is None or passed is None:
        return "unknown"
    return "pass" if passed else "fail"


def _cell(
    *,
    selected: bool,
    reading: float | None,
    limit: float | None,
    margin: float | None,
    passed: bool | None,
    status: str,
) -> ReportDetectorCell:
    verdict = _verdict(passed, status, selected, reading)
    return ReportDetectorCell(
        selected=selected,
        readingDb=None if not selected else reading,
        limitDb=None if not selected else limit,
        marginDb=None if not selected else margin,
        passed=None if not selected else passed,
        verdict=verdict,  # type: ignore[arg-type]
        verdictLabel=VERDICT_LABELS[verdict],
    )


def _issue(kind: str, order: int, freq: str, reason: str) -> ReportIssue:
    return ReportIssue(
        order=order,
        freqLabel=freq,
        kind=kind,
        kindLabel=ISSUE_KIND_LABELS.get(kind, POINT_STATUS_LABELS.get(kind, kind)),
        reason=reason,
    )


def _row_reason(point: FinalPointResult) -> str:
    if point.status == "failed":
        return (point.error or "").strip() or "测点失败（未返回失败原因）"
    if point.status == "cancelled":
        return (point.error or "").strip() or "测点测量已取消"
    if point.status in ("pending", "measuring"):
        return "未开始测量"
    return ""


def build_report_document(
    detail: SavedSimRecordDetail,
    generated_at: datetime | None = None,
    waveform_info: ReportWaveformInfo | None = None,
) -> ReportDocument:
    detectors = detail.detectors
    qp_selected = detectors in ("qp_avg", "qp")
    avg_selected = detectors in ("qp_avg", "avg")

    rows: list[ReportPointRow] = []
    issues: list[ReportIssue] = []
    completed = failed = cancelled = not_measured = 0

    for order, point in enumerate(detail.points, start=1):
        freq = freq_label(point.freqHz)
        if point.status == "completed":
            completed += 1
        elif point.status == "failed":
            failed += 1
        elif point.status == "cancelled":
            cancelled += 1
        else:
            not_measured += 1

        reason = _row_reason(point)
        if point.status in ("failed", "cancelled"):
            issues.append(_issue(point.status, order, freq, reason))
        elif point.status in ("pending", "measuring"):
            issues.append(_issue("not_measured", order, freq, reason))

        rows.append(
            ReportPointRow(
                order=order,
                markerId=point.markerId,
                freqHz=point.freqHz,
                freqLabel=freq,
                prescan=_cell(
                    selected=True,
                    reading=point.prescanReadingDb,
                    limit=point.prescanLimitDb,
                    margin=point.prescanMarginDb,
                    passed=point.prescanPass,
                    status="completed",
                ),
                qp=_cell(
                    selected=qp_selected,
                    reading=point.qpDb,
                    limit=point.qpLimitDb,
                    margin=point.qpMarginDb,
                    passed=point.qpPass,
                    status=point.status,
                ),
                avg=_cell(
                    selected=avg_selected,
                    reading=point.avgDb,
                    limit=point.avgLimitDb,
                    margin=point.avgMarginDb,
                    passed=point.avgPass,
                    status=point.status,
                ),
                status=point.status,
                statusLabel=POINT_STATUS_LABELS.get(point.status, point.status),
                reason=reason,
            )
        )

    total = len(detail.points)
    complete = (
        detail.finalStatus == "completed"
        and failed == 0
        and cancelled == 0
        and not_measured == 0
    )

    summary_parts: list[str] = []
    if not complete:
        final_label = FINAL_STATUS_LABELS.get(detail.finalStatus, detail.finalStatus)
        if detail.finalStatus != "completed":
            summary_parts.append(f"终测状态「{final_label}」")
        if failed:
            summary_parts.append(f"失败 {failed} 点")
        if cancelled:
            summary_parts.append(f"取消 {cancelled} 点")
        if not_measured:
            summary_parts.append(f"未测 {not_measured} 点")
        if not summary_parts:
            summary_parts.append("测点未全部完成")
    incomplete_summary = (
        "；".join(summary_parts) + f"（共 {total} 个测点）" if not complete else ""
    )

    resolved_waveform = waveform_info or (
        ReportWaveformInfo(
            status="available",
            pointCount=detail.waveformMeta.pointCount if detail.waveformMeta else 0,
            totalPoints=detail.waveformMeta.totalPoints if detail.waveformMeta else 0,
            prescanStatus=detail.waveformMeta.prescanStatus if detail.waveformMeta else "",
            prescanComplete=detail.waveformMeta.prescanComplete if detail.waveformMeta else False,
            hasPk=detail.waveformMeta.hasPk if detail.waveformMeta else False,
            hasAvg=detail.waveformMeta.hasAvg if detail.waveformMeta else False,
            hasQp=detail.waveformMeta.hasQp if detail.waveformMeta else False,
            chartUrl=f"/api/v1/sim-records/{detail.recordId}/report-chart.png",
        )
        if detail.hasWaveform
        else ReportWaveformInfo(status="missing", notice="该记录未保存波形")
    )

    stamp = generated_at or datetime.now().astimezone()
    return ReportDocument(
        recordId=detail.recordId,
        title=REPORT_TITLE,
        watermark=WATERMARK_TEXT,
        modeLabel=detail.modeLabel,
        sourceMode=detail.sourceMode,
        sourceLabel=SOURCE_LABELS.get(detail.sourceMode, detail.sourceMode),
        prescanTaskId=detail.prescanTaskId,
        finalTaskId=detail.finalTaskId,
        detectors=detectors,
        detectorsLabel=DETECTOR_LABELS.get(detectors, detectors),
        finalStatus=detail.finalStatus,
        finalStatusLabel=FINAL_STATUS_LABELS.get(detail.finalStatus, detail.finalStatus),
        createdAt=detail.createdAt,
        eut=ReportEut(
            product=detail.eutProduct,
            model=detail.eutModel,
            line=detail.eutLine,
            note=detail.eutNote,
        ),
        limitAName=detail.limitAName,
        limitBName=detail.limitBName,
        totalPoints=total,
        completedPoints=completed,
        failedPoints=failed,
        cancelledPoints=cancelled,
        notMeasuredPoints=not_measured,
        complete=complete,
        incompleteTitle="" if complete else INCOMPLETE_TITLE,
        incompleteSummary=incomplete_summary,
        issues=issues,
        rows=rows,
        pagination=ReportPagination(
            pageCount=1,
            rowsPerFullPage=0,
            pages=[ReportPage(pageNo=1, firstOrder=1 if rows else None, lastOrder=total or None, rowCount=total)],
        ),
        waveform=resolved_waveform,
        generatedAt=stamp.strftime("%Y-%m-%d %H:%M:%S"),
    )
