import { pointResult } from '../domain/recordVerdict';
import { formatFreqCompact } from '../domain/format';
import { buildLimitPolyline } from '../domain/limits';
import { lowerBoundFreq } from '../domain/markerPicker';
import type {
  Detector,
  FrequencyRange,
  LimitSpec,
  MarkerRecord,
  ScaleMode,
  SweepDataset,
  TraceVisibility,
  Viewport,
} from '../domain/types';
import { clamp, dbToY, freqToX, getPlotBox } from '../domain/viewport';

export type LimitLineStyle = 'solid' | 'dashed' | 'mixed';

export const DEFAULT_CHART_COLORS = {
  limitA: '#dc2626',
  limitB: '#16a34a',
  pk: '#1d4ed8',
  avg: '#0284c7',
  qp: '#9333ea',
  grid: '#e2e8f0',
  reference: '#64748b',
};
export type ChartColors = typeof DEFAULT_CHART_COLORS;

export interface ComparisonTrace {
  readonly freqHz: Float64Array;
  readonly values: Float64Array;
  readonly label: string;
  readonly color: string;
  readonly enabled: boolean;
  readonly style: 'solid' | 'dashed' | 'dotted';
}

export interface BaseRenderParams {
  readonly compact?: boolean;
  readonly colors?: ChartColors;
  readonly referenceDb?: number | null;
  readonly comparisonTraces?: readonly ComparisonTrace[];
  readonly dataset: SweepDataset;
  readonly receivedCount: number;
  readonly viewport: Viewport;
  readonly scaleMode: ScaleMode;
  readonly visibility: TraceVisibility;
  readonly limitSpec: LimitSpec;
  readonly markers: readonly MarkerRecord[];
  readonly useRawMarkerValues?: boolean;
  readonly selectedMarkerId: string | null;
  readonly limitLineStyle?: LimitLineStyle;
  readonly yAxisUnitLabel?: string;
}

export interface OverlayRenderParams {
  readonly viewport: Viewport;
  readonly scaleMode: ScaleMode;
  readonly activeRange: FrequencyRange | null;
  readonly dragRange: FrequencyRange | null;
  readonly hoverX: number | null;
  readonly hoverY: number | null;
  readonly waveformEditMode?: boolean;
  readonly hoverSample: {
    readonly freqHz: number;
    readonly readingDb: number | null;
    readonly detector: Detector;
  } | null;
}

function snap(v: number): number {
  return Math.round(v) + 0.5;
}

const LOG_CANDIDATE_TICKS_HZ = [
  150_000, 200_000, 300_000, 500_000, 1_000_000, 2_000_000, 3_000_000, 5_000_000,
  10_000_000, 15_000_000, 20_000_000, 30_000_000,
];

