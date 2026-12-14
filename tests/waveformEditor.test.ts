import { describe, expect, it } from 'vitest';
import {
  cloneSweepDataset,
  estimateNoiseFloorProfile,
  nudgeWaveformAtPoint,
  nudgeWaveformInRange,
  replaceWaveformFactors,
} from '../src/domain/waveformEditor';
import type { SweepDataset } from '../src/domain/types';

/**
 * 构造一条 60 点仿真波形：
 * - 底噪稳定在 PK=20 dBµV / AVG=12 dBµV
 * - index=15 为孤立单点尖峰（PK=45, AVG=35）
 * - index=35~45 为宽带包络鼓包（中心 index=40 处 PK=44, AVG=34，两侧平缓过渡）
 */
function makeRealisticSweep(): SweepDataset {
  const n = 60;
  const freqHz = new Float64Array(n);
  const pk = new Float64Array(n);
  const qp = new Float64Array(n);
  const avg = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    freqHz[i] = 1_000_000 + i * 50_000;
    pk[i] = 20;
    avg[i] = 12;
    qp[i] = NaN;
  }

  // 孤立单点毛刺
  pk[15] = 45;
  avg[15] = 35;

  // 宽带包络鼓包（11 点宽）
  for (let i = 35; i <= 45; i++) {
    const dist = Math.abs(i - 40);
    const bump = 24 * Math.cos((Math.PI * dist) / 12);
    pk[i] = 20 + bump;
    avg[i] = 12 + bump;
  }

  return { length: n, freqHz, pk, qp, avg };
}

