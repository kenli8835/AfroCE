"""后端共享预扫波形图渲染器（用于报告预览 PNG 与 PDF 嵌入）。"""
from __future__ import annotations

import base64
from io import BytesIO
import math
import struct
import sys
from typing import Any, Sequence

from PIL import Image, ImageDraw, ImageFont

from .report_font import resolve_report_font
from .schemas import FinalPointResult, SimRecordWaveformResponse

IMG_W = 1662
IMG_H = 996

PLOT_L = 108
PLOT_R = 1612
PLOT_T = 92
PLOT_B = 900
PLOT_W = PLOT_R - PLOT_L
PLOT_H = PLOT_B - PLOT_T

COLOR_BG = (255, 255, 255)
COLOR_PLOT_BG = (251, 253, 254)
COLOR_GRID = (224, 230, 236)
COLOR_AXIS = (90, 102, 114)
COLOR_TEXT = (24, 34, 44)
COLOR_MUTED = (96, 108, 120)
COLOR_PK = (29, 78, 216)
COLOR_AVG = (4, 120, 87)
COLOR_QP = (217, 119, 6)
COLOR_LIM_A = (220, 38, 38)
COLOR_LIM_B = (147, 51, 234)
COLOR_MARKER = (15, 118, 110)
COLOR_SIM_RED = (176, 32, 32)
COLOR_UNCOLLECTED_BG = (244, 246, 248)

_FREQ_TICKS: tuple[tuple[float, str], ...] = (
    (9_000.0, "9k"),
    (15_000.0, "15k"),
    (30_000.0, "30k"),
    (50_000.0, "50k"),
    (100_000.0, "100k"),
    (150_000.0, "150k"),
    (200_000.0, "200k"),
    (300_000.0, "300k"),
    (500_000.0, "500k"),
    (1_000_000.0, "1M"),
    (2_000_000.0, "2M"),
    (3_000_000.0, "3M"),
    (5_000_000.0, "5M"),
    (10_000_000.0, "10M"),
    (20_000_000.0, "20M"),
    (30_000_000.0, "30M"),
)


def _load_font(size: int) -> ImageFont.FreeTypeFont:
    font_path = resolve_report_font()
    return ImageFont.truetype(str(font_path), size=size)


def _unpack_trace_b64(
    trace_b64: str, point_count: int
) -> tuple[Sequence[float], Sequence[float], Sequence[float], Sequence[float]]:
    raw = base64.b64decode(trace_b64.encode("ascii"))
    if sys.byteorder == "little":
        mv = memoryview(raw).cast("d")
        return (
            mv[0:point_count],
            mv[point_count : point_count * 2],
            mv[point_count * 2 : point_count * 3],
            mv[point_count * 3 : point_count * 4],
        )
    unpacked = struct.unpack(f"<{point_count * 4}d", raw)
    return (
        unpacked[0:point_count],
        unpacked[point_count : point_count * 2],
        unpacked[point_count * 2 : point_count * 3],
        unpacked[point_count * 3 : point_count * 4],
    )


def _extract_limit_segments(
    limit_spec: dict[str, Any], slot: str
) -> list[dict[str, float | str]]:
    curve_key = "curveA" if slot == "A" else "curveB"
    curve = limit_spec.get(curve_key)
    if isinstance(curve, dict) and isinstance(curve.get("segments"), list):
        return [
            {
                "f0Hz": float(seg["f0Hz"]),
                "f1Hz": float(seg["f1Hz"]),
                "val0": float(seg["val0"]),
                "val1": float(seg["val1"]),
                "interp": str(seg.get("interp", "LOG")),
            }
            for seg in curve["segments"]
            if isinstance(seg, dict)
        ]

    segments = limit_spec.get("segments")
    if not isinstance(segments, list):
        return []
    k0 = "limitA0" if slot == "A" else "limitB0"
    k1 = "limitA1" if slot == "A" else "limitB1"
    return [
        {
            "f0Hz": float(seg["f0Hz"]),
            "f1Hz": float(seg["f1Hz"]),
            "val0": float(seg[k0]),
            "val1": float(seg[k1]),
            "interp": str(seg.get("interp", "LOG")),
        }
        for seg in segments
        if isinstance(seg, dict)
    ]


