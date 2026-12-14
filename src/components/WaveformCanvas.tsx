import { useEffect, useRef, type MutableRefObject, type ReactNode, type RefObject } from 'react';
import {
  renderBaseCanvas,
  renderOverlayCanvas,
  type LimitLineStyle,
  type ChartColors,
  type ComparisonTrace,
} from '../canvas/waveformRenderer';
import { formatDb, formatFreqHz } from '../domain/format';
import { findMinMarginPointInRange, findNearestReceivedPoint } from '../domain/markerPicker';
import type {
  Detector,
  FrequencyRange,
  LimitSpec,
  MarkerCandidate,
  MarkerRecord,
  ScaleMode,
  SweepDataset,
  TraceVisibility,
  Viewport,
} from '../domain/types';
import {
  clamp,
  getPlotBox,
  panViewportByRatio,
  xToFreq,
  zoomViewportAtX,
} from '../domain/viewport';

export interface CanvasHoverTarget {
  readonly rawIndex: number;
  readonly freqHz: number;
}

export interface WaveformCanvasProps {
  readonly dataset: SweepDataset;
  readonly receivedCount: number;
  readonly viewport: Viewport;
  readonly scaleMode: ScaleMode;
  readonly visibility: TraceVisibility;
  readonly limitSpec: LimitSpec;
  readonly activeDetector: Detector;
  readonly markers: readonly MarkerRecord[];
  readonly useRawMarkerValues?: boolean;
  readonly selectedMarkerId: string | null;
  readonly activeRange: MarkRangeWindow | null;
  readonly limitLineStyle?: LimitLineStyle;
  readonly yAxisUnitLabel?: string;
  readonly liveReadoutRef: RefObject<HTMLDivElement | null>;
  readonly overlayBanner?: ReactNode;
  readonly factorCorrection?: (freqHz: number) => number;
  readonly colors?: ChartColors;
  readonly referenceDb?: number | null;
  readonly comparisonTraces?: readonly ComparisonTrace[];
  readonly onViewportChange: (next: Viewport) => void;
  readonly onRangeChange: (next: MarkRangeWindow | null) => void;
  readonly onRangeFreqsChange?: (range: FrequencyRange | null) => void;
  readonly activeRangeFreqsRef?: MutableRefObject<FrequencyRange | null>;
  readonly onPickMarker: (candidate: MarkerCandidate) => void;
  readonly waveformEditMode?: boolean;
  readonly hoverTargetRef?: MutableRefObject<CanvasHoverTarget | null>;
}

interface HoverState {
  x: number | null;
  y: number | null;
  sample: {
    freqHz: number;
    readingDb: number | null;
    detector: Detector;
  } | null;
}

interface PanDragState {
  startX: number;
  startY: number;
  startViewport: Viewport;
  moved: boolean;
}

export interface MarkRangeWindow {
  readonly centerX: number;
  readonly halfWidth: number;
}

interface RangeDragState {
  startX: number;
  halfWidth: number;
  preview: MarkRangeWindow | null;
}

function rangeFrequencies(
  selection: MarkRangeWindow,
  plot: ReturnType<typeof getPlotBox>,
  viewport: Viewport,
  scale: ScaleMode,
  centerX = selection.centerX,
): FrequencyRange {
  const half = Math.min(selection.halfWidth, plot.width / 2);
  const center = clamp(centerX, plot.left + half, plot.right - half);
  return {
    startHz: xToFreq(center - half, viewport, scale, plot.left, plot.width),
    endHz: xToFreq(center + half, viewport, scale, plot.left, plot.width),
  };
}

