import type { EutEnvironment } from '../services/finalClient';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LimitLineStyle } from '../canvas/waveformRenderer';
import { formatFreqCompact, formatFreqHz } from '../domain/format';
import type {
  Detector,
  LimitSpec,
  MarkerRecord,
  ScaleMode,
  SweepDataset,
  TraceVisibility,
  Viewport,
} from '../domain/types';
import { clamp, DEFAULT_VIEWPORT, zoomViewportAtX } from '../domain/viewport';
import type { SimRecordWaveformDto } from '../services/finalClient';
import {
  decodeBase64ToSweepDataset,
  validateLimitSpecSnapshot,
  validateMarkersSnapshot,
} from '../services/waveformCodec';
import { ChartSideRail } from './ChartSideRail';
import { MarkerTable, type EutDisplayInfo } from './MarkerTable';
import { WaveformCanvas, type MarkRangeWindow } from './WaveformCanvas';

export interface ReplayWaveformDebugApi {
  getMeta: () => {
    recordId: string;
    isSimulated: boolean;
    sourceMode: string;
    pointCount: number;
    totalPoints: number;
    prescanStatus: string;
    prescanComplete: boolean;
    hasPk: boolean;
    hasAvg: boolean;
    hasQp: boolean;
    storedBytes: number;
    firstRenderMs: number;
  };
  getLimitSpec: () => LimitSpec;
  getMarkers: () => readonly MarkerRecord[];
  getSlice: (fromIndex: number, count: number) => {
    freqHz: number[];
    pk: Array<number | null>;
    avg: Array<number | null>;
    qp: Array<number | null>;
  };
}

declare global {
  interface Window {
    __CE_REPLAY_WAVEFORM_DEBUG__?: ReplayWaveformDebugApi;
  }
}

export interface SimWaveformReplayPanelProps {
  readonly waveform: SimRecordWaveformDto;
  readonly eutCustomer?: string;
  readonly eutEnvironment?: EutEnvironment;
  readonly eutProduct: string;
  readonly eutModel: string;
  readonly eutLine: string;
  readonly eutNote: string;
  readonly onBackToDetail: () => void;
}

