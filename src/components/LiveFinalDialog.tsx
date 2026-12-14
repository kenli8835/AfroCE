import { useEffect, useMemo, useRef, useState } from 'react';
import { evalLimitPairAtHz, getLimitForDetector } from '../domain/limits';
import type { Detector, LimitSpec, MarkerRecord } from '../domain/types';
import type { FinalDetectorMode } from '../services/finalClient';
import type {
  LiveFinalAction, LiveFinalConfigPatch, LiveFinalHistoryPoint, LiveFinalSnapshot, LiveRecMode, ReceiverJob,
} from '../services/receiverClient';

const MHz = (hz: number) => (hz / 1e6).toFixed(4) + ' MHz';
const db = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? '—' : value.toFixed(2);
const roundDb = (value: number) => Math.round(value * 100) / 100;
const fmtKhz = (hz: number | null | undefined) => {
  if (hz == null || !Number.isFinite(hz)) return '—';
  if (hz >= 1e6) return (hz / 1e6).toFixed(hz % 1e6 === 0 ? 0 : 2) + ' MHz';
  if (hz >= 1e3) return (hz / 1e3).toFixed(hz % 1e3 === 0 ? 0 : 1) + ' kHz';
  return hz.toFixed(0) + ' Hz';
};

export const ALL_LIVE_DETECTORS: readonly Detector[] = ['PK', 'QP', 'AVG'];
const detectorNames: Record<Detector, string> = { PK: '峰值', QP: '准峰值', AVG: '平均值' };

export function autoSanDefaults(freqHz: number): { spanKhz: number; rbwKhz: number; vbwKhz: number } {
  const spanKhz = freqHz < 150_000 ? 10 : freqHz < 500_000 ? 50 : freqHz < 5_000_000 ? 100 : freqHz < 30_000_000 ? 200 : 1000;
  const rbwKhz = freqHz < 150_000 ? 0.2 : freqHz < 30_000_000 ? 9 : freqHz < 1_000_000_000 ? 120 : 1000;
  const vbwKhz = rbwKhz <= 0.2 ? 1 : rbwKhz <= 1 ? 3 : rbwKhz <= 10 ? 30 : rbwKhz <= 30 ? 100 : rbwKhz <= 120 ? 300 : Math.min(10000, Math.round(rbwKhz * 3));
  return { spanKhz, rbwKhz, vbwKhz };
}

export function selectedLiveDetectors(mode: FinalDetectorMode): readonly ('QP' | 'AVG')[] {
  return mode === 'qp' ? ['QP'] : mode === 'avg' ? ['AVG'] : ['QP', 'AVG'];
}

export function defaultWriteDetectors(markerDetector: Detector): Record<Detector, boolean> {
  if (markerDetector === 'AVG') {
    return { PK: false, QP: false, AVG: true };
  }
  return { PK: false, QP: true, AVG: true };
}

export function liveReading(rawDb: number, freqHz: number, detector: Detector, limits: LimitSpec, correction: (hz: number) => number) {
  const factorDb = roundDb(correction(freqHz));
  const readingDb = roundDb(rawDb + factorDb);
  const { limitSlot, limitDb } = getLimitForDetector(limits, freqHz, detector);
  const marginDb = roundDb(limitDb - readingDb);
  return { readingDb, rawDb: roundDb(rawDb), factorDb, limitSlot, limitDb, marginDb, pass: Number.isFinite(limitDb) && readingDb <= limitDb };
}

function parseOptionalPositive(raw: string, label: string, min: number, max: number): { value: number | null; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return { value: null, error: `${label} 需在 ${min} ~ ${max} 范围内，或留空使用默认自动值` };
  }
  return { value: parsed };
}

export interface SanYBounds {
  lo: number;
  hi: number;
}

/**
 * Compute a stable, monotonically expanding Y-axis range for the SAN canvas.
 * When both live & MaxHold are enabled, noisy negative dips in the live trace
 * are clamped relative to MaxHold floor so they never yank the Y-axis down and
 * cause the red MaxHold line to bounce vertically.
 */
