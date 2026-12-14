import { SweepStreamBuffer } from '../domain/streamBuffer';

export type ServerTaskStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'stopped'
  | 'failed';

export interface HealthResponse {
  readonly simulationEnabled?: boolean;
  readonly apiVersion: string;
  readonly status: 'ok';
  readonly serverInstanceId: string;
  readonly activeTaskId: string | null;
  readonly totalTasksInMemory: number;
}

export interface TaskStatusResponse {
  readonly apiVersion: string;
  readonly serverInstanceId: string;
  readonly taskId: string;
  readonly status: ServerTaskStatus;
  readonly totalPoints: number;
  readonly receivedCount: number;
  readonly batchSize: number;
  readonly intervalMs: number;
  readonly lastEventSeq: number;
  readonly sourceId: string;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

export interface BatchEventPayload {
  readonly apiVersion: string;
  readonly serverInstanceId: string;
  readonly taskId: string;
  readonly eventSeq: number;
  readonly startIndex: number;
  readonly count: number;
  readonly receivedCount: number;
  readonly totalPoints: number;
  readonly status: ServerTaskStatus;
  readonly freqHz: number[];
  readonly pk: number[];
  readonly avg: number[];
  readonly qp: number[];
}

export interface StatusEventPayload {
  readonly apiVersion: string;
  readonly serverInstanceId: string;
  readonly taskId: string;
  readonly eventSeq: number;
  readonly status: ServerTaskStatus;
  readonly receivedCount: number;
  readonly totalPoints: number;
  readonly message: string;
}

export interface TerminalEventPayload {
  readonly apiVersion: string;
  readonly serverInstanceId: string;
  readonly taskId: string;
  readonly eventSeq: number;
  readonly status: 'completed' | 'stopped' | 'failed';
  readonly receivedCount: number;
  readonly totalPoints: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export interface PointsSliceResponse {
  readonly apiVersion: string;
  readonly serverInstanceId: string;
  readonly taskId: string;
  readonly status: ServerTaskStatus;
  readonly startIndex: number;
  readonly count: number;
  readonly receivedCount: number;
  readonly totalPoints: number;
  readonly lastEventSeq: number;
  readonly freqHz: number[];
  readonly pk: number[];
  readonly avg: number[];
  readonly qp: number[];
}

export interface CreateTaskOptions {
  readonly batchSize: number;
  readonly intervalMs?: number;
  readonly seed?: number;
  readonly failAtPoint?: number | null;
  readonly forceReplace?: boolean;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly errorCode: string;

