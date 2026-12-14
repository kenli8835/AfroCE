import { useCallback, useEffect, useRef, useState } from 'react';
import type { MacroEntry } from '../domain/workbenchConfig';
import type { Detector, SweepDataset } from '../domain/types';
import type { FinalDetectorMode } from './finalClient';

export interface ReceiverPoint {
  freqHz: number;
  targetFreqHz?: number;
  pk?: number | null;
  avg?: number | null;
  qp?: number | null;
  settled?: boolean;
  fluctuating?: boolean;
  overload?: boolean;
  elapsedS?: number;
  mtS?: number;
  driftHz?: number;
  settleMode?: BatchSettleMode;
  peakMode?: BatchPeakMode;
}

export type LiveFinalAction = 'lock' | 'search' | 'reset' | 'stop' | 'commit' | 'config' | 'recenter';
export type LiveRecMode = 'dual' | 'hw_cont';
export type BatchSettleMode = 'smart' | 'fixed' | 'cispr15';
export type BatchPeakMode = 'narrow' | 'off';

export interface LiveFinalConfigPatch {
  spanKhz?: number | null;
  rbwKhz?: number | null;
  vbwKhz?: number | null;
  swtMs?: number | null;
  mtS?: number | null;
  recMode?: LiveRecMode;
}

export interface LiveFinalHistoryPoint {
  t: number;
  live: Partial<Record<'PK' | 'QP' | 'AVG', number>>;
  hold: Partial<Record<'PK' | 'QP' | 'AVG', number>>;
}

export interface LiveFinalSnapshot {
  revision: number;
  stage: 'san' | 'rec';
  centerHz: number;
  spanKhz: number;
  rbwHz?: number;
  vbwHz?: number;
  swtMs?: number | null;
  recRbwHz?: number;
  spanKhzInput?: number | null;
  rbwKhzInput?: number | null;
  vbwKhzInput?: number | null;
  swtMsInput?: number | null;
  mtS?: number;
  recMode?: LiveRecMode;
  pending: LiveFinalAction | null;
  trace: readonly (readonly [frequencyHz: number, liveDb: number, maxDb: number])[] | null;
  peakHz: number | null;
  peakRaw: number | null;
  livePeakHz?: number | null;
  livePeakRaw?: number | null;
  lockedHz: number | null;
  sampleCount: number;
  recElapsedS?: number;
  settled?: boolean;
  fluctuating?: boolean;
  overload?: boolean;
  stableDurationS?: number;
  live: Partial<Record<'PK' | 'QP' | 'AVG', number>>;
  maxHold: Partial<Record<'PK' | 'QP' | 'AVG', number>>;
  history?: readonly LiveFinalHistoryPoint[];
}

export interface BatchFinalProgress {
  index: number;
  total: number;
  stage: 'san' | 'rec';
  targetFreqHz: number;
  peakHz: number | null;
  detectors: readonly ('PK' | 'QP' | 'AVG')[];
  elapsedS: number;
  maxWaitS: number;
  settled: boolean;
  fluctuating?: boolean;
  overload?: boolean;
  peakMode?: BatchPeakMode;
  sanDetector?: 'POS' | 'AVER';
  live: Partial<Record<'PK' | 'QP' | 'AVG', number>>;
  maxHold: Partial<Record<'PK' | 'QP' | 'AVG', number>>;
}

export interface BatchFinalOrderPayload {
  frequenciesHz?: number[];
  detectors?: FinalDetectorMode;
  items?: readonly { frequencyHz: number; detectors: FinalDetectorMode }[];
  line?: string;
  settleMode?: BatchSettleMode;
  peakMode?: BatchPeakMode;
  mtS?: number;
  maxWaitS?: number;
  peakHoldS?: number;
  spanKhz?: number | null;
}

