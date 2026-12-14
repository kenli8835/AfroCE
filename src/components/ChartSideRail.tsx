import { useState } from 'react';
import { DEFAULT_CHART_COLORS, type ChartColors, type ComparisonTrace, type LimitLineStyle } from '../canvas/waveformRenderer';
import type { Detector, TraceVisibility } from '../domain/types';

export interface ChartSideRailProps {
  readonly visibility: TraceVisibility;
  readonly activeDetector: Detector;
  readonly limitLineStyle: LimitLineStyle;
  readonly qpMissing?: boolean;
  readonly missingLimitA?: boolean;
  readonly missingLimitB?: boolean;
  readonly readOnlyMarkers?: boolean;
  readonly markerCount: number;
  readonly comparisonTraces?: readonly ComparisonTrace[];
  readonly colors?: ChartColors;
  readonly canCapture?: boolean;
  readonly onTraceTools?: () => void;
  readonly onColors?: () => void;
  readonly onChangeComparison?: (index: number, changes: Partial<Pick<ComparisonTrace, 'enabled' | 'color' | 'style'>>) => void;
  readonly onToggleVisibility: (key: keyof TraceVisibility) => void;
  readonly onDetectorChange: (det: Detector) => void;
  readonly onLimitLineStyleChange: (style: LimitLineStyle) => void;
  readonly onClearMarkers: () => void;
  readonly onAutoMark?: (detectors: readonly Detector[]) => void;
  readonly autoMarkTarget?: 'pk_avg' | 'pk' | 'avg';
  readonly onAutoMarkTargetChange?: (target: 'pk_avg' | 'pk' | 'avg') => void;
}

const DETECTORS: readonly Detector[] = ['PK', 'AVG', 'QP'];

const TRACE_MEMS = [
  { id: 'T1', color: '#64748b' },
  { id: 'T2', color: '#0891b2' },
  { id: 'T3', color: '#b45309' },
] as const;