  constructor(status: number, errorCode: string, detail: string) {
    super(detail);
    this.status = status;
    this.errorCode = errorCode;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  if (!resp.ok) {
    let errorCode = `HTTP_${resp.status}`;
    let detail = `请求失败（HTTP ${resp.status}）`;
    try {
      const body = (await resp.json()) as { errorCode?: string; detail?: string };
      if (body.errorCode) errorCode = body.errorCode;
      if (body.detail) detail = body.detail;
    } catch {
      // ignore non-json error body
    }
    throw new ApiRequestError(resp.status, errorCode, detail);
  }

  return (await resp.json()) as T;
}

export function checkHealth(): Promise<HealthResponse> {
  return requestJson<HealthResponse>('./api/v1/health');
}

export function createPrescanTask(opts: CreateTaskOptions): Promise<TaskStatusResponse> {
  return requestJson<TaskStatusResponse>('./api/v1/prescan/tasks', {
    method: 'POST',
    body: JSON.stringify({
      batchSize: opts.batchSize,
      intervalMs: opts.intervalMs ?? 35,
      seed: opts.seed ?? 20261124,
      failAtPoint: opts.failAtPoint ?? null,
      forceReplace: opts.forceReplace ?? false,
    }),
  });
}

export function getTaskStatus(taskId: string): Promise<TaskStatusResponse> {
  return requestJson<TaskStatusResponse>(`./api/v1/prescan/tasks/${encodeURIComponent(taskId)}`);
}

export function pausePrescanTask(taskId: string): Promise<TaskStatusResponse> {
  return requestJson<TaskStatusResponse>(
    `./api/v1/prescan/tasks/${encodeURIComponent(taskId)}/pause`,
    { method: 'POST' },
  );
}

export function resumePrescanTask(taskId: string): Promise<TaskStatusResponse> {
  return requestJson<TaskStatusResponse>(
    `./api/v1/prescan/tasks/${encodeURIComponent(taskId)}/resume`,
    { method: 'POST' },
  );
}

export function stopPrescanTask(taskId: string): Promise<TaskStatusResponse> {
  return requestJson<TaskStatusResponse>(
    `./api/v1/prescan/tasks/${encodeURIComponent(taskId)}/stop`,
    { method: 'POST' },
  );
}

export function fetchPointsSlice(
  taskId: string,
  fromIndex: number,
  limit = 5000,
): Promise<PointsSliceResponse> {
  const q = new URLSearchParams({
    from_index: String(Math.max(0, fromIndex)),
    limit: String(limit),
  });
  return requestJson<PointsSliceResponse>(
    `./api/v1/prescan/tasks/${encodeURIComponent(taskId)}/points?${q.toString()}`,
  );
}

export interface StreamProgressSnapshot {
  readonly taskId: string;
  readonly serverInstanceId: string;
  readonly status: ServerTaskStatus | 'sync-incomplete' | 'task-lost' | 'connection-failed';
  readonly receivedCount: number;
  readonly totalPoints: number;
  readonly lastEventSeq: number;
  readonly batchCount: number;
  readonly duplicateBatchCount: number;
  readonly gapCount: number;
  readonly reconnectCount: number;
  readonly firstBatchMs: number | null;
  readonly totalMs: number | null;
  readonly notice: string | null;
}

export interface StreamControllerCallbacks {
  readonly onUpdate: (snapshot: StreamProgressSnapshot) => void;
}

/**
 * 管理单个任务的 SSE 订阅、缺口补拉与断线重连恢复。
 */
export class PrescanStreamController {
  readonly taskId: string;
  readonly serverInstanceId: string;
  readonly buffer: SweepStreamBuffer;
  private readonly startedAtPerf: number;
  private readonly callbacks: StreamControllerCallbacks;

  private es: EventSource | null = null;
  private disposed = false;
  private status: StreamProgressSnapshot['status'] = 'pending';
  private reconnectCount = 0;
  private firstBatchMs: number | null = null;
  private totalMs: number | null = null;
  private notice: string | null = null;
  private inFlightRecovery: Promise<void> | null = null;
  private retryTimer: number | null = null;
  private simulateDropOnce: number | null;

  constructor(
    task: TaskStatusResponse,
    callbacks: StreamControllerCallbacks,
    simulateDropAfter?: number | null,
  ) {
    this.taskId = task.taskId;
    this.serverInstanceId = task.serverInstanceId;
    this.buffer = new SweepStreamBuffer(task.totalPoints);
    this.status = task.status;
    this.startedAtPerf = performance.now();
    this.callbacks = callbacks;
    this.simulateDropOnce = simulateDropAfter ?? null;
  }

  start(): void {
    if (this.disposed) return;
    this.connect({ afterSeq: this.buffer.lastEventSeq });
  }

  async syncAndRecoverNow(): Promise<void> {
    if (this.disposed) return;
    await this.runSerialized(() => this.handleDisconnectOrGap());
  }

  private runSerialized(fn: () => Promise<void>): Promise<void> {
    if (this.inFlightRecovery) {
      return this.inFlightRecovery;
    }
    const p = fn().finally(() => {
      if (this.inFlightRecovery === p) {
        this.inFlightRecovery = null;
      }
    });
    this.inFlightRecovery = p;
    return p;
  }

  dispose(): void {
    this.disposed = true;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.es) {
      this.es.close();
      this.es = null;
    }
  }

  snapshot(): StreamProgressSnapshot {
    return {
      taskId: this.taskId,
      serverInstanceId: this.serverInstanceId,
      status: this.status,
      receivedCount: this.buffer.confirmedCount,
      totalPoints: this.buffer.capacity,
      lastEventSeq: this.buffer.lastEventSeq,
      batchCount: this.buffer.batchCount,
      duplicateBatchCount: this.buffer.duplicateBatchCount,
      gapCount: this.buffer.gapCount,
      reconnectCount: this.reconnectCount,
      firstBatchMs: this.firstBatchMs,
      totalMs: this.totalMs,
      notice: this.notice,
    };
  }

  private emit(): void {
    this.callbacks.onUpdate(this.snapshot());
  }

