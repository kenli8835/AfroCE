import { formatFreqCompact } from '../domain/format';
import type {
  Detector,
  FrequencyRange,
  ScaleMode,
  TraceVisibility,
  Viewport,
} from '../domain/types';

export interface ChartControlsProps {
  readonly scaleMode: ScaleMode;
  readonly visibility: TraceVisibility;
  readonly activeDetector: Detector;
  readonly viewport: Viewport;
  readonly activeRange: FrequencyRange | null;
  readonly qpMissing?: boolean;
  readonly onScaleModeChange: (mode: ScaleMode) => void;
  readonly onToggleVisibility: (key: keyof TraceVisibility) => void;
  readonly onDetectorChange: (det: Detector) => void;
  readonly onResetViewport: () => void;
  readonly onClearRange: () => void;
}

const TRACE_ITEMS: Array<{
  readonly key: keyof TraceVisibility;
  readonly label: string;
  readonly dotClass: string;
}> = [
  { key: 'pk', label: 'PK 峰值', dotClass: 'bg-blue-700' },
  { key: 'avg', label: 'AVG 平均值', dotClass: 'bg-sky-600' },
  { key: 'qp', label: 'QP 准峰值', dotClass: 'bg-purple-600' },
  { key: 'limitA', label: '限值 A', dotClass: 'bg-red-600' },
  { key: 'limitB', label: '限值 B', dotClass: 'bg-green-600' },
];

const DETECTORS: readonly Detector[] = ['PK', 'AVG', 'QP'];

export function ChartControls(props: ChartControlsProps) {
  const {
    scaleMode,
    visibility,
    activeDetector,
    viewport,
    activeRange,
    qpMissing = false,
    onScaleModeChange,
    onToggleVisibility,
    onDetectorChange,
    onResetViewport,
    onClearRange,
  } = props;

  return (
    <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-4 py-2 shadow-xs">
      <div className="flex flex-wrap items-center gap-3">
        <div className="inline-flex rounded-md border border-slate-300 bg-slate-100 p-0.5">
          {(['LOG', 'LIN'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              data-testid={`btn-scale-${mode.toLowerCase()}`}
              aria-pressed={scaleMode === mode}
              onClick={() => onScaleModeChange(mode)}
              className={`rounded px-2.5 py-1 text-xs font-semibold transition ${
                scaleMode === mode
                  ? 'bg-white text-teal-800 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {mode}
            </button>
          ))}
        </div>

        <div className="h-4 w-px bg-slate-200" />

        <div className="flex flex-wrap items-center gap-1.5">
          {TRACE_ITEMS.map((item) => {
            const active = visibility[item.key];
            return (
              <button
                key={item.key}
                type="button"
                data-testid={`toggle-${item.key}`}
                aria-pressed={active}
                onClick={() => onToggleVisibility(item.key)}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition ${
                  active
                    ? 'border-slate-300 bg-slate-50 text-slate-900'
                    : 'border-slate-200 bg-white text-slate-400 line-through'
                }`}
              >
                <span
                  className={`inline-block h-2 w-2 rounded-full ${
                    active ? item.dotClass : 'bg-slate-300'
                  }`}
                />
                {item.key === 'qp' && qpMissing ? 'QP 准峰值 (缺失)' : item.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex items-center gap-1.5 text-xs text-slate-600">
          <span>标点检波器</span>
          <div className="inline-flex rounded-md border border-slate-300 bg-slate-100 p-0.5">
            {DETECTORS.map((det) => (
              <button
                key={det}
                type="button"
                data-testid={`btn-det-${det.toLowerCase()}`}
                onClick={() => onDetectorChange(det)}
                className={`rounded px-2 py-0.5 text-xs font-semibold transition ${
                  activeDetector === det
                    ? 'bg-teal-700 text-white'
                    : 'text-slate-700 hover:text-slate-950'
                }`}
              >
                {det}
              </button>
            ))}
          </div>
        </div>

        <span
          data-testid="viewport-span"
          className="rounded border border-slate-200 bg-slate-50 px-2 py-1 font-mono text-[11px] text-slate-700 tabular-nums"
        >
          视窗 {formatFreqCompact(viewport.fMinHz)} – {formatFreqCompact(viewport.fMaxHz)}
        </span>

        <button
          type="button"
          data-testid="btn-reset-zoom"
          onClick={onResetViewport}
          className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
        >
          重置缩放
        </button>

        {activeRange && (
          <button
            type="button"
            data-testid="btn-clear-range"
            onClick={onClearRange}
            className="inline-flex items-center gap-1 rounded-md border border-teal-300 bg-teal-50 px-2.5 py-1 text-xs font-medium text-teal-800 hover:bg-teal-100"
          >
            <span>
              选区 {formatFreqCompact(activeRange.startHz)}–{formatFreqCompact(activeRange.endHz)}
            </span>
            <span className="font-bold">×</span>
          </button>
        )}
      </div>
    </section>
  );
}