function drawTraceSeries(
  ctx: CanvasRenderingContext2D,
  freqHz: Float64Array,
  values: Float64Array,
  receivedCount: number,
  viewport: Viewport,
  scaleMode: ScaleMode,
  plot: ReturnType<typeof getPlotBox>,
  color: string,
  lineWidth: number,
): void {
  const count = Math.min(receivedCount, freqHz.length, values.length);
  if (count <= 0 || (freqHz[count - 1] ?? 0) < viewport.fMinHz ||
      (freqHz[0] ?? Infinity) > viewport.fMaxHz) return;

  const firstVisible = Math.max(0, lowerBoundFreq(freqHz, count, viewport.fMinHz) - 1);
  const afterVisible = Math.min(count, lowerBoundFreq(freqHz, count, viewport.fMaxHz) + 1);
  const visibleCount = afterVisible - firstVisible;
  if (visibleCount <= 0) return;

  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.left, plot.top, plot.width, plot.height);
  ctx.clip();

  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const useEnvelope = visibleCount > plot.width * 2;

  if (!useEnvelope) {
    ctx.beginPath();
    let started = false;
    let prevX = -Infinity;
    const dots: Array<[number, number]> = [];
    let drawDots = visibleCount <= Math.floor(plot.width / 6);

    for (let i = firstVisible; i < afterVisible; i += 1) {
      const f = freqHz[i];
      const val = values[i];
      if (f === undefined || val === undefined || !Number.isFinite(val)) {
        started = false;
        continue;
      }
      const x = freqToX(f, viewport, scaleMode, plot.left, plot.width);
      const y = dbToY(val, viewport, plot.top, plot.height);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
      if (drawDots && f >= viewport.fMinHz && f <= viewport.fMaxHz) {
        if (x - prevX < 5.5) {
          drawDots = false;
        } else {
          dots.push([x, y]);
          prevX = x;
        }
      }
    }

    if (started) {
      ctx.stroke();
      if (drawDots && dots.length > 0) {
        ctx.beginPath();
        for (const [dx, dy] of dots) {
          ctx.moveTo(dx + 2, dy);
          ctx.arc(dx, dy, 2, 0, Math.PI * 2);
        }
        ctx.fill();
      }
    }
    ctx.restore();
    return;
  }

  // 高密度下按像素列聚合 (first, min, max, last)，保留全部尖峰与谷底
  ctx.beginPath();
  let hasBucket = false;
  let bucketPx = -1;
  let minY = 0;
  let maxY = 0;
  let firstY = 0;
  let lastY = 0;
  let started = false;

  const flushBucket = () => {
    if (!hasBucket) return;
    const xCenter = bucketPx + 0.5;
    if (!started) {
      ctx.moveTo(xCenter, firstY);
      started = true;
    } else {
      ctx.lineTo(xCenter, firstY);
    }
    if (Math.abs(maxY - minY) > 0.5) {
      ctx.lineTo(xCenter, minY);
      ctx.lineTo(xCenter, maxY);
    }
    ctx.lineTo(xCenter, lastY);
  };

  for (let i = firstVisible; i < afterVisible; i += 1) {
    const f = freqHz[i];
    const val = values[i];
    if (f === undefined || val === undefined || !Number.isFinite(val)) {
      if (hasBucket) {
        flushBucket();
        hasBucket = false;
      }
      started = false;
      continue;
    }

    const x = freqToX(f, viewport, scaleMode, plot.left, plot.width);
    const y = dbToY(val, viewport, plot.top, plot.height);
    const px = Math.floor(x);

    if (!hasBucket) {
      hasBucket = true;
      bucketPx = px;
      firstY = y;
      minY = y;
      maxY = y;
      lastY = y;
    } else if (px === bucketPx) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      lastY = y;
    } else {
      flushBucket();
      bucketPx = px;
      firstY = y;
      minY = y;
      maxY = y;
      lastY = y;
    }
  }
  flushBucket();
  if (started) {
    ctx.stroke();
  }
  ctx.restore();
}

