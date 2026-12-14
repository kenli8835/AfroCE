import {
  ApiRequestError,
  createPrescanTask,
  stopPrescanTask,
  type CreateTaskOptions,
  type StreamProgressSnapshot,
  type TaskStatusResponse,
} from './prescanClient';

export type ServiceAction =
  | 'starting'
  | 'pausing'
  | 'resuming'
  | 'stopping'
  | 'resetting'
  | 'syncing';

export interface StreamControllerLike {
  readonly taskId: string;
  dispose(): void;
  start(): void;
  snapshot(): StreamProgressSnapshot;
}

export const TERMINAL_LOCAL_STATUSES: ReadonlySet<StreamProgressSnapshot['status']> = new Set([
  'completed',
  'stopped',
  'failed',
  'task-lost',
]);

export const TERMINAL_SERVER_STATUSES: ReadonlySet<TaskStatusResponse['status']> = new Set([
  'completed',
  'stopped',
  'failed',
]);

export interface StartServiceSessionDeps<T extends StreamControllerLike> {
  readonly batchSize: number;
  readonly failAtPoint: number | null;
  readonly getCurrentController: () => T | null;
  readonly createTask?: (opts: CreateTaskOptions) => Promise<TaskStatusResponse>;
  readonly createController: (task: TaskStatusResponse) => T;
  readonly onClearBeforeNewTask: () => void;
  readonly onControllerActivated: (ctrl: T, snap: StreamProgressSnapshot) => void;
  readonly onHealthyChange: (healthy: boolean) => void;
  readonly onError: (message: string | null) => void;
}

/**
 * 普通开始预扫：禁止静默强替（forceReplace: false），仅在服务端建任务成功后才清理旧状态。
 */
export async function executeServiceStart<T extends StreamControllerLike>(
  deps: StartServiceSessionDeps<T>,
): Promise<boolean> {
  deps.onError(null);
  const createFn = deps.createTask ?? createPrescanTask;

  try {
    const task = await createFn({
      batchSize: deps.batchSize,
      intervalMs: 35,
      failAtPoint: deps.failAtPoint,
      forceReplace: false,
    });

    deps.onHealthyChange(true);
    deps.getCurrentController()?.dispose();
    deps.onClearBeforeNewTask();

    const ctrl = deps.createController(task);
    deps.onControllerActivated(ctrl, ctrl.snapshot());
    ctrl.start();
    return true;
  } catch (err) {
    if (err instanceof ApiRequestError) {
      deps.onHealthyChange(err.status < 500);
      deps.onError(err.message);
    } else {
      deps.onHealthyChange(false);
      deps.onError('无法启动服务模拟预扫，请确认 FastAPI 服务已启动。');
    }
    return false;
  }
}

export interface ResetServiceSessionDeps<T extends StreamControllerLike> {
  readonly getCurrentController: () => T | null;
  readonly getCurrentStatus: () => StreamProgressSnapshot['status'] | null;
  readonly stopTask?: (taskId: string) => Promise<TaskStatusResponse>;
  readonly onCleared: () => void;
  readonly onError: (message: string | null) => void;
}

/**
 * 重置服务端会话：若存在未结束的任务，必须先向服务端发送 stop 并确认终态后再清空界面。
 * 停止失败时保留当前任务与已接收迹线，并提示错误。
 */
export async function executeServiceReset<T extends StreamControllerLike>(
  deps: ResetServiceSessionDeps<T>,
): Promise<boolean> {
  deps.onError(null);
  const ctrl = deps.getCurrentController();
  const status = deps.getCurrentStatus();
  const stopFn = deps.stopTask ?? stopPrescanTask;

  if (ctrl && !(status && TERMINAL_LOCAL_STATUSES.has(status))) {
    try {
      const resp = await stopFn(ctrl.taskId);
      if (!TERMINAL_SERVER_STATUSES.has(resp.status)) {
        deps.onError(`停止服务端任务失败（当前状态：${resp.status}），已保留当前任务与迹线。`);
        return false;
      }
    } catch (err) {
      if (!(err instanceof ApiRequestError && err.status === 404)) {
        const msg =
          err instanceof Error
            ? `重置前停止服务端任务失败：${err.message}。已保留当前任务与迹线。`
            : '重置前停止服务端任务失败，已保留当前任务与迹线。';
        deps.onError(msg);
        return false;
      }
    }
  }

  ctrl?.dispose();
  deps.onCleared();
  return true;
}
