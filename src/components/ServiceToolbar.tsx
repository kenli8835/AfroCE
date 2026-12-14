import type { ReactNode } from 'react';
import { formatFreqHz } from '../domain/format';
import type { StreamProgressSnapshot } from '../services/prescanClient';
import type { ServiceAction } from '../services/serviceSession';

export interface ServiceToolbarProps {
  readonly modeOptions: ReactNode;
  readonly stream: StreamProgressSnapshot | null;
  readonly batchSize: number;
  readonly failAtPoint: number | null;
  readonly simulateDropAfter: number | null;
  readonly serviceHealthy: boolean | null;
  readonly actionError: string | null;
  readonly busyAction: ServiceAction | null;
  readonly onBatchSizeChange: (batchSize: number) => void;
  readonly onFailAtPointChange: (point: number | null) => void;
  readonly onSimulateDropChange: (batches: number | null) => void;
  readonly onStart: () => void;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onStop: () => void;
  readonly onReset: () => void;
  readonly onSyncStatus: () => void;
}

const BATCH_OPTIONS = [100, 400, 1000] as const;

const STATUS_META: Record<
  StreamProgressSnapshot['status'] | 'idle',
  { readonly label: string; readonly cls: string }
> = {
  idle: { label: '待机', cls: 'std-badge std-badge--nopdf' },
  pending: { label: '启动中', cls: 'std-badge std-badge--fam' },
  running: { label: '预扫中', cls: 'std-badge std-badge--ok' },
  paused: { label: '已暂停', cls: 'std-badge std-badge--warn' },
  completed: { label: '已完成', cls: 'std-badge std-badge--fam' },
  stopped: { label: '已停止', cls: 'std-badge std-badge--nopdf' },
  failed: { label: '采集失败', cls: 'std-badge std-badge--void' },
  'sync-incomplete': { label: '补收失败', cls: 'std-badge std-badge--void' },
  'task-lost': { label: '任务已失效', cls: 'std-badge std-badge--void' },
  'connection-failed': { label: '连接失败', cls: 'std-badge std-badge--void' },
};