def _x_of_freq(freq_hz: float, log_min: float, log_span: float) -> float:
    f = max(1.0, float(freq_hz))
    return PLOT_L + ((math.log10(f) - log_min) / log_span) * PLOT_W


def _y_of_db(db_val: float, y_min: float, y_span: float) -> float:
    return PLOT_B - ((float(db_val) - y_min) / y_span) * PLOT_H


def _draw_dashed_line(
    draw: ImageDraw.ImageDraw,
    p0: tuple[float, float],
    p1: tuple[float, float],
    color: tuple[int, int, int],
    width: int = 2,
    dash: int = 12,
    gap: int = 7,
) -> None:
    dx = p1[0] - p0[0]
    dy = p1[1] - p0[1]
    dist = math.hypot(dx, dy)
    if dist < 1.0:
        draw.line([p0, p1], fill=color, width=width)
        return
    ux, uy = dx / dist, dy / dist
    pos = 0.0
    while pos < dist:
        end = min(dist, pos + dash)
        draw.line(
            [(p0[0] + ux * pos, p0[1] + uy * pos), (p0[0] + ux * end, p0[1] + uy * end)],
            fill=color,
            width=width,
        )
        pos += dash + gap


def _draw_trace_envelope(
    draw: ImageDraw.ImageDraw,
    freq_seq: Sequence[float],
    val_seq: Sequence[float],
    point_count: int,
    log_min: float,
    log_span: float,
    y_min: float,
    y_span: float,
    color: tuple[int, int, int],
    line_width: int = 2,
) -> None:
    """像素列 min-max 包络绘制：遇 NaN 立即断开，同像素列保留窄峰。"""
    cur_col: int | None = None
    first_y = 0.0
    min_y = 0.0
    max_y = 0.0
    last_y = 0.0
    prev_end: tuple[int, float] | None = None

    def _flush() -> None:
        nonlocal prev_end
        if cur_col is None:
            return
        if prev_end is not None:
            draw.line([(prev_end[0], prev_end[1]), (cur_col, first_y)], fill=color, width=line_width)
        if abs(max_y - min_y) >= 0.6:
            draw.line([(cur_col, min_y), (cur_col, max_y)], fill=color, width=line_width)
        elif prev_end is None:
            draw.ellipse(
                [(cur_col - 1.5, first_y - 1.5), (cur_col + 1.5, first_y + 1.5)],
                fill=color,
            )
        prev_end = (cur_col, last_y)

    for i in range(point_count):
        v = float(val_seq[i])
        f = float(freq_seq[i])
        if not math.isfinite(v) or not math.isfinite(f) or f <= 0.0:
            _flush()
            cur_col = None
            prev_end = None
            continue
        col = int(round(_x_of_freq(f, log_min, log_span)))
        col = max(PLOT_L, min(PLOT_R, col))
        y = max(float(PLOT_T), min(float(PLOT_B), _y_of_db(v, y_min, y_span)))
        if cur_col is None:
            cur_col = col
            first_y = min_y = max_y = last_y = y
        elif col == cur_col:
            if y < min_y:
                min_y = y
            if y > max_y:
                max_y = y
            last_y = y
        else:
            _flush()
            cur_col = col
            first_y = min_y = max_y = last_y = y
    _flush()


