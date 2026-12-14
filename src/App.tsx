import { RecordLimitPicker } from './components/RecordLimitPicker';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import brandLogo from './assets/brand-logo.png';
import type { LimitLineStyle } from './canvas/waveformRenderer';
import { ArchiveLibraryView } from './components/ArchiveLibraryView';
import { ArchiveSeqNav } from './components/ArchiveSeqNav';
import { ArchiveExportControls } from './components/ArchiveExportControls';
import { ensureLibraryCopy, exportLibraryRecords, exportOpenedArchive, loadArchiveSession, loadLibraryRecord, saveArchiveScan, saveLibraryRevision, saveLibraryWaveform, type ArchiveListRecord, type ArchiveSource, type NewArchive } from './services/archiveLibraryClient';
import { DEFAULT_CHART_COLORS, type ComparisonTrace } from './canvas/waveformRenderer';
import { TraceToolsDialog } from './components/TraceToolsDialog';
import { CurveLibraryPage } from './components/CurveLibraryPage';
import { SettingsPage } from './components/SettingsPage';
import { ConfigureDialog } from './components/ConfigureDialog';
import { NewArchiveDialog } from './components/NewArchiveDialog';
import { OpenArchiveDialog } from './components/OpenArchiveDialog';
import { configuredFactor } from './domain/factorChain';
import { ChartSideRail } from './components/ChartSideRail';
import { WaveformChangePasswordDialog, WaveformEditPasswordDialog, WaveformEditRail } from './components/WaveformEditRail';
import {
  cloneSweepDataset,
  estimateNoiseFloorProfile,
  nudgeWaveformAtPoint,
  nudgeWaveformInRange,
  replaceWaveformFactors,
  type EnvelopeSpanPreset,
  type PointNudgeMode,
  type WaveformEditTarget,
} from './domain/waveformEditor';
import { DataFinalView, buildBatchFinalItems, type BatchFinalSettings } from './components/DataFinalView';
import { HistoryView } from './components/HistoryView';
import { ALL_LIVE_DETECTORS, LiveFinalDialog, liveReading } from './components/LiveFinalDialog';
import { recordVerdict } from './domain/recordVerdict';
import { MarkerTable, type EutDisplayInfo } from './components/MarkerTable';
import { useReceiver, type LiveFinalAction, type LiveFinalConfigPatch } from './services/receiverClient';
import { ReplayToolbar } from './components/ReplayToolbar';
import { ServiceToolbar } from './components/ServiceToolbar';
import { SidebarNav, type NavViewId } from './components/SidebarNav';
import { StartupSplash } from './components/StartupSplash';
import { WaveformCanvas, type CanvasHoverTarget, type MarkRangeWindow } from './components/WaveformCanvas';
import { createDeterministicSweepDataset, TOTAL_POINTS } from './domain/dataset';
import {
  createFinalSession,
  createFinalTaskOrigin,
  nextFinalSession,
  saveBindingRejection,
  shouldApplyTaskResponse,
  shouldReleaseLateTask,
  type FinalSession,
  type FinalTaskOrigin,
} from './domain/finalSession';
import { formatFreqCompact, formatFreqHz } from './domain/format';
import { getLimitForDetector } from './domain/limits';
import { BUILT_IN_LIMITS, configuredLimits, DEFAULT_CONFIG, FACTOR_KINDS, lisnPhases, normalizeLisnPhase, resolveUiPreferences, type CurvePoint, type MacroEntry, type ScanConfig, type UiPreferences, type WorkbenchConfig } from './domain/workbenchConfig';
import { buildMarkerCandidate, findMinMarginPointInRange, findNearestReceivedPoint, lowerBoundFreq, pickAutomaticPeaksMulti } from './domain/markerPicker';
import { fetchWorkbenchConfig } from './services/workbenchConfigClient';
import {
  createReplayState,
  pauseReplay,
  resetReplay,
  resumeReplay,
  setReplayBatchSize,
  startReplay,
  stepReplayBatch,
} from './domain/replayEngine';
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
} from './domain/types';
import { clamp, DEFAULT_VIEWPORT } from './domain/viewport';
import { parseArchiveFile, type LoadedArchiveBundle, type LoadedArchiveRecord, type UsedFactorEntry } from './services/archiveClient';
import {
  cancelFinalTask,
  createFinalTask,
  getFinalTask,
  getSimRecord,
  listSimRecords,
  saveSimRecord,
  type FinalDetectorMode,
  type FinalPointResultDto,
  type FinalTaskSnapshotDto,
  type SavedSimRecordDetailDto,
  type SavedSimRecordSummaryDto,
} from './services/finalClient';
import { encodeSweepSliceToBase64 } from './services/waveformCodec';
import {
  ApiRequestError,
  checkHealth,
  pausePrescanTask,
  PrescanStreamController,
  resumePrescanTask,
  stopPrescanTask,
  type StreamProgressSnapshot,
} from './services/prescanClient';
import {
  executeServiceReset,
  executeServiceStart,
  type ServiceAction,
} from './services/serviceSession';

type WorkbenchMode = 'offline' | 'service' | 'archive';

interface WorkbenchDebugApi {
  getMode: () => WorkbenchMode;
  getReceivedCount: () => number;
  getTaskId: () => string | null;
  getStreamMetrics: () => StreamProgressSnapshot | null;
  getArchiveMeta: () => {
    fileName: string;
    recordCount: number;
    activeRecordIndex: number;
    seqNo: number | null;
    hasQp: boolean;
    loadMs: number;
  } | null;
  getMarkers: () => readonly MarkerRecord[];
  getReceivedSlice: (fromIndex: number, count: number) => {
    freqHz: number[];
    pk: Array<number | null>;
    avg: Array<number | null>;
    qp: Array<number | null>;
  };
}

declare global {
  interface Window {
    __CE_WORKBENCH_DEBUG__?: WorkbenchDebugApi;
  }
}

const EMPTY_DATASET: SweepDataset = {
  length: 0,
  freqHz: new Float64Array(0),
  pk: new Float64Array(0),
  avg: new Float64Array(0),
  qp: new Float64Array(0),
};

type LimitSelection = Partial<Record<'A' | 'B', string>>;

function mergeRecordLimits(base: LimitSpec, chosen: LimitSpec, slots: LimitSelection): LimitSpec {
  const a = Boolean(slots.A);
  const b = Boolean(slots.B);
  const missingLimitA = a ? chosen.missingLimitA : base.missingLimitA;
  const missingLimitB = b ? chosen.missingLimitB : base.missingLimitB;
  return { ...base, id: a ? chosen.id : base.id,
    curveA: a ? chosen.curveA : base.curveA, curveB: b ? chosen.curveB : base.curveB,
    labelA: a ? chosen.labelA : base.labelA, labelB: b ? chosen.labelB : base.labelB,
    missingLimitA, missingLimitB, missingNotice: missingLimitA || missingLimitB ? '当前记录的部分限值曲线缺失。' : null };
}

function applyMarkerConfig(point: MarkerRecord, limits: LimitSpec, correction?: (freqHz: number) => number): MarkerRecord {
  const { limitDb, limitSlot } = getLimitForDetector(limits, point.freqHz, point.detector);
  const rawDb = point.rawDb ?? point.readingDb;
  const factorDb = correction?.(point.freqHz);
  const readingDb = rawDb + (factorDb ?? 0);
  const marginDb = point.overload ? NaN : limitDb - readingDb;
  return { ...point, rawDb, factorDb, readingDb, limitDb, limitSlot, marginDb, pass: marginDb >= 0 };
}

