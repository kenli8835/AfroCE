import { describe, expect, it } from 'vitest';
import {
  CE6, DEFAULT_CONFIG, parseLegacyMacro, scriptStandards, standardScriptRanges, type CurveEntry,
} from '../src/domain/workbenchConfig';

describe('标准脚本与实际曲线', () => {
  it('使用库中的标准、覆盖频率与 AC 电源端限值', () => {
    const standards = scriptStandards(DEFAULT_CONFIG);
    expect(standards.find((s) => s.standardId === 'en55015_ce')).toMatchObject({ startMhz: 0.009, stopMhz: 30 });
    expect(standards.find((s) => s.standardId === 'cispr32_b')).toMatchObject({ limitA: 'cispr32_b', limitB: 'cispr32_b' });
    expect(standards.some((s) => ['en55014_clamp', 'isn_b', 'isn_a'].includes(s.standardId))).toBe(false);
  });
  it('保存每条真实曲线的覆盖范围并取共同覆盖，避免推算缺段', () => {
    const qp: CurveEntry = { id: 'qp', name: '台架标准 B', kind: 'QP', points: [[30, 60], [0.009, 110]], interpolation: 'LOG', phase: '' };
    const avg: CurveEntry = { ...qp, id: 'avg', kind: 'AVG', points: [[0.15, 50], [30, 50]] };
    const config = { ...DEFAULT_CONFIG, limits: [qp, avg] };
    expect(scriptStandards(config).find((s) => s.standardId === 'qp')).toMatchObject({
      limitA: 'qp', limitB: 'avg', qpBand: [0.009, 30], avgBand: [0.15, 30], startMhz: 0.15, stopMhz: 30,
    });
    expect(scriptStandards({ ...config, limits: [qp] }).some((s) => s.standardId === 'qp')).toBe(false);
  });
  it('六段连续覆盖照明和经典频段', () => {
    expect(standardScriptRanges(0.15, 30)).toEqual(CE6);
    for (const [low, high] of [[0.009, 30], [0.14, 31]] as const) {
      const ranges = standardScriptRanges(low, high);
      expect(ranges).toHaveLength(6);
      expect(ranges[0]?.[0]).toBe(low);
      expect(ranges.at(-1)?.[1]).toBe(high);
      ranges.forEach(([start, stop], i) => {
        expect(stop).toBeGreaterThan(start);
        if (i) expect(ranges[i - 1]?.[1]).toBe(start);
      });
    }
    expect(() => standardScriptRanges(0, 30)).toThrow();
  });
  it('保留 .mac 的原相线、分段、终测与自动存盘标志', () => {
    const imported = parseLegacyMacro('Polarization\nN相\nPc_peak\n0.15\n30\nRead_QP\nSave_Trace', '旧脚本');
    expect(imported).toMatchObject({ lines: 'N', ranges: [[0.15, 30]], qp: true, avg: false, autoSave: true });
    expect(imported.standardScript).toBeUndefined();
  });
});
