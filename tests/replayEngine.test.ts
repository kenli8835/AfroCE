import { describe, expect, it } from 'vitest';
import { TOTAL_POINTS } from '../src/domain/dataset';
import {
  createReplayState,
  pauseReplay,
  resetReplay,
  resumeReplay,
  startReplay,
  stepReplayBatch,
} from '../src/domain/replayEngine';

describe('replayEngine', () => {
  it('分批回放、暂停保留、继续无重号无漏点直至 20,000 点完成', () => {
    let state = createReplayState(TOTAL_POINTS, 777);
    expect(state.status).toBe('idle');
    expect(state.receivedCount).toBe(0);

    // 未开始时 step 为空操作
    expect(stepReplayBatch(state).batch).toBeNull();

    state = startReplay(state);
    expect(state.status).toBe('running');

    const seenIndices: number[] = [];

    // 先接收 5 批
    for (let i = 0; i < 5; i += 1) {
      const res = stepReplayBatch(state);
      state = res.nextState;
      expect(res.batch).not.toBeNull();
      if (res.batch) {
        for (let idx = res.batch.startIndex; idx < res.batch.endIndex; idx += 1) {
          seenIndices.push(idx);
        }
      }
    }

    const pausedAt = state.receivedCount;
    expect(pausedAt).toBe(5 * 777);

    // 暂停后保持已接收点数，step 不推进
    state = pauseReplay(state);
    expect(state.status).toBe('paused');
    const noopRes = stepReplayBatch(state);
    expect(noopRes.batch).toBeNull();
    expect(noopRes.nextState.receivedCount).toBe(pausedAt);

    // 恢复后继续接收剩余全部批次
    state = resumeReplay(state);
    expect(state.status).toBe('running');

    while (state.status === 'running') {
      const res = stepReplayBatch(state);
      state = res.nextState;
      if (res.batch) {
        for (let idx = res.batch.startIndex; idx < res.batch.endIndex; idx += 1) {
          seenIndices.push(idx);
        }
      }
    }

    expect(state.status).toBe('completed');
    expect(state.receivedCount).toBe(TOTAL_POINTS);
    expect(seenIndices.length).toBe(TOTAL_POINTS);
    for (let i = 0; i < TOTAL_POINTS; i += 1) {
      expect(seenIndices[i]).toBe(i);
    }
  });

  it('重置后清空已接收点数并支持再次启动', () => {
    let state = startReplay(createReplayState(1000, 300));
    state = stepReplayBatch(state).nextState;
    expect(state.receivedCount).toBe(300);

    state = resetReplay(state);
    expect(state.status).toBe('idle');
    expect(state.receivedCount).toBe(0);
    expect(state.batchNumber).toBe(0);

    state = startReplay(state);
    const res = stepReplayBatch(state);
    expect(res.batch?.startIndex).toBe(0);
    expect(res.batch?.endIndex).toBe(300);
  });
});
