import { MAX_FREQ_HZ, MIN_FREQ_HZ } from './dataset';
import type { ScaleMode, Viewport } from './types';

export const PLOT_PAD = {
  left: 58,
  right: 22,
  top: 26,
  bottom: 40,
} as const;

export const DEFAULT_VIEWPORT: Viewport = {
  fMinHz: MIN_FREQ_HZ,
  fMaxHz: MAX_FREQ_HZ,
  yMinDb: 0,
  yMaxDb: 80,
};

const MIN_LOG_SPAN = 0.015;
const MIN_LIN_SPAN_HZ = 20_000;

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function getPlotBox(cssW: number, cssH: number): {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
} {
  const width = Math.max(40, cssW - PLOT_PAD.left - PLOT_PAD.right);
  const height = Math.max(40, cssH - PLOT_PAD.top - PLOT_PAD.bottom);
  return {
    left: PLOT_PAD.left,
    top: PLOT_PAD.top,
    width,
    height,
    right: PLOT_PAD.left + width,
    bottom: PLOT_PAD.top + height,
  };
}

export function freqToX(
  freqHz: number,
  viewport: Viewport,
  scaleMode: ScaleMode,
  plotLeft: number,
  plotWidth: number,
): number {
  if (scaleMode === 'LOG') {
    const l0 = Math.log(viewport.fMinHz);
    const l1 = Math.log(viewport.fMaxHz);
    const denom = Math.max(1e-9, l1 - l0);
    return plotLeft + ((Math.log(Math.max(1, freqHz)) - l0) / denom) * plotWidth;
  }
  const denom = Math.max(1, viewport.fMaxHz - viewport.fMinHz);
  return plotLeft + ((freqHz - viewport.fMinHz) / denom) * plotWidth;
}

export function xToFreq(
  x: number,
  viewport: Viewport,
  scaleMode: ScaleMode,
  plotLeft: number,
  plotWidth: number,
): number {
  const ratio = clamp((x - plotLeft) / Math.max(1, plotWidth), 0, 1);
  if (scaleMode === 'LOG') {
    const l0 = Math.log(viewport.fMinHz);
    const l1 = Math.log(viewport.fMaxHz);
    return Math.exp(l0 + (l1 - l0) * ratio);
  }
  return viewport.fMinHz + (viewport.fMaxHz - viewport.fMinHz) * ratio;
}

export function dbToY(
  db: number,
  viewport: Viewport,
  plotTop: number,
  plotHeight: number,
): number {
  const v = clamp(db, viewport.yMinDb, viewport.yMaxDb);
  const ratio = (v - viewport.yMinDb) / Math.max(1e-6, viewport.yMaxDb - viewport.yMinDb);
  return plotTop + (1 - ratio) * plotHeight;
}

export function yToDb(
  y: number,
  viewport: Viewport,
  plotTop: number,
  plotHeight: number,
): number {
  const ratio = clamp((y - plotTop) / Math.max(1, plotHeight), 0, 1);
  return viewport.yMaxDb - ratio * (viewport.yMaxDb - viewport.yMinDb);
}

/**
 * 以鼠标相对绘图区的横向比例 anchorRatio ∈ [0, 1] 为锚点缩放频段。
 * zoomFactor < 1 表示放大（视野变窄），zoomFactor > 1 表示缩小（视野变宽）。
 */
export function zoomViewportAtX(
  viewport: Viewport,
  scaleMode: ScaleMode,
  anchorRatio: number,
  zoomFactor: number,
  bounds: { minHz: number; maxHz: number } = { minHz: MIN_FREQ_HZ, maxHz: MAX_FREQ_HZ },
): Viewport {
  const r = clamp(anchorRatio, 0, 1);
  if (scaleMode === 'LOG') {
    const fullMin = Math.log10(bounds.minHz);
    const fullMax = Math.log10(bounds.maxHz);
    const curMin = Math.log10(clamp(viewport.fMinHz, bounds.minHz, bounds.maxHz));
    const curMax = Math.log10(clamp(viewport.fMaxHz, bounds.minHz, bounds.maxHz));
    const curSpan = Math.max(MIN_LOG_SPAN, curMax - curMin);
    const anchor = curMin + curSpan * r;
    const nextSpan = clamp(curSpan * zoomFactor, MIN_LOG_SPAN, fullMax - fullMin);

    let nextMin = anchor - nextSpan * r;
    let nextMax = nextMin + nextSpan;
    if (nextMin < fullMin) {
      nextMin = fullMin;
      nextMax = Math.min(fullMax, nextMin + nextSpan);
    }
    if (nextMax > fullMax) {
      nextMax = fullMax;
      nextMin = Math.max(fullMin, nextMax - nextSpan);
    }

    return {
      ...viewport,
      fMinHz: Math.pow(10, nextMin),
      fMaxHz: Math.pow(10, nextMax),
    };
  }

  const fullMin = bounds.minHz;
  const fullMax = bounds.maxHz;
  const curMin = clamp(viewport.fMinHz, fullMin, fullMax);
  const curMax = clamp(viewport.fMaxHz, fullMin, fullMax);
  const curSpan = Math.max(MIN_LIN_SPAN_HZ, curMax - curMin);
  const anchor = curMin + curSpan * r;
  const nextSpan = clamp(curSpan * zoomFactor, MIN_LIN_SPAN_HZ, fullMax - fullMin);

  let nextMin = anchor - nextSpan * r;
  let nextMax = nextMin + nextSpan;
  if (nextMin < fullMin) {
    nextMin = fullMin;
    nextMax = Math.min(fullMax, nextMin + nextSpan);
  }
  if (nextMax > fullMax) {
    nextMax = fullMax;
    nextMin = Math.max(fullMin, nextMax - nextSpan);
  }

  return {
    ...viewport,
    fMinHz: nextMin,
    fMaxHz: nextMax,
  };
}

/**
 * 根据鼠标向右拖拽的横向比例 deltaRatio（dx / plotWidth）平移视窗。
 * 鼠标向右拖（deltaRatio > 0）时，视窗向左移动（频率减小）。
 */
export function panViewportByRatio(
  viewport: Viewport,
  scaleMode: ScaleMode,
  deltaRatio: number,
  bounds: { minHz: number; maxHz: number } = { minHz: MIN_FREQ_HZ, maxHz: MAX_FREQ_HZ },
): Viewport {
  if (scaleMode === 'LOG') {
    const fullMin = Math.log(bounds.minHz);
    const fullMax = Math.log(bounds.maxHz);
    const curMin = Math.log(clamp(viewport.fMinHz, bounds.minHz, bounds.maxHz));
    const curMax = Math.log(clamp(viewport.fMaxHz, bounds.minHz, bounds.maxHz));
    const span = curMax - curMin;
    if (span >= fullMax - fullMin - 1e-9) return viewport;

    const nextMin = clamp(curMin - deltaRatio * span, fullMin, fullMax - span);
    return {
      ...viewport,
      fMinHz: Math.exp(nextMin),
      fMaxHz: Math.exp(nextMin + span),
    };
  }

  const fullMin = bounds.minHz;
  const fullMax = bounds.maxHz;
  const curMin = clamp(viewport.fMinHz, fullMin, fullMax);
  const curMax = clamp(viewport.fMaxHz, fullMin, fullMax);
  const span = curMax - curMin;
  if (span >= fullMax - fullMin - 1) return viewport;

  const nextMin = clamp(curMin - deltaRatio * span, fullMin, fullMax - span);
  return {
    ...viewport,
    fMinHz: nextMin,
    fMaxHz: nextMin + span,
  };
}