export function App() {
  const renderCountRef = useRef(0);
  renderCountRef.current += 1;

  const [workbenchConfig, setWorkbenchConfig] = useState(DEFAULT_CONFIG);
  const workbenchConfigRef = useRef(workbenchConfig);
  workbenchConfigRef.current = workbenchConfig;
  const [configReady, setConfigReady] = useState(false);
  const configReadyRef = useRef(false);
  configReadyRef.current = configReady;
  const [configOpen, setConfigOpen] = useState(false);
  const [configNotice, setConfigNotice] = useState('');
  const configSaving = useRef(false);
  const pendingPrefRef = useRef<{ scan?: Partial<ScanConfig>; ui?: UiPreferences } | null>(null);
  const prefFlushTimerRef = useRef<number | null>(null);
  const autoConnectedRef = useRef(false);
  const restoredLastArchiveRef = useRef(false);
  const lastPersistedArchiveRef = useRef('');
  const [archiveSource, setArchiveSource] = useState<ArchiveSource>('local');
  const [simulatedHistory, setSimulatedHistory] = useState(false);
  const [openedFile, setOpenedFile] = useState<File | null>(null);
  const [libraryId, setLibraryId] = useState<string | null>(null);
  const [comparisonTraces, setComparisonTraces] = useState<ComparisonTrace[]>(() =>
    ['#64748b', '#0891b2', '#b45309'].map(color => ({
      color, style: 'solid', enabled: false, label: '', freqHz: new Float64Array(), values: new Float64Array(),
    })));
  const [traceDialog, setTraceDialog] = useState<'math' | 'color' | null>(null);
  const [mathTrace, setMathTrace] = useState<ComparisonTrace | null>(null);
  const [referenceDb, setReferenceDb] = useState<number | null>(null);
  const [traceFactorDraft, setTraceFactorDraft] = useState<CurvePoint[]>();
  const chartColors = useMemo(() => ({ ...DEFAULT_CHART_COLORS, ...workbenchConfig.chartColors }), [workbenchConfig.chartColors]);
  const [reportToOpen, setReportToOpen] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<NavViewId>('ceTest');
  const [newArchiveOpen, setNewArchiveOpen] = useState(false);
  const [openArchiveOpen, setOpenArchiveOpen] = useState(false);
  const [draftAction, setDraftAction] = useState<(() => void) | null>(null);
  const [partialSaveConfirm, setPartialSaveConfirm] = useState<{ received: number; total: number; pct: number; after?: () => void } | null>(null);
  const [activeNewArchive, setActiveNewArchive] = useState<NewArchive | null>(null);
  const [savedScan, setSavedScan] = useState('');
  const [scanSequence, setScanSequence] = useState<{ runId: string; seqNo: number; line: string } | null>(null);
  const [autoOpen, setAutoOpen] = useState(false);
  const [autoLines, setAutoLines] = useState('all');
  const [autoFinal, setAutoFinal] = useState(true);
  const [autoFinalMode, setAutoFinalMode] = useState<'smart' | 'all' | 'none'>('smart');
  const [autoError, setAutoError] = useState('');
  const [autoDone, setAutoDone] = useState(0);
  const autoNotified = useRef('');
  const [macroRun, setMacroRun] = useState<{ jobId: string; quickAuto?: boolean; limits: LimitSpec; range: Pick<Viewport, 'fMinHz' | 'fMaxHz'> } | null>(null);
  const openedMacroRecord = useRef('');
  const [lisnSelection, setLisnSelection] = useState<{ factor: string; phase: string } | null>(null);
  const [hiddenReceiverScanId, setHiddenReceiverScanId] = useState<string>();
  const [eutDraft, setEutDraft] = useState<EutDisplayInfo>({
    customer: '', product: '', model: '', formatName: '', voltage: '', line: 'L1', operator: '',
    site: '', temp: '', humidity: '', airPress: '', note: '',
  });
  const [mode, setMode] = useState<WorkbenchMode>('offline');
  const [simulationEnabled, setSimulationEnabled] = useState(false);
  const { state: receiverState, scan: latestReceiverScan, busy: receiverBusy,
    error: receiverError, dispatch: receiverCommand } = useReceiver(!simulationEnabled);
  const receiverScan = latestReceiverScan?.id === hiddenReceiverScanId ? null : latestReceiverScan;
  const receiverJob = receiverState.job;
  const activeReceiverError = receiverJob?.error || receiverError || '';
  const [receiverErrorPopup, setReceiverErrorPopup] = useState<string | null>(null);
  const lastAlertedReceiverErrorRef = useRef('');
  useEffect(() => {
    if (!activeReceiverError) {
      lastAlertedReceiverErrorRef.current = '';
      return;
    }
    if (activeReceiverError !== lastAlertedReceiverErrorRef.current) {
      lastAlertedReceiverErrorRef.current = activeReceiverError;
      setReceiverErrorPopup(activeReceiverError);
    }
  }, [activeReceiverError]);
  const receiverRunning = receiverJob?.status === 'running';
  const macroProgress = receiverJob?.kind === 'macro' ? receiverJob.macroProgress : undefined;
  const macroFinalProgress = macroProgress?.stage === 'final' ? receiverJob?.finalProgress : undefined;
  const macroStageLabel = macroProgress && (({ preparing: '准备', switching: '切相', scanning: '预扫',
    reading: '读取迹线', marking: '选点', final: '终测', saving: '保存', completed: '结束' } as Record<string, string>)[macroProgress.stage] ?? macroProgress.stage);
  const autoRunning = receiverRunning && macroRun?.quickAuto && receiverJob?.id === macroRun.jobId;
  const autoPaused = macroProgress?.control === 'paused' || macroProgress?.control === 'pausing';
  const autoStopping = macroProgress?.control === 'stopping';
  const pendingMacroSave = Boolean(macroProgress && !receiverRunning &&
    (macroProgress.pendingLines?.length ?? (macroProgress.completedLines.length - macroProgress.saved.length)) > 0);
  const realDataset = receiverScan?.dataset ?? EMPTY_DATASET;
  useEffect(() => {
    void checkHealth().then((health) => setSimulationEnabled(health.simulationEnabled === true)).catch(() => {});
  }, []);

  // 阶段一：离线回放状态
  const offlineDataset = useMemo(() => createDeterministicSweepDataset(), []);
  const [replay, setReplay] = useState(() => createReplayState(TOTAL_POINTS, 400));

  // 阶段二：服务模拟预扫状态
  const streamCtrlRef = useRef<PrescanStreamController | null>(null);
  const [serviceBatchSize, setServiceBatchSize] = useState(400);
  const [failAtPoint, setFailAtPoint] = useState<number | null>(null);
  const [simulateDropAfter, setSimulateDropAfter] = useState<number | null>(null);
  const [serviceHealthy, setServiceHealthy] = useState<boolean | null>(null);
  const [serviceError, setServiceError] = useState<string | null>(null);
  const [streamSnapshot, setStreamSnapshot] = useState<StreamProgressSnapshot | null>(null);
  const [busyAction, setBusyAction] = useState<ServiceAction | null>(null);
  const actionLockRef = useRef<ServiceAction | null>(null);

  // 阶段四/五：只读旧档状态
  const archiveInputRef = useRef<HTMLInputElement | null>(null);
  const [archiveBundle, setArchiveBundle] = useState<LoadedArchiveBundle | null>(null);
  const [archiveRecordIndex, setArchiveRecordIndex] = useState(0);
  const [recordLimits, setRecordLimits] = useState<{ ids: LimitSelection; spec: LimitSpec } | null>(null);
  const [scanBaseLimits, setScanBaseLimits] = useState<{ id: string; spec: LimitSpec } | null>(null);
  const [archiveEutDraft, setArchiveEutDraft] = useState<EutDisplayInfo | null>(null);
  const [archiveSaving, setArchiveSaving] = useState(false);
  const [archiveSaveMessage, setArchiveSaveMessage] = useState('');
  const archiveSaveLock = useRef(false);
  const archiveSelection = useRef<AbortController | null>(null);
  const archiveNeighbors = useRef(new Map<number, Promise<LoadedArchiveRecord | null>>());
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);

  // 共享波形与标点状态
  const [scaleMode, setScaleMode] = useState<ScaleMode>('LOG');
  const [limitLineStyle, setLimitLineStyle] = useState<LimitLineStyle>('solid');
  const [visibility, setVisibility] = useState<TraceVisibility>({
    pk: true,
    avg: true,
    qp: true,
    limitA: true,
    limitB: true,
  });
  const [activeDetector, setActiveDetector] = useState<Detector>('PK');
  const [autoMarkTarget, setAutoMarkTarget] = useState<'pk_avg' | 'pk' | 'avg'>('pk_avg');
  const [viewport, setViewport] = useState<Viewport>(DEFAULT_VIEWPORT);
  const [waveformEditOpen, setWaveformEditOpen] = useState(false);
  const [waveformEditPwdOpen, setWaveformEditPwdOpen] = useState(false);
  const [waveformChangePwdOpen, setWaveformChangePwdOpen] = useState(false);
  const [waveformEditTarget, setWaveformEditTarget] = useState<WaveformEditTarget>('pk_avg');
  const [pointNudgeMode, setPointNudgeMode] = useState<PointNudgeMode>('auto');
  const [envelopeSpan, setEnvelopeSpan] = useState<EnvelopeSpanPreset>('medium');
  const [nudgeStepDb, setNudgeStepDb] = useState<number>(1);
  const [waveformSaving, setWaveformSaving] = useState(false);
  const [editedDataset, setEditedDataset] = useState<SweepDataset | null>(null);
  const [editOriginDataset, setEditOriginDataset] = useState<SweepDataset | null>(null);
  const [editFloorOrigin, setEditFloorOrigin] = useState<SweepDataset | null>(null);
  const [editedFactorDb, setEditedFactorDb] = useState<Float64Array | null>(null);
  const [editedFactorSlots, setEditedFactorSlots] = useState<Record<string, string> | null>(null);
  const [editedUsedFactors, setEditedUsedFactors] = useState<UsedFactorEntry[] | null>(null);
  const [editUndoStack, setEditUndoStack] = useState<Array<{
    dataset: SweepDataset;
    floorOrigin: SweepDataset;
    factorDb: Float64Array | null;
    slots: Record<string, string>;
    usedFactors: UsedFactorEntry[];
  }>>([]);
  const editedDatasetRef = useRef<SweepDataset | null>(null);
  const hoverTargetRef = useRef<CanvasHoverTarget | null>(null);
  const activeRangeFreqsRef = useRef<FrequencyRange | null>(null);
  const [activeRange, setActiveRange] = useState<MarkRangeWindow | null>(null);
  const [activeRangeFreqs, setActiveRangeFreqs] = useState<FrequencyRange | null>(null);
  const [markers, setMarkers] = useState<MarkerRecord[]>([]);
  const [selectedMarkerId, setSelectedMarkerId] = useState<string | null>(null);

  // 底部停靠区状态（对齐旧版默认 224px + 可拖拽 + 可收起）
  const [bottomTab, setBottomTab] = useState<'marks' | 'eut'>('marks');
  const [bottomHeight, setBottomHeight] = useState(224);
  const [bottomCollapsed, setBottomCollapsed] = useState(false);
  const lastBottomHeightRef = useRef(224);
  const [resizingBottom, setResizingBottom] = useState(false);

  const liveReadoutRef = useRef<HTMLDivElement | null>(null);
  const markerSeqRef = useRef(0);
  const previousMarkerIdsRef = useRef(new Set<string>());

  // 阶段六：模拟终测与独立 SQLite 保存状态
  const [selectedFinalIds, setSelectedFinalIds] = useState<Set<string>>(() => new Set());
  const [finalDetectors, setFinalDetectors] = useState<FinalDetectorMode>('qp_avg');
  const [liveFinal, setLiveFinal] = useState<{
    marker: MarkerRecord; number: number; line: string; session: number; jobId?: string;
    limits: LimitSpec; correction: (hz: number) => number;
  } | null>(null);
  const [liveFinalError, setLiveFinalError] = useState('');
  const [finalFailMode, setFinalFailMode] = useState<'none' | 'second_fail' | 'slow'>('none');
  // 终测任务、读数与待保存状态都绑定到发起时的会话（模式 + 预扫任务）
  const finalSessionRef = useRef<FinalSession>(createFinalSession('offline'));
  const [finalSession, setFinalSessionState] = useState<FinalSession>(finalSessionRef.current);
  const applyFinalSession = useCallback((next: FinalSession) => {
    finalSessionRef.current = next;
    setFinalSessionState(next);
  }, []);
  const [finalTaskOrigin, setFinalTaskOrigin] = useState<FinalTaskOrigin | null>(null);
  const [finalTask, setFinalTask] = useState<FinalTaskSnapshotDto | null>(null);
  const [finalResultsMap, setFinalResultsMap] = useState<Map<string, FinalPointResultDto>>(
    () => new Map(),
  );
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'duplicate' | 'error'>(
    'idle',
  );
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [savedRecords, setSavedRecords] = useState<readonly SavedSimRecordSummaryDto[]>([]);
  const [inspectedRecord, setInspectedRecord] = useState<SavedSimRecordDetailDto | null>(null);

  // 开一代新的终测会话：旧任务、读数、待保存状态一律作废（模式切换 / 重置 / 新预扫）
  const beginFinalSession = useCallback(
    (nextMode: 'offline' | 'service', prescanTaskId: string | null = null) => {
      applyFinalSession(nextFinalSession(finalSessionRef.current, nextMode, prescanTaskId));
      setFinalTaskOrigin(null);
      setFinalTask(null);
      setFinalResultsMap(new Map());
      setSaveStatus('idle');
      setSaveMessage(null);
    },
    [applyFinalSession],
  );

  // 标点变化时自动勾选新增标点，并清理已删除标点的选择
  useEffect(() => {
    const previousMarkerIds = previousMarkerIdsRef.current;
    const currentMarkerIds = new Set(markers.map((marker) => marker.id));
    previousMarkerIdsRef.current = currentMarkerIds;
    setSelectedFinalIds((prev) => {
      const next = new Set<string>();
      for (const marker of markers) {
        if (prev.has(marker.id) || (!previousMarkerIds.has(marker.id) && marker.archiveChecked !== false)) {
          next.add(marker.id);
        }
      }
      return next;
    });
  }, [markers]);

  // 载入独立 SQLite 模拟保存记录列表
  const refreshSavedRecords = useCallback(async () => {
    try {
      const rows = await listSimRecords(50);
      setSavedRecords(rows);
    } catch {
      // 纯静态预览无后端时忽略
    }
  }, []);

  useEffect(() => {
    if (simulationEnabled && activeView === 'ceData') {
      void refreshSavedRecords();
    }
  }, [activeView, refreshSavedRecords, simulationEnabled]);

  // 轮询运行中的模拟终测任务（迟到的轮询响应属于旧会话时直接丢弃）
  const finalTaskId = finalTask?.taskId ?? null;
  const finalTaskStatus = finalTask?.status ?? null;
  useEffect(() => {
    if (!simulationEnabled || !finalTaskId || finalTaskStatus !== 'running') return;
    const origin = finalTaskOrigin;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const snap = await getFinalTask(finalTaskId);
        if (cancelled) return;
        if (!shouldApplyTaskResponse(finalSessionRef.current, origin)) return;
        setFinalTask(snap);
        setFinalResultsMap((prev) => {
          const next = new Map(prev);
          for (const r of snap.results) next.set(r.markerId, r);
          return next;
        });
      } catch {
        // ignore transient poll error
      }
    }, 80);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [finalTaskId, finalTaskStatus, finalTaskOrigin, simulationEnabled]);

  // 离线分批回放定时器
  useEffect(() => {
    if (!simulationEnabled || mode !== 'offline' || replay.status !== 'running') return;
    const timer = window.setInterval(() => {
      setReplay((prev) => stepReplayBatch(prev).nextState);
    }, 35);
    return () => {
      window.clearInterval(timer);
    };
  }, [mode, replay.status, simulationEnabled]);

  // 服务模式健康检查
  useEffect(() => {
    if (!simulationEnabled || mode !== 'service') return;
    let cancelled = false;
    const probe = async () => {
      try {
        await checkHealth();
        if (!cancelled) setServiceHealthy(true);
      } catch {
        if (!cancelled) setServiceHealthy(false);
      }
    };
    void probe();
    const timer = window.setInterval(() => {
      void probe();
    }, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [mode, simulationEnabled]);

  useEffect(() => {
    return () => {
      streamCtrlRef.current?.dispose();
    };
  }, []);

  const mergePrefPatch = useCallback((
    base: WorkbenchConfig,
    patch: { scan?: Partial<ScanConfig>; ui?: UiPreferences },
  ): WorkbenchConfig => {
    const prevUi = base.ui ?? {};
    const nextUiPatch = patch.ui;
    const mergedUi: UiPreferences = nextUiPatch ? {
      ...prevUi,
      ...nextUiPatch,
      ...(nextUiPatch.visibility ? { visibility: { ...(prevUi.visibility ?? {}), ...nextUiPatch.visibility } } : {}),
      ...(nextUiPatch.batchFinal ? { batchFinal: { ...(prevUi.batchFinal ?? {}), ...nextUiPatch.batchFinal } } : {}),
      ...(nextUiPatch.eutDefaults ? { eutDefaults: { ...(prevUi.eutDefaults ?? {}), ...nextUiPatch.eutDefaults } } : {}),
    } : prevUi;
    return {
      ...base,
      ...(patch.scan ? { scan: { ...base.scan, ...patch.scan } } : {}),
      ui: mergedUi,
    };
  }, []);

  const flushPendingPrefs = useCallback((keepalive = false) => {
    if (prefFlushTimerRef.current !== null) {
      window.clearTimeout(prefFlushTimerRef.current);
      prefFlushTimerRef.current = null;
    }
    const patch = pendingPrefRef.current;
    if (!patch || !configReadyRef.current) return;
    if (configSaving.current && !keepalive) {
      prefFlushTimerRef.current = window.setTimeout(() => flushPendingPrefs(false), 200);
      return;
    }
    pendingPrefRef.current = null;
    const merged = mergePrefPatch(workbenchConfigRef.current, patch);
    workbenchConfigRef.current = merged;
    if (!keepalive) {
      setWorkbenchConfig(merged);
      configSaving.current = true;
      void fetchWorkbenchConfig(merged).then((saved) => {
        workbenchConfigRef.current = saved;
        setWorkbenchConfig(saved);
      }).catch(() => {
        // Keep optimistic UI state; next edit will retry saving.
      }).finally(() => {
        configSaving.current = false;
        if (pendingPrefRef.current) {
          prefFlushTimerRef.current = window.setTimeout(() => flushPendingPrefs(false), 80);
        }
      });
    } else {
      void fetchWorkbenchConfig(merged, { keepalive: true }).catch(() => {});
    }
  }, [mergePrefPatch]);

  const persistPrefs = useCallback((patch: { scan?: Partial<ScanConfig>; ui?: UiPreferences }) => {
    if (!configReadyRef.current) return;
    const prev = pendingPrefRef.current ?? {};
    const prevUi = prev.ui ?? {};
    const nextUi = patch.ui;
    pendingPrefRef.current = {
      ...(prev.scan || patch.scan ? { scan: { ...(prev.scan ?? {}), ...(patch.scan ?? {}) } } : {}),
      ...(prev.ui || nextUi ? {
        ui: {
          ...prevUi,
          ...(nextUi ?? {}),
          ...(nextUi?.visibility ? { visibility: { ...(prevUi.visibility ?? {}), ...nextUi.visibility } } : {}),
          ...(nextUi?.batchFinal ? { batchFinal: { ...(prevUi.batchFinal ?? {}), ...nextUi.batchFinal } } : {}),
          ...(nextUi?.eutDefaults ? { eutDefaults: { ...(prevUi.eutDefaults ?? {}), ...nextUi.eutDefaults } } : {}),
        },
      } : {}),
    };
    if (prefFlushTimerRef.current !== null) window.clearTimeout(prefFlushTimerRef.current);
    prefFlushTimerRef.current = window.setTimeout(() => flushPendingPrefs(false), 250);
  }, [flushPendingPrefs]);

  useEffect(() => {
    const onHide = () => flushPendingPrefs(true);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('beforeunload', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('beforeunload', onHide);
      if (prefFlushTimerRef.current !== null) window.clearTimeout(prefFlushTimerRef.current);
    };
  }, [flushPendingPrefs]);

  const handleStartBottomResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const startY = e.clientY;
      const startH = bottomHeight;
      let latestH = startH;
      let latestCollapsed = bottomCollapsed;
      setResizingBottom(true);
      document.body.style.cursor = 'row-resize';

      const onMove = (ev: MouseEvent) => {
        const dy = startY - ev.clientY;
        const nextH = Math.max(136, Math.min(420, startH + dy));
        latestH = nextH;
        setBottomHeight(nextH);
        const collapsedNow = nextH <= 145;
        latestCollapsed = collapsedNow;
        setBottomCollapsed(collapsedNow);
        if (!collapsedNow) lastBottomHeightRef.current = nextH;
      };
      const onUp = () => {
        setResizingBottom(false);
        document.body.style.cursor = '';
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        persistPrefs({
          ui: {
            bottomHeight: latestCollapsed ? Math.max(200, lastBottomHeightRef.current || 224) : latestH,
            bottomCollapsed: latestCollapsed,
          },
        });
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [bottomHeight, bottomCollapsed, persistPrefs],
  );

  const handleToggleBottomCollapse = useCallback(() => {
    if (!bottomCollapsed) {
      const expanded = Math.max(200, bottomHeight);
      lastBottomHeightRef.current = expanded;
      setBottomHeight(136);
      setBottomCollapsed(true);
      persistPrefs({ ui: { bottomHeight: expanded, bottomCollapsed: true } });
    } else {
      const expanded = Math.max(200, lastBottomHeightRef.current || 224);
      setBottomHeight(expanded);
      setBottomCollapsed(false);
      persistPrefs({ ui: { bottomHeight: expanded, bottomCollapsed: false } });
    }
  }, [bottomCollapsed, bottomHeight, persistPrefs]);

  const displayScan = workbenchConfig.scan;
  const defaultViewport = useMemo(() => ({
    ...DEFAULT_VIEWPORT,
    yMaxDb: displayScan.referenceLevel ?? 80,
    yMinDb: (displayScan.referenceLevel ?? 80) - (displayScan.displayRange ?? 80),
  }), [displayScan.referenceLevel, displayScan.displayRange]);

  const archiveViewportFor = useCallback((rec: { defaultViewport: Viewport } | null): Viewport => ({
    ...(rec?.defaultViewport ?? defaultViewport),
    yMaxDb: defaultViewport.yMaxDb,
    yMinDb: defaultViewport.yMinDb,
  }), [defaultViewport]);

  const cancelArchiveSelection = useCallback(() => {
    if (!archiveSelection.current) return;
    archiveSelection.current.abort();
    archiveSelection.current = null;
    setArchiveLoading(false);
  }, []);

  useEffect(() => cancelArchiveSelection, [activeView, cancelArchiveSelection]);
  useEffect(() => {
    cancelArchiveSelection();
  }, [markers, archiveEutDraft, recordLimits, editedDataset, archiveSaving, cancelArchiveSelection]);

  useEffect(() => {
    if (activeView !== 'ceTest' || mode !== 'archive' || !archiveBundle?.directory) return;
    const request = new AbortController();
    const frame = window.requestAnimationFrame(() => {
      for (const index of [archiveRecordIndex - 1, archiveRecordIndex + 1]) {
        const entry = archiveBundle.directory?.[index];
        if (!entry || archiveBundle.records.some((record) => record.recordIndex === index)) continue;
        archiveNeighbors.current.set(index, loadLibraryRecord(entry.libraryId, request.signal)
          .then(({ records }) => records[0] ?? null).catch(() => null));
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
      request.abort();
      archiveNeighbors.current.clear();
    };
  }, [activeView, mode, archiveBundle, archiveRecordIndex]);

  const handleModeSwitch = useCallback(
    (nextMode: WorkbenchMode) => {
      cancelArchiveSelection();
      setActiveView('ceTest');
      setMode(nextMode);
      beginFinalSession(nextMode === 'service' ? 'service' : 'offline');
      setSelectedMarkerId(null);
      setActiveRange(null);
      setServiceError(null);
      setArchiveError(null);
      if (nextMode === 'archive') {
        const rec = (archiveBundle?.directory
          ? archiveBundle.records.find((record) => record.recordIndex === archiveRecordIndex)
          : archiveBundle?.records[archiveRecordIndex]) ?? null;
        setMarkers(rec ? [...rec.savedMarkers] : []);
        setViewport(archiveViewportFor(rec));
        setSelectedMarkerId(rec?.savedMarkers[0]?.id ?? null);
      } else {
        setMarkers([]);
        setViewport(defaultViewport);
      }
    },
    [archiveBundle, archiveRecordIndex, archiveViewportFor, beginFinalSession, cancelArchiveSelection, defaultViewport],
  );

  const applyOpenedArchive = useCallback((
    loaded: LoadedArchiveBundle,
    id: string | null,
    file: File | null,
    { selectId, preserveViewport = false }: { selectId?: string; preserveViewport?: boolean } = {},
  ) => {
    cancelArchiveSelection();
    const position = selectId ? Math.max(0, loaded.records.findIndex((record) => record.libraryId === selectId)) : 0;
    const first = loaded.records[position] ?? null;
    setActiveView('ceTest');
    setMode('archive');
    setRecordLimits(null);
    setActiveNewArchive(null);
    beginFinalSession('offline');
    previousMarkerIdsRef.current = new Set();
    setSelectedFinalIds(new Set());
    setArchiveBundle(loaded);
    setLibraryId(id);
    setOpenedFile(file);
    setArchiveError(null);
    setArchiveRecordIndex(loaded.directory ? first?.recordIndex ?? 0 : position);
    setArchiveEutDraft(null);
    setArchiveSaveMessage(first?.libraryId || id ? '本机工作副本' : '');
    setActiveRange(null);
    if (!preserveViewport) setViewport(archiveViewportFor(first));
    setMarkers(first ? [...first.savedMarkers] : []);
    setSelectedMarkerId(first?.savedMarkers[0]?.id ?? null);
  }, [archiveViewportFor, beginFinalSession, cancelArchiveSelection]);

  const handleOpenArchiveFile = useCallback(async (file: File) => {
    cancelArchiveSelection();
    setArchiveLoading(true);
    setArchiveError(null);
    try {
      applyOpenedArchive(await parseArchiveFile(file), null, file);
    } catch (err) {
      setArchiveError(err instanceof Error ? err.message : '读取旧档失败');
    } finally {
      setArchiveLoading(false);
    }
  }, [applyOpenedArchive, cancelArchiveSelection]);

  const handleArchiveFileChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) {
        void handleOpenArchiveFile(file);
      }
    },
    [handleOpenArchiveFile],
  );

  const handleSelectArchiveRecord = useCallback(
    async (index: number) => {
      if (!archiveBundle || archiveSaveLock.current) return;
      cancelArchiveSelection();
      setArchiveError(null);
      let rec = archiveBundle.directory ? archiveBundle.records.find((record) => record.recordIndex === index)
        : archiveBundle.records[index];
      const entry = archiveBundle.directory?.[index];
      if (!rec && entry) {
        const request = new AbortController();
        const origin = finalSessionRef.current.sessionId;
        archiveSelection.current = request;
        setArchiveLoading(true);
        try {
          let loaded = await archiveNeighbors.current.get(index);
          if (request.signal.aborted) return;
          if (!loaded) {
            const { records } = await loadLibraryRecord(entry.libraryId, request.signal);
            loaded = records[0] ?? null;
          }
          if (request.signal.aborted || archiveSaveLock.current || finalSessionRef.current.sessionId !== origin) return;
          if (!loaded) throw new Error('找不到所选档案记录');
          rec = { ...loaded, libraryId: entry.libraryId, recordIndex: index, seqNo: entry.seqNo };
          const selected = rec;
          // Retain only the selected trace and the trace the user just left.
          setArchiveBundle((bundle) => bundle === archiveBundle
            ? { ...bundle, records: [selected, ...bundle.records.filter((record) => record.recordIndex === archiveRecordIndex)] }
            : bundle);
        } catch (error) {
          if (!request.signal.aborted) setArchiveError(error instanceof Error ? error.message : '读取档案记录失败');
          return;
        } finally {
          if (archiveSelection.current === request) {
            archiveSelection.current = null;
            setArchiveLoading(false);
          }
        }
      }
      if (!rec) return;
      beginFinalSession('offline');
      previousMarkerIdsRef.current = new Set();
      setSelectedFinalIds(new Set());
      setArchiveRecordIndex(index);
      setRecordLimits(null);
      setArchiveEutDraft(null);
      setArchiveSaveMessage(rec.libraryId ? '本机工作副本' : '');
      setActiveRange(null);
      setViewport(archiveViewportFor(rec));
      setMarkers([...rec.savedMarkers]);
      setSelectedMarkerId(rec.savedMarkers[0]?.id ?? null);
    },
    [archiveBundle, archiveRecordIndex, archiveViewportFor, beginFinalSession, cancelArchiveSelection],
  );

  const handleCloseArchive = useCallback(() => {
    cancelArchiveSelection();
    setRecordLimits(null);
    setArchiveBundle(null);
    setArchiveRecordIndex(0);
    setArchiveError(null);
    setActiveRange(null);
    setMarkers([]);
    setSelectedMarkerId(null);
    setViewport(defaultViewport);
    setMode('offline');
    beginFinalSession('offline');
  }, [beginFinalSession, cancelArchiveSelection]);

  // 离线模式操作
  const handleStartOffline = useCallback(() => {
    if (replay.status === 'completed') {
      // 重新跑一遍离线预扫即新会话，旧结果不能再保存
      beginFinalSession('offline');
      setMarkers([]);
      setSelectedMarkerId(null);
      setActiveRange(null);
    }
    setReplay((prev) => startReplay(prev));
  }, [replay.status, beginFinalSession]);

  const handlePauseOffline = useCallback(() => {
    setReplay((prev) => pauseReplay(prev));
  }, []);

  const handleResumeOffline = useCallback(() => {
    setReplay((prev) => resumeReplay(prev));
  }, []);

  const handleResetOffline = useCallback(() => {
    setReplay((prev) => resetReplay(prev));
    beginFinalSession('offline');
    setMarkers([]);
    setSelectedMarkerId(null);
    setActiveRange(null);
  }, [beginFinalSession]);

  const handleOfflineBatchChange = useCallback((size: number) => {
    setReplay((prev) => setReplayBatchSize(prev, size));
  }, []);

  const runLockedAction = useCallback(
    async (action: ServiceAction, task: () => Promise<void>) => {
      if (actionLockRef.current !== null) return;
      actionLockRef.current = action;
      setBusyAction(action);
      try {
        await task();
      } finally {
        actionLockRef.current = null;
        setBusyAction(null);
      }
    },
    [],
  );

  // 服务模拟预扫操作
  const handleStartService = useCallback(() => {
    void runLockedAction('starting', async () => {
      await executeServiceStart({
        batchSize: serviceBatchSize,
        failAtPoint,
        getCurrentController: () => streamCtrlRef.current,
        createController: (task) =>
          new PrescanStreamController(
            task,
            {
              onUpdate: (snap) => {
                setStreamSnapshot(snap);
              },
            },
            simulateDropAfter,
          ),
        onClearBeforeNewTask: () => {
          streamCtrlRef.current = null;
          // 开始一次新预扫即新会话：上一轮的终测任务与待保存读数作废
          beginFinalSession('service');
          setMarkers([]);
          setSelectedMarkerId(null);
          setActiveRange(null);
        },
        onControllerActivated: (ctrl, snap) => {
          streamCtrlRef.current = ctrl;
          // 预扫任务号绑定到当前会话，终测与保存都以它为准
          applyFinalSession({ ...finalSessionRef.current, prescanTaskId: ctrl.taskId });
          setStreamSnapshot(snap);
        },
        onHealthyChange: setServiceHealthy,
        onError: setServiceError,
      });
    });
  }, [
    runLockedAction,
    serviceBatchSize,
    failAtPoint,
    simulateDropAfter,
    beginFinalSession,
    applyFinalSession,
  ]);

  const handlePauseService = useCallback(() => {
    void runLockedAction('pausing', async () => {
      const ctrl = streamCtrlRef.current;
      if (!ctrl) return;
      setServiceError(null);
      try {
        await pausePrescanTask(ctrl.taskId);
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 404) {
          await ctrl.syncAndRecoverNow();
          return;
        }
        setServiceError(err instanceof Error ? err.message : '暂停失败');
      }
    });
  }, [runLockedAction]);

  const handleResumeService = useCallback(() => {
    void runLockedAction('resuming', async () => {
      const ctrl = streamCtrlRef.current;
      if (!ctrl) return;
      setServiceError(null);
      try {
        await resumePrescanTask(ctrl.taskId);
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 404) {
          await ctrl.syncAndRecoverNow();
          return;
        }
        setServiceError(err instanceof Error ? err.message : '继续失败');
      }
    });
  }, [runLockedAction]);

  const handleStopService = useCallback(() => {
    void runLockedAction('stopping', async () => {
      const ctrl = streamCtrlRef.current;
      if (!ctrl) return;
      setServiceError(null);
      try {
        await stopPrescanTask(ctrl.taskId);
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 404) {
          await ctrl.syncAndRecoverNow();
          return;
        }
        setServiceError(err instanceof Error ? err.message : '停止失败');
      }
    });
  }, [runLockedAction]);

  const handleResetService = useCallback(() => {
    void runLockedAction('resetting', async () => {
      await executeServiceReset({
        getCurrentController: () => streamCtrlRef.current,
        getCurrentStatus: () => streamCtrlRef.current?.snapshot().status ?? null,
        onCleared: () => {
          streamCtrlRef.current = null;
          // 服务重置后预扫会话结束，旧终测结果与待保存状态一并作废
          beginFinalSession('service');
          setStreamSnapshot(null);
          setMarkers([]);
          setSelectedMarkerId(null);
          setActiveRange(null);
        },
        onError: setServiceError,
      });
    });
  }, [runLockedAction, beginFinalSession]);

  const handleSyncServiceStatus = useCallback(() => {
    void runLockedAction('syncing', async () => {
      const ctrl = streamCtrlRef.current;
      if (!ctrl) return;
      setServiceError(null);
      await ctrl.syncAndRecoverNow();
    });
  }, [runLockedAction]);

  // 共享图表与标点操作
  const handleToggleVisibility = useCallback((key: keyof TraceVisibility) => {
    setVisibility((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      persistPrefs({ ui: { visibility: next } });
      return next;
    });
  }, [persistPrefs]);

  const handlePickMarker = useCallback((candidate: MarkerCandidate) => {
    markerSeqRef.current += 1;
    const id = `mk-${markerSeqRef.current}`;
    const record: MarkerRecord = { ...candidate, id };
    setMarkers((prev) => [...prev, record]);
    setSelectedMarkerId(id);
  }, []);

  const handleRemoveMarker = useCallback((id: string) => {
    setMarkers((prev) => prev.filter((item) => item.id !== id));
    setSelectedMarkerId((prev) => (prev === id ? null : prev));
  }, []);

  const handleClearMarkers = useCallback(() => {
    setMarkers([]);
    setSelectedMarkerId(null);
    setFinalTask(null);
    setFinalTaskOrigin(null);
    setFinalResultsMap(new Map());
    setSaveStatus('idle');
    setSaveMessage(null);
  }, []);

  const activeArchiveRecord =
    mode === 'archive' ? ((archiveBundle?.directory
      ? archiveBundle.records.find((record) => record.recordIndex === archiveRecordIndex)
      : archiveBundle?.records[archiveRecordIndex]) ?? null) : null;

  const eutInfo: EutDisplayInfo = useMemo(
    () => activeArchiveRecord ? archiveEutDraft ?? ({
      customer: activeArchiveRecord?.customer ?? '',
      product: activeArchiveRecord?.product ?? '',
      model: activeArchiveRecord?.model ?? '',
      formatName: activeArchiveRecord?.formatName ?? '',
      voltage: activeArchiveRecord?.voltage ?? '',
      line: activeArchiveRecord?.line || 'L1',
      operator: activeArchiveRecord?.operator ?? '',
      site: activeArchiveRecord?.site ?? '',
      temp: activeArchiveRecord?.temp ?? '',
      humidity: activeArchiveRecord?.humidity ?? '',
      airPress: activeArchiveRecord?.airPress ?? '',
      note: activeArchiveRecord?.note ?? '',
    }) : eutDraft,
    [activeArchiveRecord, archiveEutDraft, eutDraft],
  );

  const currentArchiveId = activeArchiveRecord?.libraryId ?? libraryId ?? null;

  const saveableMarks = useMemo(() => {
    if (simulationEnabled || !finalTask || finalTask.status === 'running') return markers;
    const output = [...markers];
    for (const [index, marker] of markers.entries()) {
      const result = finalResultsMap.get(marker.id);
      if (result?.status !== 'completed') continue;
      for (const [detector, reading, limit, margin, pass] of [
        ['QP', result.qpDb, result.qpLimitDb, result.qpMarginDb, result.qpPass],
        ['AVG', result.avgDb, result.avgLimitDb, result.avgMarginDb, result.avgPass],
      ] as const) {
        if (reading === null || limit === null || margin === null || pass === null) continue;
        output.push({ ...marker, id: `final-${finalTask.taskId}-${index}-${detector}`, detector, readingDb: reading,
          finalQp: detector === 'QP', targetFreqHz: marker.targetFreqHz ?? marker.freqHz,
          rawDb: reading - (marker.factorDb ?? 0), limitDb: limit, marginDb: margin, pass,
          limitSlot: detector === 'AVG' ? 'B' : 'A', remark: '终测' });
      }
    }
    return output;
  }, [simulationEnabled, finalTask, finalResultsMap, markers]);

  const handleSaveArchiveRevision = useCallback(async () => {
    if (archiveSaveLock.current || !activeArchiveRecord) return;
    archiveSaveLock.current = true;
    setArchiveSaving(true);
    const session = finalSessionRef.current.sessionId;
    const index = activeArchiveRecord.recordIndex;
    try {
      const id = currentArchiveId ?? (openedFile ? await ensureLibraryCopy(openedFile, index) : null);
      if (!id) throw new Error('找不到可保存的档案副本');
      const savedMarkers = saveableMarks.map((marker) => ({ ...marker, archiveChecked: selectedFinalIds.has(marker.id) }));
      const revision = await saveLibraryRevision(id, {
        ...eutInfo, limits: recordLimits?.ids,
        markers: savedMarkers.map((marker) => ({ ...marker, passed: marker.pass, checked: marker.archiveChecked })),
      });
      if (finalSessionRef.current.sessionId !== session) return;
      setArchiveBundle((bundle) => bundle && ({
        ...bundle,
        records: bundle.records.map((record) => record === activeArchiveRecord
          ? { ...record, ...eutInfo, verdict: revision.verdict, libraryId: id, savedMarkers, limitSpec: recordLimits?.spec ?? record.limitSpec } : record),
      }));
      setMarkers(savedMarkers);
      setFinalResultsMap(new Map());
      setFinalTask(null);
      setArchiveEutDraft(null);
      setRecordLimits(null);
      setArchiveSaveMessage('已保存修订');
      return true;
    } catch (error) {
      if (finalSessionRef.current.sessionId === session) {
        setArchiveSaveMessage(error instanceof Error ? error.message : '保存档案修订失败');
      }
      return false;
    } finally {
      archiveSaveLock.current = false;
      setArchiveSaving(false);
    }
  }, [activeArchiveRecord, currentArchiveId, openedFile, markers, saveableMarks, selectedFinalIds, eutInfo, recordLimits]);

  const activeLisn = workbenchConfig.factors.find((factor) => factor.id === workbenchConfig.slots.LISN && factor.linePoints);
  const phaseOptions = lisnPhases(activeLisn);
  const storedPhase = normalizeLisnPhase(workbenchConfig.ui?.selectedPhase ?? '');
  const selectedPhase = lisnSelection?.factor === activeLisn?.id && lisnSelection && phaseOptions.includes(lisnSelection.phase)
    ? lisnSelection.phase
    : phaseOptions.includes(storedPhase) ? storedPhase : phaseOptions[0];
  const correctionLine = (mode !== 'archive' && receiverScan?.kind === 'macro' && macroProgress?.line)
    || selectedPhase
    || storedPhase
    || 'L1';
  const factorCorrection = useMemo(() => mode === 'archive' ? undefined : configuredFactor(workbenchConfig, correctionLine),
    [mode, workbenchConfig, correctionLine]);

  useEffect(() => {
    setScaleMode(displayScan.scale ?? 'LOG');
    setViewport((current) => ({ ...current, yMinDb: defaultViewport.yMinDb, yMaxDb: defaultViewport.yMaxDb }));
  }, [displayScan.scale, defaultViewport]);

  const configuredLimitSpec = useMemo(() => configuredLimits(workbenchConfig), [workbenchConfig]);
  const activeLimitSpec: LimitSpec = recordLimits?.spec ?? (
    mode === 'archive' && activeArchiveRecord ? activeArchiveRecord.limitSpec
      : receiverScan?.kind === 'macro' && receiverScan.id === macroRun?.jobId ? macroRun.limits
      : scanBaseLimits && receiverScan?.id === scanBaseLimits.id ? scanBaseLimits.spec : configuredLimitSpec);

  function changeRecordLimits(ids: LimitSelection, config = workbenchConfig) {
    const chosen = configuredLimits({ ...config, scan: {
      ...config.scan, limitA: ids.A ?? config.scan.limitA, limitB: ids.B ?? config.scan.limitB,
    } });
    const spec = mergeRecordLimits(activeLimitSpec, chosen, ids);
    setRecordLimits({ ids: { ...recordLimits?.ids, ...ids }, spec });
    setMarkers(points => points.map(point => {
      if (!ids[point.detector === 'AVG' ? 'B' : 'A']) return point;
      const { limitDb, limitSlot } = getLimitForDetector(spec, point.freqHz, point.detector);
      const marginDb = point.overload ? NaN : limitDb - point.readingDb;
      return { ...point, limitDb, limitSlot, marginDb, pass: marginDb >= 0 };
    }));
    setFinalResultsMap(previous => new Map([...previous].map(([id, point]) => {
      const judge = (detector: Detector, reading: number | null) => {
        const { limitDb } = getLimitForDetector(spec, point.freqHz, detector);
        const margin = reading === null || !Number.isFinite(limitDb) ? null : limitDb - reading;
        return { limit: Number.isFinite(limitDb) ? limitDb : null, margin,
          pass: margin === null ? null : margin >= 0 };
      };
      const qp = judge('QP', point.qpDb);
      const avg = judge('AVG', point.avgDb);
      const pre = judge(point.prescanDetector, point.prescanReadingDb);
      return [id, { ...point,
        ...(ids.A ? { qpLimitDb: qp.limit, qpMarginDb: qp.margin, qpPass: qp.pass } : {}),
        ...(ids.B ? { avgLimitDb: avg.limit, avgMarginDb: avg.margin, avgPass: avg.pass } : {}),
        ...(ids[point.prescanDetector === 'AVG' ? 'B' : 'A']
          ? { prescanLimitDb: pre.limit, prescanMarginDb: pre.margin, prescanPass: pre.pass } : {}),
      }];
    })));
  }

  async function saveLimitPage(next: WorkbenchConfig, requested?: readonly ('A' | 'B')[]) {
    if (limitEditBusy) { setConfigNotice('请等待当前测试或保存结束后再修改限值。'); return false; }
    const ids: LimitSelection = {};
    for (const slot of ['A', 'B'] as const) {
      const id = next.scan[`limit${slot}`];
      const prior = workbenchConfig.scan[`limit${slot}`];
      const definition = (config: WorkbenchConfig, key: string) => config.limits.find(curve => curve.id === key);
      if (requested?.includes(slot) || id !== prior ||
          JSON.stringify(definition(workbenchConfig, prior)) !== JSON.stringify(definition(next, id))) ids[slot] = id;
    }
    if (!await saveWorkbenchConfig(next)) return false;
    if (!Object.keys(ids).length) return true;
    changeRecordLimits(ids, next);
    if (!receiverState.identity || simulationEnabled) {
      setConfigNotice('限值已应用到当前记录，并保存为 Configure 默认值。接收机未连接，尚未下发。');
      return true;
    }
    try {
      if (!await receiverCommand('apply-limits', {}, true)) throw new Error('接收机正忙，请稍后重新设置限值。');
      setConfigNotice('限值已同步至 Configure 和接收机，并完成回读核对。');
    } catch (error) {
      setConfigNotice(`软件限值已保存。接收机尚未确认：${error instanceof Error ? error.message : String(error)}`);
    }
    return true;
  }

  const limitOptions = useMemo(() => [...new Map([...BUILT_IN_LIMITS, ...workbenchConfig.limits].map(curve => [curve.id, curve])).values()], [workbenchConfig.limits]);
  const chartLimitSpec = useMemo(() => mode !== 'archive' && displayScan.hideLimitNames
    ? { ...activeLimitSpec, labelA: '', labelB: '' } : activeLimitSpec,
  [mode, displayScan.hideLimitNames, activeLimitSpec]);
  const chartVisibility = useMemo(() => mode !== 'archive' && displayScan.hideLimits
    ? { ...visibility, limitA: false, limitB: false } : visibility, [mode, displayScan.hideLimits, visibility]);

  useEffect(() => {
    let live = true;
    void fetchWorkbenchConfig().then((config) => {
      if (live && !configSaving.current) {
        const ui = resolveUiPreferences(config.ui);
        workbenchConfigRef.current = config;
        setWorkbenchConfig(config);
        setVisibility(ui.visibility);
        setLimitLineStyle(ui.limitLineStyle);
        setActiveDetector(ui.activeDetector);
        setAutoMarkTarget(ui.autoMarkTarget);
        setFinalDetectors(ui.finalDetectors);
        setBottomTab(ui.bottomTab);
        lastBottomHeightRef.current = ui.bottomHeight;
        setBottomHeight(ui.bottomCollapsed ? 136 : ui.bottomHeight);
        setBottomCollapsed(ui.bottomCollapsed);
        setAutoLines(ui.autoLines);
        setAutoFinal(ui.autoFinal);
        setAutoFinalMode(ui.autoFinalMode);
        lastPersistedArchiveRef.current = `${ui.lastArchiveId}|${ui.lastRecordId}`;
        setEutDraft((old) => ({
          ...old,
          ...(ui.eutDefaults.operator != null ? { operator: ui.eutDefaults.operator } : {}),
          ...(ui.eutDefaults.site != null ? { site: ui.eutDefaults.site } : {}),
          ...(ui.eutDefaults.temp != null ? { temp: ui.eutDefaults.temp } : {}),
          ...(ui.eutDefaults.humidity != null ? { humidity: ui.eutDefaults.humidity } : {}),
          ...(ui.eutDefaults.airPress != null ? { airPress: ui.eutDefaults.airPress } : {}),
          ...(ui.selectedPhase ? { line: ui.selectedPhase } : {}),
        }));
        setConfigReady(true);
      }
    }).catch(() => { if (live) setConfigNotice('无法读取本机配置。请重新打开软件后重试。'); });
    const configure = (event: KeyboardEvent) => {
      if (event.key === 'F1') {
        event.preventDefault();
        setConfigOpen(true);
      }
    };
    window.addEventListener('keydown', configure);
    return () => {
      live = false;
      window.removeEventListener('keydown', configure);
    };
  }, []);

  useEffect(() => {
    if (!configReady || simulationEnabled || autoConnectedRef.current) return;
    if (!workbenchConfig.ui?.autoConnectReceiver) return;
    autoConnectedRef.current = true;
    if (!receiverState.identity && !receiverBusy) {
      void receiverCommand('connect');
    }
  }, [configReady, simulationEnabled, workbenchConfig.ui?.autoConnectReceiver, receiverState.identity, receiverBusy, receiverCommand]);

  // 启动时自动恢复上次关闭前打开的本机档案与记录
  useEffect(() => {
    if (!configReady || restoredLastArchiveRef.current) return;
    restoredLastArchiveRef.current = true;
    const savedArchiveId = (workbenchConfigRef.current.ui?.lastArchiveId ?? '').trim();
    const savedRecordId = (workbenchConfigRef.current.ui?.lastRecordId ?? '').trim();
    const targetId = savedRecordId || savedArchiveId;
    if (!targetId) return;
    let live = true;
    void loadArchiveSession(targetId, savedRecordId || undefined).then((bundle) => {
      if (!live) return;
      const sessionArchiveId = bundle.archiveId ?? savedArchiveId;
      const firstRecord = bundle.records[0];
      const archive = sessionArchiveId
        ? {
            id: sessionArchiveId,
            name: bundle.fileName || firstRecord?.customer || '本机档案',
            customer: firstRecord?.customer || '',
            date: firstRecord?.testDate || '',
            nextSeqNo: bundle.nextSeqNo ?? 1,
          }
        : null;
      if (firstRecord?.archivePlaceholder && archive) {
        setActiveNewArchive(archive);
        setMode('offline');
      } else {
        applyOpenedArchive(bundle, null, null, { selectId: savedRecordId || undefined });
        if (archive) setActiveNewArchive(archive);
      }
    }).catch(() => {
      if (!live) return;
      // 原档案已被删除或移入回收站时静默清空失效记录，不干扰启动
      lastPersistedArchiveRef.current = '|';
      persistPrefs({ ui: { lastArchiveId: '', lastRecordId: '' } });
    });
    return () => { live = false; };
  }, [configReady, applyOpenedArchive, persistPrefs]);

  // 自动记录当前在主界面打开的本机档案与具体记录编号，供下次启动恢复
  useEffect(() => {
    if (!configReady || !restoredLastArchiveRef.current) return;
    const currentArchiveKey = (activeNewArchive?.id || '').trim();
    const currentRecordKey = (mode === 'archive' ? (activeArchiveRecord?.libraryId || '') : '').trim();
    if (!currentArchiveKey && !currentRecordKey) return;
    const sig = `${currentArchiveKey}|${currentRecordKey}`;
    if (sig === lastPersistedArchiveRef.current) return;
    lastPersistedArchiveRef.current = sig;
    persistPrefs({ ui: { lastArchiveId: currentArchiveKey, lastRecordId: currentRecordKey } });
  }, [configReady, mode, activeNewArchive?.id, activeArchiveRecord?.libraryId, persistPrefs]);

  async function saveWorkbenchConfig(next: WorkbenchConfig): Promise<boolean> {
    if (configSaving.current || !configReady) return false;
    const pendingUi = pendingPrefRef.current?.ui;
    const mergedNext = pendingUi ? mergePrefPatch(next, { ui: pendingUi }) : next;
    const nextLimits = configuredLimits(mergedNext);
    const limitChanged = JSON.stringify(nextLimits) !== JSON.stringify(configuredLimitSpec);
    const chainSignature = (value: WorkbenchConfig) => {
      const ids = new Set(Object.values(value.slots));
      return JSON.stringify([value.slots, value.factors.filter((item) => ids.has(item.id))]);
    };
    const chainChanged = chainSignature(mergedNext) !== chainSignature(workbenchConfig);
    if (receiverJob?.kind === 'macro' && receiverRunning) {
      setConfigNotice('脚本正在执行，请结束后再保存工作台配置。');
      return false;
    }
    if ((limitChanged || chainChanged) && finalTask?.status === 'running') {
      setConfigNotice('请等待终测结束，再修改限值或因子。');
      return false;
    }
    if (prefFlushTimerRef.current !== null) {
      window.clearTimeout(prefFlushTimerRef.current);
      prefFlushTimerRef.current = null;
    }
    pendingPrefRef.current = null;
    configSaving.current = true;
    setConfigNotice('');
    try {
      const saved = await fetchWorkbenchConfig(mergedNext);
      workbenchConfigRef.current = saved;
      setWorkbenchConfig(saved);
      if (limitChanged && mode !== 'archive') {
        setRecordLimits(null);
      }
      if (chainChanged && mode !== 'archive') {
        // Existing snapshots remain immutable. New picks use the newly selected limits.
        beginFinalSession(finalSessionRef.current.mode, finalSessionRef.current.prescanTaskId);
        const correction = configuredFactor(saved, correctionLine);
        setMarkers((previous) => previous.map((point) => applyMarkerConfig(point, activeLimitSpec, correction)));
      }
      return true;
    } catch (error) {
      setConfigNotice(error instanceof Error ? error.message : '保存本机配置失败。');
      return false;
    } finally {
      configSaving.current = false;
    }
  }

  const handleToggleFinalSelectAll = useCallback((checked: boolean, ids: readonly string[]) => {
    setSelectedFinalIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);

  const handleToggleFinalSelectOne = useCallback((markerId: string) => {
    setSelectedFinalIds((prev) => {
      const next = new Set(prev);
      if (next.has(markerId)) next.delete(markerId);
      else next.add(markerId);
      return next;
    });
  }, []);

  const handleRunFinal = useCallback(
    async (
      detectors: FinalDetectorMode,
      targetMarkerIds?: readonly string[],
      sourceMarkers = markers,
      options?: { batchSettings?: BatchFinalSettings; perMarkerRule?: boolean },
    ) => {
      const targetIds = targetMarkerIds
        ? new Set(targetMarkerIds)
        : selectedFinalIds;
      const targetMarkers = sourceMarkers.filter((m) => targetIds.has(m.id));
      if (targetMarkers.length === 0) return;
      if (!simulationEnabled) {
        if (!receiverState.identity) {
          setSaveMessage('接收机未连接，请先在主界面或设置中连接接收机后再进行终测 / 重测。');
          return;
        }
        const issuedSession = finalSessionRef.current.sessionId;
        const cfg = options?.batchSettings;
        const items = buildBatchFinalItems(
          targetMarkers,
          cfg?.pkMode ?? (detectors === 'qp' ? 'qp' : 'qp_avg'),
          options?.perMarkerRule ? undefined : detectors,
        );
        const launched = await receiverCommand('final', {
          detectors,
          frequenciesHz: items.map((item) => item.frequencyHz),
          items,
          line: eutInfo.line.trim() || 'L1',
          settleMode: cfg?.settleMode ?? 'smart',
          peakMode: cfg?.peakMode ?? 'narrow',
          mtS: cfg?.mtS ?? 1,
          maxWaitS: cfg?.maxWaitS ?? 6,
          peakHoldS: cfg?.peakHoldS,
          spanKhz: cfg?.spanKhz ?? null,
        });
        if (!launched?.job || finalSessionRef.current.sessionId !== issuedSession) return;
        const now = Date.now() / 1000;
        setSaveMessage(null);
        setFinalTask({
          apiVersion: '2.0', taskId: launched.job.id, isSimulated: false, modeLabel: '接收机实测',
          sourceMode: 'service', prescanTaskId: receiverScan?.id ?? null,
          detectors, status: 'running', totalPoints: items.length, completedPoints: 0,
          failedPoints: 0, limitAName: activeLimitSpec.labelA ?? '', limitBName: activeLimitSpec.labelB ?? '',
          createdAt: now, finishedAt: null,
          results: targetMarkers.map((marker) => ({
            markerId: marker.id, rawIndex: marker.rawIndex, freqHz: marker.freqHz, isSimulated: false,
            prescanDetector: marker.detector, prescanReadingDb: marker.readingDb,
            prescanLimitDb: Number.isFinite(marker.limitDb) ? marker.limitDb : null,
            prescanMarginDb: Number.isFinite(marker.marginDb) ? marker.marginDb : null,
            prescanPass: Number.isFinite(marker.marginDb) ? marker.pass : null, prescanPickMode: marker.pickMode,
            status: 'pending', qpDb: null, qpLimitDb: null, qpMarginDb: null, qpPass: null,
            avgDb: null, avgLimitDb: null, avgMarginDb: null, avgPass: null, error: null, measuredAt: null,
          })),
        });
        return;
      }

      const failIndices =
        finalFailMode === 'second_fail' && targetMarkers.length >= 2 ? [1] : [];
      const stepDelayMs = finalFailMode === 'slow' ? 250 : 30;

      // 发起时的模式与预扫会话就是这次终测的归属，同时冻结此刻的预扫迹线、限值与标点快照
      const issued = finalSessionRef.current;
      const isStale = () => finalSessionRef.current.sessionId !== issued.sessionId;
      const prescanSnapshot =
        mode === 'archive'
          ? undefined
          : issued.mode === 'offline'
          ? {
              pointCount: replay.receivedCount,
              totalPoints: replay.totalPoints,
              prescanStatus: replay.status,
              limitSpec: activeLimitSpec,
              markers: [...sourceMarkers],
              ...(factorCorrection ? { factorLine: correctionLine } : {}),
              traceB64: encodeSweepSliceToBase64(offlineDataset, replay.receivedCount),
            }
          : {
              pointCount: streamSnapshot?.receivedCount ?? 0,
              totalPoints: streamSnapshot?.totalPoints ?? TOTAL_POINTS,
              prescanStatus: streamSnapshot?.status ?? 'idle',
              limitSpec: activeLimitSpec,
              markers: [...sourceMarkers],
              ...(factorCorrection ? { factorLine: correctionLine } : {}),
            };

      setSaveStatus('idle');
      setSaveMessage(null);
      try {
        const snap = await createFinalTask({
          sourceMode: issued.mode,
          prescanTaskId: issued.mode === 'service' ? issued.prescanTaskId : null,
          detectors,
          limitAName: activeLimitSpec.labelA,
          limitBName: activeLimitSpec.labelB,
          failIndices,
          stepDelayMs,
          ...(prescanSnapshot ? { prescanSnapshot } : { retestLimitSpec: activeLimitSpec }),
          points: targetMarkers.map((m) => ({
            markerId: m.id,
            rawIndex: mode === 'archive' ? Math.max(0, m.rawIndex) : m.rawIndex,
            freqHz: m.freqHz,
            prescanDetector: m.detector,
            prescanReadingDb: m.readingDb,
            prescanLimitDb: Number.isFinite(m.limitDb) ? m.limitDb : null,
            prescanMarginDb: Number.isFinite(m.marginDb) ? m.marginDb : null,
            prescanPass: Number.isFinite(m.marginDb) ? m.pass : null,
            prescanPickMode: m.pickMode,
          })),
        });
        const origin = createFinalTaskOrigin(issued, snap.taskId);
        if (shouldReleaseLateTask(finalSessionRef.current, origin)) {
          // 迟到响应：界面不采用，但要释放服务端刚建的任务，避免占住活跃任务槽
          try {
            await cancelFinalTask(snap.taskId);
          } catch {
            // 任务可能已自行结束，释放失败不影响当前会话
          }
          return;
        }
        setFinalTaskOrigin(origin);
        setFinalTask(snap);
        setFinalResultsMap((prev) => {
          const next = new Map(prev);
          for (const r of snap.results) next.set(r.markerId, r);
          return next;
        });
      } catch (err) {
        if (isStale()) return;
        setSaveStatus('error');
        setSaveMessage(err instanceof Error ? err.message : '发起模拟终测失败');
      }
    },
    [
      mode,
      markers,
      selectedFinalIds,
      finalFailMode,
      simulationEnabled,
      receiverCommand,
      receiverScan?.id,
      activeLimitSpec,
      correctionLine,
      factorCorrection,
      replay.receivedCount,
      replay.totalPoints,
      replay.status,
      offlineDataset,
      streamSnapshot?.receivedCount,
      streamSnapshot?.totalPoints,
      streamSnapshot?.status,
    ],
  );

  const committedFinalPointsRef = useRef<{ jobId: string; count: number }>({ jobId: '', count: 0 });

  useEffect(() => {
    if (simulationEnabled || !receiverJob || receiverJob.kind !== 'final'
      || !finalTask || finalTask.taskId !== receiverJob.id || finalTask.status !== 'running') return;
    const status = receiverJob.status === 'stopped' ? 'cancelled' : receiverJob.status;
    if (committedFinalPointsRef.current.jobId !== receiverJob.id) {
      committedFinalPointsRef.current = { jobId: receiverJob.id, count: 0 };
    }
    const prevCommitted = committedFinalPointsRef.current.count;
    const newPoints = receiverJob.finalPointsSince(prevCommitted);
    if (newPoints.length > 0) {
      committedFinalPointsRef.current.count = receiverJob.received;
      const detRank = (d: Detector) => (d === 'PK' ? 0 : d === 'QP' ? 1 : 2);
      setMarkers((prior) => {
        let next = [...prior];
        for (let pi = 0; pi < newPoints.length; pi++) {
          const point = newPoints[pi]!;
          const targetHz = point.targetFreqHz ?? point.freqHz;
          const orig = prior.find((m) => Math.abs((m.targetFreqHz ?? m.freqHz) - targetHz) < 100);
          const factor = mode === 'archive' ? (orig?.factorDb ?? 0) : (factorCorrection?.(point.freqHz) ?? 0);
          const measuredDets: Array<[Detector, number]> = [];
          if (point.qp != null && Number.isFinite(point.qp)) measuredDets.push(['QP', point.qp]);
          if (point.avg != null && Number.isFinite(point.avg)) measuredDets.push(['AVG', point.avg]);
          if (!measuredDets.length) continue;
          const detSet = new Set(measuredDets.map(([d]) => d));
          next = next.filter((m) => !(detSet.has(m.detector) && Math.abs((m.targetFreqHz ?? m.freqHz) - targetHz) < 100));
          const traceNotes: string[] = [];
          if (point.settleMode === 'cispr15') traceNotes.push('15s合规');
          if (point.fluctuating) traceNotes.push('波动');
          if (point.driftHz != null && Math.abs(point.driftHz) >= 100) {
            traceNotes.push(`Δf${point.driftHz > 0 ? '+' : ''}${(point.driftHz / 1000).toFixed(1)}k`);
          }
          const pointRemark = traceNotes.join(' ');
          for (const [det, raw] of measuredDets) {
            const rawDb = Number(raw.toFixed(2));
            const readingDb = Number((raw + factor).toFixed(2));
            const { limitDb, limitSlot } = getLimitForDetector(activeLimitSpec, point.freqHz, det);
            const marginDb = !point.overload && Number.isFinite(limitDb) ? Number((limitDb - readingDb).toFixed(2)) : Number.NaN;
            next.push({
              id: `fn-${det.toLowerCase()}-${Date.now()}-${prevCommitted + pi}`,
              rawIndex: orig?.rawIndex ?? 0,
              freqHz: point.freqHz,
              targetFreqHz: targetHz,
              finalQp: det === 'QP', overload: point.overload,
              detector: det,
              rawDb,
              factorDb: Number(factor.toFixed(2)),
              readingDb,
              limitDb,
              limitSlot,
              marginDb,
              pass: !point.overload && readingDb <= limitDb,
              pickMode: 'archive',
              remark: pointRemark,
              archiveChecked: false,
            });
          }
        }
        return next.sort((a, b) => (a.freqHz - b.freqHz) || (detRank(a.detector) - detRank(b.detector)));
      });
    }

    const completed = receiverJob.received;
    if (status === 'running') {
      if (completed === finalTask.completedPoints) return;
      setFinalTask({ ...finalTask, status: 'running', completedPoints: completed });
      return;
    }
    setFinalTask(null);
    setFinalResultsMap(new Map());
    setSaveMessage(receiverJob.error || null);
    if (!receiverJob.error && completed > 0) {
      setArchiveSaveMessage(`终测完成（${completed} 个频点已写入 QP / AVG 数据行），请保存档案`);
    }
  }, [simulationEnabled, receiverJob, finalTask, activeLimitSpec, mode, factorCorrection]);

  const handleCancelFinal = useCallback(async () => {
    if (!simulationEnabled) {
      await receiverCommand('stop');
      return;
    }
    if (!finalTask || finalTask.status !== 'running') return;
    const issued = finalSessionRef.current;
    const isStale = () => finalSessionRef.current.sessionId !== issued.sessionId;
    try {
      const snap = await cancelFinalTask(finalTask.taskId);
      if (isStale()) return; // 迟到的取消响应不覆盖新会话
      setFinalTask(snap);
      setFinalResultsMap((prev) => {
        const next = new Map(prev);
        for (const r of snap.results) next.set(r.markerId, r);
        return next;
      });
    } catch (err) {
      if (isStale()) return;
      setSaveStatus('error');
      setSaveMessage(err instanceof Error ? err.message : '取消模拟终测失败');
    }
  }, [finalTask, simulationEnabled, receiverCommand]);

  const handleConfirmSave = useCallback(async () => {
    if (!finalTask || !finalTaskOrigin) return;
    const issued = finalSessionRef.current;
    const isStale = () => finalSessionRef.current.sessionId !== issued.sessionId;

    // 待保存结果必须属于当前会话、当前模式与当前预扫任务
    const rejection = saveBindingRejection(issued, finalTaskOrigin);
    if (rejection !== null) {
      setSaveStatus('error');
      setSaveMessage(
        rejection === 'mode-changed'
          ? '当前模式与终测发起时不一致，已放弃保存（请在新会话重新终测）'
          : rejection === 'prescan-changed'
            ? '预扫会话已更换，旧的终测结果不能保存（请重新终测）'
            : '终测结果不属于当前会话，已放弃保存（请重新终测）',
      );
      return;
    }

    setSaveStatus('saving');
    setSaveMessage('正在保存到独立 SQLite 模拟库…');
    try {
      const resp = await saveSimRecord({
        idempotencyKey: `idem-${finalTaskOrigin.taskId}`,
        finalTaskId: finalTaskOrigin.taskId,
        sourceMode: finalTaskOrigin.mode,
        prescanTaskId:
          finalTaskOrigin.mode === 'service' ? finalTaskOrigin.prescanTaskId : null,
        detectors: finalTask.detectors,
        finalStatus: finalTask.status,
        eutCustomer: eutInfo.customer,
        eutProduct: eutInfo.product,
        eutModel: eutInfo.model,
        eutLine: eutInfo.line.trim() || 'L1',
        eutNote: mode === 'archive' ? `旧档 #${activeArchiveRecord?.seqNo ?? ''} 模拟重测 · ${eutInfo.note}` : eutInfo.note,
        eutEnvironment: eutInfo,
        limitAName: finalTask.limitAName,
        limitBName: finalTask.limitBName,
        points: finalTask.results,
      });
      // 记录列表是全局的，迟到的保存响应照样刷新；但会话界面不能被动
      await refreshSavedRecords();
      if (isStale()) return;
      setSaveStatus(resp.duplicate ? 'duplicate' : 'saved');
      setSaveMessage(
        resp.duplicate
          ? `已保存（去重：${resp.record.recordId}，未产生重复记录）`
          : `已保存（模拟记录 ${resp.record.recordId}，共 ${resp.record.points.length} 点）${resp.classifiedPath ? ' · 月档 DB 已写入' : ''}`,
      );
      setInspectedRecord(resp.record);
    } catch (err) {
      if (isStale()) return;
      setSaveStatus('error');
      setSaveMessage(
        `${err instanceof Error ? err.message : '保存失败'}（终测结果已保留，可直接重试）`,
      );
    }
  }, [mode, finalTask, finalTaskOrigin, refreshSavedRecords, eutInfo, activeArchiveRecord?.seqNo]);

  const handleInspectSavedRecord = useCallback(async (recordId: string) => {
    try {
      const detail = await getSimRecord(recordId);
      setInspectedRecord(detail);
    } catch (err) {
      setSaveStatus('error');
      setSaveMessage(err instanceof Error ? err.message : '读取记录详情失败');
    }
  }, []);

  const handleTriggerMarkerFinal = useCallback(
    async (markerId: string) => {
      const model = workbenchConfig.receiver.model;
      if (!simulationEnabled && (model === 'ESU' || model === 'ESR' || model === 'ESCI')) {
        const index = markers.findIndex((item) => item.id === markerId);
        const marker = markers[index];
        if (!marker || receiverRunning || receiverBusy || liveFinal) return;
        const line = eutInfo.line;
        const correction = configuredFactor(workbenchConfig, line) ?? (() => 0);
        const session = finalSessionRef.current.sessionId;
        setSelectedMarkerId(markerId);
        setLiveFinalError('');
        const draft = { marker, number: index + 1, line, session, correction, limits: activeLimitSpec };
        setLiveFinal(draft);
        try {
          const response = await receiverCommand('live-final', { frequencyHz: marker.freqHz, line }, true);
          if (!response?.job || response.job.kind !== 'live-final') throw new Error('实时终测未启动');
          const jobId = response.job.id;
          if (session !== finalSessionRef.current.sessionId) {
            await receiverCommand('live-final-action', { jobId, action: 'stop' });
            setLiveFinal(null);
          } else {
            setLiveFinal({ ...draft, jobId });
          }
        } catch (error) {
          setLiveFinalError(error instanceof Error ? error.message : String(error));
        }
        return;
      }
      setSelectedFinalIds((prev) => {
        const next = new Set(prev);
        next.add(markerId);
        return next;
      });
      void handleRunFinal(finalDetectors, [markerId]);
    },
    [activeLimitSpec, eutInfo.line, finalDetectors, handleRunFinal, liveFinal, markers, receiverBusy,
      receiverCommand, receiverRunning, simulationEnabled, workbenchConfig],
  );

  const baseDataset: SweepDataset =
    !simulationEnabled && mode !== 'archive' ? realDataset : mode === 'offline'
      ? offlineDataset
      : mode === 'archive'
        ? (activeArchiveRecord?.dataset ?? EMPTY_DATASET)
        : (streamCtrlRef.current?.buffer.asDataset() ?? EMPTY_DATASET);

  const activeDataset: SweepDataset = editedDataset ?? baseDataset;
  editedDatasetRef.current = activeDataset;

  const activeReceivedCount =
    editedDataset ? editedDataset.length :
      !simulationEnabled && mode !== 'archive' ? realDataset.freqHz.length : mode === 'offline'
        ? replay.receivedCount
        : mode === 'archive'
          ? (activeArchiveRecord?.pointCount ?? 0)
          : (streamSnapshot?.receivedCount ?? 0);

  useEffect(() => {
    setWaveformEditOpen(false);
    setEditedDataset(null);
    setEditOriginDataset(null);
    setEditFloorOrigin(null);
    setEditedFactorDb(null);
    setEditedFactorSlots(null);
    setEditedUsedFactors(null);
    setEditUndoStack([]);
  }, [mode, archiveBundle?.fileName, archiveRecordIndex, receiverScan?.id]);

  // 解析当前数据原始使用的因子槽位、可读清单与逐点因子基准
  const baseFactorInfo = useMemo(() => {
    const phase = mode === 'archive'
      ? (normalizeLisnPhase(activeArchiveRecord?.line ?? '') || activeArchiveRecord?.line || 'L1')
      : correctionLine;
    const rawSlots: Record<string, string | undefined> = mode === 'archive'
      ? (activeArchiveRecord?.activeSlots ?? {})
      : workbenchConfig.slots;
    const rawUsed = mode === 'archive' ? (activeArchiveRecord?.usedFactors ?? []) : [];
    const byId = new Map(workbenchConfig.factors.map((f) => [f.id, f]));
    const normPhase = normalizeLisnPhase(phase) || 'L1';
    const alias = normPhase === 'L' ? 'L1' : normPhase === 'L1' ? 'L' : normPhase;

    const slots: Record<string, string> = {};
    for (const kind of FACTOR_KINDS) {
      let id = '';
      if (kind === 'LISN') {
        id = rawSlots.LISN || rawSlots[`LISN:${normPhase}`] || rawSlots[`LISN:${alias}`] || rawSlots['LISN:all'] || '';
      } else {
        id = rawSlots[kind] || '';
      }
      if (!id && rawUsed.length) {
        const entry = rawUsed.find((u) => u.kind === kind);
        if (entry) {
          if (entry.id && byId.has(entry.id)) {
            id = entry.id;
          } else if (entry.name) {
            const matched = workbenchConfig.factors.find(
              (f) => f.kind === kind && f.name.trim().toLowerCase() === entry.name.trim().toLowerCase(),
            );
            if (matched) id = matched.id;
          }
        }
      }
      if (id) slots[kind] = id;
    }

    const usedFactors: UsedFactorEntry[] = rawUsed.length
      ? [...rawUsed]
      : FACTOR_KINDS.flatMap((kind) => {
          const id = slots[kind];
          if (!id) return [];
          const found = byId.get(id);
          return [{ kind, id, name: found?.name || id }];
        });

    let factorDb: Float64Array | null = null;
    if (mode === 'archive' && activeArchiveRecord?.factorDb && activeArchiveRecord.factorDb.length === baseDataset.length) {
      let hasNonZero = false;
      for (let i = 0; i < activeArchiveRecord.factorDb.length; i++) {
        const v = activeArchiveRecord.factorDb[i];
        if (v !== undefined && Number.isFinite(v) && Math.abs(v) > 1e-4) {
          hasNonZero = true;
          break;
        }
      }
      if (hasNonZero) factorDb = new Float64Array(activeArchiveRecord.factorDb);
    }

    if (!factorDb && Object.keys(slots).length > 0 && baseDataset.length > 0) {
      const fn = configuredFactor({ ...workbenchConfig, slots }, phase);
      if (fn) {
        const arr = new Float64Array(baseDataset.length);
        for (let i = 0; i < baseDataset.length; i++) {
          const hz = baseDataset.freqHz[i];
          arr[i] = hz !== undefined && Number.isFinite(hz) ? fn(hz) : 0;
        }
        factorDb = arr;
      }
    }

    let avgFactorHintDb: number | null = null;
    if (factorDb && factorDb.length > 0) {
      let sum = 0;
      let cnt = 0;
      for (let i = 0; i < factorDb.length; i++) {
        const v = factorDb[i];
        if (v !== undefined && Number.isFinite(v)) {
          sum += v;
          cnt++;
        }
      }
      if (cnt > 0) avgFactorHintDb = sum / cnt;
    }

    return { phase, slots, usedFactors, factorDb, avgFactorHintDb };
  }, [mode, activeArchiveRecord, correctionLine, workbenchConfig, baseDataset]);

  const currentFactorSlots = editedFactorSlots ?? baseFactorInfo.slots;
  const currentUsedFactors = editedUsedFactors ?? baseFactorInfo.usedFactors;
  const currentFactorDb = editedFactorDb ?? baseFactorInfo.factorDb;

  // 基于原始波形（或替换因子同步平移后的基准）预计算局部底噪包络，防止连续下调把底噪基线拉低
  const noiseFloorProfile = useMemo(() => {
    if (!waveformEditOpen) return null;
    const origin = editFloorOrigin ?? editOriginDataset ?? baseDataset;
    const count = Math.min(activeReceivedCount || origin.length, origin.length);
    return estimateNoiseFloorProfile(origin, count);
  }, [waveformEditOpen, editFloorOrigin, editOriginDataset, baseDataset, activeReceivedCount]);

  function syncMarkersToDataset(nextDs: SweepDataset, nextFactorDbOverride?: Float64Array | null) {
    const facArr = nextFactorDbOverride !== undefined ? nextFactorDbOverride : currentFactorDb;
    setMarkers((prior) => prior.map((point) => {
      let idx = point.rawIndex;
      if (idx < 0 || idx >= nextDs.length || Math.abs((nextDs.freqHz[idx] ?? 0) - point.freqHz) > 2000) {
        const at = lowerBoundFreq(nextDs.freqHz, nextDs.length, point.freqHz);
        if (at >= nextDs.length) idx = nextDs.length - 1;
        else if (at > 0 && Math.abs(nextDs.freqHz[at - 1]! - point.freqHz) < Math.abs(nextDs.freqHz[at]! - point.freqHz)) idx = at - 1;
        else idx = at;
      }
      const series = point.detector === 'PK' ? nextDs.pk : point.detector === 'QP' ? nextDs.qp : nextDs.avg;
      const val = series[idx];
      if (val === undefined || !Number.isFinite(val)) return point;
      const pointFac = facArr && idx >= 0 && idx < facArr.length && Number.isFinite(facArr[idx])
        ? facArr[idx]!
        : point.factorDb;
      const nextRawDb = mode === 'archive'
        ? (pointFac != null && Number.isFinite(pointFac) ? Math.round((val - pointFac) * 100) / 100 : val)
        : val;
      const updated = { ...point, rawIndex: idx, readingDb: val, rawDb: nextRawDb, factorDb: pointFac };
      if (mode === 'archive') {
        const { limitDb, limitSlot } = getLimitForDetector(activeLimitSpec, point.freqHz, point.detector);
        const marginDb = point.overload ? NaN : limitDb - val;
        return { ...updated, limitDb, limitSlot, marginDb, pass: marginDb >= 0 };
      }
      return applyMarkerConfig(updated, activeLimitSpec, factorCorrection);
    }));
  }

  function applyWaveformEdit(transform: (current: SweepDataset) => SweepDataset, noticeText: string) {
    const current = editedDatasetRef.current ?? baseDataset;
    if (!current.length) return;
    if (!editOriginDataset) {
      setEditOriginDataset(cloneSweepDataset(current));
    }
    const curFloor = editFloorOrigin ?? editOriginDataset ?? current;
    setEditUndoStack((stack) => [
      ...stack.slice(-29),
      {
        dataset: cloneSweepDataset(current),
        floorOrigin: cloneSweepDataset(curFloor),
        factorDb: currentFactorDb ? new Float64Array(currentFactorDb) : null,
        slots: { ...currentFactorSlots },
        usedFactors: [...currentUsedFactors],
      },
    ]);
    const next = transform(current);
    editedDatasetRef.current = next;
    setEditedDataset(next);
    syncMarkersToDataset(next);
    setArchiveSaveMessage(noticeText);
  }

  function handleReplaceFactors(nextSlotsRaw: Record<string, string>) {
    const current = editedDatasetRef.current ?? baseDataset;
    if (!current.length) return;
    const cleanSlots: Record<string, string> = {};
    for (const kind of FACTOR_KINDS) {
      const id = (nextSlotsRaw[kind] ?? '').trim();
      if (id) cleanSlots[kind] = id;
    }
    const byId = new Map(workbenchConfig.factors.map((f) => [f.id, f]));
    const nextUsed: UsedFactorEntry[] = FACTOR_KINDS.flatMap((kind) => {
      const id = cleanSlots[kind];
      if (!id) return [];
      const found = byId.get(id);
      return [{ kind, id, name: found?.name || id }];
    });

    if (!editOriginDataset) {
      setEditOriginDataset(cloneSweepDataset(current));
    }
    const curFloor = editFloorOrigin ?? editOriginDataset ?? current;
    setEditUndoStack((stack) => [
      ...stack.slice(-29),
      {
        dataset: cloneSweepDataset(current),
        floorOrigin: cloneSweepDataset(curFloor),
        factorDb: currentFactorDb ? new Float64Array(currentFactorDb) : null,
        slots: { ...currentFactorSlots },
        usedFactors: [...currentUsedFactors],
      },
    ]);

    const nextFactorFn = configuredFactor({ ...workbenchConfig, slots: cleanSlots }, baseFactorInfo.phase);
    const { dataset: nextDs, factorDb: nextFac } = replaceWaveformFactors(
      current,
      activeReceivedCount,
      currentFactorDb,
      nextFactorFn,
    );
    const { dataset: nextFloorOrigin } = replaceWaveformFactors(
      curFloor,
      activeReceivedCount,
      currentFactorDb,
      nextFactorFn,
    );

    editedDatasetRef.current = nextDs;
    setEditedDataset(nextDs);
    setEditFloorOrigin(nextFloorOrigin);
    setEditedFactorDb(nextFac);
    setEditedFactorSlots(cleanSlots);
    setEditedUsedFactors(nextUsed);
    syncMarkersToDataset(nextDs, nextFac);
    setArchiveSaveMessage(nextUsed.length ? `已替换为 ${nextUsed.map((u) => u.name).join(' + ')}` : '已清空因子并重算波形');
  }

  const handleKeyboardNudge = useCallback((direction: 1 | -1, multiplier = 1) => {
    if (!noiseFloorProfile) return;
    const delta = direction * nudgeStepDb * multiplier;
    const liveRange = activeRange ? (activeRangeFreqsRef.current ?? activeRangeFreqs) : null;
    if (liveRange) {
      applyWaveformEdit(
        (ds) => nudgeWaveformInRange(
          ds,
          activeReceivedCount,
          waveformEditTarget,
          { startHz: liveRange.startHz, stopHz: liveRange.endHz },
          delta,
          noiseFloorProfile,
        ),
        `范围 ${(liveRange.startHz / 1e6).toFixed(3)}~${(liveRange.endHz / 1e6).toFixed(3)} MHz ${delta > 0 ? `+${delta}` : delta} dB`,
      );
      return;
    }

    const hover = hoverTargetRef.current;
    if (!hover) {
      setArchiveSaveMessage('请将鼠标光圈移到波形点上，或右键展开范围后再按 ↑ / ↓');
      return;
    }

    const current = editedDatasetRef.current ?? baseDataset;
    if (!current.length) return;
    const res = nudgeWaveformAtPoint(
      current,
      activeReceivedCount,
      waveformEditTarget,
      hover.rawIndex,
      delta,
      noiseFloorProfile,
      pointNudgeMode,
      envelopeSpan,
    );
    const modeLabel = res.usedEnvelope ? `包络(${res.affectedEnd - res.affectedStart + 1}点)` : '单频点';
    applyWaveformEdit(
      () => res.dataset,
      `${formatFreqCompact(hover.freqHz)} ${modeLabel} ${delta > 0 ? `+${delta}` : delta} dB`,
    );
  }, [
    nudgeStepDb,
    activeRange,
    activeRangeFreqs,
    activeReceivedCount,
    waveformEditTarget,
    noiseFloorProfile,
    pointNudgeMode,
    envelopeSpan,
    baseDataset,
    editOriginDataset,
    activeLimitSpec,
    factorCorrection,
  ]);

  useEffect(() => {
    if (!waveformEditOpen || waveformEditPwdOpen || waveformChangePwdOpen) return;
    if (activeReceivedCount <= 0 || receiverRunning || Boolean(receiverBusy)) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) {
        return;
      }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        const dir: 1 | -1 = e.key === 'ArrowUp' ? 1 : -1;
        handleKeyboardNudge(dir, e.shiftKey ? 3 : 1);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleWaveformUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    waveformEditOpen,
    waveformEditPwdOpen,
    waveformChangePwdOpen,
    activeReceivedCount,
    receiverRunning,
    receiverBusy,
    handleKeyboardNudge,
    editUndoStack,
  ]);

  async function handleSaveEditedWaveform(asNew: boolean) {
    if (waveformSaving || !editedDataset || !activeArchiveRecord) return;
    setWaveformSaving(true);
    try {
      const id = currentArchiveId ?? (openedFile ? await ensureLibraryCopy(openedFile, activeArchiveRecord.recordIndex) : null);
      if (!id) throw new Error('找不到可保存的档案记录');
      const n = Math.min(activeReceivedCount, editedDataset.length);
      const toNullable = (arr: Float64Array) => {
        const out: (number | null)[] = new Array(n);
        for (let i = 0; i < n; i++) {
          const v = arr[i];
          out[i] = v !== undefined && Number.isFinite(v) ? v : null;
        }
        return out;
      };
      const freqHz: number[] = new Array(n);
      for (let i = 0; i < n; i++) freqHz[i] = editedDataset.freqHz[i] ?? 0;
      const savedMarkers = saveableMarks.map((marker) => ({
        ...marker,
        archiveChecked: selectedFinalIds.has(marker.id),
      }));
      const res = await saveLibraryWaveform(id, {
        freqHz,
        pk: toNullable(editedDataset.pk),
        avg: toNullable(editedDataset.avg),
        qp: toNullable(editedDataset.qp),
        ...(currentFactorDb && currentFactorDb.length >= n ? { factorDb: toNullable(currentFactorDb) } : {}),
        activeSlots: { ...currentFactorSlots },
        usedFactors: currentUsedFactors.map((u) => ({ kind: u.kind, id: u.id, name: u.name })),
        markers: savedMarkers.map((marker) => ({
          ...marker,
          passed: marker.pass,
          checked: marker.archiveChecked,
        })),
        asNew,
      });

      if (!asNew) {
        const savedCopy = cloneSweepDataset(editedDataset);
        const savedFacCopy = currentFactorDb ? new Float64Array(currentFactorDb) : null;
        const savedSlotsCopy = { ...currentFactorSlots };
        const savedUsedCopy = [...currentUsedFactors];
        setArchiveBundle((bundle) => bundle && ({
          ...bundle,
          records: bundle.records.map((rec, idx) => (bundle.directory ? rec.recordIndex : idx) === archiveRecordIndex
            ? {
                ...rec,
                dataset: savedCopy,
                factorDb: savedFacCopy,
                activeSlots: savedSlotsCopy,
                usedFactors: savedUsedCopy,
                pointCount: n,
                verdict: res.verdict,
                libraryId: id,
                savedMarkers,
              }
            : rec),
        }));
        setMarkers(savedMarkers);
        setEditOriginDataset(cloneSweepDataset(savedCopy));
        setEditFloorOrigin(null);
        setEditedDataset(null);
        setEditedFactorDb(null);
        setEditedFactorSlots(null);
        setEditedUsedFactors(null);
        setEditUndoStack([]);
        setArchiveSaveMessage(`已覆盖保存至 #${String(res.seqNo).padStart(3, '0')}`);
      } else {
        const targetSessionId = activeNewArchive?.id ?? id;
        const reloaded = await loadArchiveSession(targetSessionId, res.id);
        applyOpenedArchive(reloaded, res.id, null, { selectId: res.id, preserveViewport: true });
        if (reloaded.archiveId && reloaded.nextSeqNo) {
          setActiveNewArchive((prev) => prev
            ? { ...prev, nextSeqNo: reloaded.nextSeqNo! }
            : { id: reloaded.archiveId!, name: reloaded.fileName, customer: activeArchiveRecord.customer, date: activeArchiveRecord.testDate, nextSeqNo: reloaded.nextSeqNo! });
        }
        setEditedDataset(null);
        setEditOriginDataset(null);
        setEditFloorOrigin(null);
        setEditedFactorDb(null);
        setEditedFactorSlots(null);
        setEditedUsedFactors(null);
        setEditUndoStack([]);
        setArchiveSaveMessage(`已另存为新记录 #${String(res.seqNo).padStart(3, '0')}`);
      }
    } catch (error) {
      setArchiveSaveMessage(error instanceof Error ? error.message : '保存曲线修改失败');
    } finally {
      setWaveformSaving(false);
    }
  }

  function handleWaveformUndo() {
    if (!editUndoStack.length) return;
    const prev = editUndoStack[editUndoStack.length - 1]!;
    setEditUndoStack((stack) => stack.slice(0, -1));
    editedDatasetRef.current = prev.dataset;
    setEditedDataset(prev.dataset);
    setEditFloorOrigin(prev.floorOrigin);
    setEditedFactorDb(prev.factorDb);
    setEditedFactorSlots(prev.slots);
    setEditedUsedFactors(prev.usedFactors);
    syncMarkersToDataset(prev.dataset, prev.factorDb);
    setArchiveSaveMessage('已撤销上一步修改');
  }

  function handleWaveformResetOrigin() {
    if (!editOriginDataset) return;
    const restored = cloneSweepDataset(editOriginDataset);
    editedDatasetRef.current = restored;
    setEditedDataset(null);
    setEditFloorOrigin(null);
    setEditedFactorDb(null);
    setEditedFactorSlots(null);
    setEditedUsedFactors(null);
    setEditUndoStack([]);
    syncMarkersToDataset(restored, baseFactorInfo.factorDb);
    setArchiveSaveMessage('已还原为原始波形与原始因子');
  }

  const autoPhases = activeLisn?.lisnAuto && phaseOptions.length
    ? phaseOptions.filter(line => line !== 'L' || !phaseOptions.includes('L1'))
    : [selectedPhase || storedPhase || 'L1'];
  const currentTrace = [activeDataset.pk, activeDataset.avg, activeDataset.qp]
    .find(values => values.subarray(0, activeReceivedCount).some(Number.isFinite));

  function captureTrace(index: number) {
    if (!currentTrace) return;
    const snapshot = {
      freqHz: activeDataset.freqHz.slice(0, activeReceivedCount),
      values: currentTrace.slice(0, activeReceivedCount),
      label: `T${index + 1} · ${selectedPhase ?? eutInfo.line}`,
      enabled: true,
    };
    setComparisonTraces(old => old.map((trace, i) => i === index ? { ...trace, ...snapshot } : trace));
  }

  function applyTraceMath(op: 'add' | 'subtract' | 'reverse' | 'offset', offset = 0) {
    const first = comparisonTraces[0]!;
    const second = comparisonTraces[1]!;
    const binary = op === 'add' || op === 'subtract';
    const freqHz = binary ? first.freqHz : activeDataset.freqHz.slice(0, activeReceivedCount);
    const source = binary ? first.values : currentTrace?.slice(0, activeReceivedCount);
    if (!source || !freqHz.length || (binary && !second.freqHz.length)) return '请先准备参与运算的迹线。';
    const values = source.map((value, index) => {
      if (op === 'reverse') return -value;
      if (op === 'offset') return value + offset;
      const hz = freqHz[index]!;
      const at = lowerBoundFreq(second.freqHz, second.freqHz.length, hz);
      const upper = second.freqHz[at];
      if (upper === undefined || (at === 0 && upper !== hz)) return NaN;
      const high = second.values[at]!;
      const lowHz = second.freqHz[at - 1]!;
      const low = second.values[at - 1]!;
      const matched = upper === hz ? high : low + (high - low) * (hz - lowHz) / (upper - lowHz);
      return op === 'add' ? value + matched : value - matched;
    });
    if (!values.some(Number.isFinite)) return '两条迹线没有可计算的重叠频点。';
    const label = { add: 'T1 + T2', subtract: 'T1 − T2', reverse: '正负反转', offset: '整体偏移' }[op];
    setMathTrace({ freqHz, values, label, color: '#7c3aed', enabled: true, style: 'dashed' });
    return `已叠加 ${label} 计算结果。`;
  }

  function traceToFactor() {
    if (!currentTrace) return;
    const points: CurvePoint[] = [];
    const stride = Math.max(1, Math.ceil(activeReceivedCount / 40));
    for (let i = 0; i < activeReceivedCount; i++) {
      if ((i % stride === 0 || i === activeReceivedCount - 1) && Number.isFinite(currentTrace[i])) {
        points.push([activeDataset.freqHz[i]! / 1e6, currentTrace[i]!]);
      }
    }
    if (!points.length) return;
    setTraceFactorDraft(points);
    setTraceDialog(null);
    setActiveView('ceFactors');
  }
  const liveMacro = Boolean(macroProgress && receiverScan?.kind === 'macro' && mode !== 'archive');
  const displayedMarkers = useMemo<readonly MarkerRecord[]>(() => liveMacro
    ? (macroProgress?.markers ?? []).map((point) => ({ ...point, pass: point.passed,
      finalQp: point.detector === 'QP' && Boolean(point.sourceDetector),
      limitSlot: point.detector === 'AVG' ? 'B' : 'A', pickMode: 'auto-peak' }))
    : markers, [liveMacro, macroProgress?.markers, markers]);
  const displayedPhase = liveMacro ? macroProgress?.line : selectedPhase;
  const activeNewArchiveRef = useRef<NewArchive | null>(activeNewArchive);
  activeNewArchiveRef.current = activeNewArchive;

  const startReceiverScan = useCallback(async () => {
    const archive = activeNewArchiveRef.current;
    if (!archive) {
      setOpenArchiveOpen(true);
      return;
    }
    const line = selectedPhase ?? (mode === 'archive' ? eutInfo.line : eutDraft.line);
    const response = await receiverCommand('scan', { archiveId: archive.id, line });
    if (!response?.job) return;
    setRecordLimits(null);
    setScanBaseLimits({ id: response.job.id, spec: configuredLimitSpec });
    setHiddenReceiverScanId(undefined);
    setMode('offline');
    setScanSequence({ runId: response.job.id, seqNo: archive.nextSeqNo, line });
    setSavedScan('');
    setArchiveSaveMessage('');
    setEutDraft((old) => ({ ...(mode === 'archive' ? eutInfo : old), line }));
    beginFinalSession('service', response.job.id);
    setMarkers([]);
    setSelectedMarkerId(null);
    setActiveRange(null);
    const table = workbenchConfig.scanTables?.find((item) => item.id === workbenchConfig.scan.scanTableId);
    const rows = table?.ranges.filter((row) => row.enabled && row.startMhz !== null && row.stopMhz !== null);
    const fMinHz = (rows?.length ? Math.min(...rows.map((row) => row.startMhz!)) : workbenchConfig.scan.start) * 1e6;
    const fMaxHz = (rows?.length ? Math.max(...rows.map((row) => row.stopMhz!)) : workbenchConfig.scan.stop) * 1e6;
    setViewport((old) => ({ ...old, fMinHz, fMaxHz }));
  }, [selectedPhase, eutInfo, eutDraft.line, mode, beginFinalSession, receiverCommand, workbenchConfig.scan, workbenchConfig.scanTables, configuredLimitSpec]);

  const startReceiverScanRef = useRef(startReceiverScan);
  startReceiverScanRef.current = startReceiverScan;

  // Defense-in-depth: never let a running receiver scan stay hidden behind archive view
  useEffect(() => {
    if (!simulationEnabled && receiverJob?.kind === 'scan' && receiverJob.status === 'running' && mode === 'archive') {
      setMode('offline');
    }
  }, [simulationEnabled, receiverJob?.kind, receiverJob?.status, mode]);

  useEffect(() => {
    if (receiverJob?.kind !== 'macro' || receiverJob.id !== macroRun?.jobId || receiverRunning || !macroProgress) return;
    const saved = macroProgress.saved.at(-1);
    const archive = activeNewArchiveRef.current;
    if (!saved || !archive || archive.id !== receiverJob.archiveId) return;
    if (archive.nextSeqNo <= saved.seqNo) {
      const refreshed = { ...archive, nextSeqNo: saved.seqNo + 1 };
      activeNewArchiveRef.current = refreshed;
      setActiveNewArchive(refreshed);
    }
    if (receiverJob.status !== 'completed' || pendingMacroSave) return;
    if (openedMacroRecord.current === saved.id) return;
    let current = true;
    if (macroRun.quickAuto && autoNotified.current !== receiverJob.id) {
      autoNotified.current = receiverJob.id;
      setAutoDone(macroProgress.saved.length);
    }
    const message = `自动化测试已保存 ${macroProgress.saved.length} 条相线记录`;
    void loadArchiveSession(archive.id, saved.id).then((bundle) => {
      if (!current || activeNewArchiveRef.current?.id !== archive.id) return;
      openedMacroRecord.current = saved.id;
      applyOpenedArchive(bundle, null, null, { selectId: saved.id, preserveViewport: true });
      const refreshed = { ...archive, nextSeqNo: bundle.nextSeqNo ?? saved.seqNo + 1 };
      activeNewArchiveRef.current = refreshed;
      setActiveNewArchive(refreshed);
      setArchiveSaveMessage(message);
    }).catch(() => { if (current) setArchiveSaveMessage(message + '，请在档案页打开'); });
    return () => { current = false; };
  }, [receiverJob, receiverRunning, macroProgress, pendingMacroSave, applyOpenedArchive, macroRun]);

  useEffect(() => {
    if (simulationEnabled) return;
    function key(event: KeyboardEvent) {
      if (event.repeat) return;
      if (event.key === 'Escape' && receiverRunning) {
        event.preventDefault();
        void receiverCommand('stop');
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [simulationEnabled, receiverRunning, receiverCommand]);

  async function runMacro(macro: MacroEntry, onDeferredError: (error: string) => void): Promise<string | null> {
    if (!simulationEnabled) {
      const archive = activeNewArchiveRef.current;
      if (!archive) return '请先在主界面新建或打开本机测试档案。';
      if (!receiverState.identity) return '请先在设置中连接接收机。';
      if (receiverRunning || receiverBusy || archiveSaving) return '请等待当前操作结束。';
      async function launch() {
        if (!archive || activeNewArchiveRef.current?.id !== archive.id) return '当前档案已切换，请重新选择脚本。';
        try {
          const response = await receiverCommand('macro', { macro, archiveId: archive.id, line: selectedPhase ?? eutInfo.line, eut: eutInfo }, true);
          const job = response?.job;
          if (!job || job.kind !== 'macro') return '自动化任务未启动，请查看接收机状态。';
          const line = job.macroProgress?.line || macro.lines.split(',')[0]?.trim() || eutInfo.line;
          const script = macro.standardScript;
          const range = { fMinHz: (script?.startMhz ?? displayScan.start) * 1e6, fMaxHz: (script?.stopMhz ?? displayScan.stop) * 1e6 };
          const limits = script ? configuredLimits({ ...workbenchConfig, scan: { ...displayScan, limitA: script.limitA, limitB: script.limitB } }) : configuredLimitSpec;
          setRecordLimits(null);
          setMacroRun({ jobId: job.id, quickAuto: macro.quickAuto, limits, range });
          setViewport((current) => ({ ...current, ...range }));
          setMode('offline');
          setHiddenReceiverScanId(undefined);
          setScanSequence({ runId: job.id, seqNo: archive.nextSeqNo, line });
          setSavedScan('');
          setArchiveSaveMessage('');
          setConfigNotice('');
          setEutDraft({ ...eutInfo, line });
          beginFinalSession('service', job.id);
          setMarkers([]);
          setSelectedMarkerId(null);
          setActiveRange(null);
          setActiveView('ceTest');
          return null;
        } catch (failure) {
          return failure instanceof Error ? failure.message : '启动自动化测试失败。';
        }
      }
      if (unsaved) {
        guardArchiveChange(() => { void launch().then((error) => { if (error) onDeferredError(error); }); });
        return null;
      }
      return launch();
    }
    if (macro.standardScript) return '标准脚本需要已连接的接收机和 LISN，请启动正式工作台。';
    if (mode === 'archive' || activeReceivedCount === 0) return '请先在主界面完成一段模拟预扫。';
    if (macro.readOnly || macro.lines.trim()) return '接收机读迹线和物理切相需在实机阶段启用。';
    if (finalTask?.status === 'running') return '当前模拟终测尚未结束。';
    const detector: Detector = macro.avg && !macro.qp ? 'AVG' : 'PK';
    const ranges = macro.ranges.length ? macro.ranges : [[0.15, 30] as const];
    const selected = new Map<number, MarkerCandidate>();
    for (const [low, high] of ranges) {
      const startHz = low * 1e6;
      const endHz = high * 1e6;
      if (macro.strategy === 'auto_seg') {
        let peak: MarkerCandidate | null = null;
        const start = lowerBoundFreq(activeDataset.freqHz, activeReceivedCount, startHz);
        for (let index = start; index < activeReceivedCount && (activeDataset.freqHz[index] ?? Infinity) <= endHz; index += 1) {
          const point = buildMarkerCandidate(activeDataset, index, detector, activeLimitSpec, 'nearest', factorCorrection);
          if (point && (!peak || point.readingDb > peak.readingDb)) peak = point;
        }
        if (peak) selected.set(peak.rawIndex, peak);
      } else {
        const point = findMinMarginPointInRange(activeDataset, activeReceivedCount, { startHz, endHz }, detector, activeLimitSpec, factorCorrection);
        if (point && Number.isFinite(point.marginDb) && (macro.strategy === 'maximum' || point.marginDb <= macro.margin)) selected.set(point.rawIndex, point);
      }
    }
    if (!selected.size) return '当前迹线没有符合条件的测点。';
    const newMarkers = [...selected.values()].map((point) => ({ ...point, id: `mk-${++markerSeqRef.current}` }));
    const combined = [...markers, ...newMarkers];
    const ids = newMarkers.map((point) => point.id);
    setMarkers(combined);
    setSelectedMarkerId(ids[0] ?? null);
    setActiveView('ceData');
    if (macro.qp || macro.avg) {
      void handleRunFinal(macro.qp && macro.avg ? 'qp_avg' : macro.qp ? 'qp' : 'avg', ids, combined);
    }
    return null;
  }

  const handleAdjustRl = useCallback((deltaDb: number) => {
    setViewport((prev) => {
      const span = Math.max(40, prev.yMaxDb - prev.yMinDb);
      const nextMax = clamp(prev.yMaxDb + deltaDb, 50, 120);
      persistPrefs({ scan: { referenceLevel: nextMax } });
      return { ...prev, yMaxDb: nextMax, yMinDb: nextMax - span };
    });
  }, [persistPrefs]);

  // 暴露只读调试接口
  window.__CE_WORKBENCH_DEBUG__ = {
    getMode: () => mode,
    getReceivedCount: () => activeReceivedCount,
    getTaskId: () => (mode === 'service' ? (streamCtrlRef.current?.taskId ?? null) : null),
    getStreamMetrics: () => (mode === 'service' ? streamSnapshot : null),
    getArchiveMeta: () =>
      mode === 'archive' && archiveBundle && activeArchiveRecord
        ? {
            fileName: archiveBundle.fileName,
            recordCount: (archiveBundle.directory ?? archiveBundle.records).length,
            activeRecordIndex: archiveRecordIndex,
            seqNo: activeArchiveRecord.seqNo,
            hasQp: activeArchiveRecord.hasQp,
            loadMs: archiveBundle.loadMs,
          }
        : null,
    getMarkers: () => displayedMarkers,
    getReceivedSlice: (fromIndex: number, count: number) => {
      const ds = activeDataset;
      const start = Math.max(0, fromIndex);
      const end = Math.min(activeReceivedCount, start + Math.max(0, count));
      const toNullable = (arr: Float64Array) =>
        Array.from(arr.subarray(start, end), (v) => (Number.isFinite(v) ? v : null));
      return {
        freqHz: Array.from(ds.freqHz.subarray(start, end)),
        pk: toNullable(ds.pk),
        avg: toNullable(ds.avg),
        qp: toNullable(ds.qp),
      };
    },
  };

  // 计算底部进度徽标与顶部摘要显示
  const footStatusBadge = useMemo(() => {
    if (mode === 'archive') {
      return {
        badgeText: activeArchiveRecord ? '历史档案' : '待机',
        badgeCls: activeArchiveRecord ? 'std-badge std-badge--fam' : 'std-badge std-badge--nopdf',
        msgText: activeArchiveRecord
          ? `${activeArchiveRecord.pointCount} 点`
          : '未打开旧档',
        pct: activeArchiveRecord ? 100 : 0,
      };
    }
    if (mode === 'service') {
      const st = streamSnapshot?.status ?? 'idle';
      const cnt = streamSnapshot?.receivedCount ?? 0;
      const tot = streamSnapshot?.totalPoints ?? 20000;
      const pct = tot > 0 ? Math.min(100, Math.round((cnt / tot) * 100)) : 0;
      const map: Record<StreamProgressSnapshot['status'] | 'idle', { text: string; cls: string }> = {
        idle: { text: '待机', cls: 'std-badge std-badge--nopdf' },
        pending: { text: '启动中', cls: 'std-badge std-badge--fam' },
        running: { text: '预扫中', cls: 'std-badge std-badge--ok' },
        paused: { text: '已暂停', cls: 'std-badge std-badge--warn' },
        completed: { text: '已完成', cls: 'std-badge std-badge--ok' },
        stopped: { text: '已停止', cls: 'std-badge std-badge--nopdf' },
        failed: { text: '采集失败', cls: 'std-badge std-badge--void' },
        'sync-incomplete': { text: '补收失败', cls: 'std-badge std-badge--void' },
        'task-lost': { text: '任务已失效', cls: 'std-badge std-badge--void' },
        'connection-failed': { text: '连接失败', cls: 'std-badge std-badge--void' },
      };
      return {
        badgeText: map[st].text,
        badgeCls: map[st].cls,
        msgText: `${cnt}/${tot}`,
        pct,
      };
    }
    if (!simulationEnabled) {
      const count = receiverScan?.received ?? 0;
      const total = receiverScan?.total ?? 0;
      const names = { running: '预扫中', completed: '已完成', stopped: '已停止', failed: '预扫失败' };
      return { badgeText: receiverScan ? names[receiverScan.status] : '待机',
        badgeCls: 'std-badge std-badge--fam', msgText: count + '/' + total,
        pct: receiverScan?.status === 'completed' ? 100 : total ? Math.min(99, Math.floor(100 * count / total)) : 0 };
    }
    const pct =
      replay.totalPoints > 0
        ? Math.min(100, Math.round((replay.receivedCount / replay.totalPoints) * 100))
        : 0;
    const map: Record<typeof replay.status, { text: string; cls: string }> = {
      idle: { text: '待机', cls: 'std-badge std-badge--nopdf' },
      running: { text: '回放中', cls: 'std-badge std-badge--ok' },
      paused: { text: '已暂停', cls: 'std-badge std-badge--warn' },
      completed: { text: '已完成', cls: 'std-badge std-badge--ok' },
    };
    return {
      badgeText: map[replay.status].text,
      badgeCls: map[replay.status].cls,
      msgText: `${replay.receivedCount}/${replay.totalPoints}`,
      pct,
    };
  }, [mode, activeArchiveRecord, streamSnapshot, replay, simulationEnabled, receiverScan]);

  const activateNewArchive = useCallback((archive: NewArchive) => {
    cancelArchiveSelection();
    setActiveNewArchive(archive);
    setNewArchiveOpen(false);
    setActiveView('ceTest');
    setMode('offline');
    beginFinalSession('offline');
    previousMarkerIdsRef.current = new Set();
    setSelectedFinalIds(new Set());
    setRecordLimits(null);
    setArchiveBundle(null);
    setArchiveRecordIndex(0);
    setLibraryId(null);
    setOpenedFile(null);
    setArchiveError(null);
    setArchiveEutDraft(null);
    setArchiveSaveMessage('');
    setSavedScan('');
    setMarkers([]);
    setScanSequence(null);
    setSelectedMarkerId(null);
    setActiveRange(null);
    setHiddenReceiverScanId(latestReceiverScan?.id);
    setViewport(defaultViewport);
    setEutDraft((old) => ({
      ...old, customer: archive.customer, product: '', model: '', formatName: '', note: '',
    }));
    setBottomTab('eut');
  }, [beginFinalSession, cancelArchiveSelection, defaultViewport, latestReceiverScan?.id]);

  const scanSaveKey = receiverScan ? JSON.stringify([receiverScan.id, receiverScan.status, receiverScan.received]) : '';
  async function liveFinalAction(
    action: LiveFinalAction,
    options?: { frequencyHz?: number; config?: LiveFinalConfigPatch; commitDetectors?: readonly Detector[] },
    closeAfter = false,
  ) {
    if (!liveFinal || receiverBusy) return;
    if (!liveFinal.jobId) {
      if (closeAfter) setLiveFinal(null);
      return;
    }
    setLiveFinalError('');
    try {
      const result = await receiverCommand('live-final-action', {
        jobId: liveFinal.jobId,
        action,
        frequencyHz: options?.frequencyHz,
        ...(options?.config ?? {}),
      }, true);
      if (!result) return;
      if (action === 'commit' && liveFinal.session === finalSessionRef.current.sessionId) {
        const hold = result.job?.liveFinal;
        const hz = hold?.lockedHz;
        if (!hold || hz == null) return;
        const targetFreqHz = liveFinal.marker.targetFreqHz ?? liveFinal.marker.freqHz;
        const chosen = options?.commitDetectors?.length ? options.commitDetectors : ALL_LIVE_DETECTORS;
        const liveNotes: string[] = [];
        if ((hold.recElapsedS ?? 0) >= 15) liveNotes.push('15s观测');
        if (hold.fluctuating) liveNotes.push('波动');
        const liveDriftHz = hz - targetFreqHz;
        if (Math.abs(liveDriftHz) >= 100) {
          liveNotes.push(`Δf${liveDriftHz > 0 ? '+' : ''}${(liveDriftHz / 1000).toFixed(1)}k`);
        }
        const liveRemark = liveNotes.join(' ');
        const added: MarkerRecord[] = chosen.flatMap((detector) => {
          const raw = hold.maxHold[detector];
          if (raw === undefined) return [];
          const reading = liveReading(raw, hz, detector, liveFinal.limits, liveFinal.correction);
          if (!Number.isFinite(reading.marginDb)) return [];
          return [{ ...reading, freqHz: hz, targetFreqHz, rawIndex: liveFinal.marker.rawIndex,
            detector, finalQp: detector === 'QP', overload: hold.overload, id: 'fn-' + crypto.randomUUID(), pickMode: 'archive', remark: liveRemark, archiveChecked: false }];
        });
        if (!added.length) return;
        const replaced = (marker: MarkerRecord) => added.some((point) => point.detector === marker.detector) &&
          Math.abs((marker.targetFreqHz ?? marker.freqHz) - targetFreqHz) < 100;
        const priority = { PK: 0, QP: 1, AVG: 2 };
        setMarkers((before) => before.filter((marker) => !replaced(marker)).concat(added)
          .sort((a, b) => a.freqHz - b.freqHz || priority[a.detector] - priority[b.detector]));
        setFinalResultsMap((before) => {
          const next = new Map(before);
          for (const marker of markers) {
            if (marker.id === liveFinal.marker.id || replaced(marker)) next.delete(marker.id);
          }
          return next;
        });
        setSelectedMarkerId(added[0]!.id);
        setArchiveSaveMessage(`已写入 ${(hz / 1e6).toFixed(4)} MHz 终测最大保持数据（${added.map((item) => item.detector).join(' / ')}），请保存档案`);
      }
      if (closeAfter || action === 'commit') setLiveFinal(null);
    } catch (error) {
      setLiveFinalError(error instanceof Error ? error.message : String(error));
      if (closeAfter && receiverJob?.status !== 'running') setLiveFinal(null);
    }
  }

  const canSaveScan = !simulationEnabled && mode !== 'archive' && Boolean(activeNewArchive && receiverScan?.kind === 'scan' && receiverScan.received) &&
    !receiverRunning && receiverScan?.status !== 'running';
  const measurementEdited = Boolean(activeArchiveRecord && (recordLimits || saveableMarks.length !== markers.length ||
    JSON.stringify(markers) !== JSON.stringify(activeArchiveRecord.savedMarkers)));
  const archiveDirty = Boolean(activeArchiveRecord && (
    measurementEdited || archiveEutDraft ||
    markers.some((marker) => selectedFinalIds.has(marker.id) !== (marker.archiveChecked !== false))));
  const currentVerdict = useMemo(() => {
    if (activeArchiveRecord) return measurementEdited
      ? recordVerdict(activeArchiveRecord, saveableMarks) : activeArchiveRecord.verdict;
    const count = activeReceivedCount;
    const status = !simulationEnabled ? receiverScan?.status : mode === 'offline' ? replay.status : streamSnapshot?.status;
    if (!count && (!status || status === 'idle')) return '';
    const total = !simulationEnabled ? receiverScan?.total : mode === 'offline' ? offlineDataset.length : streamSnapshot?.totalPoints;
    // The macro can already have finished the current line while the next line is pending.
    const lineComplete = liveMacro && macroProgress?.completedLines.includes(macroProgress.line);
    const scanComplete = lineComplete || (status === 'completed' && count > 0 && count === total);
    const channelsComplete = scanComplete && activeDataset.pk.length >= count && activeDataset.avg.length >= count &&
      activeDataset.pk.subarray(0, count).every(Number.isFinite) && activeDataset.avg.subarray(0, count).every(Number.isFinite);
    return recordVerdict({ scanComplete, channelsComplete }, liveMacro ? displayedMarkers : saveableMarks);
  }, [activeArchiveRecord, measurementEdited, saveableMarks, activeReceivedCount, activeDataset, simulationEnabled,
    receiverScan, mode, replay.status, streamSnapshot, offlineDataset.length, liveMacro, macroProgress, displayedMarkers]);
  const unsaved = archiveDirty || pendingMacroSave || (!simulationEnabled && mode !== 'archive' && receiverScan?.kind === 'scan' && Boolean(receiverScan.received) && savedScan !== scanSaveKey);

  async function saveWorkbenchRecord(allowPartial = false, afterSave?: () => void) {
    if (pendingMacroSave && receiverJob?.kind === 'macro') {
      return Boolean(await receiverCommand('macro-save', { jobId: receiverJob.id }));
    }
    if (mode === 'archive') return handleSaveArchiveRevision();
    if (receiverRunning || receiverScan?.status === 'running') {
      setArchiveSaveMessage('预扫进行中，请等待扫完或停止后再保存。');
      return false;
    }
    if (!canSaveScan || !activeNewArchive || !receiverScan || archiveSaveLock.current) {
      setArchiveSaveMessage('请先选择测试档案，并在该档案中启动预扫。');
      return false;
    }
    const isPartialScan = receiverScan.status !== 'completed' ||
      (receiverScan.total > 0 && receiverScan.received < receiverScan.total);
    if (isPartialScan && !allowPartial) {
      const pct = receiverScan.total > 0 ? Math.min(99, Math.floor(100 * receiverScan.received / receiverScan.total)) : 0;
      setPartialSaveConfirm({ received: receiverScan.received, total: receiverScan.total, pct, after: afterSave });
      return false;
    }
    archiveSaveLock.current = true;
    setArchiveSaving(true);
    setArchiveSaveMessage('');
    try {
      const result = await saveArchiveScan(activeNewArchive.id, {
        ...eutInfo, runId: receiverScan.id, limits: recordLimits?.ids,
        markers: saveableMarks.map((marker) => ({ ...marker, passed: marker.pass, checked: selectedFinalIds.has(marker.id) })),
      });
      setSavedScan(JSON.stringify([receiverScan.id, result.status, result.received]));
      setScanSequence({ runId: receiverScan.id, seqNo: result.seqNo, line: scanSequence?.line ?? eutInfo.line });
      const message = `${result.partial ? '已保存部分记录' : '已保存'} #${String(result.seqNo).padStart(3, '0')}`;
      const archive = { ...activeNewArchive, nextSeqNo: result.nextSeqNo };
      activeNewArchiveRef.current = archive;
      setActiveNewArchive(archive);
      setArchiveSaveMessage(message);
      if (result.status !== 'running' && !afterSave) {
        try {
          const bundle = await loadArchiveSession(archive.id, result.id);
          applyOpenedArchive(bundle, null, null, { selectId: result.id, preserveViewport: true });
          const refreshed = { ...archive, nextSeqNo: bundle.nextSeqNo ?? archive.nextSeqNo };
          activeNewArchiveRef.current = refreshed;
          setActiveNewArchive(refreshed);
          setArchiveSaveMessage(message);
        } catch {
          setArchiveSaveMessage(`${message}，请重新打开档案查看已存记录`);
        }
      }
      return true;
    } catch (failure) {
      setArchiveSaveMessage(failure instanceof Error ? failure.message : '保存档案失败');
      return false;
    } finally {
      archiveSaveLock.current = false;
      setArchiveSaving(false);
    }
  }

  function guardArchiveChange(action: () => void) {
    if (receiverJob?.kind === 'macro' && receiverRunning) {
      setConfigNotice('请先结束正在运行的脚本，再切换测试档案。');
      return;
    }
    if (unsaved) setDraftAction(() => action);
    else action();
  }

  const limitEditBusy = receiverRunning || Boolean(receiverBusy) || archiveSaving || Boolean(liveFinal) || finalTask?.status === 'running';
  const canStartScan = Boolean(receiverState.identity && !receiverRunning && !receiverBusy && !archiveSaving);
  const canSaveRecord = !archiveSaving && (pendingMacroSave || canSaveScan || Boolean(activeArchiveRecord && (currentArchiveId || openedFile) && !receiverRunning));
  useEffect(() => {
    if (simulationEnabled || traceDialog || autoOpen || autoDone || configOpen || newArchiveOpen || openArchiveOpen || draftAction || partialSaveConfirm || liveFinal) return;
    function hotkey(event: KeyboardEvent) {
      if (event.repeat || (activeView !== 'ceTest' && activeView !== 'ceData')) return;
      if (event.ctrlKey && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (canSaveRecord) void saveWorkbenchRecord();
      } else if (event.key === 'F6' && activeView === 'ceTest' && !receiverRunning) {
        event.preventDefault();
        setAutoOpen(true);
      } else if (event.key === 'F5' && activeView === 'ceTest') {
        event.preventDefault();
        if (canStartScan) guardArchiveChange(() => void startReceiverScanRef.current());
      }
    }
    window.addEventListener('keydown', hotkey);
    return () => window.removeEventListener('keydown', hotkey);
  });

  function applyLocalArchive(bundle: Awaited<ReturnType<typeof loadArchiveSession>>, row: ArchiveListRecord) {
    const sessionArchiveId = bundle.archiveId ?? (row.archivePlaceholder ? row.id : undefined);
    const archive = sessionArchiveId
      ? { id: sessionArchiveId, name: bundle.fileName || row.filename, customer: row.customer, date: row.testDate, nextSeqNo: bundle.nextSeqNo ?? 1 }
      : null;
    if (bundle.records[0]?.archivePlaceholder && archive) activateNewArchive(archive);
    else {
      applyOpenedArchive(bundle, null, null, { selectId: row.archivePlaceholder ? undefined : row.id });
      if (archive) setActiveNewArchive(archive);
    }
    setOpenArchiveOpen(false);
  }

  async function openLocalArchive(row: ArchiveListRecord) {
    const bundle = await loadArchiveSession(row.id, row.archivePlaceholder ? undefined : row.id);
    applyLocalArchive(bundle, row);
  }

  const archiveLabel = (mode === 'archive' && archiveBundle?.fileName.replace(/\.json$/i, '')) || activeNewArchive?.name || '未选择档案';
  const phaseRecord = liveMacro ? macroProgress?.saved.find((record) => record.line === macroProgress.line) : undefined;
  const activeSequence = activeArchiveRecord ?? (liveMacro && scanSequence && macroProgress
    ? { seqNo: phaseRecord?.seqNo ?? scanSequence.seqNo + macroProgress.lineIndex, line: macroProgress.line }
    : null) ?? (activeNewArchive && receiverScan && scanSequence?.runId === receiverScan.id
    ? scanSequence : activeNewArchive ? { seqNo: activeNewArchive.nextSeqNo, line: '' } : null);
  const seqBadgeText = activeSequence
    ? `#${String(activeSequence.seqNo).padStart(3, '0')}${activeSequence.line ? ` · ${activeSequence.line}` : ''}`
    : '—';
  const seqStep = activeNewArchive && activeArchiveRecord ? -1 : 1;
  const previousArchiveIndex = archiveRecordIndex - seqStep;
  const nextArchiveIndex = archiveRecordIndex + seqStep;
  const canPageArchive = Boolean(activeArchiveRecord && !archiveSaving && !receiverRunning && !receiverBusy);
  const archiveRecordsList = archiveBundle?.directory ?? archiveBundle?.records ?? [];
  const latestArchiveIndex = useMemo(() => {
    if (!archiveRecordsList.length) return -1;
    let bestIdx = 0;
    let bestSeq = archiveRecordsList[0]?.seqNo ?? -Infinity;
    for (let i = 1; i < archiveRecordsList.length; i++) {
      const seq = archiveRecordsList[i]?.seqNo ?? -Infinity;
      if (seq > bestSeq) {
        bestSeq = seq;
        bestIdx = i;
      }
    }
    return bestIdx;
  }, [archiveRecordsList]);
  const latestArchiveSeqNo = latestArchiveIndex >= 0 ? archiveRecordsList[latestArchiveIndex]?.seqNo : undefined;
  const canJumpArchiveSeq = Boolean(archiveRecordsList.length > 0 && !archiveSaving && !receiverRunning && !receiverBusy);
  const canJumpLatestArchive = Boolean(
    canJumpArchiveSeq && latestArchiveIndex >= 0 && (mode !== 'archive' || archiveRecordIndex !== latestArchiveIndex),
  );
  function handleJumpToArchiveSeq(targetSeqNo: number) {
    const idx = archiveRecordsList.findIndex((rec) => rec.seqNo === targetSeqNo);
    if (idx < 0) {
      setArchiveSaveMessage(`当前档案中未找到序号 #${String(targetSeqNo).padStart(3, '0')}`);
      return;
    }
    guardArchiveChange(() => handleSelectArchiveRecord(idx));
  }
  function handleJumpLatestArchive() {
    if (latestArchiveIndex < 0) return;
    guardArchiveChange(() => handleSelectArchiveRecord(latestArchiveIndex));
  }
  function autoMark(detectors: readonly Detector[]) {
    const activeDetectors = detectors;
    const points = pickAutomaticPeaksMulti(activeDataset, activeReceivedCount, activeDetectors, activeLimitSpec, factorCorrection, 6);
    if (!points.length) {
      setArchiveSaveMessage('所选迹线没有可自动标记的有效读数或限值');
      return;
    }
    setMarkers(
      points
        .map((point) => ({ ...point, id: `auto-${point.detector}-${point.rawIndex}` }))
        .sort((a, b) => a.freqHz - b.freqHz),
    );
    setSelectedMarkerId(null);
    setArchiveSaveMessage(`已自动标点 ${points.length} 个`);
  }

  const overlayBanner =
    archiveError || (mode === 'archive' && activeLimitSpec.missingNotice) ? (
      <div
        data-testid={archiveError ? 'archive-error-banner' : 'archive-limit-warning'}
        className={`pointer-events-none absolute top-2 right-2 left-14 z-10 rounded border px-2.5 py-1 text-[11.5px] font-medium shadow-xs ${
          archiveError
            ? 'border-red-200 bg-red-50/95 text-red-700'
            : 'border-amber-300 bg-amber-50/95 text-amber-900'
        }`}
      >
        {archiveError ?? activeLimitSpec.missingNotice}
      </div>
    ) : null;

  const changeModeOptions = (
    <div className="ce-sim-modes" role="group" aria-label="模拟工作模式">
      <button type="button" className="btn tiny ghost" data-testid="mode-offline"
        aria-pressed={mode === 'offline'} onClick={() => { if (mode !== 'offline') handleModeSwitch('offline'); }}>离线模拟回放</button>
      <button type="button" className="btn tiny ghost" data-testid="mode-service"
        aria-pressed={mode === 'service'} onClick={() => { if (mode !== 'service') handleModeSwitch('service'); }}>服务模拟预扫</button>
      <button type="button" className="btn tiny ghost" data-testid="mode-archive"
        aria-pressed={mode === 'archive'} onClick={() => { if (mode !== 'archive') handleModeSwitch('archive'); }}>打开旧档</button>
    </div>
  );

  return (
    <div
      data-testid="app-root"
      data-app-renders={renderCountRef.current}
      data-subsys="ce"
      className="app ce-workbench"
    >
      <StartupSplash />
      <SidebarNav activeView={activeView} logoSrc={brandLogo} onSelectView={(view) => { setTraceFactorDraft(undefined); setReportToOpen(null); setActiveView(view); }} />

      <main className="main">
        <div className="scroll">
          {configNotice && <div role="alert" className="border border-amber-200 bg-amber-50 px-3 py-1 text-xs">{configNotice}</div>}
          {activeView === 'ceData' ? (
            <DataFinalView
              warningDb={mode === 'archive' ? 6 : displayScan.warningDb}
              readOnlyArchive={mode === 'archive' || liveMacro}
              simulationEnabled={simulationEnabled}
              receiverReady={simulationEnabled || Boolean(receiverState.identity && !receiverRunning && !receiverBusy)}
              binding={finalSession}
              verdict={currentVerdict}
              markers={displayedMarkers}
              selectedIds={selectedFinalIds}
              finalTask={finalTask}
              batchProgress={!simulationEnabled && receiverJob?.kind === 'final' ? receiverJob.finalProgress : undefined}
              finalResultsByMarkerId={finalResultsMap}
              failMode={finalFailMode}
              saveStatus={saveStatus}
              saveMessage={saveMessage}
              savedRecords={savedRecords}
              inspectedRecord={inspectedRecord}
              onFailModeChange={setFinalFailMode}
              onToggleSelectAll={handleToggleFinalSelectAll}
              onToggleSelectOne={handleToggleFinalSelectOne}
              onRunFinal={(det, ids, opts) => void handleRunFinal(det, ids, markers, opts)}
              onOpenLiveFinal={!simulationEnabled ? (markerId) => void handleTriggerMarkerFinal(markerId) : undefined}
              onCancelFinal={() => void handleCancelFinal()}
              onConfirmSave={() => void handleConfirmSave()}
              onInspectSavedRecord={(id) => void handleInspectSavedRecord(id)}
              onCloseInspectSavedRecord={() => setInspectedRecord(null)}
              onBackToMain={() => setActiveView('ceTest')}
              onAddFrequency={(mhz, detector) => {
                if (activeReceivedCount === 0) return '请先在主界面预扫。';
                const hz = mhz * 1e6;
                if (hz < (activeDataset.freqHz[0] ?? Infinity) || hz > (activeDataset.freqHz[activeReceivedCount - 1] ?? 0)) return '输入频率不在已接收区间内。';
                const point = findNearestReceivedPoint(activeDataset, activeReceivedCount, hz, detector, activeLimitSpec, factorCorrection);
                if (!point) return '所选检波器在该频点没有读数。';
                handlePickMarker(point);
                return null;
              }}
              onRemoveMarker={handleRemoveMarker}
              onOpenReport={(recordId) => { setReportToOpen(recordId); setSimulatedHistory(true); setActiveView('ceHistory'); }}
              onSaveArchive={canSaveScan || (activeArchiveRecord && (currentArchiveId || openedFile)) ? () => void saveWorkbenchRecord() : undefined}
              archiveSaving={archiveSaving}
              archiveSaveMessage={archiveSaveMessage}
              archiveLabel={archiveLabel}
              seqBadgeText={seqBadgeText}
              currentSeqNo={activeSequence?.seqNo}
              latestSeqNo={latestArchiveSeqNo}
              canPrevRecord={Boolean(canPageArchive && archiveRecordsList[previousArchiveIndex])}
              canNextRecord={Boolean(canPageArchive && archiveRecordsList[nextArchiveIndex])}
              canJumpRecord={canJumpArchiveSeq}
              canJumpLatestRecord={canJumpLatestArchive}
              onPrevRecord={() => guardArchiveChange(() => handleSelectArchiveRecord(previousArchiveIndex))}
              onNextRecord={() => guardArchiveChange(() => handleSelectArchiveRecord(nextArchiveIndex))}
              onJumpToSeq={handleJumpToArchiveSeq}
              onJumpLatestRecord={handleJumpLatestArchive}
              savedBatchSettings={resolveUiPreferences(workbenchConfig.ui).batchFinal}
              onBatchSettingsChange={(next) => persistPrefs({ ui: { batchFinal: next } })}
              archiveExport={mode === 'archive' && activeArchiveRecord && (currentArchiveId || openedFile) ?
                <ArchiveExportControls key={currentArchiveId ?? archiveRecordIndex} name={'CE档案-' + activeArchiveRecord.seqNo}
                  previewLabel="预览报告 (F8)" inlineFormats buttonClassName="btn tiny ce-exp-preview"
                  reportMeta={workbenchConfig.report}
                  previewRecords={[{ ...activeArchiveRecord, ...eutInfo, verdict: currentVerdict, savedMarkers: saveableMarks, limitSpec: activeLimitSpec }]}
                  fetchExport={(format) => archiveDirty ? Promise.reject(new Error('请先保存当前修订，再导出此格式。')) :
                    currentArchiveId ? exportLibraryRecords([currentArchiveId], format) :
                    openedFile ? exportOpenedArchive(openedFile, activeArchiveRecord.recordIndex, format) :
                    Promise.reject(new Error('档案尚未打开'))} /> : null}
            />
          ) : activeView === 'ceHistory' ? (
            simulationEnabled && simulatedHistory ? (
              <HistoryView initialReportId={reportToOpen} onLegacy={() => setSimulatedHistory(false)}
                onOpenArchive={(event) => { handleArchiveFileChange(event); setActiveView('ceTest'); }} />
            ) : <ArchiveLibraryView source={archiveSource} onSource={setArchiveSource}
              onSimulated={simulationEnabled ? () => setSimulatedHistory(true) : undefined} customLimits={workbenchConfig.limits}
              reportMeta={workbenchConfig.report}
              onLoad={(bundle, row) => guardArchiveChange(() => {
                if (bundle.directory) applyLocalArchive(bundle, row);
                else applyOpenedArchive(bundle, row.id, null);
              })}
              onCompare={(bundles) => {
                const traces = bundles.flatMap(({ records }, index) => {
                  const row = records[0];
                  if (!row?.pointCount) return [];
                  return [{
                    freqHz: row.dataset.freqHz, values: row.hasPk ? row.dataset.pk : row.hasAvg ? row.dataset.avg : row.dataset.qp,
                    label: 'T' + (index + 1) + ' · #' + row.seqNo + ' · ' + row.line,
                    enabled: true, color: ['#64748b', '#0891b2', '#b45309'][index] ?? '#64748b',
                    style: 'solid' as const,
                  }];
                });
                setComparisonTraces(old => old.map((slot, index) => traces[index]
                  ? { ...traces[index], color: slot.color, style: slot.style } : slot));
                if (traces.length && activeReceivedCount === 0) {
                  setViewport({ ...DEFAULT_VIEWPORT, fMinHz: Math.min(...traces.map((trace) => trace.freqHz[0] ?? 150000)),
                    fMaxHz: Math.max(...traces.map((trace) => trace.freqHz.at(-1) ?? 30000000)) });
                }
                setActiveView('ceTest');
              }} />
          ) : activeView === 'ceFactors' || activeView === 'ceLimits' ? (
            <CurveLibraryPage key={activeView} config={workbenchConfig} save={activeView === 'ceLimits' ? saveLimitPage : saveWorkbenchConfig} traceDraft={activeView === 'ceFactors' ? traceFactorDraft : undefined} factors={activeView === 'ceFactors'} onConfigure={() => setConfigOpen(true)} />
          ) : activeView === 'ceTools' ? (
            <SettingsPage config={workbenchConfig} save={saveWorkbenchConfig}
              receiverIdentity={receiverState.identity} receiverError={receiverJob?.error || receiverError}
              receiverBusy={receiverRunning || Boolean(receiverBusy)}
              onConnect={async (config) => { if (await saveWorkbenchConfig(config)) await receiverCommand('connect'); }}
              appliedScanTable={receiverState.appliedScanTable}
              onDisconnect={() => void receiverCommand('disconnect')} onConfigure={() => setConfigOpen(true)}
              onMain={() => setActiveView('ceTest')} onOpenArchive={(event) => { handleArchiveFileChange(event); setActiveView('ceTest'); }} />
          ) : (
            <section className="view is-active" id="view-ceTest">
            {/* 1. 顶部一体化紧凑工具栏（严格对齐旧版：左文件/记录/工况 + 右限值/RL/LOG/缩放） */}
            <div className="panel ce-top-toolbar">
              <div className="ce-tb-left">
                <button
                  type="button"
                  data-testid="archive-btn-new"
                  disabled={receiverRunning || Boolean(receiverBusy) || archiveSaving || archiveLoading || finalTask?.status === 'running'}
                  onClick={() => guardArchiveChange(() => setNewArchiveOpen(true))}
                  title="在客户档案目录新建测试档案"
                  className="btn tiny ce-tb-btn is-new"
                >
                  <svg className="ce-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2}>
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                  <span>NEW 新建</span>
                </button>

                <input
                  ref={archiveInputRef}
                  type="file"
                  accept=".json,application/json"
                  data-testid="archive-file-input"
                  onChange={handleArchiveFileChange}
                  className="hidden"
                />
                <button
                  type="button"
                  data-testid="archive-btn-open"
                  disabled={archiveLoading || archiveSaving || receiverRunning || Boolean(receiverBusy)}
                  onClick={() => guardArchiveChange(() => setOpenArchiveOpen(true))}
                  className="btn tiny ghost ce-tb-btn"
                  title="按客户、年月打开 CE 档案"
                >
                  <svg className="ce-ico ce-ico-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                    <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
                  </svg>
                  <span>{archiveLoading ? '读取中…' : 'OPEN 打开'}</span>
                </button>

                <div className="ce-seq-pager">
                  <span data-testid="archive-meta" title={activeNewArchive?.filePath ?? archiveLabel} className="ce-active-archive">
                    {archiveLabel}
                  </span>
                  <ArchiveSeqNav
                    seqBadgeText={seqBadgeText}
                    currentSeqNo={activeSequence?.seqNo}
                    latestSeqNo={latestArchiveSeqNo}
                    canPrev={Boolean(canPageArchive && archiveRecordsList[previousArchiveIndex])}
                    canNext={Boolean(canPageArchive && archiveRecordsList[nextArchiveIndex])}
                    canJump={canJumpArchiveSeq}
                    canJumpLatest={canJumpLatestArchive}
                    onPrev={() => guardArchiveChange(() => handleSelectArchiveRecord(previousArchiveIndex))}
                    onNext={() => guardArchiveChange(() => handleSelectArchiveRecord(nextArchiveIndex))}
                    onJumpToSeq={handleJumpToArchiveSeq}
                    onJumpLatest={handleJumpLatestArchive}
                    testIdPrefix="archive-rec"
                  />
                  <button
                    type="button"
                    disabled
                    title="删除记录暂缓（下一阶段开放）"
                    className="btn tiny danger-ghost"
                    style={{ height: 20, padding: '0 5px', fontSize: 11 }}
                  >
                    删
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setConfigOpen(true)}
                  title="测试参数设置（F1）"
                  className="btn tiny ghost ce-tb-btn"
                >
                  <svg className="ce-ico ce-ico-rose" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                    <path d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                  <span>设置</span>
                </button>

              </div>

              <span className="ce-tb-sep" aria-hidden="true" />

              <div className="ce-tb-right">
                <div className="ce-bar-lim">
                  <span className="ce-bc-lbl" style={{ color: '#dc2626' }}>
                    Limit A
                  </span>
                  <RecordLimitPicker slot="A" label={activeLimitSpec.labelA} disabled={!configReady || limitEditBusy}
                    options={limitOptions} onSelect={id => {
                      changeRecordLimits({ A: id });
                      if (mode !== 'archive') persistPrefs({ scan: { limitA: id } });
                    }} />
                </div>

                <div className="ce-bar-lim">
                  <span className="ce-bc-lbl" style={{ color: '#d97706' }}>
                    Limit B
                  </span>
                  <RecordLimitPicker slot="B" label={activeLimitSpec.labelB} disabled={!configReady || limitEditBusy}
                    options={limitOptions} onSelect={id => {
                      changeRecordLimits({ B: id });
                      if (mode !== 'archive') persistPrefs({ scan: { limitB: id } });
                    }} />
                </div>

                <div className="ce-rl-ctl" title="参考电平 RL">
                  <span className="ce-rl-lbl">RL</span>
                  <b className="ce-rl-val">{Math.round(viewport.yMaxDb)}</b>
                  <div className="ce-rl-arrows">
                    <button
                      type="button"
                      className="ce-step-btn"
                      title="参考电平 +10dB"
                      onClick={() => handleAdjustRl(10)}
                    >
                      ▲
                    </button>
                    <button
                      type="button"
                      className="ce-step-btn"
                      title="参考电平 -10dB"
                      onClick={() => handleAdjustRl(-10)}
                    >
                      ▼
                    </button>
                  </div>
                </div>

                <div className="ce-scale-seg" role="group" aria-label="频率坐标模式">
                  {(['LOG', 'LIN'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      data-testid={`btn-scale-${m.toLowerCase()}`}
                      aria-pressed={scaleMode === m}
                      onClick={() => {
                        setScaleMode(m);
                        persistPrefs({ scan: { scale: m } });
                      }}
                      className="ce-scale-btn"
                    >
                      {m}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  data-testid="btn-waveform-edit"
                  disabled={activeReceivedCount <= 0 || receiverRunning || Boolean(receiverBusy)}
                  aria-label={waveformEditOpen ? '上锁' : '解锁'}
                  title={waveformEditOpen ? '上锁' : ''}
                  onClick={() => {
                    if (waveformEditOpen) setWaveformEditOpen(false);
                    else setWaveformEditPwdOpen(true);
                  }}
                  className={`ce-edit-toggle-btn${waveformEditOpen ? ' is-active' : ''}`}
                >
                  {waveformEditOpen ? (
                    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={2} style={{ width: 19, height: 19 }}>
                      <rect x="4" y="9" width="12" height="8.2" rx="2.2" />
                      <path d="M7 9V6.2a3 3 0 0 1 5.7-1.2" strokeLinecap="round" />
                      <circle cx="10" cy="13.1" r="1.25" fill="currentColor" stroke="none" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={2} style={{ width: 19, height: 19 }}>
                      <rect x="4" y="9" width="12" height="8.2" rx="2.2" />
                      <path d="M7 9V6.2a3 3 0 1 1 6 0V9" strokeLinecap="round" />
                      <circle cx="10" cy="13.1" r="1.25" fill="currentColor" stroke="none" />
                    </svg>
                  )}
                </button>
              </div>
            </div>

            {/* 2. 主屏超大 60fps 双层高清波形显示区 + 右侧 156px 控制栏 + 底部全宽 foot */}
            <div className="panel ce-chart-panel">
              <div className="ce-chart-stage">
                <WaveformCanvas
                  dataset={activeDataset}
                  receivedCount={activeReceivedCount}
                  viewport={viewport}
                  scaleMode={scaleMode}
                  visibility={chartVisibility}
                  limitSpec={chartLimitSpec}
                  factorCorrection={factorCorrection}
                  activeDetector={waveformEditOpen ? (waveformEditTarget === 'avg' ? 'AVG' : 'PK') : activeDetector}
                  markers={displayedMarkers}
                  useRawMarkerValues={mode !== 'archive'}
                  selectedMarkerId={selectedMarkerId}
                  activeRange={activeRange}
                  limitLineStyle={limitLineStyle}
                  yAxisUnitLabel={
                    mode === 'archive' && activeArchiveRecord?.line
                      ? `dBμV · ${activeArchiveRecord.line}`
                      : undefined
                  }
                  liveReadoutRef={liveReadoutRef}
                  overlayBanner={overlayBanner}
                  comparisonTraces={mathTrace ? [...comparisonTraces, mathTrace] : comparisonTraces}
                  colors={chartColors}
                  referenceDb={referenceDb}
                  onViewportChange={setViewport}
                  onRangeChange={(next) => {
                    setActiveRange(next);
                    if (!next) {
                      activeRangeFreqsRef.current = null;
                      setActiveRangeFreqs(null);
                    }
                  }}
                  onRangeFreqsChange={setActiveRangeFreqs}
                  activeRangeFreqsRef={activeRangeFreqsRef}
                  onPickMarker={liveMacro ? () => {} : handlePickMarker}
                  waveformEditMode={waveformEditOpen}
                  hoverTargetRef={hoverTargetRef}
                />

                {waveformEditOpen ? (
                  <WaveformEditRail
                    target={waveformEditTarget}
                    onTargetChange={setWaveformEditTarget}
                    nudgeMode={pointNudgeMode}
                    onNudgeModeChange={setPointNudgeMode}
                    envelopeSpan={envelopeSpan}
                    onEnvelopeSpanChange={setEnvelopeSpan}
                    stepDb={nudgeStepDb}
                    onStepDbChange={setNudgeStepDb}
                    activeRange={activeRange ? activeRangeFreqs : null}
                    onClearRange={() => {
                      setActiveRange(null);
                      activeRangeFreqsRef.current = null;
                      setActiveRangeFreqs(null);
                    }}
                    onNudgeRangeByStep={(dir) => handleKeyboardNudge(dir, 1)}
                    undoCount={editUndoStack.length}
                    hasChanges={Boolean(editedDataset)}
                    canPersistArchive={mode === 'archive' && Boolean(activeArchiveRecord)}
                    savingArchive={waveformSaving}
                    disabled={activeReceivedCount <= 0 || receiverRunning || Boolean(receiverBusy)}
                    onUndo={handleWaveformUndo}
                    onResetOrigin={handleWaveformResetOrigin}
                    onSaveOverwrite={() => void handleSaveEditedWaveform(false)}
                    onSaveAsNew={() => void handleSaveEditedWaveform(true)}
                    factorLibrary={workbenchConfig.factors}
                    currentFactorSlots={currentFactorSlots}
                    currentUsedFactors={currentUsedFactors}
                    factorPhaseLabel={baseFactorInfo.phase}
                    avgFactorHintDb={baseFactorInfo.avgFactorHintDb}
                    onReplaceFactors={handleReplaceFactors}
                    onChangePasswordClick={() => setWaveformChangePwdOpen(true)}
                    onExit={() => setWaveformEditOpen(false)}
                  />
                ) : (
                  <ChartSideRail
                    visibility={visibility}
                    activeDetector={waveformEditOpen ? (waveformEditTarget === 'avg' ? 'AVG' : 'PK') : activeDetector}
                    limitLineStyle={limitLineStyle}
                    qpMissing={
                      mode === 'archive' && activeArchiveRecord !== null && !activeArchiveRecord.hasQp
                    }
                    missingLimitA={Boolean(activeLimitSpec.missingLimitA)}
                    missingLimitB={Boolean(activeLimitSpec.missingLimitB)}
                    readOnlyMarkers={liveMacro || (mode === 'archive' && !activeArchiveRecord)}
                    markerCount={displayedMarkers.length}
                    comparisonTraces={comparisonTraces}
                    colors={chartColors}
                    canCapture={Boolean(currentTrace)}
                    onTraceTools={() => setTraceDialog('math')}
                    onColors={() => setTraceDialog('color')}
                    onChangeComparison={(index, changes) => {
                      if (changes.enabled && !comparisonTraces[index]?.freqHz.length) captureTrace(index);
                      else setComparisonTraces(old => old.map((trace, i) => i === index ? { ...trace, ...changes } : trace));
                    }}
                    onToggleVisibility={handleToggleVisibility}
                    onDetectorChange={(det) => { setActiveDetector(det); persistPrefs({ ui: { activeDetector: det } }); }}
                    onLimitLineStyleChange={(style) => { setLimitLineStyle(style); persistPrefs({ ui: { limitLineStyle: style } }); }}
                    autoMarkTarget={autoMarkTarget}
                    onAutoMarkTargetChange={(target) => { setAutoMarkTarget(target); persistPrefs({ ui: { autoMarkTarget: target } }); }}
                    onClearMarkers={handleClearMarkers}
                    onAutoMark={!liveMacro && activeReceivedCount > 0 && !receiverRunning && !receiverBusy && !archiveSaving ? autoMark : undefined}
                  />
                )}
              </div>

              <div className="ce-chart-foot">
                <div ref={liveReadoutRef} data-testid="live-readout" className="ce-live-box">
                  鼠标移入波形区查看实时频点、读数与余量
                </div>
                <span data-testid="viewport-span" className="hint ce-zoom-hint tabular-nums">
                  视窗 {formatFreqCompact(viewport.fMinHz)} – {formatFreqCompact(viewport.fMaxHz)}
                </span>
                {activeRange && (
                  <button
                    type="button"
                    data-testid="btn-clear-range"
                    onClick={() => setActiveRange(null)}
                    className="inline-flex items-center gap-1 rounded border border-teal-300 bg-teal-50 px-1.5 py-0.5 text-[11px] font-medium text-teal-800 hover:bg-teal-100"
                  >
                    <span>
                      清除选区
                    </span>
                    <span className="font-bold">×</span>
                  </button>
                )}
                <span className="grow" />
                <div className="ce-leg">
                  <span className="ce-leg-i">
                    <i style={{ background: chartColors.limitA }} />
                    LimA
                  </span>
                  <span className="ce-leg-i">
                    <i style={{ background: chartColors.limitB }} />
                    LimB
                  </span>
                  <span className="ce-leg-i">
                    <i style={{ background: chartColors.pk }} />
                    PK
                  </span>
                  <span className="ce-leg-i">
                    <i style={{ background: chartColors.avg }} />
                    AVG
                  </span>
                  <span className="ce-leg-i">
                    <i style={{ background: chartColors.qp }} />
                    QP
                  </span>
                  <span className="ce-leg-i">
                    <b style={{ color: '#0f766e' }}>●</b>Mark
                  </span>
                </div>
                <span className={footStatusBadge.badgeCls}>{footStatusBadge.badgeText}</span>
                <span className="hint ce-prog-msg tabular-nums">{footStatusBadge.msgText}</span>
                <div className="ce-prog-track">
                  <div className="ce-prog-fill" style={{ width: `${footStatusBadge.pct}%` }} />
                </div>
                <b className="ce-prog-pct tabular-nums">{footStatusBadge.pct}%</b>
              </div>
            </div>

            {/* 3. 可拖拽水平分隔条 */}
            <div
              className={`ce-bottom-resizer ${resizingBottom ? 'is-dragging' : ''}`}
              title="上下拖动调节底部面板高度"
              aria-label="拖动调节底部面板高度"
              onMouseDown={handleStartBottomResize}
            >
              <span className="ce-resizer-bar" />
            </div>

            {/* 4. 底部可调高 Dock（左：标点表/EUT；右：248px 测试控制区） */}
            <div className="ce-bottom-dock" style={{ height: bottomHeight }}>
              <MarkerTable
                markers={displayedMarkers}
                selectedMarkerId={selectedMarkerId}
                readOnly={liveMacro || mode === 'archive' && !activeArchiveRecord}
                activeTab={bottomTab}
                collapsed={bottomCollapsed}
                eutInfo={liveMacro && displayedPhase ? { ...eutInfo, line: displayedPhase } : eutInfo}
                onEutChange={(field, value) => {
                  if (activeArchiveRecord) setArchiveEutDraft({ ...eutInfo, [field]: value });
                  else {
                    setEutDraft((old) => ({ ...old, [field]: value }));
                    if (field === 'operator' || field === 'site' || field === 'temp' || field === 'humidity' || field === 'airPress') {
                      persistPrefs({ ui: { eutDefaults: { [field]: value } } });
                    }
                  }
                }}
                finalDetectors={finalDetectors}
                finalRunning={finalTask?.status === 'running' || receiverRunning || Boolean(receiverBusy)}
                finalResultsByMarkerId={finalResultsMap}
                onFinalDetectorsChange={(next) => { setFinalDetectors(next); persistPrefs({ ui: { finalDetectors: next } }); }}
                onTriggerMarkerFinal={(id) => void handleTriggerMarkerFinal(id)}
                onTabChange={(next) => { setBottomTab(next); persistPrefs({ ui: { bottomTab: next } }); }}
                onToggleCollapse={handleToggleBottomCollapse}
                onSelectMarker={setSelectedMarkerId}
                onRemoveMarker={handleRemoveMarker}
              />

              {!simulationEnabled ? (
                <aside className="panel ce-ctrl-dock" aria-label="实机测试控制区">
                  <div className="ce-ctrl-top">
                    <div className="ce-ctrl-row2">
                      <button className="btn primary tiny ce-ctrl-btn-lg" data-testid="receiver-start"
                        disabled={!canStartScan}
                        onClick={() => guardArchiveChange(() => void startReceiverScanRef.current())}>▶ 开始预扫 <small>F5</small></button>
                      <button className="btn tiny ce-ctrl-btn-dark" disabled={receiverRunning} onClick={() => setAutoOpen(true)} title="选择测试相线与终测方式">▶▶ 全自动 <small>F6</small></button>
                    </div>
                    <div className="ce-ctrl-row2">
                      <button className="btn tiny ghost ce-ctrl-btn-md" disabled title="当前接收机驱动只支持停止">⏸ 暂停</button>
                      <button className="btn tiny danger-ghost ce-ctrl-btn-md" data-testid="receiver-stop"
                        disabled={!receiverRunning || Boolean(receiverBusy)}
                        onClick={() => void receiverCommand('stop')}>⏹ 停止 <small>Esc</small></button>
                    </div>
                    {activeLisn && phaseOptions.length > 0 && <div className="ce-lisn-bar">
                      <div className="ce-lisn-hd"><span>{activeLisn.name} 相线</span><span className="ce-lisn-state" aria-live="polite">
                        {liveMacro ? '脚本 ' : lisnSelection?.factor === activeLisn.id ? '手动 ' : ''}{displayedPhase}</span></div>
                      <div className="ce-lisn-seg" role="group" aria-label="LISN 相线选择">
                        {phaseOptions.map((phase) => <button key={phase} type="button"
                          className={`ce-lisn-btn${displayedPhase === phase ? ' is-active' : ''}`}
                          aria-pressed={displayedPhase === phase} disabled={receiverRunning || Boolean(receiverBusy)}
                          title={`在 LISN 面板切换到 ${phase} 后选择此相线`}
                          onClick={() => {
                            if (finalTask?.status === 'running') {
                              setConfigNotice('请等待终测结束，再切换相线。');
                              return;
                            }
                            setLisnSelection({ factor: activeLisn.id, phase });
                            persistPrefs({ ui: { selectedPhase: phase } });
                            if (mode !== 'archive') {
                              const correction = configuredFactor(workbenchConfig, phase);
                              if (markers.length > 0) {
                                beginFinalSession(finalSessionRef.current.mode, finalSessionRef.current.prescanTaskId);
                                setMarkers((previous) => previous.map((point) => applyMarkerConfig(point, activeLimitSpec, correction)));
                              }
                              setEutDraft((old) => ({ ...old, line: phase }));
                            }
                          }}>{phase}</button>)}
                      </div>
                    </div>}
                    <div className="ce-ctrl-status">
                      <span className={receiverState.identity ? 'text-emerald-700 font-semibold whitespace-nowrap' : 'text-slate-500 whitespace-nowrap'}>
                        {receiverState.identity ? '● 接收机已连接' : '○ 接收机未连接'}
                      </span>
                      {(archiveSaveMessage || unsaved) && (
                        <span role="status" className="ce-ctrl-status-sub" title={archiveSaveMessage || (mode !== 'archive' && receiverScan?.status === 'completed' ? '预保存（未写入档案）' : '有未保存的改动')}>
                          {archiveSaveMessage || (mode !== 'archive' && receiverScan?.status === 'completed'
                            ? '预保存（未写入档案）' : '有未保存的改动')}
                        </span>
                      )}
                    </div>
                    {macroProgress && mode !== 'archive' && receiverJob?.id === receiverScan?.id && <div role="status" data-testid="macro-progress" className="text-[11px] leading-snug text-slate-700">
                      {macroProgress.line} · 第 {macroProgress.lineIndex + 1}/{macroProgress.lineCount} 条相线 ·
                      {macroStageLabel}
                      · 已保存 {macroProgress.saved.length} 条
                      {macroFinalProgress?.stage === 'rec' &&
                        <div className="text-[11px]">最大保持（dBμV） · {macroFinalProgress.detectors.map((detector) =>
                          `${detector} ${macroFinalProgress.maxHold[detector]?.toFixed(2) ?? '—'}`).join(' / ')}</div>}
                    </div>}
                  </div>
                  <div className="ce-ctrl-foot">
                    <button className="btn ce-ctrl-read" disabled title="实时波形由当前预扫自动读取">📡 读迹线</button>
                    <button className="btn primary ce-ctrl-save" data-testid="archive-main-save-edits" disabled={!canSaveRecord}
                      onClick={() => void saveWorkbenchRecord()}>💾 {archiveSaving ? '保存中…' : '保存'}</button>
                  </div>
                </aside>
              ) : mode === 'offline' ? (
                <ReplayToolbar
                  replay={replay}
                  modeOptions={changeModeOptions}
                  onStart={handleStartOffline}
                  onPause={handlePauseOffline}
                  onResume={handleResumeOffline}
                  onReset={handleResetOffline}
                  onBatchSizeChange={handleOfflineBatchChange}
                />
              ) : mode === 'service' ? (
                <ServiceToolbar
                  stream={streamSnapshot}
                  modeOptions={changeModeOptions}
                  batchSize={serviceBatchSize}
                  failAtPoint={failAtPoint}
                  simulateDropAfter={simulateDropAfter}
                  serviceHealthy={serviceHealthy}
                  actionError={serviceError}
                  busyAction={busyAction}
                  onBatchSizeChange={setServiceBatchSize}
                  onFailAtPointChange={setFailAtPoint}
                  onSimulateDropChange={setSimulateDropAfter}
                  onStart={handleStartService}
                  onPause={handlePauseService}
                  onResume={handleResumeService}
                  onStop={handleStopService}
                  onReset={handleResetService}
                  onSyncStatus={handleSyncServiceStatus}
                />
              ) : (
                <aside className="panel ce-ctrl-dock" aria-label="测试控制区">
                  <div className="ce-ctrl-top">
                    <div className="ce-ctrl-row2">
                      <button
                        type="button"
                        disabled
                        className="btn primary tiny ce-ctrl-btn-lg"
                        title="只读旧档模式下不触发采集"
                      >
                        ▶ 开始预扫 <small>F5</small>
                      </button>
                      <button
                        type="button"
                        disabled
                        className="btn tiny ce-ctrl-btn-dark"
                        title="只读旧档模式下不触发全自动"
                      >
                        ▶▶ 全自动 <small>F6</small>
                      </button>
                    </div>

                    <div className="ce-ctrl-row2">
                      <button type="button" disabled className="btn tiny ghost">⏸ 暂停</button>
                      <button type="button" disabled={!receiverRunning || Boolean(receiverBusy)}
                        className="btn tiny danger-ghost" onClick={() => void receiverCommand('stop')}>⏹ 停止 <small>Esc</small></button>
                    </div>

                    <div className="flex items-center justify-between gap-1 text-[10.5px]">
                      <span
                        data-testid="archive-readonly-badge"
                        className="std-badge std-badge--fam"
                        title="历史档案 · 可保存本机修订"
                      >
                        历史档案
                      </span>
                      <span
                        data-testid="archive-qp-badge"
                        className={`std-badge ${
                          activeArchiveRecord?.hasQp ? 'std-badge--ok' : 'std-badge--warn'
                        }`}
                      >
                        {activeArchiveRecord
                          ? activeArchiveRecord.hasQp
                            ? 'PK/AVG/QP'
                            : 'QP 缺失'
                          : '未载入'}
                      </span>
                      {archiveBundle && (
                        <button
                          type="button"
                          data-testid="archive-btn-close"
                          onClick={handleCloseArchive}
                          className="h-5 rounded border border-slate-300 bg-white px-1.5 text-[10.5px] font-semibold text-slate-700 hover:bg-slate-100"
                        >
                          退出
                        </button>
                      )}
                    </div>

                    {archiveBundle ? (
                      <div className="thin-scroll flex items-center gap-1 overflow-x-auto py-0.5">
                        {archiveRecordsList.map((rec, idx) => (
                          <button
                            key={`${rec.seqNo}-${idx}`}
                            type="button"
                            data-testid={`archive-rec-${idx}`}
                          onClick={() => guardArchiveChange(() => handleSelectArchiveRecord(idx))}
                            className={`shrink-0 rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${
                              idx === archiveRecordIndex
                                ? 'border-[#0d6b46] bg-emerald-50 font-semibold text-[#0d6b46]'
                                : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                            }`}
                          >
                            #{rec.seqNo} {rec.line}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="truncate text-[10.5px] text-slate-400">
                        请点击顶部「OPEN 打开」选择旧档 JSON
                      </div>
                    )}

                    <div className="ce-ctrl-prog">
                      <div className="ce-ctrl-prog-hd">
                        <span>
                          {activeArchiveRecord
                            ? `${activeArchiveRecord.traceFormat} · ${formatFreqHz(activeArchiveRecord.pointCount)} 点`
                            : '只读档案待机'}
                        </span>
                        <b data-testid="archive-load-ms">
                          {archiveBundle ? `${archiveBundle.loadMs}ms` : '0%'}
                        </b>
                      </div>
                      <div className="ce-ctrl-prog-bar">
                        <div
                          className="ce-ctrl-prog-fill"
                          style={{ width: activeArchiveRecord ? '100%' : '0%' }}
                        />
                      </div>
                    </div>
                  </div>

                  {simulationEnabled && <details className="ce-sim-options">
                    <summary>模拟选项</summary><div className="ce-sim-options-panel">{changeModeOptions}</div>
                  </details>}
                  <div className="ce-ctrl-foot">
                    <button
                      type="button"
                      className="btn tiny ghost"
                      disabled
                      title="实机读迹线暂缓（后续阶段开放）"
                    >
                      📡 读迹线
                    </button>
                    <button
                      type="button"
                      className="btn primary tiny"
                      data-testid="archive-main-save-edits"
                      disabled={!activeArchiveRecord || archiveSaving || finalTask?.status === 'running'}
                      title={archiveSaveMessage || '保存历史档案修订'}
                      onClick={() => void handleSaveArchiveRevision()}
                    >
                      {archiveSaving ? '保存中…' : '保存修订'}
                    </button>
                    <button
                      type="button"
                      className="btn tiny ghost"
                      disabled
                      title="导出 CSV 暂缓（下一阶段开放）"
                    >
                      导出CSV
                    </button>
                  </div>
                </aside>
              )}
            </div>
          </section>
          )}
        </div>
      </main>
      {newArchiveOpen && <NewArchiveDialog onCancel={() => setNewArchiveOpen(false)} onCreated={activateNewArchive} />}
      {openArchiveOpen && <OpenArchiveDialog onCancel={() => setOpenArchiveOpen(false)} onOpen={openLocalArchive}
        onFile={() => { setOpenArchiveOpen(false); archiveInputRef.current?.click(); }} />}
      {liveFinal && <LiveFinalDialog marker={liveFinal.marker} markerNumber={liveFinal.number} line={liveFinal.line}
        limits={liveFinal.limits} correction={liveFinal.correction}
        job={receiverJob?.kind === 'live-final' && receiverJob.id === liveFinal.jobId ? receiverJob : undefined}
        busy={Boolean(receiverBusy)} error={liveFinalError}
        onAction={(action, options) => void liveFinalAction(action, options)}
        onClose={() => void liveFinalAction('stop', undefined, true)} />}
      {traceDialog && <TraceToolsDialog mode={traceDialog} colors={chartColors} referenceDb={referenceDb}
        slots={comparisonTraces} canCapture={Boolean(currentTrace)} hasMath={Boolean(mathTrace)}
        onCapture={captureTrace} onMath={applyTraceMath} onReference={setReferenceDb}
        onClear={() => setMathTrace(null)} onFactor={traceToFactor} onClose={() => setTraceDialog(null)}
        onColors={async (colors) => {
          const saved = await saveWorkbenchConfig({ ...workbenchConfig, chartColors: colors });
          if (saved) setTraceDialog(null);
          return saved;
        }} />}
      {autoOpen && <dialog ref={(element) => { if (element && !element.open) element.showModal(); }}
        onCancel={(event) => { event.preventDefault(); setAutoOpen(false); }}
        className="fixed inset-0 m-auto w-[min(38rem,calc(100%-2rem))] rounded-xl p-0 shadow-xl backdrop:bg-slate-900/40"
        aria-labelledby="auto-title">
        <div className="panel grid gap-5 p-6">
          <h2 id="auto-title" className="text-lg font-semibold">全自动测试</h2>
          <fieldset className="grid gap-3 rounded-lg border border-slate-200 p-4">
            <legend className="px-1 font-semibold">测试相线</legend>
            <div className="flex flex-wrap gap-4">
              <label><input type="radio" name="auto-line" checked={autoLines === 'all'} onChange={() => {
                setAutoLines('all');
                persistPrefs({ ui: { autoLines: 'all' } });
              }} /> 全部相线（{autoPhases.join(' / ')}）</label>
              {autoPhases.map(line => <label key={line}><input type="radio" name="auto-line"
                checked={autoLines === line} onChange={() => {
                  setAutoLines(line);
                  persistPrefs({ ui: { autoLines: line } });
                }} /> 仅测 {line}</label>)}
            </div>
          </fieldset>
          <fieldset className="grid gap-2.5 rounded-lg border border-slate-200 p-4">
            <legend className="px-1 font-semibold">终测</legend>
            <label className="font-medium text-slate-800"><input type="checkbox" checked={autoFinal} onChange={(event) => {
              const checked = event.target.checked;
              setAutoFinal(checked);
              persistPrefs({ ui: { autoFinal: checked } });
            }} /> 启用自动终测</label>
            {autoFinal && (
              <div className="grid gap-1.5 pl-5 text-sm text-slate-700" role="radiogroup" aria-label="全自动终测方式">
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="auto-final-mode" checked={autoFinalMode === 'smart'} onChange={() => {
                    setAutoFinalMode('smart');
                    persistPrefs({ ui: { autoFinalMode: 'smart' } });
                  }} />
                  <span><b>智能合规（推荐）</b>：6 个 PK 测 QP + 仅 AVG 余量 &lt; {displayScan.warningDb ?? 6} dB 临界点补测真实 AVG</span>
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="auto-final-mode" checked={autoFinalMode === 'all'} onChange={() => {
                    setAutoFinalMode('all');
                    persistPrefs({ ui: { autoFinalMode: 'all' } });
                  }} />
                  <span><b>12 点全测</b>：6 个 PK 测 QP + 6 个 AVG 全测真实 AVG（严格认证模式）</span>
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="auto-final-mode" checked={autoFinalMode === 'none'} onChange={() => {
                    setAutoFinalMode('none');
                    persistPrefs({ ui: { autoFinalMode: 'none' } });
                  }} />
                  <span><b>仅测 6 个 QP</b>：6 个 PK 测 QP，6 个 AVG 沿用预扫值（快速摸底）</span>
                </label>
              </div>
            )}
            <p className="m-0 text-xs text-slate-600">每相严格选出 6 个代表频点（6 个 PK + 6 个 AVG 共 12 点），按所选方式自动终测并逐相保存。扫描参数、限值、接收机和公司信息沿用上次设定。</p>
          </fieldset>
          {autoError && <p role="alert" className="text-red-700">{autoError}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn ghost" onClick={() => { setAutoError(''); setAutoOpen(false); }}>取消</button>
            <button className="btn primary" disabled={!configReady || receiverRunning || Boolean(receiverBusy) || archiveSaving} onClick={() => {
              const lines = autoPhases.includes(autoLines) ? [autoLines] : autoPhases;
              const showError = (error: string) => { setAutoError(error); setAutoOpen(true); };
              setAutoOpen(false);
              setAutoError('');
              void runMacro({ id: 'home-auto', name: '全自动测试', lines: lines.join(','), strategy: 'auto_seg',
                margin: displayScan.warningDb ?? 6, ranges: [], qp: autoFinal, avg: true, readOnly: false,
                autoSave: true, quickAuto: true, finalAvgMode: autoFinalMode }, showError).then(error => { if (error) showError(error); });
            }}>开始全自动测试</button>
          </div>
        </div>
      </dialog>}
      {autoRunning && receiverJob && macroProgress && <dialog
        ref={(element) => { if (element && !element.open) element.showModal(); }}
        onCancel={(event) => event.preventDefault()}
        className="fixed inset-0 m-auto w-[min(29rem,calc(100%-2rem))] rounded-xl p-0 shadow-xl backdrop:bg-slate-900/30"
        aria-labelledby="auto-running-title">
        <div className="panel grid gap-3 p-5">
          <h2 id="auto-running-title" className="text-lg font-semibold">正在全自动测试</h2>
          <div role="status" className="grid gap-2 text-sm tabular-nums">
            <div>{macroProgress.line} · 第 {macroProgress.lineIndex + 1}/{macroProgress.lineCount} 条相线 · {macroStageLabel}</div>
            {macroProgress.stage === 'scanning' && <div>预扫 {receiverJob.received} / {receiverJob.total} 点</div>}
            {macroProgress.stage === 'final' && <div>
              已终测 {macroProgress.finalCompleted ?? 0} / {macroProgress.finalTotal ?? 0} 点
              {macroFinalProgress && <> · {macroFinalProgress.stage === 'san' ? '寻峰' : '读点'} {formatFreqCompact(macroFinalProgress.peakHz ?? macroFinalProgress.targetFreqHz)}</>}
            </div>}
            {macroFinalProgress?.stage === 'rec' && <div>
              最大保持（dBμV） · {macroFinalProgress.detectors.map((detector) =>
                `${detector} ${macroFinalProgress.maxHold[detector]?.toFixed(2) ?? '—'}`).join(' / ')}
            </div>}
            {macroProgress.control === 'pausing' && <div>等待当前{macroProgress.stage === 'scanning' ? '预扫' : '操作'}完成后暂停</div>}
            {macroProgress.control === 'paused' && <div>已暂停</div>}
            {autoStopping && <div>正在停止</div>}
          </div>
          {receiverError && <p role="alert" className="text-rose-700">{receiverError}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn" disabled={Boolean(receiverBusy) || autoStopping}
              onClick={() => void receiverCommand('macro-control', { jobId: receiverJob.id, action: autoPaused ? 'resume' : 'pause' })}>
              {autoPaused ? '继续' : '暂停'}
            </button>
            <button type="button" className="btn danger-ghost" disabled={Boolean(receiverBusy) || autoStopping}
              onClick={() => void receiverCommand('stop')}>停止</button>
          </div>
        </div>
      </dialog>}
      {waveformEditPwdOpen && (
        <WaveformEditPasswordDialog
          onUnlock={() => {
            setWaveformEditPwdOpen(false);
            setWaveformEditOpen(true);
            if (!editOriginDataset && baseDataset.length > 0) {
              setEditOriginDataset(cloneSweepDataset(editedDataset ?? baseDataset));
            }
          }}
          onClose={() => setWaveformEditPwdOpen(false)}
        />
      )}
      {waveformChangePwdOpen && (
        <WaveformChangePasswordDialog
          onDone={(msg) => {
            setWaveformChangePwdOpen(false);
            setArchiveSaveMessage(msg);
          }}
          onClose={() => setWaveformChangePwdOpen(false)}
        />
      )}
      {receiverErrorPopup && (
        <dialog
          ref={(element) => { if (element && !element.open) element.showModal(); }}
          onCancel={() => setReceiverErrorPopup(null)}
          className="fixed inset-0 z-50 m-auto w-[min(29rem,calc(100%-2rem))] rounded-xl p-0 shadow-xl backdrop:bg-slate-900/35"
          aria-labelledby="receiver-error-popup-title"
        >
          <div className="panel grid gap-3 p-5">
            <div className="flex items-center justify-between gap-2">
              <b id="receiver-error-popup-title" className="text-[15px] text-rose-700">接收机异常提示</b>
              <button
                type="button"
                className="btn tiny ghost"
                aria-label="关闭报错提示"
                onClick={() => setReceiverErrorPopup(null)}
              >
                ×
              </button>
            </div>
            <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs leading-relaxed text-rose-800 break-words">
              {receiverErrorPopup}
            </div>
            <p className="text-xs text-slate-500">
              完整错误信息已保留在「设置 → 接收机连接」页面，可随时查看或重新连接。
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  setReceiverErrorPopup(null);
                  setActiveView('ceTools');
                }}
              >
                前往设置
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => setReceiverErrorPopup(null)}
              >
                我知道了
              </button>
            </div>
          </div>
        </dialog>
      )}
      {autoDone > 0 && <dialog ref={(element) => { if (element && !element.open) element.showModal(); }}
        onCancel={() => setAutoDone(0)}
        className="fixed inset-0 m-auto w-[min(26rem,calc(100%-2rem))] rounded-xl p-0 shadow-xl backdrop:bg-slate-900/40"
        aria-label="全自动测试结束">
        <div className="panel grid gap-3 p-5">
          <b className="text-lg">全自动测试结束</b>
          <p>已保存 {autoDone} 条相线记录。</p>
          <button className="btn primary justify-self-end" onClick={() => setAutoDone(0)}>确定</button>
        </div>
      </dialog>}
      {draftAction && <dialog ref={(element) => { if (element && !element.open) element.showModal(); }}
        onCancel={(event) => { event.preventDefault(); if (!archiveSaving) setDraftAction(null); }}
        className="fixed inset-0 z-50 m-auto rounded-xl shadow-xl backdrop:bg-slate-900/40" aria-label="数据尚未保存">
        <div className="panel grid gap-3 p-4">
          <b>数据尚未保存</b><p>是否保存当前记录的改动？</p>
          {archiveSaveMessage && <p role="status">{archiveSaveMessage}</p>}
          <div className="flex gap-2">
            <button className="btn primary" disabled={archiveSaving} onClick={async () => {
              const next = draftAction;
              if (await saveWorkbenchRecord(false, () => { setDraftAction(null); next(); })) {
                setDraftAction(null); next();
              }
            }}>保存</button>
            <button className="btn ghost" disabled={archiveSaving} onClick={() => {
              setDraftAction(null);
              if (mode === 'archive') handleSelectArchiveRecord(archiveRecordIndex);
              draftAction();
            }}>不保存</button>
            <button className="btn ghost" disabled={archiveSaving} onClick={() => setDraftAction(null)}>继续编辑</button>
          </div>
        </div>
      </dialog>}
      {partialSaveConfirm && <dialog ref={(element) => { if (element && !element.open) element.showModal(); }}
        onCancel={(event) => { event.preventDefault(); if (!archiveSaving) setPartialSaveConfirm(null); }}
        className="fixed inset-0 z-50 m-auto w-[min(28rem,calc(100%-2rem))] rounded-xl p-0 shadow-xl backdrop:bg-slate-900/40" aria-label="确认保存未扫完数据">
        <div className="panel grid gap-3 p-4">
          <b className="text-amber-700">确认保存未扫完数据？</b>
          <p className="m-0 text-[13px] leading-relaxed text-slate-700">
            当前预扫仅完成 <b>{partialSaveConfirm.pct}%</b>（已采集 {partialSaveConfirm.received} / {partialSaveConfirm.total} 点），尚未覆盖完整频段。
            未扫完记录仅建议用于摸底整改对比，不适用于正式客户报告。确定仍要保存为「未测完 (PARTIAL)」记录吗？
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" autoFocus className="btn ghost" disabled={archiveSaving}
              onClick={() => setPartialSaveConfirm(null)}>取消</button>
            <button type="button" className="btn danger-ghost" disabled={archiveSaving} onClick={async () => {
              const after = partialSaveConfirm.after;
              setPartialSaveConfirm(null);
              if (await saveWorkbenchRecord(true, after)) after?.();
            }}>仍要保存</button>
          </div>
        </div>
      </dialog>}
      {configOpen && configReady && <ConfigureDialog config={workbenchConfig} save={saveWorkbenchConfig} onClose={() => setConfigOpen(false)}
        onFactors={() => setActiveView('ceFactors')} currentLine={eutInfo.line}
        receiverUnavailable={receiverRunning || receiverBusy ? '请等待接收机当前操作结束。' :
          !receiverState.identity ? '请先在设置中连接接收机。' :
          workbenchConfig.receiver.model === 'ESCI' ? 'ESCI 扫描表下发待实机验证。' :
          workbenchConfig.receiver.transport === 'serial' ? '扫描表下发请使用 VISA/GPIB。' : ''}
        applyScanTable={simulationEnabled ? undefined : async (scanTableId) => {
          const result = await receiverCommand('apply-scan-table', { scanTableId }, true);
          if (!result?.appliedScanTable) throw new Error('接收机当前不可下发，请核对连接状态后重试。');
          return result.appliedScanTable;
        }} />}
    </div>
  );
}

export default App;
