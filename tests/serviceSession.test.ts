import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError, type StreamProgressSnapshot, type TaskStatusResponse } from '../src/services/prescanClient';
import {
  executeServiceReset,
  executeServiceStart,
  type StreamControllerLike,
} from '../src/services/serviceSession';

function makeTask(overrides?: Partial<TaskStatusResponse>): TaskStatusResponse {
  return {
    apiVersion: '2.0',
    serverInstanceId: 'srv-1',
    taskId: 'ce_task_1',
    status: 'running',
    totalPoints: 20_000,
    receivedCount: 0,
    batchSize: 400,
    intervalMs: 35,
    lastEventSeq: 0,
    sourceId: 'sim-prescan-20261124',
    errorCode: null,
    errorMessage: null,
    createdAt: '2026-11-24T00:00:00Z',
    startedAt: '2026-11-24T00:00:00Z',
    finishedAt: null,
    ...overrides,
  };
}

function makeFakeController(
  taskId: string,
  status: StreamProgressSnapshot['status'],
): StreamControllerLike & { disposed: boolean; started: boolean } {
  return {
    taskId,
    disposed: false,
    started: false,
    dispose() {
      this.disposed = true;
    },
    start() {
      this.started = true;
    },
    snapshot(): StreamProgressSnapshot {
      return {
        taskId,
        serverInstanceId: 'srv-1',
        status,
        receivedCount: 2400,
        totalPoints: 20_000,
        lastEventSeq: 6,
        batchCount: 6,
        duplicateBatchCount: 0,
        gapCount: 0,
        reconnectCount: 0,
        firstBatchMs: 10,
        totalMs: null,
        notice: null,
      };
    },
  };
}

describe('serviceSession 重置与普通开始控制', () => {
  it('暂停态重置：先调 stop 确认终态后再清空本地状态与控制器', async () => {
    const ctrl = makeFakeController('ce_paused_1', 'paused');
    let cleared = false;
    let errorMsg: string | null = null;
    const stopTask = vi.fn(async (id: string) => makeTask({ taskId: id, status: 'stopped', receivedCount: 2400 }));

    const ok = await executeServiceReset({
      getCurrentController: () => ctrl,
      getCurrentStatus: () => 'paused',
      stopTask,
      onCleared: () => {
        cleared = true;
      },
      onError: (msg) => {
        errorMsg = msg;
      },
    });

    expect(ok).toBe(true);
    expect(stopTask).toHaveBeenCalledTimes(1);
    expect(stopTask).toHaveBeenCalledWith('ce_paused_1');
    expect(ctrl.disposed).toBe(true);
    expect(cleared).toBe(true);
    expect(errorMsg).toBeNull();
  });

  it('重置时 stop 失败（503/异常）：保留任务、控制器与迹线，并输出明确提示', async () => {
    const ctrl = makeFakeController('ce_paused_2', 'paused');
    let cleared = false;
    let errorMsg: string | null = null;
    const stopTask = vi.fn(async () => {
      throw new ApiRequestError(503, 'HTTP_503', '后端暂不可用');
    });

    const ok = await executeServiceReset({
      getCurrentController: () => ctrl,
      getCurrentStatus: () => 'paused',
      stopTask,
      onCleared: () => {
        cleared = true;
      },
      onError: (msg) => {
        errorMsg = msg;
      },
    });

    expect(ok).toBe(false);
    expect(ctrl.disposed).toBe(false);
    expect(cleared).toBe(false);
    expect(errorMsg).toContain('保留当前任务与迹线');
  });

  it('重置时服务端返回 404（服务已重启）：视为任务已消失，安全清空界面', async () => {
    const ctrl = makeFakeController('ce_old_404', 'paused');
    let cleared = false;
    const stopTask = vi.fn(async () => {
      throw new ApiRequestError(404, 'TASK_NOT_FOUND', '不存在');
    });

    const ok = await executeServiceReset({
      getCurrentController: () => ctrl,
      getCurrentStatus: () => 'paused',
      stopTask,
      onCleared: () => {
        cleared = true;
      },
      onError: () => {},
    });

    expect(ok).toBe(true);
    expect(ctrl.disposed).toBe(true);
    expect(cleared).toBe(true);
  });

  it('普通开始不静默替换现有活跃任务（409 冲突时保留现有任务并报错）', async () => {
    const existing = makeFakeController('ce_active_1', 'paused');
    let clearedBeforeNew = false;
    let errorMsg: string | null = null;
    let healthy = true;

    const createTask = vi.fn(async (opts) => {
      expect(opts.forceReplace).toBe(false);
      throw new ApiRequestError(409, 'ACTIVE_TASK_CONFLICT', '已有运行或暂停中的测量任务');
    });

    const ok = await executeServiceStart({
      batchSize: 400,
      failAtPoint: null,
      getCurrentController: () => existing,
      createTask,
      createController: (t) => makeFakeController(t.taskId, t.status),
      onClearBeforeNewTask: () => {
        clearedBeforeNew = true;
      },
      onControllerActivated: () => {},
      onHealthyChange: (h) => {
        healthy = h;
      },
      onError: (msg) => {
        errorMsg = msg;
      },
    });

    expect(ok).toBe(false);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(existing.disposed).toBe(false);
    expect(clearedBeforeNew).toBe(false);
    expect(healthy).toBe(true);
    expect(errorMsg).toContain('已有运行或暂停中的测量任务');
  });
});