  private connect(opts: { afterSeq?: number; fromIndex?: number }): void {
    if (this.disposed) return;
    if (this.es) {
      this.es.close();
      this.es = null;
    }

    const params = new URLSearchParams();
    if (opts.fromIndex !== undefined) {
      params.set('from_index', String(opts.fromIndex));
    } else if (opts.afterSeq !== undefined) {
      params.set('after_seq', String(opts.afterSeq));
    }
    if (this.simulateDropOnce !== null) {
      params.set('simulate_drop_after', String(this.simulateDropOnce));
      this.simulateDropOnce = null;
    }

    const url = `./api/v1/prescan/tasks/${encodeURIComponent(this.taskId)}/events?${params.toString()}`;
    const es = new EventSource(url);
    this.es = es;

    es.addEventListener('batch', (ev) => {
      if (this.disposed || this.es !== es) return;
      const payload = JSON.parse((ev as MessageEvent<string>).data) as BatchEventPayload;
      if (payload.serverInstanceId !== this.serverInstanceId) {
        this.markTaskLost('检测到服务实例已重启，旧任务已失效，已保留本地已接收迹线。');
        return;
      }

      const applied = this.buffer.applyBatch({
        eventSeq: payload.eventSeq,
        startIndex: payload.startIndex,
        count: payload.count,
        freqHz: payload.freqHz,
        pk: payload.pk,
        avg: payload.avg,
        qp: payload.qp,
      });

      if (applied.action === 'gap-detected') {
        this.notice = `检测到批次缺口（期望 #${applied.expectedIndex}，收到 #${applied.receivedStartIndex}），正在从断点自动补收…`;
        this.emit();
        void this.runSerialized(() => this.handleDisconnectOrGap());
        return;
      }

      if (this.firstBatchMs === null && this.buffer.confirmedCount > 0) {
        this.firstBatchMs = Math.round(performance.now() - this.startedAtPerf);
      }
      this.status = payload.status;
      this.emit();
    });

    es.addEventListener('status', (ev) => {
      if (this.disposed || this.es !== es) return;
      const payload = JSON.parse((ev as MessageEvent<string>).data) as StatusEventPayload;
      this.status = payload.status;
      if (payload.status === 'paused') {
        this.notice = '服务端任务已暂停，已接收迹线完整保留。';
      } else if (payload.status === 'running') {
        this.notice = null;
      }
      this.emit();
    });

    es.addEventListener('terminal', (ev) => {
      if (this.disposed || this.es !== es) return;
      const payload = JSON.parse((ev as MessageEvent<string>).data) as TerminalEventPayload;
      es.close();
      if (this.es === es) this.es = null;

      void this.runSerialized(() =>
        this.resolveTerminalState(payload.status, payload.receivedCount, payload.errorMessage),
      );
    });

    es.onerror = () => {
      if (this.disposed || this.es !== es) return;
      es.close();
      this.es = null;
      void this.runSerialized(() => this.handleDisconnectOrGap());
    };
  }

  private async pullMissingPointsTo(targetCount: number): Promise<void> {
    while (!this.disposed && this.buffer.confirmedCount < targetCount) {
      const expectedFrom = this.buffer.confirmedCount;
      const slice = await fetchPointsSlice(this.taskId, expectedFrom, 5000);
      if (this.disposed) return;
      if (slice.count <= 0) {
        throw new Error(`服务端仅返回到索引 #${expectedFrom}（目标 #${targetCount}），尾批数据不完整`);
      }
      const applied = this.buffer.applyBatch({
        eventSeq: slice.lastEventSeq,
        startIndex: slice.startIndex,
        count: slice.count,
        freqHz: slice.freqHz,
        pk: slice.pk,
        avg: slice.avg,
        qp: slice.qp,
      });
      if (applied.action === 'gap-detected') {
        throw new Error(
          `补拉切片出现缺口（期望 #${applied.expectedIndex}，收到 #${applied.receivedStartIndex}）`,
        );
      }
      if (this.buffer.confirmedCount <= expectedFrom) {
        throw new Error(`补拉未推进已确认点数（停留在 #${this.buffer.confirmedCount}）`);
      }
    }
  }

