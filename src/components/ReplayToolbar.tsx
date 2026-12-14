import type { ReactNode } from 'react';
import { formatFreqHz } from '../domain/format';
import type { ReplayState } from '../domain/replayEngine';

export interface ReplayToolbarProps {
  readonly modeOptions: ReactNode;
  readonly replay: ReplayState;
  readonly onStart: () => void;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onReset: () => void;
  readonly onBatchSizeChange: (batchSize: number) => void;
}

const STATUS_META: Record<
  ReplayState['status'],
  { readonly label: string; readonly cls: string }
> = {
  idle: { label: '待机', cls: 'std-badge std-badge--nopdf' },
  running: { label: '回放中', cls: 'std-badge std-badge--ok' },
  paused: { label: '已暂停', cls: 'std-badge std-badge--warn' },
  completed: { label: '已完成', cls: 'std-badge std-badge--fam' },
};

const BATCH_OPTIONS = [100, 400, 1000] as const;

export function ReplayToolbar(props: ReplayToolbarProps) {
  const { replay, modeOptions, onStart, onPause, onResume, onReset, onBatchSizeChange } = props;
  const pct =
    replay.totalPoints > 0
      ? Math.min(100, Math.round((replay.receivedCount / replay.totalPoints) * 100))
      : 0;
  const meta = STATUS_META[replay.status];

  return (
    <aside className="panel ce-ctrl-dock" aria-label="测试控制区">
      <div className="ce-ctrl-top">
        <div className="ce-ctrl-row2">
          <button
            type="button"
            data-testid="btn-start"
            onClick={onStart}
            disabled={replay.status === 'running' || replay.status === 'paused'}
            className="btn primary tiny ce-ctrl-btn-lg"
            title="开始离线回放"
          >
            ▶ 开始预扫 <small>F5</small>
          </button>
          <button
            type="button"
            disabled
            className="btn tiny ce-ctrl-btn-dark"
            title="全自动流程暂缓（后续阶段开放）"
          >
            ▶▶ 全自动 <small>F6</small>
          </button>
        </div>

        <div className="ce-ctrl-row2">
          <button type="button" className="btn tiny ghost" data-testid={replay.status === 'paused' ? "btn-resume" : "btn-pause"}
            disabled={replay.status !== 'running' && replay.status !== 'paused'} onClick={replay.status === 'paused' ? onResume : onPause}>
            {replay.status === 'paused' ? '▶ 继续' : '⏸ 暂停'}
          </button>
          <button type="button" className="btn tiny danger-ghost" data-testid="btn-stop"
            onClick={onReset} disabled={replay.status !== 'running' && replay.status !== 'paused'}>
            ⏹ 停止 <small>Esc</small>
          </button>
        </div>

        <div className="ce-ctrl-prog">
          <div className="ce-ctrl-prog-hd">
            <span data-testid="received-count">
              {replay.status === 'idle' ? '离线模拟就绪' : `已接收 ${formatFreqHz(replay.receivedCount)} / ${formatFreqHz(replay.totalPoints)} 点`}
            </span>
            <b>{pct}%</b>
          </div>
          <div className="ce-ctrl-prog-bar">
            <div className="ce-ctrl-prog-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      </div>

      <details className="ce-sim-options">
        <summary>模拟选项</summary>
        <div className="ce-sim-options-panel">
          {modeOptions}
          <div className="flex items-center justify-between gap-1 rounded border border-slate-200 bg-slate-50 px-1.5 py-1 text-[11px]">
          <select
            data-testid="select-batch-size"
            value={replay.batchSize}
            onChange={(e) => onBatchSizeChange(Number(e.target.value))}
            className="h-5 rounded border border-slate-300 bg-white px-1 text-[11px] font-medium text-slate-800"
          >
            {BATCH_OPTIONS.map((opt) => (
              <option key={opt} value={opt}>
                {opt} 点/批
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="btn-reset"
            onClick={onReset}
            className="h-5 rounded border border-slate-300 bg-white px-2 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
          >
            重置
          </button>
          <span data-testid="replay-status" className={meta.cls}>
            {meta.label}
          </span>
        </div>
        </div>
      </details>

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
          className="btn tiny ghost"
          disabled
          title="保存档案暂缓（下一阶段开放）"
        >
          💾 保存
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
  );
}