export function SimWaveformReplayPanel(props: SimWaveformReplayPanelProps) {
  const { waveform, eutCustomer, eutEnvironment, eutProduct, eutModel, eutLine, eutNote, onBackToDetail } = props;
  const mountTsRef = useRef(performance.now());
  const firstRenderMsRef = useRef(0);

  const parsedSnapshot = useMemo<{
    ok: true;
    dataset: SweepDataset;
    limitSpec: LimitSpec;
    markers: readonly MarkerRecord[];
  } | {
    ok: false;
    error: string;
    dataset: SweepDataset;
    limitSpec: LimitSpec;
    markers: readonly MarkerRecord[];
  }>(() => {
    try {
      const ds = decodeBase64ToSweepDataset(waveform.traceB64, waveform.pointCount);
      const spec = validateLimitSpecSnapshot(waveform.limitSpec);
      const mks = validateMarkersSnapshot(waveform.markers, ds.length);
      return { ok: true, dataset: ds, limitSpec: spec, markers: mks };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '历史波形快照损坏，无法解析。',
        dataset: {
          length: 0,
          freqHz: new Float64Array(0),
          pk: new Float64Array(0),
          avg: new Float64Array(0),
          qp: new Float64Array(0),
        },
        limitSpec: { id: 'corrupted', name: '损坏限值', labelA: 'A', labelB: 'B', segments: [] },
        markers: [],
      };
    }
  }, [waveform]);

  const dataset = parsedSnapshot.dataset;
  const limitSpec = parsedSnapshot.limitSpec;
  const markers = parsedSnapshot.markers;

  const defaultViewport: Viewport = useMemo(() => {
    const fMin = dataset.freqHz[0] ?? DEFAULT_VIEWPORT.fMinHz;
    const fMax = dataset.freqHz[dataset.length - 1] ?? DEFAULT_VIEWPORT.fMaxHz;
    return {
      fMinHz: fMin,
      fMaxHz: fMax > fMin ? fMax : DEFAULT_VIEWPORT.fMaxHz,
      yMinDb: DEFAULT_VIEWPORT.yMinDb,
      yMaxDb: DEFAULT_VIEWPORT.yMaxDb,
    };
  }, [dataset]);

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
  const [viewport, setViewport] = useState<Viewport>(defaultViewport);
  const [activeRange, setActiveRange] = useState<MarkRangeWindow | null>(null);
  const [selectedMarkerId, setSelectedMarkerId] = useState<string | null>(
    markers[0]?.id ?? null,
  );
  const [bottomTab, setBottomTab] = useState<'marks' | 'eut'>('marks');
  const [bottomCollapsed, setBottomCollapsed] = useState(false);

  const liveReadoutRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setViewport(defaultViewport);
    setSelectedMarkerId(markers[0]?.id ?? null);
  }, [defaultViewport, markers]);

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => {
      firstRenderMsRef.current = Math.round((performance.now() - mountTsRef.current) * 100) / 100;
    });
    return () => {
      window.cancelAnimationFrame(raf);
      delete window.__CE_REPLAY_WAVEFORM_DEBUG__;
    };
  }, [waveform.recordId]);

  const handleToggleVisibility = useCallback((key: keyof TraceVisibility) => {
    setVisibility((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleAdjustRl = useCallback((deltaDb: number) => {
    setViewport((prev) => {
      const span = Math.max(40, prev.yMaxDb - prev.yMinDb);
      const nextMax = clamp(prev.yMaxDb + deltaDb, 50, 120);
      return { ...prev, yMaxDb: nextMax, yMinDb: nextMax - span };
    });
  }, []);

  const handleZoomStep = useCallback(
    (factor: number) => {
      setViewport((prev) => zoomViewportAtX(prev, scaleMode, 0.5, factor));
    },
    [scaleMode],
  );

  const eutInfo: EutDisplayInfo = useMemo(
    () => ({
      customer: eutCustomer ?? '',
      product: eutProduct,
      model: eutModel,
      formatName: eutEnvironment?.formatName ?? '',
      voltage: eutEnvironment?.voltage ?? '',
      line: eutLine || 'L1',
      operator: eutEnvironment?.operator ?? '',
      site: eutEnvironment?.site ?? '',
      temp: eutEnvironment?.temp ?? '',
      humidity: eutEnvironment?.humidity ?? '',
      airPress: eutEnvironment?.airPress ?? '',
      note: eutNote,
    }),
    [eutCustomer, eutEnvironment, eutProduct, eutModel, eutLine, eutNote],
  );

  window.__CE_REPLAY_WAVEFORM_DEBUG__ = {
    getMeta: () => ({
      recordId: waveform.recordId,
      isSimulated: waveform.isSimulated,
      sourceMode: waveform.sourceMode,
      pointCount: waveform.pointCount,
      totalPoints: waveform.totalPoints,
      prescanStatus: waveform.prescanStatus,
      prescanComplete: waveform.prescanComplete,
      hasPk: waveform.hasPk,
      hasAvg: waveform.hasAvg,
      hasQp: waveform.hasQp,
      storedBytes: waveform.storedBytes,
      firstRenderMs: firstRenderMsRef.current,
    }),
    getLimitSpec: () => limitSpec,
    getMarkers: () => markers,
    getSlice: (fromIndex: number, count: number) => {
      const start = Math.max(0, fromIndex);
      const end = Math.min(dataset.length, start + Math.max(0, count));
      const toNullable = (arr: Float64Array) =>
        Array.from(arr.subarray(start, end), (v) => (Number.isFinite(v) ? v : null));
      return {
        freqHz: Array.from(dataset.freqHz.subarray(start, end)),
        pk: toNullable(dataset.pk),
        avg: toNullable(dataset.avg),
        qp: toNullable(dataset.qp),
      };
    },
  };

  if (!parsedSnapshot.ok) {
    return (
      <div
        className="flex flex-1 flex-col items-start justify-center gap-3 rounded-lg border border-red-200 bg-red-50 p-5"
        data-testid="waveform-corrupted-error"
      >
        <div className="text-[14px] font-semibold text-red-800">无法打开历史波形快照</div>
        <div className="text-[12px] leading-relaxed text-red-700">
          {parsedSnapshot.error}（原记录已保留，未使用默认限值替代；您可返回查看记录详情或导出 PDF 报告。）
        </div>
        <button
          type="button"
          className="btn tiny ghost"
          data-testid="waveform-back-detail"
          onClick={onBackToDetail}
        >
          ← 返回记录详情
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="waveform-replay-panel">
      {/* 只读回看顶部栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn tiny ghost"
            data-testid="waveform-back-detail"
            onClick={onBackToDetail}
          >
            ← 返回记录详情
          </button>
          <span className="std-badge std-badge--warn" data-testid="waveform-sim-badge">
            模拟测试 · 只读回看
          </span>
          <span
            data-testid="waveform-prescan-status"
            className={`std-badge ${
              waveform.prescanComplete ? 'std-badge--ok' : 'std-badge--warn'
            }`}
          >
            {waveform.prescanComplete ? '预扫已完成' : '预扫未完成'}
          </span>
          <span
            data-testid="waveform-point-summary"
            className="font-mono text-[11.5px] font-semibold text-slate-700 tabular-nums"
          >
            {formatFreqHz(waveform.pointCount)} / {formatFreqHz(waveform.totalPoints)} 点
          </span>
          <span className="text-[11px] text-slate-500">
            {limitSpec.labelA} · {limitSpec.labelB}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="ce-rl-ctl" title="参考电平 RL">
            <span className="ce-rl-lbl">RL</span>
            <b className="ce-rl-val">{Math.round(viewport.yMaxDb)}</b>
            <div className="ce-rl-arrows">
              <button type="button" className="ce-step-btn" onClick={() => handleAdjustRl(10)}>
                ▲
              </button>
              <button type="button" className="ce-step-btn" onClick={() => handleAdjustRl(-10)}>
                ▼
              </button>
            </div>
          </div>

          <div className="ce-scale-seg" role="group" aria-label="频率坐标模式">
            {(['LOG', 'LIN'] as const).map((m) => (
              <button
                key={m}
                type="button"
                data-testid={`replay-btn-scale-${m.toLowerCase()}`}
                aria-pressed={scaleMode === m}
                onClick={() => setScaleMode(m)}
                className="ce-scale-btn"
              >
                {m}
              </button>
            ))}
          </div>

          <div className="ce-zoom-btns">
            <button
              type="button"
              data-testid="replay-btn-zoom-in"
              title="放大"
              onClick={() => handleZoomStep(0.75)}
              className="ce-zm-btn"
            >
              +
            </button>
            <button
              type="button"
              data-testid="replay-btn-zoom-out"
              title="缩小"
              onClick={() => handleZoomStep(1.333)}
              className="ce-zm-btn"
            >
              −
            </button>
            <button
              type="button"
              data-testid="replay-btn-reset-zoom"
              title="重置缩放"
              onClick={() => setViewport(defaultViewport)}
              className="ce-zm-btn"
            >
              ↺
            </button>
          </div>
        </div>
      </div>

      {/* 主波形 + 右侧控制栏 */}
      <div className="panel ce-chart-panel min-h-0 flex-1">
        <div className="ce-chart-stage">
          <WaveformCanvas
            dataset={dataset}
            receivedCount={dataset.length}
            viewport={viewport}
            scaleMode={scaleMode}
            visibility={visibility}
            limitSpec={limitSpec}
            activeDetector={activeDetector}
            markers={markers}
            selectedMarkerId={selectedMarkerId}
            activeRange={activeRange}
            limitLineStyle={limitLineStyle}
            yAxisUnitLabel={eutLine ? `dBμV · ${eutLine}` : undefined}
            liveReadoutRef={liveReadoutRef}
            onViewportChange={setViewport}
            onRangeChange={setActiveRange}
            onPickMarker={() => {
              // 只读回看模式下禁止新增标点
            }}
          />

          <ChartSideRail
            visibility={visibility}
            activeDetector={activeDetector}
            limitLineStyle={limitLineStyle}
            qpMissing={!waveform.hasQp}
            missingLimitA={Boolean(limitSpec.missingLimitA)}
            missingLimitB={Boolean(limitSpec.missingLimitB)}
            readOnlyMarkers={true}
            markerCount={markers.length}
            onToggleVisibility={handleToggleVisibility}
            onDetectorChange={setActiveDetector}
            onLimitLineStyleChange={setLimitLineStyle}
            onClearMarkers={() => {}}
          />
        </div>

        <div className="ce-chart-foot">
          <div ref={liveReadoutRef} data-testid="replay-live-readout" className="ce-live-box">
            鼠标移入波形区查看只读频点、读数与余量
          </div>
          <span data-testid="replay-viewport-span" className="hint ce-zoom-hint tabular-nums">
            视窗 {formatFreqCompact(viewport.fMinHz)} – {formatFreqCompact(viewport.fMaxHz)}
          </span>
          <span className="grow" />
          <span className="std-badge std-badge--nopdf">只读回看</span>
        </div>
      </div>

      {/* 底部标点表（只读联动） */}
      <div style={{ height: bottomCollapsed ? 38 : 176 }} className="shrink-0 overflow-hidden">
        <MarkerTable
          markers={markers}
          selectedMarkerId={selectedMarkerId}
          readOnly={true}
          activeTab={bottomTab}
          collapsed={bottomCollapsed}
          eutInfo={eutInfo}
          finalDetectors="qp_avg"
          finalRunning={false}
          onFinalDetectorsChange={() => {}}
          onTriggerMarkerFinal={() => {}}
          onTabChange={setBottomTab}
          onToggleCollapse={() => setBottomCollapsed((v) => !v)}
          onSelectMarker={setSelectedMarkerId}
          onRemoveMarker={() => {}}
        />
      </div>
    </div>
  );
}
