import { describe, expect, it } from 'vitest';
import {
  createDeterministicSweepDataset,
  MAX_FREQ_HZ,
  MID_KNOT_FREQ_HZ,
  MID_KNOT_INDEX,
  MIN_FREQ_HZ,
  STEP_FREQ_HZ,
  STEP_FREQ_INDEX,
  TOTAL_POINTS,
} from '../src/domain/dataset';

describe('createDeterministicSweepDataset', () => {
  it('生成 20,000 个严格递增且起止于 150 kHz ~ 30 MHz 的采样点', () => {
    const ds = createDeterministicSweepDataset();
    expect(ds.length).toBe(TOTAL_POINTS);
    expect(ds.freqHz.length).toBe(TOTAL_POINTS);
    expect(ds.pk.length).toBe(TOTAL_POINTS);
    expect(ds.avg.length).toBe(TOTAL_POINTS);
    expect(ds.qp.length).toBe(TOTAL_POINTS);

    expect(ds.freqHz[0]).toBe(MIN_FREQ_HZ);
    expect(ds.freqHz[MID_KNOT_INDEX]).toBe(MID_KNOT_FREQ_HZ);
    expect(ds.freqHz[STEP_FREQ_INDEX]).toBe(STEP_FREQ_HZ);
    expect(ds.freqHz[TOTAL_POINTS - 1]).toBe(MAX_FREQ_HZ);

    for (let i = 0; i < TOTAL_POINTS; i += 1) {
      const f = ds.freqHz[i] ?? 0;
      const pk = ds.pk[i] ?? NaN;
      const qp = ds.qp[i] ?? NaN;
      const avg = ds.avg[i] ?? NaN;

      expect(Number.isFinite(f)).toBe(true);
      expect(Number.isFinite(pk)).toBe(true);
      expect(Number.isFinite(qp)).toBe(true);
      expect(Number.isFinite(avg)).toBe(true);
      expect(pk).toBeGreaterThanOrEqual(qp);
      expect(qp).toBeGreaterThanOrEqual(avg);

      if (i > 0) {
        expect(f).toBeGreaterThan(ds.freqHz[i - 1] ?? 0);
      }
    }
  });

  it('相同种子生成完全一致的确定性数据', () => {
    const a = createDeterministicSweepDataset(20261124);
    const b = createDeterministicSweepDataset(20261124);
    expect(a.freqHz).toEqual(b.freqHz);
    expect(a.pk).toEqual(b.pk);
    expect(a.qp).toEqual(b.qp);
    expect(a.avg).toEqual(b.avg);
  });
});