export function computeStickySanYBounds(
  prev: SanYBounds | null,
  trace: ReadonlyArray<readonly [number, number, number, number, number]>,
  showLive: boolean,
  showMaxHold: boolean,
): SanYBounds {
  if (!trace.length) return { lo: 20, hi: 85 };
  let minVal = Infinity;
  let maxVal = -Infinity;
  let maxHoldMin = Infinity;
  for (const p of trace) {
    if (Number.isFinite(p[2]) && p[2] < maxHoldMin) maxHoldMin = p[2];
    if (showMaxHold || !showLive) {
      if (Number.isFinite(p[2])) {
        if (p[2] < minVal) minVal = p[2];
        if (p[2] > maxVal) maxVal = p[2];
      }
    }
    if (Number.isFinite(p[3])) {
      if (p[3] < minVal) minVal = p[3];
      if (p[3] > maxVal) maxVal = p[3];
    }
    if (Number.isFinite(p[4])) {
      if (p[4] < minVal) minVal = p[4];
      if (p[4] > maxVal) maxVal = p[4];
    }
  }
  if (showLive || !showMaxHold) {
    // When MaxHold is visible alongside Live, floor-clamp live dips to (maxHoldMin - 15 dB)
    // so random noise-floor notches don't continuously stretch the vertical scale.
    const liveFloorClamp = showMaxHold && Number.isFinite(maxHoldMin) ? maxHoldMin - 15 : -Infinity;
    for (const p of trace) {
      if (!Number.isFinite(p[1])) continue;
      const eff = Math.max(p[1], liveFloorClamp);
      if (eff < minVal) minVal = eff;
      if (p[1] > maxVal) maxVal = p[1];
    }
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return prev ?? { lo: 20, hi: 85 };
  const rawLo = Math.floor((minVal - 5) / 10) * 10;
  const rawHi = Math.max(rawLo + 20, Math.ceil((maxVal + 8) / 10) * 10);
  if (!prev) return { lo: rawLo, hi: rawHi };
  return {
    lo: Math.min(prev.lo, rawLo),
    hi: Math.max(prev.hi, rawHi),
  };
}

interface PeakCanvasProps {
  snapshot?: LiveFinalSnapshot;
  limits: LimitSpec;
  correction: (hz: number) => number;
  showLive: boolean;
  showMaxHold: boolean;
  showPeakMark: boolean;
  manualMarkHz: number | null;
  onPickFreq: (hz: number) => void;
  onDoubleClickFreq: (hz: number) => void;
}

function PeakCanvas({
  snapshot, limits, correction, showLive, showMaxHold, showPeakMark, manualMarkHz, onPickFreq, onDoubleClickFreq,
}: PeakCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const plotRef = useRef<{ left: number; top: number; w: number; h: number; start: number; end: number }>({
    left: 44, top: 22, w: 1, h: 1, start: 0, end: 1,
  });
  const yBoundsRef = useRef<{ key: string; peakRaw: number | null; bounds: SanYBounds } | null>(null);

  const trace = useMemo(() => snapshot?.trace?.map(([hz, live, max]) => {
    const factor = correction(hz);
    const pair = evalLimitPairAtHz(limits, hz, 'min');
    return [hz, live + factor, max + factor, pair.limitA, pair.limitB] as const;
  }) ?? [], [snapshot?.trace, correction, limits]);

  const activePeak = useMemo(() => {
    if (!snapshot) return null;
    if (!showMaxHold && showLive && snapshot.livePeakHz != null && snapshot.livePeakRaw != null) {
      return { hz: snapshot.livePeakHz, db: snapshot.livePeakRaw + correction(snapshot.livePeakHz), label: '最大点(实时)' };
    }
    if (snapshot.peakHz != null && snapshot.peakRaw != null) {
      return { hz: snapshot.peakHz, db: snapshot.peakRaw + correction(snapshot.peakHz), label: '最大点' };
    }
    return null;
  }, [snapshot, showMaxHold, showLive, correction]);

  const manualPoint = useMemo(() => {
    if (manualMarkHz == null || !trace.length) return null;
    let best = trace[0]!;
    let bestDist = Math.abs(best[0] - manualMarkHz);
    for (const pt of trace) {
      const dist = Math.abs(pt[0] - manualMarkHz);
      if (dist < bestDist) { best = pt; bestDist = dist; }
    }
    const val = showMaxHold || !showLive ? best[2] : best[1];
    return { hz: best[0], db: val };
  }, [manualMarkHz, trace, showMaxHold, showLive]);

  useEffect(() => {
    const canvas = canvasRef.current!;
    const draw = () => {
      const { width, height } = canvas.getBoundingClientRect();
      if (width <= 60 || !height) return;
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      const ctx = canvas.getContext('2d')!;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      const left = 44, top = 22, w = width - left - 16, h = height - top - 24;
      const boundsKey = `${snapshot?.centerHz ?? ''}:${snapshot?.spanKhz ?? ''}:${snapshot?.rbwHz ?? ''}:${snapshot?.vbwHz ?? ''}:${showLive ? 1 : 0}:${showMaxHold ? 1 : 0}`;
      const peakDropped = snapshot?.peakRaw != null
        && yBoundsRef.current?.peakRaw != null
        && snapshot.peakRaw + 0.05 < yBoundsRef.current.peakRaw;
      const prevBounds = (
        trace.length
        && yBoundsRef.current
        && yBoundsRef.current.key === boundsKey
        && !peakDropped
      ) ? yBoundsRef.current.bounds : null;
      const nextBounds = computeStickySanYBounds(prevBounds, trace, showLive, showMaxHold);
      yBoundsRef.current = trace.length
        ? { key: boundsKey, peakRaw: snapshot?.peakRaw ?? null, bounds: nextBounds }
        : null;
      const { lo, hi } = nextBounds;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillStyle = '#64748b';
      ctx.strokeStyle = '#e2e8f0';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let i = 0; i <= 4; i += 1) {
        const yPos = top + h * i / 4;
        ctx.beginPath(); ctx.moveTo(left, yPos); ctx.lineTo(left + w, yPos); ctx.stroke();
        ctx.fillText((hi - (hi - lo) * i / 4).toFixed(0), left - 6, yPos);
      }
      ctx.strokeStyle = '#cbd5e1';
      ctx.strokeRect(left, top, w, h);
      if (!trace.length) {
        ctx.textAlign = 'center';
        ctx.fillText('正在频谱仪模式下展开窄带波形…', left + w / 2, top + h / 2);
        return;
      }
      const start = trace[0]![0], end = trace.at(-1)![0];
      plotRef.current = { left, top, w, h, start, end };
      const span = Math.max(1, end - start);
      const x = (hz: number) => left + (hz - start) / span * w;
      const y = (value: number) => Math.max(top, Math.min(top + h, top + (hi - value) / (hi - lo) * h));

      ctx.textBaseline = 'top';
      for (const [align, frequency] of [['left', start], ['center', (start + end) / 2], ['right', end]] as const) {
        ctx.textAlign = align;
        ctx.fillText(MHz(frequency), x(frequency), top + h + 5);
      }

      // Limit A (QP) & Limit B (AVG) reference curves inside SAN window
      for (const [col, color, tag] of [[3, '#b91c1c', 'LimA'], [4, '#15803d', 'LimB']] as const) {
        let started = false;
        let lastX = 0, lastY = 0;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([5, 3]);
        ctx.beginPath();
        for (const pt of trace) {
          if (!Number.isFinite(pt[col])) { started = false; continue; }
          const px = x(pt[0]), py = y(pt[col]);
          if (!started) { ctx.moveTo(px, py); started = true; } else ctx.lineTo(px, py);
          lastX = px; lastY = py;
        }
        ctx.stroke();
        ctx.setLineDash([]);
        if (started) {
          ctx.fillStyle = color;
          ctx.font = 'bold 9.5px system-ui, sans-serif';
          ctx.textAlign = 'right';
          ctx.textBaseline = 'bottom';
          ctx.fillText(tag, Math.min(left + w - 3, lastX - 2), Math.max(top + 11, lastY - 2));
        }
      }

      if (showLive) {
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        trace.forEach((point, i) => i ? ctx.lineTo(x(point[0]), y(point[1])) : ctx.moveTo(x(point[0]), y(point[1])));
        ctx.stroke();
      }
      if (showMaxHold) {
        ctx.strokeStyle = '#dc2626';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        trace.forEach((point, i) => i ? ctx.lineTo(x(point[0]), y(point[2])) : ctx.moveTo(x(point[0]), y(point[2])));
        ctx.stroke();
      }

      if (showPeakMark && activePeak) {
        const mx = x(activePeak.hz);
        const my = y(activePeak.db);
        ctx.strokeStyle = ctx.fillStyle = '#0f766e';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(mx, top); ctx.lineTo(mx, top + h); ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath(); ctx.arc(mx, my, 4.2, 0, Math.PI * 2); ctx.fill();
        ctx.font = 'bold 10px system-ui, sans-serif';
        ctx.textBaseline = 'bottom';
        ctx.textAlign = mx > left + w * 0.72 ? 'right' : 'left';
        const tx = mx > left + w * 0.72 ? mx - 6 : mx + 6;
        ctx.fillText(`Max ${MHz(activePeak.hz)} (${db(activePeak.db)})`, tx, Math.max(top + 12, my - 4));
      }

      if (manualPoint) {
        const mx = x(manualPoint.hz);
        const my = y(manualPoint.db);
        ctx.strokeStyle = ctx.fillStyle = '#7c3aed';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 2]);
        ctx.beginPath(); ctx.moveTo(mx, top); ctx.lineTo(mx, top + h); ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(mx, my - 5.5);
        ctx.lineTo(mx + 5.5, my);
        ctx.lineTo(mx, my + 5.5);
        ctx.lineTo(mx - 5.5, my);
        ctx.closePath();
        ctx.fill();
        ctx.font = 'bold 10px system-ui, sans-serif';
        ctx.textBaseline = 'top';
        ctx.textAlign = mx > left + w * 0.68 ? 'right' : 'left';
        const tx = mx > left + w * 0.68 ? mx - 7 : mx + 7;
        ctx.fillText(`Mark ${MHz(manualPoint.hz)} (${db(manualPoint.db)})`, tx, Math.min(top + h - 14, my + 6));
      }

      if (hoverIdx != null && trace[hoverIdx]) {
        const pt = trace[hoverIdx]!;
        const hx = x(pt[0]);
        ctx.strokeStyle = 'rgba(15, 23, 42, 0.35)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(hx, top); ctx.lineTo(hx, top + h); ctx.stroke();
        const marginA = Number.isFinite(pt[3]) ? ` · 余量A ${db(pt[3] - pt[2])} dB` : '';
        const hud = `${MHz(pt[0])}  实时 ${db(pt[1])} / 最大 ${db(pt[2])} dBμV${marginA}`;
        ctx.font = '10.5px system-ui, sans-serif';
        const tw = ctx.measureText(hud).width + 12;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
        ctx.fillRect(left + 4, 3, tw, 16);
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(hud, left + 10, 11);
      }
    };
    draw();
    const resize = new ResizeObserver(draw);
    resize.observe(canvas);
    return () => resize.disconnect();
  }, [trace, showLive, showMaxHold, showPeakMark, activePeak, manualPoint, hoverIdx]);

  function findTraceIndex(clientX: number): number | null {
    const canvas = canvasRef.current;
    if (!canvas || !trace.length) return null;
    const rect = canvas.getBoundingClientRect();
    const { left, w, start, end } = plotRef.current;
    const px = clientX - rect.left;
    if (px < left || px > left + w) return null;
    const targetHz = start + ((px - left) / Math.max(1, w)) * (end - start);
    let bestIdx = 0;
    let bestDist = Math.abs(trace[0]![0] - targetHz);
    for (let i = 1; i < trace.length; i += 1) {
      const dist = Math.abs(trace[i]![0] - targetHz);
      if (dist < bestDist) { bestIdx = i; bestDist = dist; }
    }
    return bestIdx;
  }

  return (
    <canvas
      id="ceFlSanCanvas"
      ref={canvasRef}
      aria-label="窄带实时迹线及 MaxHold（左键标点，双击进入接收机）"
      style={{ cursor: trace.length ? 'crosshair' : 'default' }}
      onMouseMove={(event) => setHoverIdx(findTraceIndex(event.clientX))}
      onMouseLeave={() => setHoverIdx(null)}
      onClick={(event) => {
        const idx = findTraceIndex(event.clientX);
        if (idx != null && trace[idx]) onPickFreq(trace[idx]![0]);
      }}
      onDoubleClick={(event) => {
        const idx = findTraceIndex(event.clientX);
        if (idx != null && trace[idx]) onDoubleClickFreq(trace[idx]![0]);
      }}
    />
  );
}

