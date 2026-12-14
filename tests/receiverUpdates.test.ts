import { describe, expect, it } from 'vitest';
import { ReceiverUpdates, type ReceiverPoint, type ReceiverState } from '../src/services/receiverClient';

function state(points: ReceiverPoint[], startIndex = 0, changes: Partial<NonNullable<ReceiverState['job']>> = {}): ReceiverState {
  return { identity: 'ESU', appliedScanTable: '', job: {
    id: 'scan-1', kind: 'scan', status: 'running', total: 20_000, error: '',
    startIndex, received: startIndex + points.length, points, ...changes,
  } };
}

const first = { freqHz: 150_000, pk: 0, qp: null };
const second = { freqHz: 151_000, avg: 30 };
const third = { freqHz: 152_000, qp: 22.5 };

describe('incremental receiver snapshots', () => {
  it('appends only new data, caps old views, and preserves missing channels', () => {
    const updates = new ReceiverUpdates();
    updates.accept(state([first]));
    const old = updates.state.job!.dataset!;
    updates.accept(state([second], 1));
    const two = updates.state.job!.dataset!;
    expect(two.freqHz.buffer).toBe(old.freqHz.buffer);
    expect([...old.freqHz]).toEqual([first.freqHz]);
    expect([...two.pk]).toEqual([0, NaN]);
    expect([...two.avg]).toEqual([NaN, 30]);
    expect([...two.qp]).toEqual([NaN, NaN]);
    expect(updates.accept(state([third], 3))).toBe(false);
    expect(updates.accept(state([first]))).toBe(false);
    expect(updates.accept(state([third], 2, { received: 4 }))).toBe(false);
    expect(updates.accept(state([second, third], 1))).toBe(true);
    expect(updates.accept(state([first, second, third], 0, { status: 'completed' }))).toBe(true);
    const done = updates.state.job!.dataset!;
    expect([...done.qp]).toEqual([NaN, NaN, third.qp]);
    expect(updates.accept(state([], 3, { status: 'completed' }))).toBe(false);
    expect(updates.state.job!.dataset).toBe(done);
  });

  it('resets on a new phase or job, grows unknown lengths and keeps prior snapshots stable', () => {
    const updates = new ReceiverUpdates();
    const macro = (lineIndex: number) => ({ kind: 'macro' as const, total: 0, macroProgress: {
      lineIndex, lineCount: 2, line: lineIndex ? 'N' : 'L1', stage: 'scanning', saved: [], completedLines: [],
    } });
    updates.accept(state([first], 0, macro(0)));
    const line1 = updates.state.job!.dataset!;
    updates.accept(state([second, third], 1, macro(0)));
    expect(updates.state.job!.dataset!.length).toBe(3);
    expect(updates.accept(state([second], 1, macro(1)))).toBe(false);
    updates.accept(state([second], 0, macro(1)));
    expect([...updates.state.job!.dataset!.freqHz]).toEqual([second.freqHz]);
    expect(updates.accept(state([first], 0, macro(0)))).toBe(false);
    expect(updates.accept(state([third], 1, { id: 'scan-2' }))).toBe(false);
    updates.accept(state([third], 0, { id: 'scan-2' }));
    expect([...updates.state.job!.dataset!.freqHz]).toEqual([third.freqHz]);
    expect([...line1.freqHz]).toEqual([first.freqHz]);
  });

  it('retains every batch final result across skipped renders and command snapshots', () => {
    const updates = new ReceiverUpdates();
    const final = { id: 'final-1', kind: 'final' as const };
    const measured = { ...first, targetFreqHz: 149900, settled: true, driftHz: 100 };
    updates.accept(state([measured], 0, final));
    const old = updates.state.job!;
    updates.accept(state([second], 1, final));
    updates.accept(state([measured, second, third], 0, { ...final, status: 'completed' }));
    const done = updates.state.job!;
    expect(done.finalPointsSince(0)).toEqual([measured, second, third]);
    expect(done.finalPointsSince(1)).toEqual([second, third]);
    expect(done.finalPointsSince(3)).toEqual([]);
    expect(old.finalPointsSince(0)).toEqual([measured]);
    updates.accept(state([third], 0, { ...final, id: 'final-2' }));
    expect(updates.state.job!.finalPointsSince(0)).toEqual([third]);
    expect(done.finalPointsSince(1)).toEqual([second, third]);
  });
});
