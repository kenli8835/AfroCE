import { describe, expect, it } from 'vitest';
import {
  buildLimitPolyline,
  evalLimitPairAtHz,
  resolveArchiveLimitSpec,
  resolveLimitSpec,
} from '../src/domain/limits';
import {
  findMinMarginPointInRange,
  findNearestReceivedPoint,
} from '../src/domain/markerPicker';
import type { SweepDataset } from '../src/domain/types';

describe('archiveCompat 限值独立解析与缺失 QP/限值兼容', () => {
  it('resolveLimitSpec 正确解析 en55032_b 与自定义名称', () => {
    const spec = resolveLimitSpec('en55032_b', 'EN 55032 Class B (CE)', '');
    expect(spec.id).toBe('en55032_b');
    expect(spec.name).toBe('EN 55032 Class B (CE)');
    expect(spec.missingLimitA).toBe(false);
    expect(spec.missingLimitB).toBe(false);
    expect(spec.missingNotice).toBeNull();
  });

  it('独立解析 limitId (A) 与 limitBId (B)，互不覆盖', () => {
    const spec = resolveArchiveLimitSpec({
      limitId: 'en55032_b',
      limitBId: 'cispr32_a',
    });
    expect(spec.missingLimitA).toBe(false);
    expect(spec.missingLimitB).toBe(false);
    expect(spec.missingNotice).toBeNull();

    // 1 MHz: en55032_b 的 A 为 56 dBμV，cispr32_a 的 B 为 60 dBμV
    const pair = evalLimitPairAtHz(spec, 1_000_000);
    expect(pair.limitA).toBe(56);
    expect(pair.limitB).toBe(60);
  });

  it('保留自定义限值的同频向下阶跃及较低边界值', () => {
    const spec = resolveArchiveLimitSpec({
      limitId: 'custom_step',
      limitAPoints: [[0.15, 66], [0.5, 66], [0.5, 56], [1, 56]],
      limitAInterp: 'LIN',
    });

    expect(evalLimitPairAtHz(spec, 500_000, 'left').limitA).toBe(66);
    expect(evalLimitPairAtHz(spec, 500_000, 'right').limitA).toBe(56);
    expect(evalLimitPairAtHz(spec, 500_000).limitA).toBe(56);
    const points = buildLimitPolyline(spec, 150_000, 1_000_000, 'LIN');
    expect(points.filter((p) => p.freqHz === 500_000).map((p) => p.limitA)).toEqual([66, 56]);
  });

  it('未知 limitId 或 limitBId 绝不回退默认曲线，并给出明确缺失提示', () => {
    const specBothUnknown = resolveArchiveLimitSpec({
      limitId: 'custom_missing_a',
      limitBId: 'custom_missing_b',
      limitAName: '客户定制 A',
      limitBName: '客户定制 B',
    });
    expect(specBothUnknown.missingLimitA).toBe(true);
    expect(specBothUnknown.missingLimitB).toBe(true);
    expect(specBothUnknown.missingNotice).toContain('未找到原限值曲线');
    expect(specBothUnknown.missingNotice).toContain('客户定制 A');
    expect(specBothUnknown.missingNotice).toContain('客户定制 B');
    expect(buildLimitPolyline(specBothUnknown, 150_000, 30_000_000)).toEqual([]);

    const pair = evalLimitPairAtHz(specBothUnknown, 1_000_000);
    expect(Number.isNaN(pair.limitA)).toBe(true);
    expect(Number.isNaN(pair.limitB)).toBe(true);

    // A 已知、B 未知时只画 A，B 保持 NaN 并提示 B 缺失
    const specOnlyBUnknown = resolveArchiveLimitSpec({
      limitId: 'en55032_b',
      limitBId: 'unknown_b_999',
    });
    expect(specOnlyBUnknown.missingLimitA).toBe(false);
    expect(specOnlyBUnknown.missingLimitB).toBe(true);
    expect(specOnlyBUnknown.missingNotice).toContain('unknown_b_999');
    const pair2 = evalLimitPairAtHz(specOnlyBUnknown, 1_000_000);
    expect(pair2.limitA).toBe(56);
    expect(Number.isNaN(pair2.limitB)).toBe(true);
  });

  it('缺失 QP（全 NaN）时，选点安全返回 null 而 PK/AVG 仍正常工作', () => {
    const ds: SweepDataset = {
      length: 3,
      freqHz: new Float64Array([150_000, 155_000, 160_000]),
      pk: new Float64Array([60.1, 59.2, 58.3]),
      avg: new Float64Array([48.1, 47.2, 46.3]),
      qp: new Float64Array([Number.NaN, Number.NaN, Number.NaN]),
    };
    const spec = resolveLimitSpec('en55032_b');

    expect(findNearestReceivedPoint(ds, 3, 155_000, 'QP', spec)).toBeNull();
    expect(
      findMinMarginPointInRange(ds, 3, { startHz: 150_000, endHz: 160_000 }, 'QP', spec),
    ).toBeNull();

    const pk = findNearestReceivedPoint(ds, 3, 155_000, 'PK', spec);
    expect(pk?.rawIndex).toBe(1);
    expect(pk?.readingDb).toBe(59.2);
  });
});