function RecTrendCanvas({
  history, lockedHz, limits, correction,
}: {
  history: readonly LiveFinalHistoryPoint[];
  lockedHz: number | null | undefined;
  limits: LimitSpec;
  correction: (hz: number) => number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const { width, height } = canvas.getBoundingClientRect();
      if (width <= 60 || !height) return;
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      const ctx = canvas.getContext('2d')!;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      const left = 40, top = 10, w = width - left - 12, h = height - top - 16;
      const factor = lockedHz != null ? correction(lockedHz) : 0;
      const pair = lockedHz != null ? evalLimitPairAtHz(limits, lockedHz, 'min') : { limitA: NaN, limitB: NaN };

      const vals: number[] = [];
      for (const pt of history) {
        for (const d of ALL_LIVE_DETECTORS) {
          const hv = pt.hold[d];
          const lv = pt.live[d];
          if (hv != null && Number.isFinite(hv)) vals.push(hv + factor);
          if (lv != null && Number.isFinite(lv)) vals.push(lv + factor);
        }
      }
      if (Number.isFinite(pair.limitA)) vals.push(pair.limitA);
      if (Number.isFinite(pair.limitB)) vals.push(pair.limitB);
      const lo = vals.length ? Math.floor((Math.min(...vals) - 4) / 5) * 5 : 10;
      const hi = vals.length ? Math.max(lo + 15, Math.ceil((Math.max(...vals) + 4) / 5) * 5) : 70;

      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
      ctx.font = '9.5px system-ui, sans-serif';
      ctx.fillStyle = '#64748b';
      ctx.strokeStyle = '#e2e8f0';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let i = 0; i <= 2; i += 1) {
        const yPos = top + h * i / 2;
        ctx.beginPath(); ctx.moveTo(left, yPos); ctx.lineTo(left + w, yPos); ctx.stroke();
        ctx.fillText((hi - (hi - lo) * i / 2).toFixed(0), left - 5, yPos);
      }
      ctx.strokeStyle = '#cbd5e1';
      ctx.strokeRect(left, top, w, h);

      const y = (v: number) => top + (hi - v) / (hi - lo) * h;
      for (const [lv, color] of [[pair.limitA, '#b91c1c'], [pair.limitB, '#15803d']] as const) {
        if (!Number.isFinite(lv)) continue;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(left, y(lv)); ctx.lineTo(left + w, y(lv)); ctx.stroke();
        ctx.setLineDash([]);
      }

      if (history.length < 2) {
        ctx.fillStyle = '#94a3b8';
        ctx.textAlign = 'center';
        ctx.fillText('实时趋势曲线累积中…', left + w / 2, top + h / 2);
        return;
      }
      const x = (idx: number) => left + (idx / Math.max(1, history.length - 1)) * w;
      const colors: Record<Detector, string> = { PK: '#1d4ed8', QP: '#d97706', AVG: '#0284c7' };
      for (const det of ALL_LIVE_DETECTORS) {
        // Live (thin translucent)
        ctx.strokeStyle = colors[det] + '66';
        ctx.lineWidth = 1;
        ctx.beginPath();
        let started = false;
        history.forEach((pt, idx) => {
          const v = pt.live[det];
          if (v == null || !Number.isFinite(v)) return;
          if (!started) { ctx.moveTo(x(idx), y(v + factor)); started = true; }
          else ctx.lineTo(x(idx), y(v + factor));
        });
        ctx.stroke();

        // MaxHold (solid bold)
        ctx.strokeStyle = colors[det];
        ctx.lineWidth = 1.7;
        ctx.beginPath();
        started = false;
        history.forEach((pt, idx) => {
          const v = pt.hold[det];
          if (v == null || !Number.isFinite(v)) return;
          if (!started) { ctx.moveTo(x(idx), y(v + factor)); started = true; }
          else ctx.lineTo(x(idx), y(v + factor));
        });
        ctx.stroke();
      }
      ctx.fillStyle = '#64748b';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText(`${history[0]!.t.toFixed(1)}s`, left, top + h + 3);
      ctx.textAlign = 'right';
      ctx.fillText(`${history.at(-1)!.t.toFixed(1)}s`, left + w, top + h + 3);
    };
    draw();
    const resize = new ResizeObserver(draw);
    resize.observe(canvas);
    return () => resize.disconnect();
  }, [history, lockedHz, limits, correction]);

  return <canvas id="ceFlTrendCanvas" ref={canvasRef} aria-label="接收机实时电平与 MaxHold 趋势图" />;
}

