import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { pointResult, verdictLabel } from '../domain/recordVerdict';
import { formatDb } from '../domain/format';
import type { Detector, MarkerRecord } from '../domain/types';
import type {
  FinalDetectorMode,
  FinalPointResultDto,
  FinalTaskSnapshotDto,
  SavedSimRecordDetailDto,
  SavedSimRecordSummaryDto,
} from '../services/finalClient';
import type { BatchFinalProgress, BatchPeakMode, BatchSettleMode } from '../services/receiverClient';
import { ArchiveSeqNav } from './ArchiveSeqNav';

const DEFAULT_PEAK_HOLD_S = 5;

export interface BatchFinalSettings {
  readonly pkMode: 'qp_avg' | 'qp';
  readonly peakMode: BatchPeakMode;
  readonly settleMode: BatchSettleMode;
  readonly mtS: number;
  readonly maxWaitS: number;
  readonly peakHoldS: number;
  readonly spanKhz: number | null;
}

export function buildBatchFinalItems(
  markers: readonly MarkerRecord[],
  pkMode: 'qp_avg' | 'qp',
  overrideMode?: FinalDetectorMode,
): Array<{ frequencyHz: number; detectors: FinalDetectorMode }> {
  const merged: Array<{ frequencyHz: number; qp: boolean; avg: boolean }> = [];
  for (const mk of markers) {
    const mode: FinalDetectorMode = overrideMode ?? (mk.detector === 'AVG' ? 'avg' : pkMode);
    const wantQp = mode === 'qp' || mode === 'qp_avg';
    const wantAvg = mode === 'avg' || mode === 'qp_avg';
    const existing = merged.find((item) => Math.abs(item.frequencyHz - mk.freqHz) < 100);
    if (existing) {
      existing.qp ||= wantQp;
      existing.avg ||= wantAvg;
    } else {
      merged.push({ frequencyHz: mk.freqHz, qp: wantQp, avg: wantAvg });
    }
  }
  return merged.map((item) => ({
    frequencyHz: item.frequencyHz,
    detectors: item.qp && item.avg ? 'qp_avg' : item.qp ? 'qp' : 'avg',
  }));
}

export interface DataFinalViewProps {
  readonly verdict: string;
  readonly readOnlyArchive: boolean;
  readonly simulationEnabled: boolean;
  readonly receiverReady: boolean;
  readonly warningDb?: number;
  /** 终测会话绑定：发起时的模式与预扫任务（仅用于展示与验收断言） */
  readonly binding: { readonly sessionId: number; readonly mode: string; readonly prescanTaskId: string | null };
  readonly markers: readonly MarkerRecord[];
  readonly selectedIds: ReadonlySet<string>;
  readonly finalTask: FinalTaskSnapshotDto | null;
  readonly batchProgress?: BatchFinalProgress;
  readonly finalResultsByMarkerId: ReadonlyMap<string, FinalPointResultDto>;
  readonly failMode: 'none' | 'second_fail' | 'slow';
  readonly saveStatus: 'idle' | 'saving' | 'saved' | 'duplicate' | 'error';
  readonly saveMessage: string | null;
  readonly savedRecords: readonly SavedSimRecordSummaryDto[];
  readonly inspectedRecord: SavedSimRecordDetailDto | null;
  readonly onFailModeChange: (mode: 'none' | 'second_fail' | 'slow') => void;
  readonly onToggleSelectAll: (checked: boolean, ids: readonly string[]) => void;
  readonly onToggleSelectOne: (markerId: string) => void;
  readonly onRunFinal: (
    detectors: FinalDetectorMode,
    targetMarkerIds?: readonly string[],
    options?: { batchSettings?: BatchFinalSettings; perMarkerRule?: boolean },
  ) => void;
  readonly onOpenLiveFinal?: (markerId: string) => void;
  readonly onCancelFinal: () => void;
  readonly onConfirmSave: () => void;
  readonly onInspectSavedRecord: (recordId: string) => void;
  readonly onCloseInspectSavedRecord: () => void;
  readonly onAddFrequency: (mhz: number, detector: Detector) => string | null;
  readonly onRemoveMarker: (id: string) => void;
  readonly onOpenReport: (id: string) => void;
  readonly archiveExport?: ReactNode;
  readonly onSaveArchive?: () => void;
  readonly archiveSaving?: boolean;
  readonly archiveSaveMessage?: string;
  readonly archiveLabel?: string;
  readonly seqBadgeText?: string;
  readonly currentSeqNo?: number;
  readonly latestSeqNo?: number;
  readonly canPrevRecord?: boolean;
  readonly canNextRecord?: boolean;
  readonly canJumpRecord?: boolean;
  readonly canJumpLatestRecord?: boolean;
  readonly onPrevRecord?: () => void;
  readonly onNextRecord?: () => void;
  readonly onJumpToSeq?: (seqNo: number) => void;
  readonly onJumpLatestRecord?: () => void;
  readonly savedBatchSettings?: BatchFinalSettings;
  readonly onBatchSettingsChange?: (next: BatchFinalSettings) => void;

  readonly onBackToMain: () => void;
}

function formatFreqMhz(freqHz: number): string {
  return (freqHz / 1_000_000).toFixed(3);
}