export interface MacroProgress {
  stage: string;
  control?: 'running' | 'pausing' | 'paused' | 'stopping';
  finalCompleted?: number;
  finalTotal?: number;
  line: string;
  lineIndex: number;
  lineCount: number;
  completedLines: string[];
  pendingLines?: string[];
  markers?: {
    id: string; freqHz: number; targetFreqHz?: number; rawIndex: number; detector: Detector;
    rawDb?: number; factorDb?: number; readingDb: number; limitDb: number; marginDb: number;
    passed: boolean; remark?: string; sourceDetector?: Detector;
  }[];
  saved: { id: string; seqNo: number; line: string }[];
}

export interface ReceiverJob {
  id: string;
  kind: 'scan' | 'final' | 'live-final' | 'macro';
  macroProgress?: MacroProgress;
  archiveId?: string;
  liveFinal?: LiveFinalSnapshot;
  finalProgress?: BatchFinalProgress;
  status: 'running' | 'completed' | 'stopped' | 'failed';
  total: number;
  received: number;
  startIndex: number;
  error: string;
}

type ReceiverBatch = ReceiverJob & { points: ReceiverPoint[] };
type ReceiverView = ReceiverJob & {
  dataset?: SweepDataset;
  finalPointsSince: (index: number) => ReceiverPoint[];
};

export interface ReceiverState<Job extends ReceiverJob = ReceiverBatch> {
  identity: string;
  appliedScanTable: string;
  job: Job | null;
}

type Action = 'macro-save' | 'macro-control' | 'macro' | 'connect' | 'disconnect' | 'scan' | 'stop' | 'final' | 'apply-limits' | 'apply-scan-table' | 'live-final' | 'live-final-action';

async function request<T = ReceiverState>(path: string, action?: Action | 'diagnostic', payload?: object): Promise<T> {
  const response = await fetch('./api/v1/receiver' + path, action ? {
    method: 'POST',
    headers: { 'X-AfroCE-Control': 'AfroCE', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  } : undefined);
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : '接收机请求失败（' + response.status + '）');
  return data as T;
}

export type ReceiverDiagnostic = 'identity' | 'status' | 'frequency' | 'bandwidth';
export const queryReceiverDiagnostic = (field: ReceiverDiagnostic) =>
  request<{ command: string; response: string }>('/diagnostic', 'diagnostic', { field });

function appendWaveform(previous: SweepDataset | undefined, batch: ReceiverBatch): SweepDataset {
  const length = batch.received;
  if (previous?.length === length) return previous;
  const oldCapacity = (previous?.freqHz.buffer.byteLength ?? 0) / Float64Array.BYTES_PER_ELEMENT;
  // Read-only macros can start without a point count. Grow geometrically in that case.
  const capacity = length <= oldCapacity ? oldCapacity : Math.max(length, oldCapacity * 2, Math.min(batch.total, 20_000));
  function extend(old?: Float64Array) {
    if (old && oldCapacity === capacity) return new Float64Array(old.buffer, 0, length);
    const storage = new Float64Array(capacity);
    if (old) storage.set(old);
    return storage.subarray(0, length);
  }
  const freqHz = extend(previous?.freqHz), pk = extend(previous?.pk);
  const avg = extend(previous?.avg), qp = extend(previous?.qp);
  for (let i = previous?.length ?? 0; i < length; i++) {
    const point = batch.points[i - batch.startIndex]!;
    freqHz[i] = point.freqHz;
    pk[i] = point.pk ?? NaN;
    avg[i] = point.avg ?? NaN;
    qp[i] = point.qp ?? NaN;
  }
  return { length, freqHz, pk, avg, qp };
}

export class ReceiverUpdates {
  state: ReceiverState<ReceiverView> = { identity: '', appliedScanTable: '', job: null };
  private finalPoints: ReceiverPoint[] = [];