  private async resolveTerminalState(
    status: 'completed' | 'stopped' | 'failed',
    expectedReceivedCount: number,
    errorMessage: string | null,
  ): Promise<void> {
    if (this.disposed) return;

    if (this.buffer.confirmedCount < expectedReceivedCount) {
      try {
        await this.pullMissingPointsTo(expectedReceivedCount);
      } catch (err) {
        if (this.disposed) return;
        if (err instanceof ApiRequestError && err.status === 404) {
          this.markTaskLost(
            '服务端未找到该任务（可能已随服务重启清除），已保留本地已接收迹线，请点击「开始预扫」重建任务。',
          );
          return;
        }
        this.markSyncIncomplete(expectedReceivedCount, err);
        return;
      }
    }

    if (this.disposed) return;
    if (this.buffer.confirmedCount < expectedReceivedCount) {
      this.markSyncIncomplete(expectedReceivedCount, new Error('已确认点数未达到服务端终态点数'));
      return;
    }

    this.finalizeTerminal(status, errorMessage);
  }

  private markSyncIncomplete(expectedCount: number, err: unknown): void {
    this.status = 'sync-incomplete';
    const detail = err instanceof Error ? err.message : '补拉缺失点失败';
    this.notice = `补收失败（已保留 ${this.buffer.confirmedCount} / ${expectedCount} 个已确认点）：${detail}。可点击「核对状态」重试补收。`;
    this.emit();
  }

  private finalizeTerminal(
    status: 'completed' | 'stopped' | 'failed',
    errorMessage: string | null,
  ): void {
    this.status = status;
    this.totalMs = Math.round(performance.now() - this.startedAtPerf);
    if (status === 'failed') {
      this.notice = errorMessage || '服务采集失败，已保留故障前接收的原始采样点。';
    } else if (status === 'stopped') {
      this.notice = `任务已停止，保留已接收的 ${this.buffer.confirmedCount} 个原始点。`;
    } else {
      this.notice = null;
    }
    this.emit();
  }

  private markTaskLost(message: string): void {
    if (this.es) {
      this.es.close();
      this.es = null;
    }
    this.status = 'task-lost';
    this.notice = message;
    this.emit();
  }

  private async handleDisconnectOrGap(): Promise<void> {
    if (this.disposed) return;
    // Recovery owns the connection until it resumes from the confirmed index.
    this.es?.close();
    this.es = null;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    try {
      const st = await getTaskStatus(this.taskId);
      if (this.disposed) return;

      if (st.serverInstanceId !== this.serverInstanceId) {
        this.markTaskLost('服务已重启，原内存任务已失效。已保留本地已接收点，可重新开始预扫。');
        return;
      }

      if (st.status === 'completed' || st.status === 'stopped' || st.status === 'failed') {
        await this.resolveTerminalState(st.status, st.receivedCount, st.errorMessage);
        return;
      }

      if (this.buffer.confirmedCount < st.receivedCount) {
        try {
          await this.pullMissingPointsTo(st.receivedCount);
        } catch (err) {
          if (this.disposed) return;
          if (err instanceof ApiRequestError && err.status === 404) {
            this.markTaskLost(
              '服务端未找到该任务（可能已随服务重启清除），已保留本地已接收迹线，请点击「开始预扫」重建任务。',
            );
            return;
          }
          this.markSyncIncomplete(st.receivedCount, err);
          return;
        }
      }

      if (this.disposed) return;
      this.reconnectCount += 1;
      this.status = st.status;
      this.notice = `连接已恢复（第 ${this.reconnectCount} 次重连），从索引 #${this.buffer.confirmedCount} 继续接收。`;
      this.emit();
      this.connect({ fromIndex: this.buffer.confirmedCount });
    } catch (err) {
      if (this.disposed) return;
      if (err instanceof ApiRequestError && err.status === 404) {
        this.markTaskLost('服务端未找到该任务（可能已随服务重启清除），已保留本地已接收迹线，请点击「开始预扫」重建任务。');
        return;
      }

      if (this.reconnectCount >= 4) {
        this.status = 'connection-failed';
        this.notice = '无法连接到 FastAPI 预扫服务，请确认后端服务是否运行后重新开始。';
        this.emit();
        return;
      }

      this.reconnectCount += 1;
      const delay = Math.min(2000, 300 * this.reconnectCount);
      this.notice = `与服务连接中断，${delay}ms 后进行第 ${this.reconnectCount} 次重连…`;
      this.emit();
      this.retryTimer = window.setTimeout(() => {
        this.retryTimer = null;
        void this.runSerialized(() => this.handleDisconnectOrGap());
      }, delay);
    }
  }
}