def _draw_limit_curve(
    draw: ImageDraw.ImageDraw,
    segs: list[dict[str, float | str]],
    log_min: float,
    log_span: float,
    y_min: float,
    y_span: float,
    color: tuple[int, int, int],
    dashed: bool,
) -> None:
    """绘制限值曲线（保留 LOG/LIN 插值与同频垂直阶跃）。"""
    prev_end_pt: tuple[float, float] | None = None
    prev_f1: float | None = None
    for seg in segs:
        f0 = float(seg["f0Hz"])
        f1 = float(seg["f1Hz"])
        v0 = float(seg["val0"])
        v1 = float(seg["val1"])
        interp = str(seg.get("interp", "LOG"))
        x0 = _x_of_freq(f0, log_min, log_span)
        y0 = _y_of_db(v0, y_min, y_span)
        if prev_end_pt is not None and prev_f1 is not None and abs(f0 - prev_f1) <= max(1e-3, f0 * 1e-6):
            if abs(y0 - prev_end_pt[1]) >= 0.5:
                if dashed:
                    _draw_dashed_line(draw, prev_end_pt, (x0, y0), color, width=2)
                else:
                    draw.line([prev_end_pt, (x0, y0)], fill=color, width=3)

        steps = 24 if interp == "LIN" and f1 > f0 else 1
        pts: list[tuple[float, float]] = []
        for s in range(steps + 1):
            t = s / steps
            f_cur = f0 + (f1 - f0) * t
            v_cur = v0 + (v1 - v0) * t
            pts.append((_x_of_freq(f_cur, log_min, log_span), _y_of_db(v_cur, y_min, y_span)))
        for p_a, p_b in zip(pts, pts[1:]):
            if dashed:
                _draw_dashed_line(draw, p_a, p_b, color, width=2)
            else:
                draw.line([p_a, p_b], fill=color, width=3)
        prev_end_pt = pts[-1]
        prev_f1 = f1