export function ServiceToolbar(props: ServiceToolbarProps) {
  const {
    stream,
    modeOptions,
    batchSize,
    failAtPoint,
    simulateDropAfter,
    serviceHealthy,
    actionError,
    busyAction,
    onBatchSizeChange,
    onFailAtPointChange,
    onSimulateDropChange,
    onStart,
    onPause,
    onResume,
    onStop,
    onReset,
    onSyncStatus,
  } = props;

  const status = stream?.status ?? 'idle';
  const statusMeta = STATUS_META[status];
  const receivedCount = stream?.receivedCount ?? 0;
  const totalPoints = stream?.totalPoints ?? 20000;
  const pct =
    totalPoints > 0 ? Math.min(100, Math.round((receivedCount / totalPoints) * 100)) : 0;

  const isBusy = busyAction !== null;
  const isRunning = status === 'running';
  const isPaused = status === 'paused';
  const needsStatusCheck = status === 'sync-incomplete' || status === 'connection-failed';
  const isSyncIncomplete = status === 'sync-incomplete';
  const canStart =
    !isBusy &&
    (status === 'idle' ||
      status === 'completed' ||
      status === 'stopped' ||
      status === 'failed' ||
      status === 'task-lost' ||
      status === 'connection-failed');
  const canStop = !isBusy && (isRunning || isPaused || isSyncIncomplete);

  const bannerText = actionError ?? stream?.notice ?? null;
  const isErrorBanner =
    Boolean(actionError) ||
    status === 'failed' ||
    status === 'task-lost' ||
    status === 'connection-failed' ||
    status === 'sync-incomplete';

  return (
    <aside className="panel ce-ctrl-dock" aria-label="测试控制区">
      <div className="ce-ctrl-top">
        <div className="ce-ctrl-row2">
          <button
            type="button"
            data-testid="svc-btn-start"
            onClick={onStart}
            disabled={!canStart}
            className="btn primary tiny ce-ctrl-btn-lg"
            title="向本地 FastAPI 服务发起模拟预扫"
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
          <button type="button" className="btn tiny ghost" data-testid={isPaused ? "svc-btn-resume" : "svc-btn-pause"}
            disabled={isBusy || (!isRunning && !isPaused)} onClick={isPaused ? onResume : onPause}>
            {isPaused ? '▶ 继续' : '⏸ 暂停'}
          </button>
          <button type="button" className="btn tiny danger-ghost" data-testid="svc-btn-stop"
            onClick={onStop} disabled={!canStop}>
            ⏹ 停止 <small>Esc</small>
          </button>
        </div>

        <div className="ce-ctrl-prog">
          <div className="ce-ctrl-prog-hd">
            <span data-testid="svc-received-count">
              {status === 'idle' ? '模拟预扫就绪' : `已接收 ${formatFreqHz(receivedCount)} / ${formatFreqHz(totalPoints)} 点`}
            </span>
            <b>{pct}%</b>
          </div>
          <div className="ce-ctrl-prog-bar">
            <div className="ce-ctrl-prog-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>

        {bannerText && (
          <div
            data-testid="svc-notice-banner"
            title={bannerText}
            className={`truncate rounded border px-1.5 py-0.5 text-[10px] font-medium ${
              isErrorBanner
                ? 'border-red-200 bg-red-50 text-red-700'
                : 'border-amber-200 bg-amber-50 text-amber-800'
            }`}
          >
            {bannerText}
          </div>
        )}
        {needsStatusCheck && stream && <button className="btn tiny ghost" type="button"
          disabled={isBusy} onClick={onSyncStatus}>核对状态</button>}
      </div>

      <details className="ce-sim-options">
        <summary>模拟选项</summary>
        <div className="ce-sim-options-panel">
          {modeOptions}
          <div className="grid grid-cols-3 gap-1 text-[10.5px]">
          <select
            data-testid="svc-select-batch"
            value={batchSize}
            disabled={!canStart}
            onChange={(e) => onBatchSizeChange(Number(e.target.value))}
            className="h-5 rounded border border-slate-300 bg-white px-1 text-slate-800 disabled:bg-slate-100"
          >
            {BATCH_OPTIONS.map((opt) => (
              <option key={opt} value={opt}>
                {opt}点/批
              </option>
            ))}
          </select>
          <select
            data-testid="svc-select-fail"
            value={failAtPoint ?? ''}
            disabled={!canStart}
            onChange={(e) => onFailAtPointChange(e.target.value ? Number(e.target.value) : null)}
            className="h-5 rounded border border-slate-300 bg-white px-1 text-slate-800 disabled:bg-slate-100"
          >
            <option value="">无故障</option>
            <option value="4000">4k点失败</option>
          </select>
          <select
            data-testid="svc-select-drop"
            value={simulateDropAfter ?? ''}
            disabled={!canStart}
            onChange={(e) => onSimulateDropChange(e.target.value ? Number(e.target.value) : null)}
            className="h-5 rounded border border-slate-300 bg-white px-1 text-slate-800 disabled:bg-slate-100"
          >
            <option value="">正常流</option>
            <option value="5">5包断流</option>
          </select>
        </div>

        <div className="flex items-center justify-between gap-1 text-[10.5px]">
          <button
            type="button"
            data-testid="svc-btn-reset"
            onClick={onReset}
            disabled={isBusy}
            className="h-5 rounded border border-slate-300 bg-white px-1.5 font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            {busyAction === 'resetting' ? '重置中…' : '重置'}
          </button>
          <button
            type="button"
            data-testid="svc-btn-sync"
            onClick={onSyncStatus}
            disabled={isBusy || !stream}
            className="h-5 rounded border border-slate-300 bg-slate-50 px-1.5 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            核对
          </button>
          <span
            data-testid="svc-health-badge"
            className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700"
          >
            <span
              className={`size-1.5 rounded-full ${
                serviceHealthy === true
                  ? 'bg-emerald-500'
                  : serviceHealthy === false
                    ? 'bg-red-500'
                    : 'bg-slate-400'
              }`}
            />
            {serviceHealthy === true ? '在线' : serviceHealthy === false ? '离线' : '检测'}
          </span>
          <span data-testid="svc-status" className={statusMeta.cls}>
            {statusMeta.label}
          </span>
        </div>
          <div className="mt-0.5 flex items-center justify-between font-mono text-[10px] text-slate-400 tabular-nums">
            <span data-testid="svc-reconnect-count">断线重连: {stream?.reconnectCount ?? 0}</span>
            <span data-testid="svc-task-id" className="max-w-[110px] truncate">
              ID: {stream?.taskId ?? '—'}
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
