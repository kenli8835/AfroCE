import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMIT_SPEC } from '../src/domain/limits';
import type { MarkerRecord } from '../src/domain/types';
import { buildBatchFinalItems } from '../src/components/DataFinalView';
import {
  ALL_LIVE_DETECTORS,
  autoSanDefaults,
  computeStickySanYBounds,
  defaultWriteDetectors,
  liveReading,
} from '../src/components/LiveFinalDialog';

function mk(id: string, freqHz: number, detector: 'PK' | 'QP' | 'AVG'): MarkerRecord {
  return {
    id, rawIndex: 0, freqHz, detector, readingDb: 40, limitDb: 56, limitSlot: 'A',
    marginDb: 16, pass: true, pickMode: 'auto-peak',
  };
}

describe('LiveFinalDialog & DataFinalView helpers', () => {
  it('derives CISPR-matched auto SAN defaults by frequency band', () => {
    expect(autoSanDefaults(50_000)).toEqual({ spanKhz: 10, rbwKhz: 0.2, vbwKhz: 1 });
    expect(autoSanDefaults(200_000)).toEqual({ spanKhz: 50, rbwKhz: 9, vbwKhz: 30 });
    expect(autoSanDefaults(1_500_000)).toEqual({ spanKhz: 100, rbwKhz: 9, vbwKhz: 30 });
    expect(autoSanDefaults(12_000_000)).toEqual({ spanKhz: 200, rbwKhz: 9, vbwKhz: 30 });
    expect(autoSanDefaults(45_000_000)).toEqual({ spanKhz: 1000, rbwKhz: 120, vbwKhz: 300 });
  });

  it('computes PK, QP, and AVG live readings with correction and limit margins', () => {
    expect(ALL_LIVE_DETECTORS).toEqual(['PK', 'QP', 'AVG']);
    const corr = () => 10;
    const pk = liveReading(35.5, 1_000_000, 'PK', DEFAULT_LIMIT_SPEC, corr);
    const qp = liveReading(30.0, 1_000_000, 'QP', DEFAULT_LIMIT_SPEC, corr);
    const avg = liveReading(25.0, 1_000_000, 'AVG', DEFAULT_LIMIT_SPEC, corr);
    expect(pk.readingDb).toBe(45.5);
    expect(pk.limitSlot).toBe('A');
    expect(pk.pass).toBe(true);
    expect(qp.readingDb).toBe(40.0);
    expect(qp.limitSlot).toBe('A');
    expect(avg.readingDb).toBe(35.0);
    expect(avg.limitSlot).toBe('B');
    expect(avg.pass).toBe(true);
  });

  it('enforces PK -> QP or QP+AVG and AVG -> AVG only, merging same-frequency points', () => {
    const list = [
      mk('m1', 500_000, 'PK'),
      mk('m2', 1_000_000, 'AVG'),
      mk('m3', 2_000_000, 'PK'),
      mk('m4', 2_000_020, 'AVG'),
    ];
    expect(buildBatchFinalItems(list, 'qp')).toEqual([
      { frequencyHz: 500_000, detectors: 'qp' },
      { frequencyHz: 1_000_000, detectors: 'avg' },
      { frequencyHz: 2_000_000, detectors: 'qp_avg' },
    ]);
    expect(buildBatchFinalItems(list, 'qp_avg')).toEqual([
      { frequencyHz: 500_000, detectors: 'qp_avg' },
      { frequencyHz: 1_000_000, detectors: 'avg' },
      { frequencyHz: 2_000_000, detectors: 'qp_avg' },
    ]);
  });

  it('keeps SAN Y-axis bounds rock-solid when live noise troughs fluctuate under MaxHold', () => {
    const frame1: Array<readonly [number, number, number, number, number]> = [
      [475_000, 12, 18, 56, 46],
      [500_000, -4, 22, 56, 46],
      [525_000, 14, 19, 56, 46],
    ];
    const b1 = computeStickySanYBounds(null, frame1, true, true);
    // Next sweep: live noise drops to -28 dBuV while MaxHold is unchanged
    const frame2: Array<readonly [number, number, number, number, number]> = [
      [475_000, -28, 18, 56, 46],
      [500_000, 10, 22, 56, 46],
      [525_000, -15, 19, 56, 46],
    ];
    const b2 = computeStickySanYBounds(b1, frame2, true, true);
    expect(b2).toEqual(b1);
    // Next sweep: live noise recovers to +15 dBuV; bounds must never shrink/bounce back
    const frame3: Array<readonly [number, number, number, number, number]> = [
      [475_000, 15, 18, 56, 46],
      [500_000, 18, 22, 56, 46],
      [525_000, 16, 19, 56, 46],
    ];
    const b3 = computeStickySanYBounds(b2, frame3, true, true);
    expect(b3).toEqual(b1);
  });

  it('pre-selects compliant default commit detectors by source marker type', () => {
    expect(defaultWriteDetectors('PK')).toEqual({ PK: false, QP: true, AVG: true });
    expect(defaultWriteDetectors('QP')).toEqual({ PK: false, QP: true, AVG: true });
    expect(defaultWriteDetectors('AVG')).toEqual({ PK: false, QP: false, AVG: true });
  });
});