def _render_archive_hd_chart(
    waveform: SimRecordWaveformResponse,
    detail_points: Sequence[FinalPointResult] | None = None,
    *,
    scale: int = 1,
) -> bytes:
    """高分辨率正式报告频谱图（默认 scale=1 为 2080×928 @ 300 DPI；独立 PNG 导出 scale=4 为 8320×3712 @ 1200 DPI）。"""
    s = max(1, min(6, int(scale)))
    w, h = 2080 * s, 928 * s
    pl, pr, pt, pb = 116 * s, 2036 * s, 52 * s, 796 * s
    pw, ph = pr - pl, pb - pt
    grid_w = max(1, (s + 1) // 2)
    trace_w = max(2, int(round(1.6 * s))) if s > 1 else 2
    lim_w = 3 * s
    frame_w = 2 * s

    def _x_of(freq_hz: float, lmin: float, lspan: float) -> float:
        t = (math.log10(max(1.0, freq_hz)) - lmin) / lspan
        return pl + max(0.0, min(1.0, t)) * pw

    def _y_of(db_val: float, ymin: float, yspan: float) -> float:
        t = (db_val - ymin) / yspan
        return pb - max(0.0, min(1.0, t)) * ph

    n = waveform.pointCount
    freq_seq, pk_seq, avg_seq, qp_seq = _unpack_trace_b64(waveform.traceB64, n)
    f_start = float(freq_seq[0]) if n > 0 else 150_000.0
    f_end_data = float(freq_seq[-1]) if n > 0 else 30_000_000.0
    limit_spec = waveform.limitSpec if isinstance(waveform.limitSpec, dict) else {}
    segs_a = _extract_limit_segments(limit_spec, "A")
    segs_b = _extract_limit_segments(limit_spec, "B")

    f_min = min([150_000.0, f_start] + [float(s["f0Hz"]) for s in segs_a + segs_b])
    f_max = max([30_000_000.0, f_end_data] + [float(s["f1Hz"]) for s in segs_a + segs_b])
    if f_max <= f_min:
        f_max = f_min * 10.0
    lmin = math.log10(max(1.0, f_min))
    lmax = math.log10(max(10.0, f_max))
    lspan = max(1e-6, lmax - lmin)

    ymin, ymax = -20.0, 80.0
    for seq in (pk_seq, avg_seq, qp_seq):
        for i in range(n):
            v = float(seq[i])
            if math.isfinite(v):
                if v < ymin + 2.0:
                    ymin = math.floor((v - 5.0) / 10.0) * 10.0
                if v > ymax - 2.0:
                    ymax = math.ceil((v + 5.0) / 10.0) * 10.0
    for seg in segs_a + segs_b:
        for kv in ("val0", "val1"):
            v = float(seg[kv])
            if v > ymax - 2.0:
                ymax = math.ceil((v + 5.0) / 10.0) * 10.0
    yspan = max(20.0, ymax - ymin)

    img = Image.new("RGB", (w, h), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    font_unit = _load_font(24 * s)
    font_tick = _load_font(22 * s)
    font_lim = _load_font(22 * s)
    font_mk = _load_font(21 * s)
    font_leg = _load_font(24 * s)

    # Grid & Y ticks
    db_val = math.ceil(ymin / 10.0) * 10.0
    while db_val <= ymax + 1e-6:
        yy = _y_of(db_val, ymin, yspan)
        draw.line([(pl, yy), (pr, yy)], fill=(229, 231, 235), width=grid_w)
        draw.text((pl - 14 * s, yy), f"{int(round(db_val))}", fill=(51, 65, 85), font=font_tick, anchor="rm")
        db_val += 10.0

    line_lbl = str(limit_spec.get("line") or "L1").strip()
    draw.text((pl, pt - 14 * s), f"dBμV · {line_lbl}", fill=(15, 23, 42), font=font_unit, anchor="lb")

    hd_ticks = (
        (150_000.0, "0.150"), (200_000.0, "0.200"), (300_000.0, "0.300"),
        (500_000.0, "0.500"), (1_000_000.0, "1.00"), (2_000_000.0, "2.00"),
        (3_000_000.0, "3.00"), (5_000_000.0, "5.00"), (10_000_000.0, "10.0"),
        (15_000_000.0, "15.0"), (20_000_000.0, "20.0"), (30_000_000.0, "30.0"),
    )
    for f_tick, f_lbl in hd_ticks:
        if f_tick < f_min * 0.99 or f_tick > f_max * 1.01:
            continue
        xx = _x_of(f_tick, lmin, lspan)
        draw.line([(xx, pt), (xx, pb)], fill=(229, 231, 235), width=grid_w)
        draw.text((xx, pb + 12 * s), f_lbl, fill=(51, 65, 85), font=font_tick, anchor="mt")
    draw.text(((pl + pr) / 2, pb + 46 * s), "(MHz)", fill=(15, 23, 42), font=font_tick, anchor="mt")

    # Frame
    draw.rectangle([pl, pt, pr, pb], outline=(148, 163, 184), width=frame_w)

    # Traces (envelope per pixel column)
    def _draw_hd_trace(val_seq: Sequence[float], color: tuple[int, int, int]) -> None:
        if n <= 0:
            return
        cur_col: int | None = None
        first_y = min_y = max_y = last_y = 0.0
        prev_end: tuple[int, float] | None = None

        def _flush() -> None:
            nonlocal prev_end
            if cur_col is None:
                return
            if prev_end is not None:
                draw.line([prev_end, (cur_col, first_y)], fill=color, width=trace_w)
            if abs(max_y - min_y) >= 0.8:
                draw.line([(cur_col, min_y), (cur_col, max_y)], fill=color, width=trace_w)
            prev_end = (cur_col, last_y)

        for i in range(n):
            v = float(val_seq[i])
            f = float(freq_seq[i])
            if not math.isfinite(v) or not math.isfinite(f) or f <= 0.0:
                _flush()
                cur_col = None
                prev_end = None
                continue
            col = max(pl, min(pr, int(round(_x_of(f, lmin, lspan)))))
            yy = max(float(pt), min(float(pb), _y_of(v, ymin, yspan)))
            if cur_col is None:
                cur_col = col
                first_y = min_y = max_y = last_y = yy
            elif col == cur_col:
                if yy < min_y:
                    min_y = yy
                if yy > max_y:
                    max_y = yy
                last_y = yy
            else:
                _flush()
                cur_col = col
                first_y = min_y = max_y = last_y = yy
        _flush()

    if n > 0:
        _draw_hd_trace(pk_seq, (29, 78, 216))
        _draw_hd_trace(avg_seq, (2, 132, 199))
        _draw_hd_trace(qp_seq, (180, 83, 9))

    # Limit curves
    def _draw_hd_lim(segs: list[dict[str, float | str]], color: tuple[int, int, int]) -> None:
        prev_pt: tuple[float, float] | None = None
        prev_f1: float | None = None
        for seg in segs:
            f0, f1 = float(seg["f0Hz"]), float(seg["f1Hz"])
            v0, v1 = float(seg["val0"]), float(seg["val1"])
            interp = str(seg.get("interp", "LOG"))
            x0, y0 = _x_of(f0, lmin, lspan), _y_of(v0, ymin, yspan)
            if prev_pt is not None and prev_f1 is not None and abs(f0 - prev_f1) <= max(1e-3, f0 * 1e-6):
                if abs(y0 - prev_pt[1]) >= 0.5:
                    draw.line([prev_pt, (x0, y0)], fill=color, width=lim_w)
            steps = 24 if interp == "LIN" and f1 > f0 else 1
            pts = [
                (_x_of(f0 + (f1 - f0) * (s_i / steps), lmin, lspan), _y_of(v0 + (v1 - v0) * (s_i / steps), ymin, yspan))
                for s_i in range(steps + 1)
            ]
            for pa, pb_pt in zip(pts, pts[1:]):
                draw.line([pa, pb_pt], fill=color, width=lim_w)
            prev_pt = pts[-1]
            prev_f1 = f1

    col_lim_a, col_lim_b = (185, 28, 28), (21, 128, 61)
    if segs_a and not limit_spec.get("missingLimitA"):
        _draw_hd_lim(segs_a, col_lim_a)
    if segs_b and not limit_spec.get("missingLimitB"):
        _draw_hd_lim(segs_b, col_lim_b)

    if not limit_spec.get("hideLimitName"):
        for segs, key, det, col in ((segs_a, "nameA", "QP", col_lim_a), (segs_b, "nameB", "AVG", col_lim_b)):
            if segs and limit_spec.get(key):
                yy = _y_of(float(segs[-1]["val1"]), ymin, yspan)
                draw.text((pr - 10 * s, max(pt + 22 * s, yy - 8 * s)), f"{limit_spec[key]} ({det})", fill=col, font=font_lim, anchor="rs")

    # Markers
    order_by_id = {pt_i.markerId: i for i, pt_i in enumerate(detail_points or (), start=1)}
    mk_r = 6 * s
    for idx, mk in enumerate(waveform.markers, start=1):
        if not isinstance(mk, dict):
            continue
        f_hz = float(mk.get("freqHz", 0.0))
        r_db = mk.get("readingDb")
        if not math.isfinite(f_hz) or f_hz <= 0.0 or r_db is None or not math.isfinite(float(r_db)):
            continue
        mx = max(float(pl), min(float(pr), _x_of(f_hz, lmin, lspan)))
        my = max(float(pt), min(float(pb), _y_of(float(r_db), ymin, yspan)))
        draw.ellipse([(mx - mk_r, my - mk_r), (mx + mk_r, my + mk_r)], fill=(12, 107, 71), outline=(255, 255, 255), width=2 * s)
        order_no = order_by_id.get(str(mk.get("id") or ""), idx)
        draw.text((mx, max(pt + 16 * s, my - 14 * s)), f"M{order_no}", fill=(15, 23, 42), font=font_mk, anchor="mb")

    # Bottom trace legend bar
    leg_items = []
    if waveform.hasPk:
        leg_items.append(("PK", (29, 78, 216)))
    if waveform.hasAvg:
        leg_items.append(("AVG", (2, 132, 199)))
    if waveform.hasQp:
        leg_items.append(("QP", (180, 83, 9)))
    lx, ly = pl + 8 * s, pb + 94 * s
    for lbl, col in leg_items:
        draw.line([(lx, ly), (lx + 44 * s, ly)], fill=col, width=5 * s)
        draw.text((lx + 56 * s, ly), lbl, fill=(23, 36, 55), font=font_leg, anchor="lm")
        lx += 172 * s

    buf = BytesIO()
    dpi_val = 300 * s
    img.save(buf, format="PNG", dpi=(dpi_val, dpi_val), optimize=False)
    return buf.getvalue()


def render_report_waveform_png(
    waveform: SimRecordWaveformResponse,
    detail_points: Sequence[FinalPointResult] | None = None,
    *, archive_style: bool = False, scale: int = 1,
) -> bytes:
    """将已保存的预扫波形快照渲染为高分辨率 PNG（预览与 PDF 共用）。"""
    if archive_style:
        return _render_archive_hd_chart(waveform, detail_points, scale=scale)
    n = waveform.pointCount
    freq_seq, pk_seq, avg_seq, qp_seq = _unpack_trace_b64(waveform.traceB64, n)

    f_start = float(freq_seq[0]) if n > 0 else 150_000.0
    f_end_data = float(freq_seq[-1]) if n > 0 else 30_000_000.0
    limit_spec = waveform.limitSpec if isinstance(waveform.limitSpec, dict) else {}
    segs_a = _extract_limit_segments(limit_spec, "A")
    segs_b = _extract_limit_segments(limit_spec, "B")

    f_min = min([150_000.0, f_start] + [float(s["f0Hz"]) for s in segs_a + segs_b])
    f_max = max([30_000_000.0, f_end_data] + [float(s["f1Hz"]) for s in segs_a + segs_b])
    if f_max <= f_min:
        f_max = f_min * 10.0
    log_min = math.log10(max(1.0, f_min))
    log_max = math.log10(max(10.0, f_max))
    log_span = max(1e-6, log_max - log_min)

    y_min = 0.0
    y_max = 80.0 if archive_style else 100.0
    for seq in (pk_seq, avg_seq, qp_seq):
        for i in range(n):
            v = float(seq[i])
            if math.isfinite(v):
                if v < y_min + 4.0:
                    y_min = math.floor((v - 6.0) / 10.0) * 10.0
                if v > y_max - 4.0:
                    y_max = math.ceil((v + 8.0) / 10.0) * 10.0
    for seg in segs_a + segs_b:
        for kv in ("val0", "val1"):
            v = float(seg[kv])
            if v > y_max - 4.0:
                y_max = math.ceil((v + 8.0) / 10.0) * 10.0
    y_span = max(20.0, y_max - y_min)

    img = Image.new("RGB", (IMG_W, IMG_H), COLOR_BG)
    draw = ImageDraw.Draw(img)
    font_title = _load_font(24)
    font_sub = _load_font(18)
    font_sm = _load_font(16)
    font_xs = _load_font(14)

    # 顶部标题栏 + 模拟测试标识 + 预扫状态
    draw.rectangle([PLOT_L, PLOT_T, PLOT_R, PLOT_B], fill=COLOR_PLOT_BG)
    if not archive_style:
        draw.text((PLOT_L, 14), "预扫波形图（LOG 频率轴 · 单位 dBμV）", fill=COLOR_TEXT, font=font_title)

        status_text = (
            f"预扫已完成（{n:,} 点）"
            if waveform.prescanComplete
            else f"预扫未完成（已采集 {n:,} / {waveform.totalPoints:,} 点）"
        )
        status_fg = (4, 120, 87) if waveform.prescanComplete else COLOR_SIM_RED
        status_bg = (236, 253, 245) if waveform.prescanComplete else (254, 242, 242)
        draw.rectangle([575, 13, 980, 44], fill=status_bg, outline=status_fg, width=2)
        draw.text((588, 18), status_text, fill=status_fg, font=font_sm)

        # 右上角醒目模拟测试角标
        draw.rectangle([1470, 12, 1612, 46], fill=(254, 242, 242), outline=COLOR_SIM_RED, width=2)
        draw.text((1498, 18), waveform.modeLabel, fill=COLOR_SIM_RED, font=font_sub)

    # 图例行
    lx = PLOT_L
    ly = PLOT_B + 40 if archive_style else 56
    limit_b_color = (22, 152, 61) if archive_style else COLOR_LIM_B
    avg_color = (0, 135, 191) if archive_style else COLOR_AVG
    legend_items: list[tuple[str, tuple[int, int, int], str]] = [
        ("PK" + ("" if waveform.hasPk else " (缺失)"), COLOR_PK, "solid"),
        ("AVG" + ("" if waveform.hasAvg else " (缺失)"), avg_color, "solid"),
        ("QP" + ("" if waveform.hasQp else " (缺失)"), COLOR_QP, "solid"),
        ("限值 A" + (" (缺失)" if not segs_a or limit_spec.get("missingLimitA") else ""), COLOR_LIM_A, "solid"),
        ("限值 B" + (" (缺失)" if not segs_b or limit_spec.get("missingLimitB") else ""), limit_b_color, "solid" if archive_style else "dashed"),
    ]
    if archive_style:
        legend_items = [item for item in legend_items[:3] if "(缺失)" not in item[0]]
    for label, col, style in legend_items:
        if style == "dashed":
            _draw_dashed_line(draw, (lx, ly + 10), (lx + 26, ly + 10), col, width=3, dash=7, gap=4)
        else:
            draw.line([(lx, ly + 10), (lx + 26, ly + 10)], fill=col, width=3)
        draw.text((lx + 32, ly), label, fill=COLOR_TEXT, font=font_sm)
        lx += 165 if "(缺失)" in label else 108

    if not archive_style:
        draw.polygon(
            [(lx + 10, ly + 3), (lx + 17, ly + 10), (lx + 10, ly + 17), (lx + 3, ly + 10)],
            fill=COLOR_MARKER,
        )
        draw.text((lx + 24, ly), "标点 (#序号)", fill=COLOR_TEXT, font=font_sm)

    # 未采集频段留空提示（部分预扫）
    if not archive_style and not waveform.prescanComplete and n > 0 and f_end_data < f_max * 0.995:
        x_end = _x_of_freq(f_end_data, log_min, log_span)
        if PLOT_R - x_end > 24:
            draw.rectangle([x_end, PLOT_T, PLOT_R, PLOT_B], fill=COLOR_UNCOLLECTED_BG)
            draw.line([(x_end, PLOT_T), (x_end, PLOT_B)], fill=COLOR_SIM_RED, width=2)
            if PLOT_R - x_end > 110:
                draw.text((x_end + 12, PLOT_T + 14), "未采集频段（留空）", fill=COLOR_SIM_RED, font=font_sm)

    # 网格与刻度
    db_step = 10
    db_val = math.ceil(y_min / db_step) * db_step
    while db_val <= y_max:
        yy = _y_of_db(db_val, y_min, y_span)
        draw.line([(PLOT_L, yy), (PLOT_R, yy)], fill=COLOR_GRID, width=1)
        draw.text((38, yy - 9), f"{int(db_val)}", fill=COLOR_MUTED, font=font_xs)
        db_val += db_step
    draw.text((16, PLOT_T - 2), "dBμV", fill=COLOR_TEXT, font=font_sm)

    for f_tick, f_lbl in _FREQ_TICKS:
        if f_tick < f_min * 0.99 or f_tick > f_max * 1.01:
            continue
        xx = _x_of_freq(f_tick, log_min, log_span)
        draw.line([(xx, PLOT_T), (xx, PLOT_B)], fill=COLOR_GRID, width=1)
        draw.text((xx - 16, PLOT_B + 10), (f"{f_tick / 1e6:g}" if archive_style else f_lbl), fill=COLOR_MUTED, font=font_xs)
    draw.text((PLOT_R - 72, PLOT_B + 36), ("Frequency (MHz)" if archive_style else "频率 (Hz)"), fill=COLOR_TEXT, font=font_sm)

    # 坐标外框
    draw.rectangle([PLOT_L, PLOT_T, PLOT_R, PLOT_B], outline=COLOR_AXIS, width=2)

    # 绘制三条迹线（保窄峰、保 NaN 缺口）
    if n > 0:
        _draw_trace_envelope(draw, freq_seq, pk_seq, n, log_min, log_span, y_min, y_span, COLOR_PK, 2)
        _draw_trace_envelope(draw, freq_seq, avg_seq, n, log_min, log_span, y_min, y_span, avg_color, 2)
        _draw_trace_envelope(draw, freq_seq, qp_seq, n, log_min, log_span, y_min, y_span, COLOR_QP, 2)

    # 绘制限值 A/B（保同频阶跃），缺失限值显式提示
    if segs_a and not limit_spec.get("missingLimitA"):
        _draw_limit_curve(draw, segs_a, log_min, log_span, y_min, y_span, COLOR_LIM_A, dashed=False)
    if segs_b and not limit_spec.get("missingLimitB"):
        _draw_limit_curve(draw, segs_b, log_min, log_span, y_min, y_span, limit_b_color, dashed=not archive_style)

    if archive_style and not limit_spec.get("hideLimitName"):
        for segments, key, name, color in (
            (segs_a, "nameA", "QP", COLOR_LIM_A), (segs_b, "nameB", "AVG", limit_b_color),
        ):
            if segments and limit_spec.get(key):
                yy = _y_of_db(float(segments[-1]["val1"]), y_min, y_span)
                draw.text((PLOT_R - 8, max(PLOT_T, yy - 6)), f"{limit_spec[key]} ({name})",
                          fill=color, font=font_sm, anchor="rs")

    missing_notice = str(limit_spec.get("missingNotice") or "").strip()
    if not missing_notice:
        missing_parts: list[str] = []
        if not segs_a or limit_spec.get("missingLimitA"):
            missing_parts.append("限值 A 缺失")
        if not segs_b or limit_spec.get("missingLimitB"):
            missing_parts.append("限值 B 缺失")
        if missing_parts:
            missing_notice = "提示：" + "，".join(missing_parts) + "（未用默认限值替代）"
    if missing_notice:
        draw.rectangle([PLOT_L + 16, PLOT_T + 10, PLOT_L + 560, PLOT_T + 42], fill=(255, 251, 235), outline=(217, 119, 6), width=1)
        draw.text((PLOT_L + 26, PLOT_T + 16), missing_notice, fill=(146, 64, 14), font=font_xs)

    # 绘制标点编号（对齐测点序号 #1, #2...）
    order_by_marker_id: dict[str, int] = {}
    if detail_points:
        for order, pt in enumerate(detail_points, start=1):
            order_by_marker_id[pt.markerId] = order

    placed_labels: list[tuple[float, float]] = []
    for idx, mk in enumerate(waveform.markers, start=1):
        if not isinstance(mk, dict):
            continue
        f_hz = float(mk.get("freqHz", 0.0))
        if not math.isfinite(f_hz) or f_hz <= 0.0:
            continue
        r_db = mk.get("rawDb") if mk.get("factorDb") is not None else mk.get("readingDb")
        if r_db is None or not math.isfinite(float(r_db)):
            raw_idx = mk.get("rawIndex")
            if isinstance(raw_idx, int) and 0 <= raw_idx < n:
                det = str(mk.get("detector") or "PK")
                seq = pk_seq if det == "PK" else avg_seq if det == "AVG" else qp_seq
                r_db = float(seq[raw_idx])
        if r_db is None or not math.isfinite(float(r_db)):
            continue
        mx = max(float(PLOT_L), min(float(PLOT_R), _x_of_freq(f_hz, log_min, log_span)))
        my = max(float(PLOT_T), min(float(PLOT_B), _y_of_db(float(r_db), y_min, y_span)))
        draw.polygon(
            [(mx, my - 7), (mx + 7, my), (mx, my + 7), (mx - 7, my)],
            fill=COLOR_MARKER,
            outline=(255, 255, 255),
        )
        mk_id = str(mk.get("id") or "")
        order_no = order_by_marker_id.get(mk_id, idx)
        lbl = f"M{order_no}" if archive_style else f"#{order_no}"
        tx = min(PLOT_R - 42, mx + 9)
        ty = max(PLOT_T + 4, my - 18)
        for px, py in placed_labels:
            if abs(tx - px) < 36 and abs(ty - py) < 18:
                ty = min(PLOT_B - 20, py + 18)
        placed_labels.append((tx, ty))
        draw.rectangle([tx - 2, ty - 1, tx + 28, ty + 17], fill=(255, 255, 255), outline=COLOR_MARKER, width=1)
        draw.text((tx + 2, ty), lbl, fill=COLOR_MARKER, font=font_xs)

    # 左下角数据范围与水印注释
    footer_note = f"频段 {f_min / 1e6:.3f} – {f_end_data / 1e6:.3f} MHz · 原始快照 {n:,} 点"
    if not archive_style:
        draw.text((PLOT_L, PLOT_B + 36), footer_note, fill=COLOR_MUTED, font=font_sm)
    else:
        img = img.crop((0, PLOT_T - 28, IMG_W, PLOT_B + 66)).resize((IMG_W, 758), Image.Resampling.LANCZOS)

    buf = BytesIO()
    img.save(buf, format="PNG", optimize=False)
    return buf.getvalue()