const FINAL_STATUS_LABEL: Record<FinalPointResultDto['status'], { text: string; cls: string }> = {
  pending: { text: '等待中', cls: 'std-badge std-badge--nopdf' },
  measuring: { text: '测量中…', cls: 'std-badge std-badge--fam' },
  completed: { text: '完成', cls: 'std-badge std-badge--ok' },
  failed: { text: '失败', cls: 'std-badge std-badge--void' },
  cancelled: { text: '已取消', cls: 'std-badge std-badge--warn' },
};

const TASK_STATUS_LABEL: Record<FinalTaskSnapshotDto['status'], string> = {
  running: '终测进行中',
  completed: '终测已完成',
  partial_failed: '部分点失败',
  cancelled: '已取消',
  failed: '终测失败',
};

export function DataFinalView(props: DataFinalViewProps) {
  const {
    readOnlyArchive,
    simulationEnabled,
    warningDb = 6,
    binding,
    markers,
    selectedIds,
    finalTask,
    batchProgress,
    finalResultsByMarkerId,
    failMode,
    saveStatus,
    saveMessage,
    savedRecords,
    inspectedRecord,
    onFailModeChange,
    onToggleSelectAll,
    onToggleSelectOne,
    onRunFinal,
    onOpenLiveFinal,
    onCancelFinal,
    onConfirmSave,
    onInspectSavedRecord,
    onCloseInspectSavedRecord,
    onBackToMain,
    archiveExport,
    onSaveArchive,
    archiveSaving,
    archiveSaveMessage,
    archiveLabel,
    seqBadgeText,
    currentSeqNo,
    latestSeqNo,
    canPrevRecord,
    canNextRecord,
    canJumpRecord,
    canJumpLatestRecord,
    onPrevRecord,
    onNextRecord,
    onJumpToSeq,
    onJumpLatestRecord,
    savedBatchSettings,
    onBatchSettingsChange,
    onAddFrequency,
    onRemoveMarker,
    onOpenReport,
  } = props;

  const [frequency, setFrequency] = useState('');
  const [detector, setDetector] = useState<Detector>('PK');
  const [markError, setMarkError] = useState('');
  const reportId = readOnlyArchive ? undefined : inspectedRecord?.recordId ??
    savedRecords.find((item) => item.finalTaskId === finalTask?.taskId)?.recordId;
  useEffect(() => {
    const open = (event: KeyboardEvent) => {
      if (event.key === 'F8' && reportId) {
        event.preventDefault();
        onOpenReport(reportId);
      }
    };
    window.addEventListener('keydown', open);
    return () => window.removeEventListener('keydown', open);
  }, [reportId, onOpenReport]);
  const [filter, setFilter] = useState<'ALL' | Detector | 'WARN'>('ALL');
  const isRunning = finalTask?.status === 'running';
  const [pkMode, setPkMode] = useState<'qp_avg' | 'qp'>(() => savedBatchSettings?.pkMode ?? 'qp_avg');
  const [peakMode, setPeakMode] = useState<BatchPeakMode>(() => savedBatchSettings?.peakMode ?? 'narrow');
  const [settleMode, setSettleMode] = useState<BatchSettleMode>(() => savedBatchSettings?.settleMode ?? 'smart');
  const [mtInput, setMtInput] = useState(() => String(savedBatchSettings?.mtS ?? 1));
  const [maxWaitInput, setMaxWaitInput] = useState(() => String(savedBatchSettings?.maxWaitS ?? 6));
  const [peakHoldInput, setPeakHoldInput] = useState(() => String(savedBatchSettings?.peakHoldS ?? DEFAULT_PEAK_HOLD_S));
  const [spanInput, setSpanInput] = useState(() => savedBatchSettings?.spanKhz != null ? String(savedBatchSettings.spanKhz) : '');

  const syncedBatchRef = useRef<string>(JSON.stringify(savedBatchSettings ?? null));
  useEffect(() => {
    if (!savedBatchSettings) return;
    const key = JSON.stringify(savedBatchSettings);
    if (key === syncedBatchRef.current) return;
    syncedBatchRef.current = key;
    setPkMode(savedBatchSettings.pkMode);
    setPeakMode(savedBatchSettings.peakMode);
    setSettleMode(savedBatchSettings.settleMode);
    setMtInput(String(savedBatchSettings.mtS));
    setMaxWaitInput(String(savedBatchSettings.maxWaitS));
    setPeakHoldInput(String(savedBatchSettings.peakHoldS));
    setSpanInput(savedBatchSettings.spanKhz != null ? String(savedBatchSettings.spanKhz) : '');
  }, [savedBatchSettings]);

  function buildBatchSettings(overrides?: Partial<{
    pkMode: 'qp_avg' | 'qp';
    peakMode: BatchPeakMode;
    settleMode: BatchSettleMode;
    mtInput: string;
    maxWaitInput: string;
    peakHoldInput: string;
    spanInput: string;
  }>): BatchFinalSettings {
    const nextPk = overrides?.pkMode ?? pkMode;
    const nextPeak = overrides?.peakMode ?? peakMode;
    const nextSettle = overrides?.settleMode ?? settleMode;
    const nextMt = Number(overrides?.mtInput ?? mtInput);
    const nextMaxW = Number(overrides?.maxWaitInput ?? maxWaitInput);
    const nextPHold = Number(overrides?.peakHoldInput ?? peakHoldInput);
    const rawSpan = (overrides?.spanInput ?? spanInput).trim();
    const sp = rawSpan ? Number(rawSpan) : null;
    return {
      pkMode: nextPk,
      peakMode: nextPeak,
      settleMode: nextSettle,
      mtS: Number.isFinite(nextMt) && nextMt >= 0.001 && nextMt <= 100 ? nextMt : 1,
      maxWaitS: nextSettle === 'cispr15'
        ? 15
        : (Number.isFinite(nextMaxW) && nextMaxW >= 0.1 && nextMaxW <= 120 ? nextMaxW : 6),
      peakHoldS: Number.isFinite(nextPHold) && nextPHold >= 0.1 && nextPHold <= 30 ? nextPHold : DEFAULT_PEAK_HOLD_S,
      spanKhz: nextPeak === 'narrow' && sp != null && Number.isFinite(sp) && sp > 0 && sp <= 500_000 ? sp : null,
    };
  }

  function emitBatchSettings(overrides?: Parameters<typeof buildBatchSettings>[0]) {
    const next = buildBatchSettings(overrides);
    syncedBatchRef.current = JSON.stringify(next);
    onBatchSettingsChange?.(next);
  }

  function handleSettleModeChange(next: BatchSettleMode) {
    setSettleMode(next);
    let nextWait = maxWaitInput;
    if (next === 'cispr15') {
      nextWait = '15';
      setMaxWaitInput('15');
    } else if (next === 'smart' && maxWaitInput === '15') {
      nextWait = '6';
      setMaxWaitInput('6');
    }
    emitBatchSettings({ settleMode: next, maxWaitInput: nextWait });
  }

  function currentBatchSettings(): BatchFinalSettings {
    return buildBatchSettings();
  }

  const riskMarkers = useMemo(
    () => markers.filter((m) => (m.detector === 'QP' || m.detector === 'AVG') && Number.isFinite(m.marginDb) && m.marginDb < 3),
    [markers],
  );
  const hasFinalColumns = finalTask !== null;
  const selectedCount = markers.filter((m) => selectedIds.has(m.id)).length;
  const [sort, setSort] = useState<{ key: 'freq' | 'det' | 'margin'; desc: boolean }>({ key: 'freq', desc: false });
  const master = useRef<HTMLInputElement>(null);
  const editable = !readOnlyArchive || Boolean(onSaveArchive);
  const stats = useMemo(() => {
    let worstPk = Infinity;
    let worstAvg = Infinity;
    let worstId = '';
    let worst = Infinity;
    for (const mark of markers) {
      if (!Number.isFinite(mark.marginDb)) continue;
      if (mark.detector === 'AVG') worstAvg = Math.min(worstAvg, mark.marginDb);
      else worstPk = Math.min(worstPk, mark.marginDb);
      if (mark.marginDb < worst) {
        worst = mark.marginDb;
        worstId = mark.id;
      }
    }
    return { worstPk, worstAvg, worstId };
  }, [markers]);

  const filteredMarkers = useMemo(() => {
    const detectorOrder = { PK: 0, QP: 1, AVG: 2 };
    const direction = sort.desc ? -1 : 1;
    return markers.filter((mark) => filter === 'WARN'
      ? Number.isFinite(mark.marginDb) && mark.marginDb < warningDb
      : filter === 'ALL' || mark.detector === filter).sort((a, b) => {
        const frequency = a.freqHz - b.freqHz;
        const order = detectorOrder[a.detector] - detectorOrder[b.detector];
        if (sort.key === 'det') return direction * (order || frequency);
        if (sort.key === 'margin') {
          if (!Number.isFinite(a.marginDb)) return Number.isFinite(b.marginDb) ? 1 : frequency;
          if (!Number.isFinite(b.marginDb)) return -1;
          return direction * (a.marginDb - b.marginDb || frequency);
        }
        return direction * (frequency || order);
      });
  }, [markers, filter, sort]);
  const visibleSelected = filteredMarkers.filter(({ id }) => selectedIds.has(id)).length;
  const allChecked = filteredMarkers.length > 0 && visibleSelected === filteredMarkers.length;
  useEffect(() => {
    if (master.current) master.current.indeterminate = visibleSelected > 0 && !allChecked;
  }, [visibleSelected, allChecked]);

  function sortHeading(key: typeof sort.key, label: string, columnClass: string) {
    const active = sort.key === key;
    return <th className={columnClass} aria-sort={active ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button className="ce-data-sort" type="button" onClick={() => setSort({ key, desc: active && !sort.desc })}>
        {label}<span className={`ce-sort-ico ${active ? 'is-on' : ''}`} aria-hidden="true">
          {active ? (sort.desc ? '▼' : '▲') : '↕'}
        </span>
      </button>
    </th>;
  }

  const selectOnlyKind = (kind: Detector | 'ALL' | 'NONE') => {
    const targetIds = kind === 'NONE'
      ? []
      : markers.filter((m) => kind === 'ALL' || m.detector === kind).map((m) => m.id);
    const targetSet = new Set(targetIds);
    const toUncheck = markers.filter((m) => selectedIds.has(m.id) && !targetSet.has(m.id)).map((m) => m.id);
    if (toUncheck.length) onToggleSelectAll(false, toUncheck);
    if (targetIds.length) onToggleSelectAll(true, targetIds);
  };

  const canSave =
    !isRunning &&
    finalTask !== null &&
    finalTask.results.some((r) => r.status === 'completed');

  return (
    <section
      className="view is-active"
      id="view-ceData"
      data-testid="view-ceData"
      data-final-binding={`${binding.mode}|${binding.prescanTaskId ?? ''}|${binding.sessionId}`}
    >
      {/* 1. 顶部操作工具栏（沿用旧版 #view-ceData 工具栏位置与顺序） */}
      <div className="panel ce-data-toolbar">
        <div className="ce-dt-left">
          <form className="ce-add-peak" onSubmit={(event) => {
            event.preventDefault();
            const error = onAddFrequency(Number(frequency), detector);
            setMarkError(error ?? '');
            if (!error) setFrequency('');
          }}>
            <input id="ceAddPeakMhz" aria-label="添加标点 (MHz)" placeholder="输入频率 MHz"
              value={frequency} onChange={(event) => setFrequency(event.target.value)}
              type="number" min="0.000001" step="any" required disabled={!editable || isRunning} />
            <select id="cePeakDetSel" aria-label="标点检波器" className="sel sm"
              value={detector} onChange={(event) => setDetector(event.target.value as Detector)}
              disabled={!editable || isRunning}>
              <option>PK</option><option>QP</option><option>AVG</option>
            </select>
            <button className="btn tiny ce-dt-add" disabled={!editable || isRunning}>+ 添加点</button>
          </form>
          <span className="ce-tb-sep" aria-hidden="true" />
          <div className="ce-quick-sel" role="group" aria-label="一键按类型选中" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span style={{ fontSize: 11.5, color: '#64748b', fontWeight: 600 }}>一键选</span>
            {(['PK', 'QP', 'AVG'] as const).map((kind) => {
              const kindIds = markers.filter((m) => m.detector === kind).map((m) => m.id);
              const isExact = kindIds.length > 0 && selectedCount === kindIds.length && kindIds.every((id) => selectedIds.has(id));
              return (
                <button
                  key={kind}
                  type="button"
                  data-testid={`btn-select-only-${kind.toLowerCase()}`}
                  className={`btn tiny ${isExact ? 'ce-dt-add' : 'ghost'}`}
                  disabled={isRunning || kindIds.length === 0}
                  title={`仅勾选全部 ${kind} 标点（共 ${kindIds.length} 个）`}
                  onClick={() => selectOnlyKind(kind)}
                >
                  {kind}
                </button>
              );
            })}
            <button
              type="button"
              data-testid="btn-select-all-marks"
              className="btn tiny ghost"
              disabled={isRunning || markers.length === 0 || selectedCount === markers.length}
              onClick={() => selectOnlyKind('ALL')}
            >
              全选
            </button>
            <button
              type="button"
              data-testid="btn-select-none-marks"
              className="btn tiny ghost"
              disabled={isRunning || selectedCount === 0}
              onClick={() => selectOnlyKind('NONE')}
            >
              清空
            </button>
          </div>
          <span className="ce-tb-sep" aria-hidden="true" />
          <button type="button" className="btn tiny ghost" data-testid="btn-delete-selected"
            disabled={!editable || isRunning || selectedCount === 0}
            onClick={() => Array.from(selectedIds).forEach(onRemoveMarker)}>删除选中</button>
          <details className="ce-data-extra">
            <summary className="btn tiny ghost">批量清理 ▾</summary>
            <div className="ce-data-extra-panel">
              {(['PK', 'QP', 'AVG', 'ALL'] as const).map((kind) => (
                <button type="button" className="btn tiny ghost" key={kind}
                  disabled={!editable || isRunning || !markers.some((m) => kind === 'ALL' || m.detector === kind)}
                  onClick={(event) => {
                    if (kind === 'ALL' && !window.confirm('清空当前预扫的全部标点？')) return;
                    markers.filter((m) => kind === 'ALL' || m.detector === kind).forEach((m) => onRemoveMarker(m.id));
                    event.currentTarget.closest('details')?.removeAttribute('open');
                  }}>
                  {kind === 'ALL' ? '清空全部数据点' : `删除全部 ${kind}`}
                </button>
              ))}
            </div>
          </details>
        </div>

        <div className="ce-dt-right">
          {seqBadgeText && (
            <div className="ce-seq-pager" aria-label="当前记录与相线切换">
              {archiveLabel && (
                <span className="ce-active-archive" title={archiveLabel}>
                  {archiveLabel}
                </span>
              )}
              <ArchiveSeqNav
                seqBadgeText={seqBadgeText}
                currentSeqNo={currentSeqNo}
                latestSeqNo={latestSeqNo}
                canPrev={Boolean(canPrevRecord && !isRunning)}
                canNext={Boolean(canNextRecord && !isRunning)}
                canJump={Boolean(canJumpRecord && !isRunning && onJumpToSeq)}
                canJumpLatest={Boolean(canJumpLatestRecord && !isRunning && onJumpLatestRecord)}
                onPrev={() => onPrevRecord?.()}
                onNext={() => onNextRecord?.()}
                onJumpToSeq={(seqNo) => onJumpToSeq?.(seqNo)}
                onJumpLatest={() => onJumpLatestRecord?.()}
                testIdPrefix="data-rec"
              />
            </div>
          )}
          <button
            type="button"
            data-testid="btn-final-checked"
            disabled={!editable || isRunning || selectedCount === 0}
            onClick={() => onRunFinal(pkMode, undefined, { batchSettings: currentBatchSettings(), perMarkerRule: true })}
            className="btn primary tiny ce-dt-run"
          >
            <svg viewBox="0 0 20 20" fill="currentColor">
              <path d="M6.3 2.841A1.5 1.5 0 004 4.11V15.89a1.5 1.5 0 002.3 1.269l9.344-5.89a1.5 1.5 0 000-2.538L6.3 2.84z" />
            </svg>
            <span>{readOnlyArchive ? '对选中点自动重测' : '对选中点全自动终测'}</span>
          </button>
          {isRunning && (<button
            type="button"
            data-testid="btn-final-cancel"
            disabled={!isRunning}
            onClick={onCancelFinal}
            className="btn tiny danger-ghost"
          >
            取消终测
          </button>)}
          {simulationEnabled && !readOnlyArchive && <details className="ce-data-extra">
            <summary className="btn tiny ghost">模拟选项</summary>
            <div className="ce-data-extra-panel">
              <select data-testid="final-fail-select" aria-label="模拟终测条件" value={failMode} disabled={isRunning}
                onChange={(event) => onFailModeChange(event.target.value as DataFinalViewProps['failMode'])}>
                <option value="none">正常模拟终测</option>
                <option value="second_fail">第 2 点模拟失败</option>
                <option value="slow">慢速步进（便于测试取消）</option>
              </select>
              <button type="button" data-testid="btn-back-main" className="btn tiny ghost" onClick={onBackToMain}>返回主界面</button>
            </div>
          </details>}
        </div>
      </div>

      {!simulationEnabled && (
        <div className="panel ce-batch-cfg-bar" aria-label="多点全自动终测参数">
          <span className="ce-batch-cfg-title">自动终测策略</span>
          <label className="ce-batch-cfg-fld">
            <span>PK点测</span>
            <select className="sel sm" value={pkMode} disabled={isRunning}
              onChange={(e) => {
                const next = e.target.value as 'qp_avg' | 'qp';
                setPkMode(next);
                emitBatchSettings({ pkMode: next });
              }}>
              <option value="qp_avg">QP + AVG</option>
              <option value="qp">仅 QP</option>
            </select>
          </label>
          <span className="ce-batch-rule-tag">AVG点固定仅测 AVG</span>
          <label className="ce-batch-cfg-fld" title="默认窄带微调（Band B 为 30 kHz / ±15 kHz），纯 AVG 点采用平均检波寻峰防脉冲带偏">
            <span>寻峰</span>
            <select className="sel sm" value={peakMode} disabled={isRunning}
              onChange={(e) => {
                const next = e.target.value as BatchPeakMode;
                setPeakMode(next);
                emitBatchSettings({ peakMode: next });
              }}>
              <option value="narrow">窄带微调 (±15k)</option>
              <option value="off">关闭 (直测原频)</option>
            </select>
          </label>
          <label className="ce-batch-cfg-fld">
            <span>停留模式</span>
            <select className="sel sm" value={settleMode} disabled={isRunning}
              onChange={(e) => handleSettleModeChange(e.target.value as BatchSettleMode)}>
              <option value="smart">智能稳态 (推荐)</option>
              <option value="fixed">固定时长</option>
              <option value="cispr15">波动合规 (15s · CISPR 16-2-1)</option>
            </select>
          </label>
          <label className="ce-batch-cfg-fld">
            <span>MT(s)</span>
            <input type="number" step="0.1" min="0.001" max="100" value={mtInput} disabled={isRunning}
              onChange={(e) => {
                setMtInput(e.target.value);
                emitBatchSettings({ mtInput: e.target.value });
              }} />
          </label>
          <label className="ce-batch-cfg-fld">
            <span>{settleMode === 'smart' ? '上限(s)' : settleMode === 'cispr15' ? '合规(s)' : '时长(s)'}</span>
            <input type="number" step="0.5" min="0.5" max="120" value={settleMode === 'cispr15' ? '15' : maxWaitInput}
              disabled={isRunning || settleMode === 'cispr15'}
              onChange={(e) => {
                setMaxWaitInput(e.target.value);
                emitBatchSettings({ maxWaitInput: e.target.value });
              }} />
          </label>
          <label className="ce-batch-cfg-fld">
            <span>寻峰(s)</span>
            <input type="number" step="0.5" min="0.2" max="30" value={peakHoldInput} disabled={isRunning || peakMode === 'off'}
              onChange={(e) => {
                setPeakHoldInput(e.target.value);
                emitBatchSettings({ peakHoldInput: e.target.value });
              }} />
          </label>
          <label className="ce-batch-cfg-fld">
            <span>Span(kHz)</span>
            <input type="text" inputMode="decimal" placeholder={peakMode === 'off' ? '已关' : '默认30'} value={spanInput}
              disabled={isRunning || peakMode === 'off'}
              onChange={(e) => {
                setSpanInput(e.target.value);
                emitBatchSettings({ spanInput: e.target.value });
              }} />
          </label>
        </div>
      )}

      {isRunning && batchProgress && (
        <div className="panel ce-batch-live-bar" role="status" aria-label="批量终测实时进度">
          <div className="ce-batch-live-top">
            <span className="std-badge std-badge--fam">
              {batchProgress.index + 1} / {batchProgress.total}
            </span>
            <strong>{(batchProgress.targetFreqHz / 1e6).toFixed(4)} MHz</strong>
            {batchProgress.peakHz != null && (
              <span className="ce-batch-shift">
                → 峰频 {(batchProgress.peakHz / 1e6).toFixed(4)} MHz（{((batchProgress.peakHz - batchProgress.targetFreqHz) / 1e3 >= 0 ? '+' : '') + ((batchProgress.peakHz - batchProgress.targetFreqHz) / 1e3).toFixed(1)} kHz）
              </span>
            )}
            <span className={
              'ce-fl-settle-pill'
              + (batchProgress.overload ? ' is-danger' : batchProgress.settled ? ' is-settled' : batchProgress.fluctuating ? ' is-warn' : '')
            }>
              {batchProgress.overload
                ? '⚠️ 接收机输入过载 (Overload)'
                : batchProgress.stage === 'san'
                  ? `① 窄带微调 · ${batchProgress.sanDetector === 'AVER' ? 'AVG' : 'PK'} 寻峰 (${batchProgress.elapsedS.toFixed(1)}s / ${batchProgress.maxWaitS.toFixed(1)}s)`
                  : batchProgress.settled
                    ? `② 接收机已稳态 (${batchProgress.elapsedS.toFixed(1)}s)，写入中…`
                    : batchProgress.fluctuating
                      ? `② 波动信号 · 延长观测 [${batchProgress.detectors.join('/')}] (${batchProgress.elapsedS.toFixed(1)}s / ${batchProgress.maxWaitS.toFixed(1)}s)`
                      : `② 接收机读数中 [${batchProgress.detectors.join('/')}] (${batchProgress.elapsedS.toFixed(1)}s / ${batchProgress.maxWaitS.toFixed(1)}s)`}
            </span>
          </div>
          {batchProgress.stage === 'rec' && Object.keys(batchProgress.maxHold).length > 0 && (
            <div className="ce-batch-live-vals">
              {batchProgress.detectors.map((d) => (
                <span key={d}>
                  <b>{d}</b> MaxHold: {batchProgress.maxHold[d]?.toFixed(2) ?? '—'} dBμV
                  {batchProgress.live[d] != null ? ` (实时 ${batchProgress.live[d]!.toFixed(2)})` : ''}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {!isRunning && !simulationEnabled && riskMarkers.length > 0 && (
        <div className="panel ce-batch-risk-bar" role="status">
          <span className="ce-batch-risk-lbl">⚠️ 发现 {riskMarkers.length} 个超标/临界点（余量 &lt; 3 dB），可点击进入单点精测复核：</span>
          <div className="ce-batch-risk-chips">
            {riskMarkers.slice(0, 8).map((mk) => (
              <button key={mk.id} type="button" className={'ce-batch-risk-chip' + (mk.marginDb < 0 ? ' is-fail' : '')}
                disabled={!onOpenLiveFinal}
                onClick={() => onOpenLiveFinal?.(mk.id)}>
                {(mk.freqHz / 1e6).toFixed(4)} MHz · {mk.detector} · 余量 {mk.marginDb.toFixed(2)} dB
              </button>
            ))}
          </div>
        </div>
      )}

      {markError && <div role="alert" className="px-3 text-xs text-rose-800">{markError}</div>}
      {readOnlyArchive && (
        <div
          data-testid="final-archive-readonly-notice"
          className="sr-only"
        >
          {editable ? '历史档案 · 保存修订后可再次打开查看。' : '历史档案 · 可查看和导出。'}
        </div>
      )}

      {/* 2. 主数据表格卡片（保留预扫原值，单独记录模拟终测结果） */}
      <div className="panel ce-data-card">
        <div className="ce-data-card-h">
          <div className="ce-data-title">
            <b>Mark / 终测数据点明细</b>
            <span className="hint">（实际值 = 读值 + 因子；余量 = 限值 - 实际值）</span>
            {finalTask && (
              <span data-testid="final-task-status" className="std-badge std-badge--fam">
                {TASK_STATUS_LABEL[finalTask.status]} · {finalTask.completedPoints}/{finalTask.totalPoints}
              </span>
            )}
          </div>

          <div className="ce-data-kpis">
            <div className="ce-kpi-bar">
              <span>共 <strong>{markers.length}</strong> 点 (已选 <strong className="is-brand">{selectedCount}</strong>)</span>
              <span className="ce-kpi-sep">|</span>
              <span>最差 PK/QP: <strong>{Number.isFinite(stats.worstPk) ? formatDb(stats.worstPk) + ' dB' : '—'}</strong></span>
              <span className="ce-kpi-sep">|</span>
              <span>最差 AVG: <strong className={stats.worstAvg < 6 ? 'is-warn' : undefined}>{Number.isFinite(stats.worstAvg) ? formatDb(stats.worstAvg) + ' dB' : '—'}</strong></span>
              <span className="ce-kpi-sep">|</span>
              <span data-testid="data-record-verdict">记录判定 <span className={props.verdict === 'fail' ? 'ce-pf-fail' : props.verdict === 'pass' ? 'ce-pf-pass' : undefined}>{verdictLabel(props.verdict)}</span></span>
            </div>

            <div className="ce-filter-pills">
              {([['ALL', '全部'], ['PK', 'PK'], ['QP', 'QP'], ['AVG', 'AVG'], ['WARN', '仅预警']] as const)
                .map(([key, label]) => <button key={key} type="button"
                  className={`ce-fp ${filter === key ? 'is-on' : ''} ${key === 'WARN' ? 'is-warn' : ''}`}
                  onClick={() => setFilter(key)}>{label}</button>)}
            </div>
          </div>
        </div>

        <div className="ce-data-tbl-wrap thin-scroll">
          <table className="ce-data-table" data-testid="final-data-table">
            <thead>
              <tr>
                <th className="c-chk">
                  <input
                    type="checkbox"
                    ref={master} data-testid="final-chk-all"
                    checked={allChecked}
                    disabled={filteredMarkers.length === 0 || isRunning}
                    onChange={(e) => onToggleSelectAll(e.target.checked, filteredMarkers.map(({ id }) => id))}
                    title="全选/取消全选"
                  />
                </th>
                <th className="c-seq">序号</th>
                {sortHeading('freq', '频率 (MHz)', 'c-num')}
                {sortHeading('det', '检波器', 'c-cen')}
                <th className="c-num">读值 (dBμV)</th>
                <th className="c-num">因子 (dB)</th>
                <th className="c-num">实际值 (dBμV)</th>
                <th className="c-num">限值 (dBμV)</th>
                {sortHeading('margin', '余量 (dB)', 'c-num')}
                <th className="c-cen">测点判定</th>
                <th className="c-cen">备注</th>
                {hasFinalColumns && <>
                <th className="c-cen">终测状态</th>
                <th className="c-num">QP 实测 (dBμV)</th>
                <th className="c-num">QP 余量 / 判定</th>
                <th className="c-num">AVG 实测 (dBμV)</th>
                <th className="c-num">AVG 余量 / 判定</th>
                </>}
                <th className="c-cen">操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredMarkers.length === 0 ? (
                <tr>
                  <td colSpan={hasFinalColumns ? 17 : 12} className="py-8 text-center text-slate-400">
                    {markers.length ? '当前筛选条件下暂无数据点' : '暂无 Mark 数据点；请在测试台预扫或点击波形打 Mark 点。'}
                  </td>
                </tr>
              ) : (
                filteredMarkers.map((mk, idx) => {
                  const res = finalResultsByMarkerId.get(mk.id);
                  const stMeta = res ? FINAL_STATUS_LABEL[res.status] : null;
                  const result = pointResult(mk);
                  const failed = result === false;
                  const worst = mk.id === stats.worstId;
                  const warning = !failed && Number.isFinite(mk.marginDb) && mk.marginDb < warningDb;
                  const remark = mk.remark?.replace(/[*x!\s]/g, '') ? mk.remark : '';
                  const rowFail = failed || res?.status === 'failed' || res?.qpPass === false || res?.avgPass === false;

                  return (
                    <tr
                      key={mk.id}
                      data-testid={`final-row-${idx}`}
                      className={rowFail ? 'ce-row-fail' : worst ? 'ce-row-worst' : undefined}
                    >
                      <td className="c-chk">
                        <input
                          type="checkbox"
                          data-testid={`final-chk-${idx}`}
                          checked={selectedIds.has(mk.id)}
                          disabled={isRunning}
                          onChange={() => onToggleSelectOne(mk.id)}
                        />
                      </td>
                      <td className="c-cen hint">{idx + 1}</td>
                      <td className="c-num">
                        <b>{formatFreqMhz(mk.freqHz)}</b>
                      </td>
                      <td className="c-cen">
                        <span className={`ce-det-pill ce-det-${mk.detector.toLowerCase()}`}>{mk.detector}</span>
                      </td>
                      <td className="c-num">{formatDb(mk.rawDb ?? mk.readingDb)}</td>
                      <td className="c-num">{mk.factorDb == null ? '—' : formatDb(mk.factorDb)}</td>
                      <td className="c-num"><b>{formatDb(mk.readingDb)}</b></td>
                      <td className="c-num">{formatDb(mk.limitDb)}</td>
                      <td className={`c-num ${failed ? 'ce-m-bad' : warning ? 'ce-m-warn' : ''}`}>
                        {Number.isFinite(mk.marginDb) ? formatDb(mk.marginDb) : '—'}
                      </td>
                      <td className="c-cen">{result === null ? '—' : <span className={failed ? 'ce-pf-fail' : 'ce-pf-pass'}>{failed ? 'FAIL' : 'PASS'}</span>}</td>
                      <td><span className="ce-rmk-tags">
                        {failed && <span className="ce-tag-fail">超限</span>}
                        {worst && <span className="ce-tag-worst">最差</span>}
                        {warning && <span className="ce-tag-warn">预警</span>}
                        {remark || (!failed && !worst && !warning && '—')}
                      </span></td>
                      {hasFinalColumns && <>
                      <td className="c-cen">
                        {stMeta ? (
                          <span className={stMeta.cls} title={res?.error || undefined}>
                            {stMeta.text}
                          </span>
                        ) : (
                          <span className="hint">未测</span>
                        )}
                      </td>
                      <td className="c-num font-semibold text-indigo-800">
                        {res?.qpDb != null ? formatDb(res.qpDb) : '—'}
                      </td>
                      <td className="c-num">
                        {res?.qpMarginDb != null ? (
                          <span className="inline-flex items-center gap-1.5">
                            <span>{formatDb(res.qpMarginDb)}</span>
                            <span className={res.qpPass ? 'ce-pf-pass' : 'ce-pf-fail'}>
                              {res.qpPass ? 'PASS' : 'FAIL'}
                            </span>
                          </span>
                        ) : res?.error ? (
                          <span className="text-xs text-rose-600">{res.error}</span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="c-num font-semibold text-teal-800">
                        {res?.avgDb != null ? formatDb(res.avgDb) : '—'}
                      </td>
                      <td className="c-num">
                        {res?.avgMarginDb != null ? (
                          <span className="inline-flex items-center gap-1.5">
                            <span>{formatDb(res.avgMarginDb)}</span>
                            <span className={res.avgPass ? 'ce-pf-pass' : 'ce-pf-fail'}>
                              {res.avgPass ? 'PASS' : 'FAIL'}
                            </span>
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      </>}
                      <td className="c-cen">
                        <div className="ce-row-acts-cell">
                          <button
                            type="button"
                            data-testid={`btn-final-single-${idx}`}
                            disabled={!editable || isRunning}
                            onClick={() => (onOpenLiveFinal ? onOpenLiveFinal(mk.id) : onRunFinal('qp_avg', [mk.id]))}
                            aria-label="重测" title="单点实时终测" className="ce-row-ico-btn is-remeas"
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M4 4v5h5m-5 0a8 8 0 0 1 15 2m1 9v-5h-5m5 0a8 8 0 0 1-15-2" /></svg>
                          </button>
                          <button type="button" className="ce-row-ico-btn" aria-label="删除标点" disabled={!editable || isRunning}
                            title="删除标点" onClick={() => onRemoveMarker(mk.id)}>
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5" /></svg>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 2.5 已保存模拟记录（独立 SQLite 持久化验证列表） */}
      <details className="panel rounded-lg border-slate-200 px-3 py-2" hidden={readOnlyArchive || !simulationEnabled} open={inspectedRecord != null || undefined}>
        <summary className="cursor-pointer text-xs">模拟档案</summary>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs">
            <b className="text-slate-900">独立 SQLite 模拟保存记录</b>
            <span data-testid="saved-sim-count" className="std-badge std-badge--fam">
              {savedRecords.length} 条（模拟）
            </span>
          </div>
          {inspectedRecord && (
            <button
              type="button"
              onClick={onCloseInspectSavedRecord}
              className="text-xs font-medium text-slate-600 hover:text-slate-900"
            >
              收起详情 ×
            </button>
          )}
        </div>

        {savedRecords.length > 0 && (
          <div
            data-testid="saved-sim-records-list"
            className="thin-scroll mt-1.5 flex items-center gap-1.5 overflow-x-auto pb-0.5"
          >
            {savedRecords.map((rec, idx) => (
              <button
                key={rec.recordId}
                type="button"
                data-testid={`saved-sim-rec-${idx}`}
                onClick={() => onInspectSavedRecord(rec.recordId)}
                className={`shrink-0 rounded border px-2 py-1 text-[11px] font-medium transition ${
                  inspectedRecord?.recordId === rec.recordId
                    ? 'border-[#0f766e] bg-emerald-50 text-[#0f766e]'
                    : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                }`}
              >
                [模拟] {rec.recordId} · {rec.completedPoints}/{rec.totalPoints}点 · {rec.finalStatus}
              </button>
            ))}
          </div>
        )}

        {inspectedRecord && (
          <div
            data-testid="saved-sim-detail"
            className="mt-1.5 rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11.5px] text-slate-700"
          >
            <span className="font-bold text-amber-800">[{inspectedRecord.modeLabel}]</span>{' '}
            记录 {inspectedRecord.recordId} · 任务 {inspectedRecord.finalTaskId} · 检波{' '}
            {inspectedRecord.detectors} · 共 {inspectedRecord.points.length} 点（保存时间{' '}
            {inspectedRecord.createdAt}）
          </div>
        )}
      </details>

      {/* 3. 底部保存与导出栏 */}
      <div className="panel ce-data-export-bar">
        <div className="ce-exp-left">
          <b>报告打印与导出</b>
          <span className="ce-tb-sep" aria-hidden="true" />
          {(readOnlyArchive || archiveSaveMessage) && <span className="ce-exp-sync" data-testid="archive-save-status">{archiveSaveMessage || '历史档案'}</span>}
          {(saveMessage || (simulationEnabled && (!readOnlyArchive || finalTask))) && <span
            data-testid="final-save-status"
            className={`ce-exp-sync font-semibold ${
              saveStatus === 'error'
                ? 'text-rose-600'
                : saveStatus === 'saved' || saveStatus === 'duplicate'
                  ? 'text-emerald-700'
                  : 'text-slate-600'
            }`}
          >
            {saveMessage ||
              (finalTask
                ? '终测完成，请点击右侧「确认保存（模拟）」写入独立 SQLite 库'
                : '尚无待保存的模拟终测结果')}
          </span>}
        </div>

        <div className="ce-exp-acts">
          {onSaveArchive && <button type="button" className="btn primary tiny" onClick={onSaveArchive}
            data-testid="archive-save-edits" disabled={archiveSaving || isRunning}>{archiveSaving ? '保存中…' : '保存'}</button>}
          {archiveExport}
          {simulationEnabled && (!readOnlyArchive || finalTask) && <><button
            type="button"
            data-testid="btn-final-save"
            disabled={!canSave || saveStatus === 'saving'}
            onClick={onConfirmSave}
            className="btn primary tiny"
          >
            {saveStatus === 'saving'
              ? '保存中…'
              : saveStatus === 'error'
                ? '重试保存（模拟）'
                : '确认保存（模拟）'}
          </button>
          <button type="button" className="btn tiny ghost ce-exp-preview" disabled={!reportId} onClick={() => { if (reportId) onOpenReport(reportId); }} title="打开已保存记录的 PDF 预览">
            预览报告 (F8)
          </button>
          <button type="button" className="btn primary tiny" disabled={!reportId} onClick={() => { if (reportId) onOpenReport(reportId); }} title="从预览打印或保存同一份 PDF">
            打印 / 另存 PDF
          </button></>}
        </div>
      </div>
    </section>
  );
}
