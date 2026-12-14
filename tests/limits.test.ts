import { describe, expect, it } from 'vitest';
import {
  buildLimitPolyline,
  DEFAULT_LIMIT_SPEC,
  evalLimitPairAtHz,
  getLimitForDetector,
} from '../src/domain/limits';
import type { LimitSpec } from '../src/domain/types';
import { configuredLimits, DEFAULT_CONFIG, type CurveEntry } from '../src/domain/workbenchConfig';

describe('limits', () => {
  it('samples the logarithmic limit on a linear axis and keeps both step endpoints', () => {
    const points = buildLimitPolyline(DEFAULT_LIMIT_SPEC, 150_000, 30_000_000, 'LIN');
    const midpoint = points.find((p) => Math.abs(p.freqHz - Math.sqrt(150_000 * 500_000)) < 1e-6);
    expect(midpoint?.limitA).toBeCloseTo(61, 10);
    expect(points.filter((p) => p.freqHz === 5_000_000).map((p) => p.limitA)).toEqual([56, 60]);
  });

  it('PK/QP 使用限值 A，AVG 使用限值 B', () => {
    const f = 1_000_000;
    const pk = getLimitForDetector(DEFAULT_LIMIT_SPEC, f, 'PK');
    const qp = getLimitForDetector(DEFAULT_LIMIT_SPEC, f, 'QP');
    const avg = getLimitForDetector(DEFAULT_LIMIT_SPEC, f, 'AVG');

    expect(pk).toEqual({ limitDb: 56, limitSlot: 'A' });
    expect(qp).toEqual({ limitDb: 56, limitSlot: 'A' });
    expect(avg).toEqual({ limitDb: 46, limitSlot: 'B' });
  });

  it('在 5,000,000 Hz 同频阶跃点严格取较低值，左右侧可区分', () => {
    const left = evalLimitPairAtHz(DEFAULT_LIMIT_SPEC, 5_000_000, 'left');
    const right = evalLimitPairAtHz(DEFAULT_LIMIT_SPEC, 5_000_000, 'right');
    const minEval = evalLimitPairAtHz(DEFAULT_LIMIT_SPEC, 5_000_000, 'min');

    expect(left).toEqual({ limitA: 56, limitB: 46 });
    expect(right).toEqual({ limitA: 60, limitB: 50 });
    expect(minEval).toEqual({ limitA: 56, limitB: 46 });

    expect(getLimitForDetector(DEFAULT_LIMIT_SPEC, 5_000_000, 'PK').limitDb).toBe(56);
    expect(getLimitForDetector(DEFAULT_LIMIT_SPEC, 5_000_000, 'QP').limitDb).toBe(56);
    expect(getLimitForDetector(DEFAULT_LIMIT_SPEC, 5_000_000, 'AVG').limitDb).toBe(46);
  });

  it('向下阶跃的同频边界也严格取较低值', () => {
    const downStepSpec: LimitSpec = {
      id: 'down-step',
      name: 'Down Step Spec',
      labelA: 'A',
      labelB: 'B',
      segments: [
        {
          f0Hz: 150_000,
          f1Hz: 2_000_000,
          limitA0: 64,
          limitA1: 64,
          limitB0: 54,
          limitB1: 54,
          interp: 'LOG',
        },
        {
          f0Hz: 2_000_000,
          f1Hz: 30_000_000,
          limitA0: 55,
          limitA1: 55,
          limitB0: 45,
          limitB1: 45,
          interp: 'LOG',
        },
      ],
    };

    expect(evalLimitPairAtHz(downStepSpec, 2_000_000, 'min')).toEqual({
      limitA: 55,
      limitB: 45,
    });
  });

  it('150 kHz ~ 500 kHz 区间按对数插值正确计算', () => {
    const start = evalLimitPairAtHz(DEFAULT_LIMIT_SPEC, 150_000);
    const end = evalLimitPairAtHz(DEFAULT_LIMIT_SPEC, 500_000);
    expect(start).toEqual({ limitA: 66, limitB: 56 });
    expect(end).toEqual({ limitA: 56, limitB: 46 });

    // 几何中点 sqrt(150k * 500k) ≈ 273,861.2788 Hz 处限值应为算术中点 61 / 51
    const geoMidHz = Math.sqrt(150_000 * 500_000);
    const mid = evalLimitPairAtHz(DEFAULT_LIMIT_SPEC, geoMidHz);
    expect(mid.limitA).toBeCloseTo(61, 10);
    expect(mid.limitB).toBeCloseTo(51, 10);
  });

  it('合并的 QP+AVG 限值在设为 Limit A 时取 QP，设为 Limit B 时取 AVG', () => {
    const dual: CurveEntry = {
      id: 'dual_en50121',
      name: 'BS EN 50121-5',
      kind: 'QP+AVG',
      interpolation: 'LOG',
      phase: '',
      points: [[0.15, 79], [0.5, 79], [0.5, 73], [30, 73]],
      avgPoints: [[0.15, 66], [0.5, 66], [0.5, 60], [30, 60]],
    };
    const cfg = {
      ...DEFAULT_CONFIG,
      limits: [dual],
      scan: { ...DEFAULT_CONFIG.scan, limitA: dual.id, limitB: dual.id },
    };
    const spec = configuredLimits(cfg);
    expect(spec.labelA).toBe('BS EN 50121-5 (QP)');
    expect(spec.labelB).toBe('BS EN 50121-5 (AVG)');
    expect(evalLimitPairAtHz(spec, 300_000)).toEqual({ limitA: 79, limitB: 66 });
    expect(evalLimitPairAtHz(spec, 2_000_000)).toEqual({ limitA: 73, limitB: 60 });
    expect(getLimitForDetector(spec, 2_000_000, 'QP')).toEqual({ limitDb: 73, limitSlot: 'A' });
    expect(getLimitForDetector(spec, 2_000_000, 'AVG')).toEqual({ limitDb: 60, limitSlot: 'B' });
  });
});