interface Props {
  marker: MarkerRecord;
  markerNumber: number;
  line: string;
  limits: LimitSpec;
  correction: (hz: number) => number;
  job?: ReceiverJob;
  busy: boolean;
  error: string;
  onAction: (action: LiveFinalAction, options?: {
    frequencyHz?: number;
    config?: LiveFinalConfigPatch;
    commitDetectors?: readonly Detector[];
  }) => void;
  onClose: () => void;
}

export function LiveFinalDialog({ marker, markerNumber, line, limits, correction, job, busy, error,
  onAction, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const live = job?.liveFinal;
  const activeCenterHz = live?.centerHz ?? marker.freqHz;
  const autoDef = useMemo(() => autoSanDefaults(activeCenterHz), [activeCenterHz]);

  const [spanInput, setSpanInput] = useState('');
  const [rbwInput, setRbwInput] = useState('');
  const [vbwInput, setVbwInput] = useState('');
  const [swtInput, setSwtInput] = useState('');
  const [mtInput, setMtInput] = useState('1');
  const [paramError, setParamError] = useState('');

  const [showLive, setShowLive] = useState(true);
  const [showMaxHold, setShowMaxHold] = useState(true);
  const [showPeakMark, setShowPeakMark] = useState(true);
  const [manualMarkHz, setManualMarkHz] = useState<number | null>(null);
  const [writeDetectors, setWriteDetectors] = useState<Record<Detector, boolean>>(() => defaultWriteDetectors(marker.detector));
  const [cispr15Active, setCispr15Active] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => { dialog.close(); };
  }, []);

  const inReceiver = live?.stage === 'rec';
  const running = job?.status === 'running';
  const fault = job?.error || error || paramError;
  const locked = live?.lockedHz;
  const changing = busy || Boolean(live?.pending);
  const recMode: LiveRecMode = live?.recMode === 'hw_cont' ? 'hw_cont' : 'dual';

  const syncedMtRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (live?.mtS != null && syncedMtRef.current !== live.mtS) {
      syncedMtRef.current = live.mtS;
      setMtInput(String(live.mtS));
    }
  }, [live?.mtS]);

  useEffect(() => {
    if (!inReceiver) setCispr15Active(false);
  }, [inReceiver, locked]);

  const autoPeakHz = !showMaxHold && showLive ? (live?.livePeakHz ?? live?.peakHz ?? null) : (live?.peakHz ?? null);
  const autoPeakRaw = !showMaxHold && showLive ? (live?.livePeakRaw ?? live?.peakRaw ?? null) : (live?.peakRaw ?? null);
  const targetHz = manualMarkHz ?? autoPeakHz;
  const targetLabel = manualMarkHz != null ? '手动标点' : '最大点';
  const manualLevelDb = useMemo(() => {
    if (manualMarkHz == null || !live?.trace?.length) return null;
    let best = live.trace[0]!;
    let bestDist = Math.abs(best[0] - manualMarkHz);
    for (const pt of live.trace) {
      const dist = Math.abs(pt[0] - manualMarkHz);
      if (dist < bestDist) { best = pt; bestDist = dist; }
    }
    const raw = showMaxHold || !showLive ? best[2] : best[1];
    return raw + correction(best[0]);
  }, [manualMarkHz, live?.trace, showMaxHold, showLive, correction]);

  const selectedCommit = useMemo(
    () => ALL_LIVE_DETECTORS.filter((d) => writeDetectors[d]),
    [writeDetectors],
  );

  const canLock = running && !changing && !inReceiver && targetHz != null;
  const overload = Boolean(live?.overload);
  const cispr15Elapsed = live?.recElapsedS ?? 0;
  const cispr15Done = cispr15Active && cispr15Elapsed >= 15.0 && !overload;
  const hasHold = locked != null && !overload && selectedCommit.length > 0 && selectedCommit.every((detector) =>
    live?.maxHold[detector] != null && Number.isFinite(getLimitForDetector(limits, locked, detector).limitDb));
  const missingLimit = locked != null && selectedCommit.some((detector) => !Number.isFinite(getLimitForDetector(limits, locked, detector).limitDb));

  const targetDisplay = targetHz != null
    ? MHz(targetHz) + ' · ' + db(manualMarkHz != null ? manualLevelDb : (autoPeakRaw != null ? autoPeakRaw + correction(targetHz) : null)) + ' dBμV'
    : '扫描中…';

  const lockAt = (hz: number | null) => {
    if (hz == null || !running || changing || inReceiver) return;
    setParamError('');
    onAction('lock', { frequencyHz: hz });
  };

  function zoomSpan(factor: number) {
    if (!running || changing || inReceiver) return;
    const current = live?.spanKhz ?? autoDef.spanKhz;
    const next = Math.max(1, Math.min(50_000, Math.round(current * factor * 10) / 10));
    setSpanInput(String(next));
    setManualMarkHz(null);
    onAction('config', { config: { spanKhz: next } });
  }

  function recenterAtTarget() {
    if (!running || changing || inReceiver || targetHz == null) return;
    setParamError('');
    setManualMarkHz(null);
    onAction('recenter', { frequencyHz: targetHz });
  }

  function applySanConfig(resetToDefault = false) {
    setParamError('');
    if (resetToDefault) {
      setSpanInput(''); setRbwInput(''); setVbwInput(''); setSwtInput('');
      setManualMarkHz(null);
      onAction('config', { config: { spanKhz: null, rbwKhz: null, vbwKhz: null, swtMs: null } });
      return;
    }
    const span = parseOptionalPositive(spanInput, 'Span (kHz)', 0.1, 500_000);
    if (span.error) { setParamError(span.error); return; }
    const rbw = parseOptionalPositive(rbwInput, 'RBW (kHz)', 0.001, 10_000);
    if (rbw.error) { setParamError(rbw.error); return; }
    const vbw = parseOptionalPositive(vbwInput, 'VBW (kHz)', 0.001, 50_000);
    if (vbw.error) { setParamError(vbw.error); return; }
    const swt = parseOptionalPositive(swtInput, 'SWT (ms)', 0.1, 600_000);
    if (swt.error) { setParamError(swt.error); return; }
    setManualMarkHz(null);
    onAction('config', {
      config: { spanKhz: span.value, rbwKhz: rbw.value, vbwKhz: vbw.value, swtMs: swt.value },
    });
  }

  function applyMtConfig() {
    setParamError('');
    const parsed = Number(mtInput.trim());
    if (!Number.isFinite(parsed) || parsed < 0.001 || parsed > 100) {
      setParamError('接收机 MT（测量时间）需在 0.001 ~ 100 s 范围内');
      return;
    }
    onAction('config', { config: { mtS: parsed } });
  }

  function switchRecMode(nextMode: LiveRecMode) {
    if (nextMode === recMode || !running || changing) return;
    setParamError('');
    onAction('config', { config: { recMode: nextMode } });
  }

  function toggleWriteDetector(det: Detector) {
    setWriteDetectors((prev) => ({ ...prev, [det]: !prev[det] }));
  }

  return (
    <dialog ref={dialogRef} className="ce-fl-modal ce-workbench" aria-labelledby="ce-live-final-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <header className="ce-fl-head">
        <div className="ce-fl-title-grp">
          <h3 id="ce-live-final-title">单点临时精测台</h3>
          <span className="ce-fl-freq-badge">M{markerNumber} · {MHz(marker.freqHz)} · {line || '—'}</span>
          <span className={'std-badge ' + (fault ? 'std-badge--void' : running ? 'std-badge--fam' : 'std-badge--nopdf')}>
            {fault ? '异常' : running ? inReceiver ? (recMode === 'hw_cont' ? '硬件连续保持' : '接收机双显监测') : '频谱仪展频' : job ? '已停止' : '启动中'}
          </span>
        </div>
        <button type="button" className="ce-fl-close" aria-label="关闭窗口" disabled={busy} onClick={onClose}>✕</button>
      </header>

      <div className="ce-fl-steps" role="tablist" aria-label="实时终测阶段">
        <button type="button" role="tab" aria-selected={!inReceiver} className={'ce-fl-step' + (inReceiver ? '' : ' is-on')}
          disabled={!running || changing || !inReceiver} onClick={() => onAction('search')}><i>1</i>频谱仪模式 · 展频选峰</button>
        <span className="ce-fl-step-arrow" aria-hidden="true">→</span>
        <button type="button" role="tab" aria-selected={inReceiver} className={'ce-fl-step' + (inReceiver ? ' is-on' : '')}
          disabled={!canLock} onClick={() => lockAt(targetHz)}><i>2</i>接收机模式 · PK / QP / AVG 持续监测</button>
        <span className="ce-fl-msg-inline" role="status">
          {live?.pending ? '等待仪器切换…' : running ? (inReceiver ? `MT=${live?.mtS ?? 1}s · 已运行 ${(live?.recElapsedS ?? 0).toFixed(1)}s` : '扫频中…') : job ? '监测已结束' : '正在连接…'}
        </span>
      </div>

      {fault && <div className="ce-fl-error" role="alert">{fault}</div>}
      {overload && (
        <div className="ce-fl-error" role="alert">
          ⚠️ 接收机检测到输入过载（RF / IF Overload），当前读数无效，已禁止写入。请增大衰减后点击「↺ 重置 MaxHold」重测。
        </div>
      )}

      <section className="ce-fl-pane">
        {inReceiver ? (
          <>
            <div className="ce-fl-rec-bar">
              <div className="ce-fl-rec-left">
                <span className="ce-fl-rec-freq">锁定频点：{locked == null ? '—' : MHz(locked)}</span>
                <span className="ce-fl-rec-rbw">RBW {fmtKhz(live?.recRbwHz)}</span>
                <span className={
                  'ce-fl-settle-pill'
                  + (overload ? ' is-danger' : (cispr15Done || (!cispr15Active && live?.settled)) ? ' is-settled' : (cispr15Active || live?.fluctuating) ? ' is-warn' : '')
                }>
                  {overload
                    ? '⚠️ 输入过载，请增衰减后重置'
                    : cispr15Active
                      ? (cispr15Done
                        ? '✓ 已满 CISPR 16-2-1 15s 观测，可写入'
                        : `⏱ 15s 波动观测中 ${cispr15Elapsed.toFixed(1)} / 15.0s`)
                      : live?.fluctuating
                        ? '⚠ 信号波动中，建议观测满 15s'
                        : live?.settled
                          ? `✓ 读数已稳定 (${(live.stableDurationS ?? 0).toFixed(1)}s)，可写入`
                          : running ? `收敛监测中 (${(live?.stableDurationS ?? 0).toFixed(1)}s)` : '已停止'}
                </span>
              </div>
              <div className="ce-fl-rec-right">
                <button
                  type="button"
                  className={'btn tiny ghost ce-fl-obs15-btn' + (cispr15Active ? ' is-on' : '')}
                  disabled={!running || changing}
                  onClick={() => { setCispr15Active(true); onAction('reset'); }}
                  title="依据 CISPR 16-2-1 波动骚扰条款：重置 MaxHold 并连续观测 15 秒记录最高值"
                >
                  ⏱ 15s 合规观测
                </button>
                <div className="ce-fl-mode-seg" role="group" aria-label="接收机采集模式">
                  <button type="button" className={'ce-fl-mode-btn' + (recMode === 'dual' ? ' is-on' : '')}
                    disabled={!running || changing} onClick={() => switchRecMode('dual')}
                    title="背靠背单次测量（不重置硬件 MaxHold），同时刷新实时值与最大保持">双显模式</button>
                  <button type="button" className={'ce-fl-mode-btn' + (recMode === 'hw_cont' ? ' is-on' : '')}
                    disabled={!running || changing} onClick={() => switchRecMode('hw_cont')}
                    title="对齐法拉底层：INIT1:CONT ON 硬件无缝连续运行，200ms 轮询 PHOL 最大保持">硬件连续</button>
                </div>
                <form className="ce-fl-mt-form" onSubmit={(e) => { e.preventDefault(); applyMtConfig(); }}>
                  <label className="ce-fl-param-inline">
                    <span>MT (s)</span>
                    <input
                      type="number"
                      step="any"
                      min="0.001"
                      max="100"
                      value={mtInput}
                      disabled={!running || changing}
                      onChange={(e) => setMtInput(e.target.value)}
                      aria-label="接收机测量时间 MT (秒)"
                    />
                  </label>
                  <button type="submit" className="btn tiny ghost" disabled={!running || changing}>应用</button>
                </form>
              </div>
            </div>

            <div className="ce-fl-grid ce-fl-grid-3">
              {ALL_LIVE_DETECTORS.map((detector) => {
                const rawHold = live?.maxHold[detector];
                const holdReading = locked != null && rawHold != null ? liveReading(rawHold, locked, detector, limits, correction) : null;
                const rawLive = live?.live[detector];
                const liveVal = locked != null && rawLive != null ? rawLive + correction(locked) : null;
                const pass = !overload && holdReading && Number.isFinite(holdReading.marginDb) ? holdReading.pass : null;
                const checked = writeDetectors[detector];
                return (
                  <article key={detector} className={'ce-fl-card' + (checked ? '' : ' is-off')}>
                    <div className="ce-fl-card-h">
                      <label className="ce-fl-det-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy}
                          onChange={() => toggleWriteDetector(detector)}
                        />
                        <span className={'ce-fl-det-tag ce-fl-tag-' + detector.toLowerCase()}>
                          {detector} · {detectorNames[detector]}
                        </span>
                      </label>
                      <span className={'std-badge ' + (pass === null ? 'std-badge--nopdf' : pass ? 'std-badge--ok' : 'std-badge--void')}>
                        {overload ? '过载' : pass === null ? holdReading ? '限值缺失' : running ? '监测中' : '待测' : pass ? 'PASS' : 'FAIL'}
                      </span>
                    </div>

                    <div className="ce-fl-dual-vals">
                      <div className="ce-fl-val-box is-hold">
                        <span className="ce-fl-val-lbl">最大保持 <em>写入值</em></span>
                        <div className="ce-fl-big">{db(holdReading?.readingDb)} <small>dBμV</small></div>
                      </div>
                      <div className="ce-fl-val-box is-live">
                        <span className="ce-fl-val-lbl">实时值</span>
                        <div className="ce-fl-live-num">
                          {recMode === 'hw_cont'
                            ? <span className="ce-fl-hw-hint">硬件连续保持中</span>
                            : <>{db(liveVal)} <small>dBμV</small></>}
                        </div>
                      </div>
                    </div>

                    <div className="ce-fl-meta">
                      <div><span>保持读数</span><b>{db(holdReading?.rawDb)}</b></div>
                      <div><span>因子</span><b>{db(holdReading?.factorDb)}</b></div>
                      <div><span>限值</span><b>{db(holdReading?.limitDb)}</b></div>
                      <div><span>余量</span><b className={pass === null ? '' : pass ? 'ce-m-ok' : 'ce-m-bad'}>{db(holdReading?.marginDb)} dB</b></div>
                    </div>
                  </article>
                );
              })}
            </div>

            <div className="ce-fl-trend-wrap">
              <div className="ce-fl-trend-head">
                <span>实时监测趋势（实线=MaxHold · 浅线=实时 · 虚线=限值）</span>
                <span className="ce-fl-trend-legend">
                  <i style={{ background: '#1d4ed8' }} />PK
                  <i style={{ background: '#d97706' }} />QP
                  <i style={{ background: '#0284c7' }} />AVG
                </span>
              </div>
              <RecTrendCanvas history={live?.history ?? []} lockedHz={locked} limits={limits} correction={correction} />
            </div>
          </>
        ) : (
          <>
            <form className="ce-fl-param-bar" onSubmit={(e) => { e.preventDefault(); applySanConfig(false); }}>
              <label className="ce-fl-param-field">
                <span>Span (kHz)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={spanInput}
                  placeholder={`默认(${autoDef.spanKhz})`}
                  disabled={!running || changing}
                  onChange={(e) => setSpanInput(e.target.value)}
                />
              </label>
              <label className="ce-fl-param-field">
                <span>RBW (kHz)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={rbwInput}
                  placeholder={`默认(${autoDef.rbwKhz})`}
                  disabled={!running || changing}
                  onChange={(e) => setRbwInput(e.target.value)}
                />
              </label>
              <label className="ce-fl-param-field">
                <span>VBW (kHz)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={vbwInput}
                  placeholder={`默认(${autoDef.vbwKhz})`}
                  disabled={!running || changing}
                  onChange={(e) => setVbwInput(e.target.value)}
                />
              </label>
              <label className="ce-fl-param-field">
                <span>SWT (ms)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={swtInput}
                  placeholder="默认(自动)"
                  disabled={!running || changing}
                  onChange={(e) => setSwtInput(e.target.value)}
                />
              </label>
              <div className="ce-fl-param-acts">
                <button type="submit" className="btn tiny primary" disabled={!running || changing}>应用参数</button>
                <button type="button" className="btn tiny ghost" disabled={!running || changing} onClick={() => applySanConfig(true)}>默认</button>
              </div>
            </form>

            <div className="ce-fl-san-opts">
              <div className="ce-fl-toggles">
                <label className="ce-fl-toggle">
                  <input type="checkbox" checked={showLive} onChange={(e) => setShowLive(e.target.checked)} />
                  <i className="ce-fl-swatch is-live" />
                  <span>实时曲线</span>
                </label>
                <label className="ce-fl-toggle">
                  <input type="checkbox" checked={showMaxHold} onChange={(e) => setShowMaxHold(e.target.checked)} />
                  <i className="ce-fl-swatch is-hold" />
                  <span>最大保持</span>
                </label>
                <label className="ce-fl-toggle">
                  <input
                    type="checkbox"
                    checked={showPeakMark}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setShowPeakMark(next);
                      if (next && manualMarkHz != null) setManualMarkHz(null);
                    }}
                  />
                  <i className="ce-fl-swatch is-peak" />
                  <span>标记最大点</span>
                </label>
              </div>
              <div className="ce-fl-san-quick">
                <button type="button" className="btn tiny ghost" disabled={!running || changing} onClick={() => zoomSpan(0.5)} title="缩小 Span 一半">Span ÷2</button>
                <button type="button" className="btn tiny ghost" disabled={!running || changing} onClick={() => zoomSpan(2)} title="扩大 Span 一倍">Span ×2</button>
                <button type="button" className="btn tiny ghost" disabled={!running || changing || targetHz == null} onClick={recenterAtTarget} title="以当前选点作为中心频率重新展频">以此点居中</button>
              </div>
            </div>

            <div className="ce-fl-san-bar">
              <div className="ce-fl-peak-grp">
                <div className={'ce-fl-peak-pill' + (manualMarkHz != null ? ' is-manual' : '')}>
                  待转入 ({targetLabel})：{targetDisplay}
                </div>
                {manualMarkHz != null && (
                  <button type="button" className="btn tiny ghost" onClick={() => { setManualMarkHz(null); setShowPeakMark(true); }}>
                    切回最大点
                  </button>
                )}
                <span className="ce-fl-pick-hint">左键 Mark 选点 · 双击直入接收机</span>
              </div>
              <button type="button" className="btn tiny primary" disabled={!canLock} onClick={() => lockAt(targetHz)}>
                标定此频点 → 进入接收机模式
              </button>
            </div>

            <div className="ce-fl-canvas-wrap">
              <PeakCanvas
                snapshot={live}
                limits={limits}
                correction={correction}
                showLive={showLive}
                showMaxHold={showMaxHold}
                showPeakMark={showPeakMark}
                manualMarkHz={manualMarkHz}
                onPickFreq={(hz) => setManualMarkHz(hz)}
                onDoubleClickFreq={(hz) => { setManualMarkHz(hz); lockAt(hz); }}
              />
            </div>

            <div className="ce-fl-eff-bar">
              当前生效：中心 {MHz(activeCenterHz)} · Span {live?.spanKhz ?? autoDef.spanKhz} kHz · RBW {fmtKhz(live?.rbwHz ?? autoDef.rbwKhz * 1000)} · VBW {fmtKhz(live?.vbwHz ?? autoDef.vbwKhz * 1000)} · SWT {live?.swtMsInput != null ? `${live.swtMsInput} ms` : (live?.swtMs != null ? `自动(${live.swtMs} ms)` : '自动')}（CISPR 频段边界自动保护）
            </div>
          </>
        )}
      </section>

      {missingLimit && <div className="ce-fl-error" role="status">所选写入检波器中存在缺失限值项，请取消勾选该检波器或补充限值。</div>}

      <footer className="ce-fl-foot-bar">
        <div className="ce-fl-foot-l">
          <div className="ce-fl-commit-checks" aria-label="选择写入最大保持值的检波器">
            <span className="ce-fl-commit-lbl">写入最大保持：</span>
            {ALL_LIVE_DETECTORS.map((det) => (
              <label key={det} className="ce-fl-commit-item">
                <input
                  type="checkbox"
                  checked={writeDetectors[det]}
                  disabled={busy}
                  onChange={() => toggleWriteDetector(det)}
                />
                <span>{det}</span>
              </label>
            ))}
          </div>
          <span className="ce-fl-ref">预扫参考：{marker.detector} {db(marker.readingDb)} dBμV（限值 {db(marker.limitDb)}，余量 {db(marker.marginDb)} dB）</span>
        </div>
        <div className="ce-fl-acts">
          <button type="button" className="btn tiny ghost" disabled={!running || changing} onClick={() => onAction('reset')}>↺ 重置 MaxHold</button>
          <button type="button" id="ceFlBtnStop" className={'btn tiny danger-ghost' + (running ? ' is-active-stop' : '')}
            disabled={!running || busy} onClick={() => onAction('stop')}>⏹ 停止</button>
          <button type="button" className="btn tiny primary" disabled={!hasHold || changing || job?.status === 'failed'}
            onClick={() => onAction('commit', { commitDetectors: selectedCommit })}>✓ 写入数据</button>
        </div>
      </footer>
    </dialog>
  );
}
