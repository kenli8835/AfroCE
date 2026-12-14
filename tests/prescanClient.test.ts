import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPrescanTask,
  PrescanStreamController,
  type StreamProgressSnapshot,
  type TaskStatusResponse,
} from '../src/services/prescanClient';

type Listener = (ev: MessageEvent<string>) => void;

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  readonly listeners = new Map<string, Listener[]>();
  onerror: ((ev: Event) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  emit(type: string, data: unknown): void {
    const list = this.listeners.get(type) ?? [];
    const ev = { data: JSON.stringify(data) } as MessageEvent<string>;
    for (const cb of list) {
      cb(ev);
    }
  }

  close(): void {
    this.closed = true;
  }
}

function makeTask(overrides?: Partial<TaskStatusResponse>): TaskStatusResponse {
  return {
    apiVersion: '2.0',
    serverInstanceId: 'srv-1',
    taskId: 'ce_test_1',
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

function makeSlice(startIndex: number, count: number) {
  const freqHz: number[] = [];
  const pk: number[] = [];
  const avg: number[] = [];
  const qp: number[] = [];
  for (let i = 0; i < count; i += 1) {
    freqHz.push(150_000 + (startIndex + i) * 1000);
    pk.push(50);
    avg.push(40);
    qp.push(45);
  }
  return { freqHz, pk, avg, qp };
}

describe('prescanClient 尾批缺失与恢复门禁', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('EventSource', MockEventSource);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('createPrescanTask 默认发送 forceReplace: false，不静默替换现有任务', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { forceReplace?: boolean };
      expect(body.forceReplace).toBe(false);
      return new Response(JSON.stringify(makeTask()), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const task = await createPrescanTask({ batchSize: 400 });
    expect(task.taskId).toBe('ce_test_1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('尾批缺失 + /points 持续 503 时，SSE 终态与主动核对均保持补收失败且保留已收点', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/points?')) {
        return new Response(JSON.stringify({ detail: 'Service Unavailable' }), { status: 503 });
      }
      return new Response(
        JSON.stringify(makeTask({ status: 'completed', receivedCount: 20_000, lastEventSeq: 51 })),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    let latest: StreamProgressSnapshot | null = null;
    const ctrl = new PrescanStreamController(makeTask(), {
      onUpdate: (snap) => {
        latest = snap;
      },
    });
    ctrl.start();

    const es = MockEventSource.instances[0];
    expect(es).toBeDefined();

    // 先推送 19,600 点（跳过最后 400 点）并直接发 completed 终态
    const head = makeSlice(0, 19_600);
    es?.emit('batch', {
      apiVersion: '2.0',
      serverInstanceId: 'srv-1',
      taskId: 'ce_test_1',
      eventSeq: 49,
      startIndex: 0,
      count: 19_600,
      receivedCount: 19_600,
      totalPoints: 20_000,
      status: 'running',
      ...head,
    });

    es?.emit('terminal', {
      apiVersion: '2.0',
      serverInstanceId: 'srv-1',
      taskId: 'ce_test_1',
      eventSeq: 51,
      status: 'completed',
      receivedCount: 20_000,
      totalPoints: 20_000,
      errorCode: null,
      errorMessage: null,
    });

    // 等待异步补拉完成
    await vi.waitFor(() => {
      expect(latest?.status).toBe('sync-incomplete');
    });

    const snapAfterFail = ctrl.snapshot();
    expect(snapAfterFail.status).toBe('sync-incomplete');
    expect(snapAfterFail.receivedCount).toBe(19_600);
    expect(snapAfterFail.notice).toContain('19600 / 20000');
    expect(snapAfterFail.notice).toContain('核对状态');

    // 主动核对状态，/points 仍返回 503：绝不可误报 completed，保留 19,600 点
    await ctrl.syncAndRecoverNow();
    expect(ctrl.snapshot().status).toBe('sync-incomplete');
    expect(ctrl.snapshot().receivedCount).toBe(19_600);
    ctrl.dispose();
  });

  it('/points 暂时 503 失败后恢复 200 时，再次核对状态可补齐尾批并转入已完成', async () => {
    let failPoints = true;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/points?')) {
        if (failPoints) {
          return new Response(JSON.stringify({ detail: 'Temp 503' }), { status: 503 });
        }
        const tail = makeSlice(19_600, 400);
        return new Response(
          JSON.stringify({
            apiVersion: '2.0',
            serverInstanceId: 'srv-1',
            taskId: 'ce_test_1',
            status: 'completed',
            startIndex: 19_600,
            count: 400,
            receivedCount: 20_000,
            totalPoints: 20_000,
            lastEventSeq: 51,
            ...tail,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify(makeTask({ status: 'completed', receivedCount: 20_000, lastEventSeq: 51 })),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const ctrl = new PrescanStreamController(makeTask(), { onUpdate: () => {} });
    ctrl.start();
    const es = MockEventSource.instances[0];

    const head = makeSlice(0, 19_600);
    es?.emit('batch', {
      apiVersion: '2.0',
      serverInstanceId: 'srv-1',
      taskId: 'ce_test_1',
      eventSeq: 49,
      startIndex: 0,
      count: 19_600,
      receivedCount: 19_600,
      totalPoints: 20_000,
      status: 'running',
      ...head,
    });
    es?.emit('terminal', {
      apiVersion: '2.0',
      serverInstanceId: 'srv-1',
      taskId: 'ce_test_1',
      eventSeq: 51,
      status: 'completed',
      receivedCount: 20_000,
      totalPoints: 20_000,
      errorCode: null,
      errorMessage: null,
    });

    await vi.waitFor(() => {
      expect(ctrl.snapshot().status).toBe('sync-incomplete');
    });
    expect(ctrl.snapshot().receivedCount).toBe(19_600);

    // 恢复 /points 200，再次核对状态
    failPoints = false;
    await ctrl.syncAndRecoverNow();

    expect(ctrl.snapshot().status).toBe('completed');
    expect(ctrl.snapshot().receivedCount).toBe(20_000);
    expect(ctrl.snapshot().notice).toBeNull();
    ctrl.dispose();
  });

  it('主动核对期间旧 SSE 的终态不会被丢弃导致状态滞留', async () => {
    let respondToStatus: ((response: Response) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      respondToStatus = resolve;
    })));

    const ctrl = new PrescanStreamController(makeTask(), { onUpdate: () => {} });
    ctrl.start();
    const oldStream = MockEventSource.instances[0];
    const recovery = ctrl.syncAndRecoverNow();
    expect(oldStream?.closed).toBe(true);

    // 核对请求拿到旧快照，新连接需要从确认点重收其后的终态。
    oldStream?.emit('terminal', {
      status: 'stopped', receivedCount: 0, errorMessage: null,
    });
    respondToStatus?.(new Response(JSON.stringify(makeTask())));
    await recovery;

    const resumedStream = MockEventSource.instances[1];
    expect(resumedStream?.url).toContain('from_index=0');
    resumedStream?.emit('terminal', {
      status: 'stopped', receivedCount: 0, errorMessage: null,
    });
    expect(ctrl.snapshot().status).toBe('stopped');
    ctrl.dispose();
  });
});