export function renderBaseCanvas(
  ctx: CanvasRenderingContext2D,
  cssW: number,
  cssH: number,
  dpr: number,
  params: BaseRenderParams,
): void {
  const plot = params.compact ? { left: 34, top: 10, right: cssW - 14, bottom: cssH - 17,
    width: cssW - 48, height: cssH - 27 } : getPlotBox(cssW, cssH);
  const { viewport, scaleMode, visibility, limitSpec, dataset, receivedCount, markers, selectedMarkerId } =
    params;

  const colors = params.colors ?? DEFAULT_CHART_COLORS;
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cssW, cssH);

  // 1. 网格与坐标轴
  ctx.lineWidth = 1;
  ctx.font = '600 11px "Microsoft YaHei", system-ui, sans-serif';

  const ySpan = viewport.yMaxDb - viewport.yMinDb;
  const yStep = params.compact || ySpan > 110 ? 20 : 10;
  const yStart = Math.ceil(viewport.yMinDb / yStep) * yStep;

  for (let yVal = yStart; yVal <= viewport.yMaxDb + 0.001; yVal += yStep) {
    const yy = snap(dbToY(yVal, viewport, plot.top, plot.height));
    ctx.strokeStyle = colors.grid;
    ctx.beginPath();
    ctx.moveTo(plot.left, yy);
    ctx.lineTo(plot.right, yy);
    ctx.stroke();

    ctx.fillStyle = '#475569';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(Math.round(yVal)), plot.left - 8, yy);
  }

  let xTicks: number[];
  if (scaleMode === 'LOG') {
    xTicks = (params.compact ? [150_000, 500_000, 1_000_000, 5_000_000, 10_000_000, 30_000_000] : LOG_CANDIDATE_TICKS_HZ).filter(
      (f) => f >= viewport.fMinHz && f <= viewport.fMaxHz,
    );
    if (xTicks.length === 0 || (xTicks[0] ?? 0) > viewport.fMinHz * 1.04) {
      xTicks.unshift(viewport.fMinHz);
    }
    if ((xTicks[xTicks.length - 1] ?? 0) < viewport.fMaxHz * 0.96) {
      xTicks.push(viewport.fMaxHz);
    }
  } else {
    xTicks = [];
    for (let k = 0; k <= 8; k += 1) {
      xTicks.push(viewport.fMinHz + ((viewport.fMaxHz - viewport.fMinHz) * k) / 8);
    }
  }

  let lastLabelX = -999;
  xTicks.forEach((f, idx) => {
    const xx = snap(freqToX(f, viewport, scaleMode, plot.left, plot.width));
    ctx.strokeStyle = colors.grid;
    ctx.beginPath();
    ctx.moveTo(xx, plot.top);
    ctx.lineTo(xx, plot.bottom);
    ctx.stroke();

    const isEdge = idx === 0 || idx === xTicks.length - 1;
    if (isEdge || xx - lastLabelX >= 46) {
      ctx.fillStyle = '#334155';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      const mhz = f / 1e6;
      ctx.fillText(mhz.toFixed(mhz < 1 ? 3 : mhz < 10 ? 2 : 1), xx, plot.bottom + 4);
      lastLabelX = xx;
    }
  });

  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  if (!params.compact) ctx.fillText('(MHz)', plot.left + plot.width / 2, cssH - 2);

  // 边框
  ctx.strokeStyle = '#64748b';
  ctx.lineWidth = 1.1;
  ctx.strokeRect(snap(plot.left), snap(plot.top), Math.round(plot.width), Math.round(plot.height));

  // 2. 限值曲线 A / B（含 5 MHz 阶跃；缺失曲线时不绘制默认线）
  const showLimA = visibility.limitA && !limitSpec.missingLimitA;
  const showLimB = visibility.limitB && !limitSpec.missingLimitB;
  if (showLimA || showLimB) {
    const poly = buildLimitPolyline(limitSpec, viewport.fMinHz, viewport.fMaxHz, scaleMode);
    ctx.save();
    ctx.beginPath();
    ctx.rect(plot.left, plot.top, plot.width, plot.height);
    ctx.clip();

    const dashA = params.limitLineStyle === 'dashed' ? [7, 4] : [];
    const dashB = params.limitLineStyle === 'solid' ? [] : [7, 4];

    if (showLimA && poly.length > 0) {
      ctx.strokeStyle = colors.limitA;
      ctx.lineWidth = 1.9;
      ctx.setLineDash(dashA);
      ctx.beginPath();
      let startedA = false;
      poly.forEach((pt) => {
        if (!Number.isFinite(pt.limitA)) {
          startedA = false;
          return;
        }
        const x = freqToX(pt.freqHz, viewport, scaleMode, plot.left, plot.width);
        const y = dbToY(pt.limitA, viewport, plot.top, plot.height);
        if (!startedA) {
          ctx.moveTo(x, y);
          startedA = true;
        } else {
          ctx.lineTo(x, y);
        }
      });
      if (startedA) ctx.stroke();
    }

    if (showLimB && poly.length > 0) {
      ctx.strokeStyle = colors.limitB;
      ctx.lineWidth = 1.9;
      ctx.setLineDash(dashB);
      ctx.beginPath();
      let startedB = false;
      poly.forEach((pt) => {
        if (!Number.isFinite(pt.limitB)) {
          startedB = false;
          return;
        }
        const x = freqToX(pt.freqHz, viewport, scaleMode, plot.left, plot.width);
        const y = dbToY(pt.limitB, viewport, plot.top, plot.height);
        if (!startedB) {
          ctx.moveTo(x, y);
          startedB = true;
        } else {
          ctx.lineTo(x, y);
        }
      });
      if (startedB) ctx.stroke();
    }

    ctx.setLineDash([]);
    ctx.restore();

    const rightEnd = poly[poly.length - 1];
    if (rightEnd && !params.compact) {
      ctx.font = '700 11px "Microsoft YaHei", system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      const hasEndA = showLimA && Number.isFinite(rightEnd.limitA);
      const hasEndB = showLimB && Number.isFinite(rightEnd.limitB);
      const labelYA = hasEndA
        ? Math.max(plot.top + 16, dbToY(rightEnd.limitA, viewport, plot.top, plot.height) - 4)
        : plot.top + 16;
      let labelYB = hasEndB
        ? Math.max(plot.top + 30, dbToY(rightEnd.limitB, viewport, plot.top, plot.height) - 4)
        : plot.top + 30;
      if (hasEndA && hasEndB && Math.abs(labelYB - labelYA) < 14) {
        labelYB = labelYA + 14;
      }
      if (hasEndA) {
        ctx.fillStyle = colors.limitA;
        ctx.fillText(limitSpec.labelA, plot.right - 8, labelYA);
      }
      if (hasEndB) {
        ctx.fillStyle = colors.limitB;
        ctx.fillText(limitSpec.labelB, plot.right - 8, labelYB);
      }
    }
  }

  // 3. 迹线 PK / AVG / QP
  if (visibility.pk) {
    drawTraceSeries(
      ctx,
      dataset.freqHz,
      dataset.pk,
      receivedCount,
      viewport,
      scaleMode,
      plot,
      colors.pk,
      1.4,
    );
  }
  if (visibility.avg) {
    drawTraceSeries(
      ctx,
      dataset.freqHz,
      dataset.avg,
      receivedCount,
      viewport,
      scaleMode,
      plot,
      colors.avg,
      1.3,
    );
  }
  if (visibility.qp) {
    drawTraceSeries(
      ctx,
      dataset.freqHz,
      dataset.qp,
      receivedCount,
      viewport,
      scaleMode,
      plot,
      colors.qp,
      1.35,
    );
  }

  for (const trace of params.comparisonTraces ?? []) {
    if (!trace.enabled) continue;
    ctx.save();
    ctx.setLineDash(trace.style === 'dashed' ? [5, 4] : trace.style === 'dotted' ? [1, 3] : []);
    drawTraceSeries(ctx, trace.freqHz, trace.values, trace.freqHz.length, viewport, scaleMode, plot, trace.color, 1.25);
    ctx.restore();
  }

  if (params.referenceDb != null && params.referenceDb >= viewport.yMinDb && params.referenceDb <= viewport.yMaxDb) {
    const y = dbToY(params.referenceDb, viewport, plot.top, plot.height);
    ctx.save();
    ctx.strokeStyle = colors.reference;
    ctx.fillStyle = colors.reference;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(plot.left, y);
    ctx.lineTo(plot.right, y);
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.textBaseline = y - plot.top < 14 ? 'top' : 'bottom';
    ctx.fillText(`${params.referenceDb} dB`, plot.left + 5, y);
    ctx.restore();
  }

  // 4. 标点（PK 圆点 / AVG 三角 / QP 菱形）
  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.left - 8, plot.top - 8, plot.width + 16, plot.height + 16);
  ctx.clip();

  markers.forEach((mk, idx) => {
    if (mk.freqHz < viewport.fMinHz || mk.freqHz > viewport.fMaxHz) return;
    const cx = freqToX(mk.freqHz, viewport, scaleMode, plot.left, plot.width);
    const markerDb = params.useRawMarkerValues ? mk.rawDb ?? mk.readingDb : mk.readingDb;
    const cy = dbToY(markerDb, viewport, plot.top, plot.height);
    if (!Number.isFinite(cy)) return;
    const result = pointResult(mk);
    const isSel = selectedMarkerId !== null && mk.id === selectedMarkerId;

    if (isSel) {
      ctx.fillStyle = 'rgba(15, 118, 110, 0.22)';
      ctx.beginPath();
      ctx.arc(cx, cy, 10, 0, Math.PI * 2);
      ctx.fill();
    }

    if (mk.detector === 'QP') {
      const r = isSel ? 6 : 5;
      ctx.fillStyle = result === null ? '#64748b' : result ? '#16824a' : '#dc2626';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = isSel ? 1.6 : 1.1;
      ctx.beginPath();
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx + r, cy);
      ctx.lineTo(cx, cy + r);
      ctx.lineTo(cx - r, cy);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (mk.detector === 'AVG') {
      const r = isSel ? 6 : 5;
      ctx.fillStyle = result === null ? '#64748b' : result ? '#0c6b47' : '#dc2626';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = isSel ? 1.6 : 1.1;
      ctx.beginPath();
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx + r, cy + r - 1);
      ctx.lineTo(cx - r, cy + r - 1);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillStyle = result === null ? '#64748b' : result ? '#0f766e' : '#dc2626';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = isSel ? 1.6 : 1.2;
      ctx.beginPath();
      ctx.arc(cx, cy, isSel ? 5 : 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    const label = `M${idx + 1}`;
    const ly = Math.max(plot.top + 12, cy - (isSel ? 14 : 9));
    ctx.font = '700 10.5px "Microsoft YaHei", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    if (isSel) {
      const tw = ctx.measureText(label).width + 8;
      ctx.fillStyle = '#0f766e';
      ctx.fillRect(cx - tw / 2, ly - 12, tw, 13);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(label, cx, ly);
    } else {
      ctx.fillStyle = '#0f172a';
      ctx.fillText(label, cx, ly);
    }
  });

  ctx.restore();

  // 5. 轴标题
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 11.5px "Microsoft YaHei", system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  if (!params.compact) ctx.fillText(
    params.yAxisUnitLabel || `dBμV · ${scaleMode === 'LOG' ? '对数频率' : '线性频率'}`,
    plot.left,
    plot.top - 6,
  );

  ctx.restore();
}