describe('waveformEditor (光圈单点 / 包络 / 右键范围 + 底噪保护)', () => {
  it('滑动排序与逐窗口排序一致，包含缺失点、重复值、边缘和部分接收', () => {
    const length = 3400;
    const pk = Float64Array.from({ length }, (_, i) =>
      i % 13 === 0 ? NaN : i % 23 === 0 ? Infinity : i % 2 === 0 ? 0 : i % 5 - 2);
    const avg = Float64Array.from(pk, (value, i) => i < 60 ? NaN : value - 20);
    const origin = { length, pk, avg, qp: pk, freqHz: pk };

    for (const count of [0, 3, 97, length]) {
      const profile = estimateNoiseFloorProfile(origin, count);
      const halfWin = Math.min(50, Math.max(4, Math.floor(count * 0.015)));
      const smoothHalf = Math.min(10, Math.max(1, Math.floor(halfWin / 4)));
      for (const detector of ['pk', 'avg'] as const) {
        const raw = Array.from({ length: count }, (_, i) => {
          const sorted = origin[detector].slice(Math.max(0, i - halfWin), Math.min(i + halfWin + 1, count))
            .filter(Number.isFinite).sort();
          return sorted[Math.floor((sorted.length - 1) * 0.25)] ?? NaN;
        });
        const expected = Float64Array.from({ length }, (_, i) => {
          if (i >= count || !Number.isFinite(raw[i])) return NaN;
          const window = raw.slice(Math.max(0, i - smoothHalf), i + smoothHalf + 1).filter(Number.isFinite);
          return window.reduce((sum, value) => sum + value, 0) / window.length;
        });
        expect(profile[detector]).toEqual(expected);
      }
    }
  });

  it('孤立窄带单点尖峰：智能模式下仅调节该单频点，两侧邻居不改动', () => {
    const origin = makeRealisticSweep();
    const snap = cloneSweepDataset(origin);
    const floor = estimateNoiseFloorProfile(origin, origin.length);

    const res = nudgeWaveformAtPoint(origin, origin.length, 'pk_avg', 15, -5, floor, 'auto', 'medium');
    expect(res.usedEnvelope).toBe(false);
    expect(res.dataset.pk[15]).toBeCloseTo(40, 3);
    expect(res.dataset.avg[15]).toBeCloseTo(30, 3);
    expect(res.dataset.pk[14]).toBe(20);
    expect(res.dataset.pk[16]).toBe(20);
    // 原数据不被污染
    expect(origin.pk[15]).toBe(snap.pk[15]);
  });

  it('宽带包络鼓包：智能模式下自动联动整个鼓包平滑升降，中心幅度最大且向两侧衰减', () => {
    const origin = makeRealisticSweep();
    const floor = estimateNoiseFloorProfile(origin, origin.length);

    const res = nudgeWaveformAtPoint(origin, origin.length, 'pk_avg', 40, -6, floor, 'auto', 'medium');
    expect(res.usedEnvelope).toBe(true);
    expect(res.affectedStart).toBeLessThan(40);
    expect(res.affectedEnd).toBeGreaterThan(40);

    const centerDrop = origin.pk[40]! - res.dataset.pk[40]!;
    const shoulderDrop = origin.pk[38]! - res.dataset.pk[38]!;
    expect(centerDrop).toBeCloseTo(6, 3);
    expect(shoulderDrop).toBeGreaterThan(1.5);
    expect(shoulderDrop).toBeLessThan(centerDrop);
  });

  it('底噪下限保护：无论连续向下调节多少次，单点与包络绝不低于局部底噪', () => {
    const origin = makeRealisticSweep();
    const floor = estimateNoiseFloorProfile(origin, origin.length);

    let ds = origin;
    for (let step = 0; step < 30; step++) {
      ds = nudgeWaveformAtPoint(ds, ds.length, 'pk_avg', 15, -3, floor, 'point', 'medium').dataset;
      ds = nudgeWaveformAtPoint(ds, ds.length, 'pk_avg', 40, -3, floor, 'auto', 'medium').dataset;
    }

    for (let i = 0; i < ds.length; i++) {
      expect(ds.pk[i]!).toBeGreaterThanOrEqual(floor.pk[i]! - 1e-6);
      expect(ds.avg[i]!).toBeGreaterThanOrEqual(floor.avg[i]! - 1e-6);
    }
    // 原本就处于底噪的普通点（如 index=5）往下调也不应被拉低
    const flatRes = nudgeWaveformAtPoint(origin, origin.length, 'pk_avg', 5, -5, floor, 'point', 'medium');
    expect(flatRes.dataset.pk[5]).toBe(20);
    expect(flatRes.dataset.avg[5]).toBe(12);
  });

  it('右键范围整体调节：范围内全部频点一起调节、范围外不动，且同样受底噪保护', () => {
    const origin = makeRealisticSweep();
    const floor = estimateNoiseFloorProfile(origin, origin.length);
    // 范围 2.75 MHz ~ 3.25 MHz（覆盖 index 35..45 整个鼓包）
    const range = { startHz: origin.freqHz[35]!, stopHz: origin.freqHz[45]! };

    const down = nudgeWaveformInRange(origin, origin.length, 'pk_avg', range, -5, floor);
    expect(down.pk[15]).toBe(45); // 范围外保持不变
    expect(down.pk[40]!).toBeCloseTo(origin.pk[40]! - 5, 3);

    // 极端向下拉 80 dB，范围内依然全部守住局部底噪
    const extreme = nudgeWaveformInRange(origin, origin.length, 'pk_avg', range, -80, floor);
    for (let i = 35; i <= 45; i++) {
      expect(extreme.pk[i]!).toBeGreaterThanOrEqual(floor.pk[i]! - 1e-6);
      expect(extreme.avg[i]!).toBeGreaterThanOrEqual(floor.avg[i]! - 1e-6);
    }

    // 向上调节正常抬升
    const up = nudgeWaveformInRange(origin, origin.length, 'pk', range, +4, floor);
    expect(up.pk[40]!).toBeCloseTo(origin.pk[40]! + 4, 3);
    expect(up.avg[40]).toBe(origin.avg[40]);
  });

  it('替换因子按 新读数 = 当前读数 - 旧因子 + 新因子 逐频点精确重算且支持连续替换', () => {
    const origin = makeRealisticSweep();
    const oldFac = new Float64Array(origin.length).fill(10.0);
    // 第一次替换：10 dB 旧因子 -> 12.5 dB 新因子（整体 +2.5 dB）
    const step1 = replaceWaveformFactors(origin, origin.length, oldFac, () => 12.5);
    expect(step1.dataset.pk[15]).toBeCloseTo(47.5, 2);
    expect(step1.dataset.avg[15]).toBeCloseTo(37.5, 2);
    expect(step1.factorDb[15]).toBeCloseTo(12.5, 2);

    // 第二次连续替换：12.5 dB -> 8.0 dB（相对原曲线 -2.0 dB）
    const step2 = replaceWaveformFactors(step1.dataset, step1.dataset.length, step1.factorDb, () => 8.0);
    expect(step2.dataset.pk[15]).toBeCloseTo(43.0, 2);
    expect(step2.dataset.avg[15]).toBeCloseTo(33.0, 2);
    expect(step2.factorDb[15]).toBeCloseTo(8.0, 2);
  });
});