  accept(incoming: ReceiverState): boolean {
    const before = this.state.job;
    const next = incoming.job;
    const sameJob = next?.id === before?.id;
    const sameLine = sameJob && next?.macroProgress?.lineIndex === before?.macroProgress?.lineIndex;
    const confirmed = sameLine ? before?.received ?? 0 : 0;
    if (next && (next.startIndex < 0 || next.startIndex > confirmed || next.received < confirmed ||
      next.startIndex + next.points.length !== next.received ||
      (sameJob && (next.macroProgress?.lineIndex ?? 0) < (before?.macroProgress?.lineIndex ?? 0)))) return false;
    const sameTrace = sameLine && next?.received === before?.received;
    const sameProgress = JSON.stringify(next?.finalProgress ?? null) === JSON.stringify(before?.finalProgress ?? null);
    if (sameTrace && sameProgress && JSON.stringify(next?.macroProgress) === JSON.stringify(before?.macroProgress) && next?.status === before?.status && next?.error === before?.error
      && next?.liveFinal?.revision === before?.liveFinal?.revision && next?.total === before?.total && incoming.identity === this.state.identity
      && incoming.appliedScanTable === this.state.appliedScanTable) return false;
    if (!sameLine) this.finalPoints = [];
    let job: ReceiverView | null = null;
    if (next) {
      const { points, ...metadata } = next;
      const dataset = next.kind === 'scan' || next.kind === 'macro'
        ? appendWaveform(sameLine ? before?.dataset : undefined, next) : undefined;
      const finals = this.finalPoints;
      if (next.kind === 'final') {
        for (let i = confirmed - next.startIndex; i < points.length; i++) finals.push(points[i]!);
      }
      // A React render may skip a poll or retain an older snapshot. Bound both ends of its view.
      const end = finals.length;
      job = { ...metadata, dataset, finalPointsSince: (index) => finals.slice(index, end) };
    }
    this.state = { ...incoming, job };
    return true;
  }
}

export function useReceiver(enabled: boolean) {
  const [updates] = useState(() => new ReceiverUpdates());
  const [state, setState] = useState(updates.state);
  const [scan, setScan] = useState<ReceiverView | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState('');
  const actionInFlight = useRef(false);
  const version = useRef(0);

  const accept = useCallback((incoming: ReceiverState) => {
    if (!updates.accept(incoming)) return;
    const latest = updates.state;
    setState(latest);
    if (latest.job?.kind === 'scan' || latest.job?.kind === 'macro') setScan(latest.job);
  }, [updates]);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let timer: number | undefined;
    async function poll() {
      const issued = version.current;
      try {
        if (actionInFlight.current) return;
        const job = updates.state.job;
        const cursor = job ? new URLSearchParams({ from_index: String(job.received), job_id: job.id }) : null;
        if (job?.macroProgress) cursor?.set('macro_line_index', String(job.macroProgress.lineIndex));
        const response = await request(cursor ? '?' + cursor.toString() : '');
        if (live && issued === version.current) accept(response);
      } catch {
        if (live && issued === version.current) setError('无法核对接收机状态。请查看仪器面板；重新联网后界面会继续核对。');
      } finally {
        if (live) timer = window.setTimeout(poll, updates.state.job?.status === 'running' ? 180 : 800);
      }
    }
    void poll();
    return () => { live = false; window.clearTimeout(timer); };
  }, [accept, enabled, updates]);

  const dispatch = useCallback(async (
    action: Action,
    payload?:
      | BatchFinalOrderPayload
      | { macro: MacroEntry; archiveId: string; line: string; eut: object }
      | { jobId: string; action: 'pause' | 'resume' }
      | { jobId: string }
      | { scanTableId: string }
      | { archiveId: string; line: string }
      | ({ frequencyHz: number; line: string } & LiveFinalConfigPatch)
      | ({ jobId: string; action: LiveFinalAction; frequencyHz?: number } & LiveFinalConfigPatch),
    throwOnError = false,
  ) => {
    if (actionInFlight.current) return null;
    actionInFlight.current = true;
    version.current += 1;
    setError('');
    setBusy(action);
    try {
      const next = await request('/' + action, action, payload);
      accept(next);
      return next;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '接收机命令失败');
      if (throwOnError) throw failure;
      return null;
    } finally {
      version.current += 1;
      actionInFlight.current = false;
      setBusy(null);
    }
  }, [accept]);

  return { state, scan, busy, error, dispatch };
}
