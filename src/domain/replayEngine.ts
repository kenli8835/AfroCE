import type { ReplayStatus } from './types';

export interface ReplayState {
  readonly status: ReplayStatus;
  readonly totalPoints: number;
  readonly receivedCount: number;
  readonly batchSize: number;
  readonly batchNumber: number;
}

export interface ReplayBatch {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly count: number;
  readonly batchNumber: number;
}

export interface ReplayStepResult {
  readonly nextState: ReplayState;
  readonly batch: ReplayBatch | null;
}

export function createReplayState(totalPoints: number, batchSize = 400): ReplayState {
  return {
    status: 'idle',
    totalPoints: Math.max(0, Math.floor(totalPoints)),
    receivedCount: 0,
    batchSize: Math.max(1, Math.floor(batchSize)),
    batchNumber: 0,
  };
}

export function startReplay(state: ReplayState): ReplayState {
  if (state.totalPoints === 0) {
    return { ...state, status: 'completed' };
  }
  if (state.status === 'completed') {
    return {
      ...state,
      status: 'running',
      receivedCount: 0,
      batchNumber: 0,
    };
  }
  return { ...state, status: 'running' };
}

export function pauseReplay(state: ReplayState): ReplayState {
  if (state.status !== 'running') return state;
  return { ...state, status: 'paused' };
}

export function resumeReplay(state: ReplayState): ReplayState {
  if (state.status !== 'paused') return state;
  if (state.receivedCount >= state.totalPoints) {
    return { ...state, status: 'completed' };
  }
  return { ...state, status: 'running' };
}

export function resetReplay(state: ReplayState): ReplayState {
  return {
    ...state,
    status: 'idle',
    receivedCount: 0,
    batchNumber: 0,
  };
}

export function setReplayBatchSize(state: ReplayState, batchSize: number): ReplayState {
  return {
    ...state,
    batchSize: Math.max(1, Math.floor(batchSize)),
  };
}

export function stepReplayBatch(state: ReplayState): ReplayStepResult {
  if (state.status !== 'running') {
    return { nextState: state, batch: null };
  }

  if (state.receivedCount >= state.totalPoints) {
    return {
      nextState: { ...state, status: 'completed' },
      batch: null,
    };
  }

  const startIndex = state.receivedCount;
  const endIndex = Math.min(state.totalPoints, startIndex + state.batchSize);
  const count = endIndex - startIndex;
  const nextBatchNumber = state.batchNumber + 1;
  const nextStatus: ReplayStatus = endIndex >= state.totalPoints ? 'completed' : 'running';

  return {
    nextState: {
      ...state,
      status: nextStatus,
      receivedCount: endIndex,
      batchNumber: nextBatchNumber,
    },
    batch: {
      startIndex,
      endIndex,
      count,
      batchNumber: nextBatchNumber,
    },
  };
}