export function renderOverlayCanvas(
  ctx: CanvasRenderingContext2D,
  cssW: number,
  cssH: number,
  dpr: number,
  params: OverlayRenderParams,
): void {
  const plot = getPlotBox(cssW, cssH);
  const { viewport, scaleMode, activeRange, dragRange, hoverX, hoverY, hoverSample, waveformEditMode = false } = params;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  // 1. 右键选区（拖拽预览或已固定范围）
  const range = dragRange ?? activeRange;
  if (range) {
    const f0 = Math.min(range.startHz, range.endHz);
    const f1 = Math.max(range.startHz, range.endHz);
    if (f1 >= viewport.fMinHz && f0 <= viewport.fMaxHz) {
      const x0 = clamp(freqToX(f0, viewport, scaleMode, plot.left, plot.width), plot.left, plot.right);
      const x1 = clamp(freqToX(f1, viewport, scaleMode, plot.left, plot.width), plot.left, plot.right);
      const rw = Math.max(2, x1 - x0);

      ctx.fillStyle = waveformEditMode
        ? (dragRange ? 'rgba(217, 119, 6, 0.18)' : 'rgba(217, 119, 6, 0.12)')
        : (dragRange ? 'rgba(13, 148, 136, 0.16)' : 'rgba(12, 107, 71, 0.11)');
      ctx.fillRect(x0, plot.top, rw, plot.height);

      ctx.strokeStyle = waveformEditMode ? '#d97706' : '#0f766e';
      ctx.lineWidth = 1.6;
      ctx.setLineDash(dragRange ? [4, 3] : []);
      ctx.beginPath();
      ctx.moveTo(x0, plot.top);
      ctx.lineTo(x0, plot.bottom);
      ctx.moveTo(x1, plot.top);
      ctx.lineTo(x1, plot.bottom);
      ctx.stroke();
      ctx.setLineDash([]);

      if (!waveformEditMode) {
        const tag = `范围: ${formatFreqCompact(f0)} ~ ${formatFreqCompact(f1)}（左键单击选最小余量 / 右键单击清除）`;
        ctx.font = '600 11px "Microsoft YaHei", system-ui, sans-serif';
        const tw = ctx.measureText(tag).width + 12;
        const tx = clamp((x0 + x1) / 2 - tw / 2, plot.left + 4, plot.right - tw - 4);
        const ty = plot.top + 6;
        ctx.fillStyle = 'rgba(15, 118, 110, 0.9)';
        ctx.fillRect(tx, ty, tw, 18);
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(tag, tx + 6, ty + 9);
      }
    }
  }

  // 2. 十字准星与最近采样点光圈高亮
  if (
    hoverX !== null &&
    hoverY !== null &&
    hoverX >= plot.left &&
    hoverX <= plot.right &&
    hoverY >= plot.top &&
    hoverY <= plot.bottom
  ) {
    ctx.strokeStyle = waveformEditMode ? 'rgba(217, 119, 6, 0.45)' : 'rgba(100, 116, 139, 0.65)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(snap(hoverX), plot.top);
    ctx.lineTo(snap(hoverX), plot.bottom);
    ctx.moveTo(plot.left, snap(hoverY));
    ctx.lineTo(plot.right, snap(hoverY));
    ctx.stroke();
    ctx.setLineDash([]);

    if (hoverSample && hoverSample.readingDb !== null) {
      const sx = freqToX(hoverSample.freqHz, viewport, scaleMode, plot.left, plot.width);
      const sy = dbToY(hoverSample.readingDb, viewport, plot.top, plot.height);
      if (sx >= plot.left && sx <= plot.right) {
        if (waveformEditMode && !range) {
          ctx.fillStyle = 'rgba(217, 119, 6, 0.18)';
          ctx.beginPath();
          ctx.arc(sx, sy, 9.5, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = waveformEditMode ? '#d97706' : '#0f766e';
        ctx.lineWidth = waveformEditMode ? 2.2 : 2;
        ctx.beginPath();
        ctx.arc(sx, sy, waveformEditMode ? 4.8 : 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
  }

  ctx.restore();
}