export function ChartSideRail(props: ChartSideRailProps) {
  const {
    visibility,
    activeDetector,
    limitLineStyle,
    qpMissing = false,
    missingLimitA = false,
    missingLimitB = false,
    readOnlyMarkers = false,
    markerCount,
    comparisonTraces,
    colors = DEFAULT_CHART_COLORS,
    onChangeComparison,
    onToggleVisibility,
    onDetectorChange,
    onLimitLineStyleChange,
    onClearMarkers,
    onAutoMark,
    autoMarkTarget,
    onAutoMarkTargetChange,
  } = props;
  const [localAutoTarget, setLocalAutoTarget] = useState<'pk_avg' | 'pk' | 'avg'>('pk_avg');
  const autoTarget = autoMarkTarget ?? localAutoTarget;
  const setAutoTarget = (next: 'pk_avg' | 'pk' | 'avg') => {
    setLocalAutoTarget(next);
    onAutoMarkTargetChange?.(next);
  };

  return (
    <aside
      className="ce-chart-rail"
      data-testid="chart-side-rail"
      aria-label="曲线、限值、标点与对照迹线控制"
    >
      <div className="ce-rail-sec">
        <div className="ce-rail-h">
          <span>显示曲线</span>
          <small>迹线</small>
        </div>
        <label className="ce-rail-chk">
          <input
            type="checkbox"
            data-testid="toggle-pk"
            aria-pressed={visibility.pk}
            checked={visibility.pk}
            onChange={() => onToggleVisibility('pk')}
          />
          <i className="ce-dot-sq" style={{ background: colors.pk }} />
          <span>PK 峰值</span>
        </label>
        <label className="ce-rail-chk">
          <input
            type="checkbox"
            data-testid="toggle-avg"
            aria-pressed={visibility.avg}
            checked={visibility.avg}
            onChange={() => onToggleVisibility('avg')}
          />
          <i className="ce-dot-sq" style={{ background: colors.avg }} />
          <span>AVG 均值</span>
        </label>
        <label className="ce-rail-chk">
          <input
            type="checkbox"
            data-testid="toggle-qp"
            aria-pressed={visibility.qp}
            checked={visibility.qp}
            onChange={() => onToggleVisibility('qp')}
          />
          <i className="ce-dot-rd" style={{ background: colors.qp }} />
          <span>
            QP 准峰值{qpMissing ? ' (缺)' : ''}
          </span>
        </label>
      </div>

      <div className="ce-rail-sec">
        <div className="ce-rail-h">
          <span>显示限值</span>
        </div>
        <label className="ce-rail-chk">
          <input
            type="checkbox"
            data-testid="toggle-limitA"
            aria-pressed={visibility.limitA}
            checked={visibility.limitA}
            onChange={() => onToggleVisibility('limitA')}
          />
          <i className="ce-dot-ln" style={{ background: colors.limitA }} />
          <span>
            LimA (QP){missingLimitA ? ' (缺)' : ''}
          </span>
        </label>
        <label className="ce-rail-chk">
          <input
            type="checkbox"
            data-testid="toggle-limitB"
            aria-pressed={visibility.limitB}
            checked={visibility.limitB}
            onChange={() => onToggleVisibility('limitB')}
          />
          <i className="ce-dot-ln" style={{ background: colors.limitB }} />
          <span>
            LimB (AVG){missingLimitB ? ' (缺)' : ''}
          </span>
        </label>
        <select
          className="ce-rail-sel"
          aria-label="限值线型"
          title="限值线型：两条实线 / 两条虚线 / LimA实 LimB虚"
          value={limitLineStyle}
          onChange={(e) => onLimitLineStyleChange(e.target.value as LimitLineStyle)}
        >
          <option value="solid">限值：双实线</option>
          <option value="dashed">限值：双虚线</option>
          <option value="mixed">LimA实 / LimB虚</option>
        </select>
      </div>

      <div className="ce-rail-sec">
        <div className="ce-rail-h">
          <span>Mark 目标</span>
        </div>
        <div className="ce-mk-grp" role="group" aria-label="选择打Mark吸附哪条曲线">
          <div className="ce-mk-seg">
            {DETECTORS.map((det) => (
              <button
                key={det}
                type="button"
                data-testid={`btn-det-${det.toLowerCase()}`}
                onClick={() => onDetectorChange(det)}
                className={`ce-mk-btn ${activeDetector === det ? 'is-on' : ''}`}
              >
                {det}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="ce-mk-btn"
            disabled={!onAutoMark}
            title="按频段挑选余量最小的原始点"
            onClick={() => onAutoMark?.(autoTarget === 'pk' ? ['PK'] : autoTarget === 'avg' ? ['AVG'] : ['PK', 'AVG'])}
          >
            自动标点
          </button>
          <select
            className="ce-rail-sel"
            aria-label="自动标点目标"
            disabled={!onAutoMark}
            value={autoTarget}
            onChange={(event) => setAutoTarget(event.target.value as 'pk_avg' | 'pk' | 'avg')}
          >
            <option value="pk_avg">PK + AVG</option>
            <option value="pk">PK</option>
            <option value="avg">AVG</option>
          </select>
          <button
            type="button"
            data-testid="btn-clear-markers"
            onClick={onClearMarkers}
            disabled={readOnlyMarkers || markerCount === 0}
            className="ce-mk-btn ce-mk-btn-muted"
            title={readOnlyMarkers ? '只读旧档不可清除标点' : '清除当前全部标点'}
          >
            清除标点
          </button>
        </div>
      </div>

      <div className="ce-rail-sec">
        <div className="ce-rail-h">
          <span>对照迹线</span>
        </div>
        <div className="ce-tmem-grid">
          {TRACE_MEMS.map((m, index) => {
            const trace = comparisonTraces?.[index];
            return <div key={m.id} className="ce-tmem-row">
              <label className="ce-tmem-mini" title={trace?.label || '勾选锁定当前迹线，或从档案载入'}>
                <input type="checkbox" data-testid={'compare-' + m.id} checked={trace?.enabled ?? false}
                  disabled={!trace?.freqHz.length && !props.canCapture} onChange={(event) => onChangeComparison?.(index, { enabled: event.target.checked })} />
                <span>{m.id}</span>
              </label>
              <input type="color" value={trace?.color ?? m.color} aria-label={m.id + ' 颜色'}
                disabled={!onChangeComparison} onChange={(event) => onChangeComparison?.(index, { color: event.target.value })} />
              <select aria-label={m.id + ' 线型'} disabled={!onChangeComparison} value={trace?.style ?? 'solid'}
                onChange={(event) => onChangeComparison?.(index, { style: event.target.value as ComparisonTrace['style'] })}>
                <option value="solid">实线</option><option value="dashed">虚线</option><option value="dotted">点线</option>
              </select>
            </div>;
          })}
        </div>
        <div className="ce-rail-subacts">
          <button
            type="button"
            className="ce-mk-btn"
            onClick={props.onTraceTools}
            disabled={!props.onTraceTools}
            title="T1–T3 迹线缓存与数学运算"
          >
            迹线
          </button>
          <button
            type="button"
            className="ce-mk-btn"
            onClick={props.onColors}
            disabled={!props.onColors}
            title="设置波形颜色"
          >
            配色
          </button>
        </div>
      </div>
    </aside>
  );
}