export function WaveformCanvas(props: WaveformCanvasProps) {
  const {
    dataset,
    receivedCount,
    viewport,
    scaleMode,
    visibility,
    limitSpec,
    activeDetector,
    markers,
    useRawMarkerValues = true,
    selectedMarkerId,
    activeRange,
    limitLineStyle = 'solid',
    yAxisUnitLabel,
    liveReadoutRef,
    overlayBanner,
    colors,
    referenceDb,
    comparisonTraces,
    factorCorrection,
    onViewportChange,
    onRangeChange,
    onRangeFreqsChange,
    activeRangeFreqsRef,
    onPickMarker,
    waveformEditMode = false,
    hoverTargetRef,
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const sizeRef = useRef({ width: 960, height: 420, dpr: 1 });
  const liveViewportRef = useRef<Viewport>(viewport);
  const hoverRef = useRef<HoverState>({ x: null, y: null, sample: null });
  const panDragRef = useRef<PanDragState | null>(null);
  const rangeCenterRef = useRef<number | null>(null);
  const rangeDragRef = useRef<RangeDragState | null>(null);

  const dirtyBaseRef = useRef(true);
  const dirtyOverlayRef = useRef(true);
  const rafIdRef = useRef<number | null>(null);

  // 最新 props 快照给事件处理器与 rAF 回调使用，避免频繁解绑 DOM 事件
  const latestRef = useRef({
    dataset,
    receivedCount,
    scaleMode,
    visibility,
    limitSpec,
    activeDetector,
    markers,
    useRawMarkerValues,
    selectedMarkerId,
    activeRange,
    limitLineStyle,
    yAxisUnitLabel,
    colors,
    referenceDb,
    comparisonTraces,
    factorCorrection,
    onViewportChange,
    onRangeChange,
    onRangeFreqsChange,
    activeRangeFreqsRef,
    onPickMarker,
    waveformEditMode,
    hoverTargetRef,
  });
  latestRef.current = {
    dataset,
    receivedCount,
    scaleMode,
    visibility,
    limitSpec,
    activeDetector,
    markers,
    useRawMarkerValues,
    selectedMarkerId,
    activeRange,
    limitLineStyle,
    yAxisUnitLabel,
    colors,
    referenceDb,
    comparisonTraces,
    factorCorrection,
    onViewportChange,
    onRangeChange,
    onRangeFreqsChange,
    activeRangeFreqsRef,
    onPickMarker,
    waveformEditMode,
    hoverTargetRef,
  };

  if (!panDragRef.current) {
    liveViewportRef.current = viewport;
  }

  const scheduleDraw = useRef((needBase: boolean, needOverlay: boolean) => {
    if (needBase) dirtyBaseRef.current = true;
    if (needOverlay) dirtyOverlayRef.current = true;
    if (rafIdRef.current !== null) return;

    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      const { width, height, dpr } = sizeRef.current;
      const latest = latestRef.current;
      const vp = liveViewportRef.current;

      if (dirtyBaseRef.current) {
        dirtyBaseRef.current = false;
        const baseCanvas = baseCanvasRef.current;
        const ctx = baseCanvas?.getContext('2d');
        if (ctx) {
          renderBaseCanvas(ctx, width, height, dpr, {
            dataset: latest.dataset,
            receivedCount: latest.receivedCount,
            viewport: vp,
            scaleMode: latest.scaleMode,
            visibility: latest.visibility,
            limitSpec: latest.limitSpec,
            markers: latest.markers,
            useRawMarkerValues: latest.useRawMarkerValues,
            selectedMarkerId: latest.selectedMarkerId,
            limitLineStyle: latest.limitLineStyle,
            yAxisUnitLabel: latest.yAxisUnitLabel,
            colors: latest.colors,
            referenceDb: latest.referenceDb,
            comparisonTraces: latest.comparisonTraces,
          });
        }
      }

      if (dirtyOverlayRef.current) {
        dirtyOverlayRef.current = false;
        const overlayCanvas = overlayCanvasRef.current;
        const ctx = overlayCanvas?.getContext('2d');
        if (ctx) {
          const plot = getPlotBox(width, height);
          const drag = rangeDragRef.current?.preview;
          const selection = latest.activeRange;
          renderOverlayCanvas(ctx, width, height, dpr, {
            viewport: vp,
            scaleMode: latest.scaleMode,
            activeRange: selection
              ? rangeFrequencies(
                  selection,
                  plot,
                  vp,
                  latest.scaleMode,
                  rangeCenterRef.current ?? selection.centerX,
                )
              : null,
            dragRange: drag ? rangeFrequencies(drag, plot, vp, latest.scaleMode) : null,
            hoverX: hoverRef.current.x,
            hoverY: hoverRef.current.y,
            hoverSample: hoverRef.current.sample,
            waveformEditMode: latest.waveformEditMode,
          });
        }
      }
    });
  }).current;

  // React props 变化时标脏并合并进下一帧 rAF，同时若鼠标光圈在图内则刷新光圈高度和读数
  useEffect(() => {
    if (hoverRef.current.x !== null && hoverRef.current.y !== null && receivedCount > 0) {
      const plot = getPlotBox(sizeRef.current.width, sizeRef.current.height);
      const targetHz = xToFreq(hoverRef.current.x, liveViewportRef.current, scaleMode, plot.left, plot.width);
      const candidate = findNearestReceivedPoint(
        dataset,
        receivedCount,
        targetHz,
        activeDetector,
        limitSpec,
        factorCorrection,
      );
      hoverRef.current.sample = candidate
        ? {
            freqHz: candidate.freqHz,
            readingDb: candidate.rawDb ?? candidate.readingDb,
            detector: activeDetector,
          }
        : null;
      if (hoverTargetRef) {
        hoverTargetRef.current = candidate ? { rawIndex: candidate.rawIndex, freqHz: candidate.freqHz } : null;
      }
      if (liveReadoutRef.current && candidate) {
        const hasLim = Number.isFinite(candidate.limitDb);
        liveReadoutRef.current.textContent =
          `${formatFreqHz(candidate.freqHz)} Hz | ` +
          `${candidate.detector} ${formatDb(candidate.readingDb)} dBμV${candidate.factorDb == null ? '' : '（修正后）'} | ` +
          (hasLim
            ? `限值${candidate.limitSlot} ${formatDb(candidate.limitDb)} dBμV | 余量 ${formatDb(candidate.marginDb)} dB`
            : `限值${candidate.limitSlot} 缺失`);
      }
    }
    if (activeRange) {
      const plot = getPlotBox(sizeRef.current.width, sizeRef.current.height);
      const freqs = rangeFrequencies(
        activeRange,
        plot,
        liveViewportRef.current,
        scaleMode,
        rangeCenterRef.current ?? activeRange.centerX,
      );
      if (activeRangeFreqsRef) activeRangeFreqsRef.current = freqs;
      onRangeFreqsChange?.(freqs);
    } else if (activeRangeFreqsRef) {
      activeRangeFreqsRef.current = null;
    }
    scheduleDraw(true, true);
  }, [
    dataset,
    receivedCount,
    viewport,
    scaleMode,
    visibility,
    limitSpec,
    markers,
    useRawMarkerValues,
    selectedMarkerId,
    activeRange,
    activeDetector,
    limitLineStyle,
    yAxisUnitLabel,
    colors,
    referenceDb,
    comparisonTraces,
    waveformEditMode,
    factorCorrection,
    hoverTargetRef,
    liveReadoutRef,
    onRangeFreqsChange,
    scheduleDraw,
  ]);

  // 监听容器尺寸变化，同步 HiDPI 画布缓冲像素
  useEffect(() => {
    const el = containerRef.current;
    const overlay = overlayCanvasRef.current;
    if (!el || !overlay) return;

    const syncCanvasSize = () => {
      const rect = overlay.getBoundingClientRect();
      const width = Math.max(320, Math.round(rect.width));
      const height = Math.max(260, Math.round(rect.height));
      const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
      sizeRef.current = { width, height, dpr };

      const pw = Math.round(width * dpr);
      const ph = Math.round(height * dpr);

      for (const canvas of [baseCanvasRef.current, overlayCanvasRef.current]) {
        if (!canvas) continue;
        if (canvas.width !== pw || canvas.height !== ph) {
          canvas.width = pw;
          canvas.height = ph;
        }
      }
      scheduleDraw(true, true);
    };

    syncCanvasSize();
    const ro = new ResizeObserver(syncCanvasSize);
    ro.observe(el);

    return () => {
      ro.disconnect();
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [scheduleDraw]);

  // 鼠标事件：直接在 Canvas 层处理，移动时不触发任何 React state 更新
  useEffect(() => {
    const overlay = overlayCanvasRef.current;
    if (!overlay) return;

    const getLocalPos = (e: { clientX: number; clientY: number }) => {
      const rect = overlay.getBoundingClientRect();
      return {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      };
    };

    const inPlot = (x: number, y: number) => {
      const plot = getPlotBox(sizeRef.current.width, sizeRef.current.height);
      return x >= plot.left && x <= plot.right && y >= plot.top && y <= plot.bottom;
    };

    const updateHoverReadout = (x: number, y: number) => {
      const latest = latestRef.current;
      const plot = getPlotBox(sizeRef.current.width, sizeRef.current.height);
      if (!inPlot(x, y)) {
        hoverRef.current = { x: null, y: null, sample: null };
        if (latest.hoverTargetRef) latest.hoverTargetRef.current = null;
        if (liveReadoutRef.current) {
          liveReadoutRef.current.textContent = '鼠标移入波形区查看实时频点、读数与余量';
        }
        return;
      }

      const targetHz = xToFreq(x, liveViewportRef.current, latest.scaleMode, plot.left, plot.width);
      const candidate = findNearestReceivedPoint(
        latest.dataset,
        latest.receivedCount,
        targetHz,
        latest.activeDetector,
        latest.limitSpec,
        latest.factorCorrection,
      );

      if (latest.hoverTargetRef) {
        latest.hoverTargetRef.current = candidate ? { rawIndex: candidate.rawIndex, freqHz: candidate.freqHz } : null;
      }

      hoverRef.current = {
        x,
        y,
        sample: candidate
          ? {
              freqHz: candidate.freqHz,
              readingDb: candidate.rawDb ?? candidate.readingDb,
              detector: latest.activeDetector,
            }
          : null,
      };

      if (liveReadoutRef.current) {
        if (candidate) {
          const hasLim = Number.isFinite(candidate.limitDb);
          liveReadoutRef.current.textContent =
            `${formatFreqHz(candidate.freqHz)} Hz | ` +
            `${candidate.detector} ${formatDb(candidate.readingDb)} dBμV${candidate.factorDb == null ? '' : '（修正后）'} | ` +
            (hasLim
              ? `限值${candidate.limitSlot} ${formatDb(candidate.limitDb)} dBμV | 余量 ${formatDb(candidate.marginDb)} dB`
              : `限值${candidate.limitSlot} 缺失`);
        } else if (latest.receivedCount > 0) {
          liveReadoutRef.current.textContent = `${formatFreqHz(targetHz)} Hz | ${latest.activeDetector} 当前记录缺失`;
        } else {
          liveReadoutRef.current.textContent = `${formatFreqHz(targetHz)} Hz | 暂无已接收采样点`;
        }
      }
    };

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };

    const adjustRange = (x: number) => {
      const drag = rangeDragRef.current;
      if (!drag) return null;
      const dx = x - drag.startX;
      if (!drag.preview && Math.abs(dx) < 4) return null;
      const plot = getPlotBox(sizeRef.current.width, sizeRef.current.height);
      drag.preview = { centerX: x, halfWidth: clamp(drag.halfWidth + dx, 6, plot.width / 2) };
      return drag.preview;
    };

    const onPointerDown = (e: PointerEvent) => {
      const pos = getLocalPos(e);
      if (rangeDragRef.current || panDragRef.current || !inPlot(pos.x, pos.y)) return;

      const latest = latestRef.current;
      const plot = getPlotBox(sizeRef.current.width, sizeRef.current.height);

      if (e.button === 2) {
        e.preventDefault();
        rangeDragRef.current = {
          startX: pos.x,
          halfWidth: latest.activeRange?.halfWidth ?? plot.width * 24 / 1046,
          preview: null,
        };
        overlay.setPointerCapture(e.pointerId);
        return;
      }

      if (e.button === 0) {
        panDragRef.current = {
          startX: pos.x,
          startY: pos.y,
          startViewport: liveViewportRef.current,
          moved: false,
        };
        overlay.setPointerCapture(e.pointerId);
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const pos = getLocalPos(e);
      const latest = latestRef.current;
      const plot = getPlotBox(sizeRef.current.width, sizeRef.current.height);

      if (rangeDragRef.current) {
        adjustRange(pos.x);
        updateHoverReadout(pos.x, pos.y);
        scheduleDraw(false, true);
        return;
      }

      if (panDragRef.current) {
        const pan = panDragRef.current;
        const dx = pos.x - pan.startX;
        const dy = pos.y - pan.startY;
        if (!pan.moved && Math.hypot(dx, dy) >= 5) {
          pan.moved = true;
        }
        if (pan.moved) {
          liveViewportRef.current = panViewportByRatio(
            pan.startViewport,
            latest.scaleMode,
            dx / Math.max(1, plot.width),
          );
          updateHoverReadout(pos.x, pos.y);
          scheduleDraw(true, true);
        }
        return;
      }

      if (latest.activeRange && inPlot(pos.x, pos.y)) {
        rangeCenterRef.current = pos.x;
        const liveFreqs = rangeFrequencies(
          latest.activeRange,
          plot,
          liveViewportRef.current,
          latest.scaleMode,
          pos.x,
        );
        if (latest.activeRangeFreqsRef) latest.activeRangeFreqsRef.current = liveFreqs;
      }
      updateHoverReadout(pos.x, pos.y);
      scheduleDraw(false, true);
    };

    const onPointerUp = (e: PointerEvent) => {
      const pos = getLocalPos(e);
      const latest = latestRef.current;
      const plot = getPlotBox(sizeRef.current.width, sizeRef.current.height);

      if (e.button === 2 && rangeDragRef.current) {
        const selection = adjustRange(pos.x);
        rangeDragRef.current = null;
        if (overlay.hasPointerCapture(e.pointerId)) {
          overlay.releasePointerCapture(e.pointerId);
        }

        rangeCenterRef.current = selection?.centerX ?? null;
        latest.onRangeChange(selection);
        const nextFreqs = selection ? rangeFrequencies(selection, plot, liveViewportRef.current, latest.scaleMode) : null;
        if (latest.activeRangeFreqsRef) latest.activeRangeFreqsRef.current = nextFreqs;
        latest.onRangeFreqsChange?.(nextFreqs);
        scheduleDraw(false, true);
        return;
      }

      if (e.button === 0 && panDragRef.current) {
        const pan = panDragRef.current;
        panDragRef.current = null;
        if (overlay.hasPointerCapture(e.pointerId)) {
          overlay.releasePointerCapture(e.pointerId);
        }

        const wasMoved = pan.moved || Math.hypot(pos.x - pan.startX, pos.y - pan.startY) >= 5;
        if (wasMoved) {
          latest.onViewportChange(liveViewportRef.current);
          scheduleDraw(true, true);
          return;
        }

        // 编辑模式下单击画布不误标 Mark，方便聚焦后直接按键盘上下键调节
        if (latest.waveformEditMode) return;

        if (!inPlot(pos.x, pos.y) || latest.receivedCount <= 0) return;

        const clickFreqHz = xToFreq(
          pos.x,
          liveViewportRef.current,
          latest.scaleMode,
          plot.left,
          plot.width,
        );

        const selection = latest.activeRange;
        if (selection) {
          rangeCenterRef.current = pos.x;
          scheduleDraw(false, true);
        }
        const candidate = selection
          ? findMinMarginPointInRange(
              latest.dataset,
              latest.receivedCount,
              rangeFrequencies(selection, plot, liveViewportRef.current, latest.scaleMode, pos.x),
              latest.activeDetector,
              latest.limitSpec,
              latest.factorCorrection,
            )
          : findNearestReceivedPoint(
              latest.dataset, latest.receivedCount, clickFreqHz, latest.activeDetector, latest.limitSpec, latest.factorCorrection,
            );

        if (candidate) {
          latest.onPickMarker(candidate);
        }
      }
    };

    const onPointerCancel = () => {
      rangeDragRef.current = null;
      panDragRef.current = null;
      scheduleDraw(false, true);
    };

    const onPointerLeave = () => {
      hoverRef.current = { x: null, y: null, sample: null };
      if (latestRef.current.hoverTargetRef) latestRef.current.hoverTargetRef.current = null;
      if (liveReadoutRef.current) {
        liveReadoutRef.current.textContent = '鼠标移入波形区查看实时频点、读数与余量';
      }
      scheduleDraw(false, true);
    };

    const onWheel = (e: WheelEvent) => {
      const pos = getLocalPos(e);
      if (rangeDragRef.current || panDragRef.current || !inPlot(pos.x, pos.y)) return;
      e.preventDefault();

      const latest = latestRef.current;
      const plot = getPlotBox(sizeRef.current.width, sizeRef.current.height);
      const anchorRatio = clamp((pos.x - plot.left) / Math.max(1, plot.width), 0, 1);
      const factor = e.deltaY < 0 ? 0.8 : 1.25;

      const nextVp = zoomViewportAtX(
        liveViewportRef.current,
        latest.scaleMode,
        anchorRatio,
        factor,
      );
      liveViewportRef.current = nextVp;
      latest.onViewportChange(nextVp);
      updateHoverReadout(pos.x, pos.y);
      scheduleDraw(true, true);
    };

    overlay.addEventListener('contextmenu', onContextMenu);
    overlay.addEventListener('pointerdown', onPointerDown);
    overlay.addEventListener('pointermove', onPointerMove);
    overlay.addEventListener('pointerup', onPointerUp);
    overlay.addEventListener('pointercancel', onPointerCancel);
    overlay.addEventListener('lostpointercapture', onPointerCancel);
    overlay.addEventListener('pointerleave', onPointerLeave);
    overlay.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      overlay.removeEventListener('contextmenu', onContextMenu);
      overlay.removeEventListener('pointerdown', onPointerDown);
      overlay.removeEventListener('pointermove', onPointerMove);
      overlay.removeEventListener('pointerup', onPointerUp);
      overlay.removeEventListener('pointercancel', onPointerCancel);
      overlay.removeEventListener('lostpointercapture', onPointerCancel);
      overlay.removeEventListener('pointerleave', onPointerLeave);
      overlay.removeEventListener('wheel', onWheel);
    };
  }, [scheduleDraw]);

  return (
    <div
      ref={containerRef}
      data-testid="waveform-stage"
      className="ce-svg-wrap"
    >
      <canvas
        ref={baseCanvasRef}
        data-testid="waveform-base-canvas"
        className="absolute inset-0 block h-full w-full"
      />
      <canvas
        ref={overlayCanvasRef}
        data-testid="waveform-overlay-canvas"
        className="absolute inset-0 block h-full w-full cursor-crosshair"
      />
      {overlayBanner}
    </div>
  );
}
