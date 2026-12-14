import { describe, expect, it } from 'vitest';
import {
  createDeterministicSweepDataset,
  STEP_FREQ_HZ,
  STEP_FREQ_INDEX,
} from '../src/domain/dataset';
import { DEFAULT_LIMIT_SPEC } from '../src/domain/limits';
import {
  findMinMarginPointInRange,
  findNearestReceivedPoint,
  pickAutomaticPeaksMulti,
} from '../src/domain/markerPicker';
import type { SweepDataset } from '../src/domain/types';

describe('markerPicker', () => {
  it('ranks unrounded margins and preserves the original reading', () => {
    const sequence = new Float64Array([55.991, 55.994]);
    const dataset: SweepDataset = {
      length: 2,
      freqHz: new Float64Array([1_000_000, 1_000_001]),
      pk: sequence,
      qp: sequence,
      avg: sequence,
    };
    const marker = findMinMarginPointInRange(dataset, 2, {
      startHz: 1_000_000,
      endHz: 1_000_001,
    }, 'PK', DEFAULT_LIMIT_SPEC);
    expect(marker?.rawIndex).toBe(1);
    expect(marker?.readingDb).toBe(55.994);
    expect(marker?.marginDb).toBeCloseTo(0.006);
  });

  it('左键最近点仅在已接收原始点中检索并保留原始精度', () => {
    const ds = createDeterministicSweepDataset();

    // 仅接收到前 100 点时，即使点击 10 MHz 也只能落到已接收的最后一个点（index 99）
    const partial = findNearestReceivedPoint(ds, 100, 10_000_000, 'PK', DEFAULT_LIMIT_SPEC);
    expect(partial).not.toBeNull();
    expect(partial?.rawIndex).toBe(99);
    expect(partial?.freqHz).toBe(ds.freqHz[99]);

    // 全量接收时精确命中 5,000,000 Hz 原始点
    const exactStep = findNearestReceivedPoint(
      ds,
      ds.length,
      STEP_FREQ_HZ + 10,
      'QP',
      DEFAULT_LIMIT_SPEC,
    );
    expect(exactStep).not.toBeNull();
    expect(exactStep?.rawIndex).toBe(STEP_FREQ_INDEX);
    expect(exactStep?.freqHz).toBe(STEP_FREQ_HZ);
    expect(exactStep?.limitDb).toBe(56);
    expect(exactStep?.limitSlot).toBe('A');
    expect(exactStep?.pickMode).toBe('nearest');
  });

  it('范围内选余量最小点正确区分 PK(限值A) 与 AVG(限值B) 及阶跃边界', () => {
    const customDs: SweepDataset = {
      length: 4,
      freqHz: new Float64Array([4_900_000, 5_000_000, 5_100_000, 6_000_000]),
      // 4.9M 限值A=56, 5.0M 阶跃点限值A=min(56,60)=56, 5.1M 限值A=60
      // PK 余量: 4.9M -> 56-53=3; 5.0M -> 56-55=1 (最小!); 5.1M -> 60-58=2
      pk: new Float64Array([53.0, 55.0, 58.0, 52.0]),
      qp: new Float64Array([50.0, 52.0, 54.0, 49.0]),
      // AVG 限值B: 4.9M=46, 5.0M=46, 5.1M=50
      // AVG 余量: 4.9M -> 46-41=5; 5.0M -> 46-42=4; 5.1M -> 50-48.5=1.5 (最小!)
      avg: new Float64Array([41.0, 42.0, 48.5, 40.0]),
    };

    const pkWorst = findMinMarginPointInRange(
      customDs,
      4,
      { startHz: 4_850_000, endHz: 5_500_000 },
      'PK',
      DEFAULT_LIMIT_SPEC,
    );
    expect(pkWorst).not.toBeNull();
    expect(pkWorst?.rawIndex).toBe(1);
    expect(pkWorst?.freqHz).toBe(5_000_000);
    expect(pkWorst?.limitDb).toBe(56);
    expect(pkWorst?.limitSlot).toBe('A');
    expect(pkWorst?.marginDb).toBe(1);
    expect(pkWorst?.pickMode).toBe('range-min-margin');

    const avgWorst = findMinMarginPointInRange(
      customDs,
      4,
      { startHz: 4_850_000, endHz: 5_500_000 },
      'AVG',
      DEFAULT_LIMIT_SPEC,
    );
    expect(avgWorst).not.toBeNull();
    expect(avgWorst?.rawIndex).toBe(2);
    expect(avgWorst?.freqHz).toBe(5_100_000);
    expect(avgWorst?.limitDb).toBe(50);
    expect(avgWorst?.limitSlot).toBe('B');
    expect(avgWorst?.marginDb).toBe(1.5);
  });

  it('方案A自动标点：6子频段均衡覆盖、防止1-1.6MHz宽带包扎堆且PK+AVG成对12点', () => {
    // 构造 0.15~30 MHz 扫描数据：在 1.0~1.6 MHz 放 6 个间隔 100 kHz 的高毛刺峰，
    // 同时在其余 5 个标准子频段各放 1 个略低的明显波峰（整体余量均 > 20 dB）
    const freqs: number[] = [];
    for (let f = 150_000; f <= 30_000_000; f += 20_000) freqs.push(f);
    const n = freqs.length;
    const pk = new Float64Array(n).fill(15);
    const avg = new Float64Array(n).fill(8);
    const setPeak = (targetHz: number, pkVal: number, avgVal: number) => {
      const idx = freqs.findIndex((f) => Math.abs(f - targetHz) <= 10_000);
      if (idx > 0 && idx < n - 1) {
        pk[idx] = pkVal;
        avg[idx] = avgVal;
      }
    };
    // 1.0~1.6 MHz 密集 6 峰（旧算法会全部扎堆在这里）
    setPeak(1_050_000, 34, 24);
    setPeak(1_150_000, 33, 23);
    setPeak(1_250_000, 32, 22);
    setPeak(1_350_000, 35, 25);
    setPeak(1_450_000, 31, 21);
    setPeak(1_550_000, 30, 20);
    // 其余 5 个子频段代表峰
    setPeak(250_000, 29, 19);
    setPeak(750_000, 28, 18);
    setPeak(3_500_000, 31, 21);
    setPeak(7_500_000, 29, 19);
    setPeak(18_000_000, 27, 17);

    const ds: SweepDataset = { length: n, freqHz: new Float64Array(freqs), pk, qp: new Float64Array(n), avg };
    const marks = pickAutomaticPeaksMulti(ds, n, ['PK', 'AVG'], DEFAULT_LIMIT_SPEC, undefined, 6);

    // 应产出 6 组 PK+AVG = 12 个标点，且每组 PK 与 AVG 频率严格成对相同
    expect(marks.length).toBe(12);
    const pkMarks = marks.filter((m) => m.detector === 'PK');
    const avgMarks = marks.filter((m) => m.detector === 'AVG');
    expect(pkMarks.length).toBe(6);
    expect(avgMarks.length).toBe(6);
    expect(pkMarks.map((m) => m.freqHz)).toEqual(avgMarks.map((m) => m.freqHz));

    // 1.0~2.0 MHz 频段内不扎堆（最多保留满足对数间距的代表峰，最强峰 1.35 MHz 必入选），且覆盖多频段
    const in1to2M = pkMarks.filter((m) => m.freqHz >= 1_000_000 && m.freqHz < 2_000_000);
    expect(in1to2M.length).toBeLessThanOrEqual(2);
    expect(in1to2M.some((m) => Math.abs(m.freqHz - 1_350_000) < 20_000)).toBe(true);
    expect(pkMarks.some((m) => m.freqHz >= 2_000_000 && m.freqHz < 5_000_000)).toBe(true);
    expect(pkMarks.some((m) => m.freqHz >= 5_000_000)).toBe(true);
  });

  it('PK 与 AVG 各自独立标峰：同频段内 PK 最高峰与 AVG 最高峰错开时互不迁就', () => {
    const freqs: number[] = [];
    for (let f = 150_000; f <= 30_000_000; f += 10_000) freqs.push(f);
    const n = freqs.length;
    const pk = new Float64Array(n).fill(15);
    const avg = new Float64Array(n).fill(8);
    const setAt = (targetHz: number, pkVal: number, avgVal: number) => {
      const idx = freqs.findIndex((f) => Math.abs(f - targetHz) <= 5_000);
      if (idx > 0 && idx < n - 1) {
        pk[idx] = pkVal;
        avg[idx] = avgVal;
      }
    };
    // 1.08 MHz 为 PK 最高峰(34 dBuV, 余量 22)，1.12 MHz 为 AVG 最高峰(26 dBuV, 余量 20)
    setAt(1_080_000, 34, 20);
    setAt(1_120_000, 31, 26);

    const ds: SweepDataset = { length: n, freqHz: new Float64Array(freqs), pk, qp: new Float64Array(n), avg };
    const marks = pickAutomaticPeaksMulti(ds, n, ['PK', 'AVG'], DEFAULT_LIMIT_SPEC, undefined, 6);
    const pkInBand = marks.filter((m) => m.detector === 'PK' && m.freqHz >= 1_000_000 && m.freqHz < 2_000_000);
    const avgInBand = marks.filter((m) => m.detector === 'AVG' && m.freqHz >= 1_000_000 && m.freqHz < 2_000_000);
    expect(pkInBand[0]?.freqHz).toBeCloseTo(1_080_000, -4);
    expect(avgInBand[0]?.freqHz).toBeCloseTo(1_120_000, -4);
  });

  it('过滤频段边界半山腰假峰：0.99 MHz 贴在 1.08 MHz 大峰山坡上时绝不误标半山腰', () => {
    const freqs: number[] = [];
    for (let f = 150_000; f <= 30_000_000; f += 10_000) freqs.push(f);
    const n = freqs.length;
    const pk = new Float64Array(n).fill(14);
    const avg = new Float64Array(n).fill(6);
    const setPk = (targetHz: number, val: number) => {
      const idx = freqs.findIndex((f) => Math.abs(f - targetHz) <= 5_000);
      if (idx > 0 && idx < n - 1) pk[idx] = val;
    };
    // 0.56 MHz 为 0.5-1.0 MHz 段真正的独立小峰 (19 dB)
    setPk(560_000, 19);
    // 0.99 MHz 是紧贴 1.08 MHz 大峰左侧的半山腰小台阶 (24 dB)，右侧 1.08 MHz 才是真山顶 (33 dB)
    setPk(990_000, 24);
    setPk(1_080_000, 33);
    setPk(1_380_000, 33.5);

    const ds: SweepDataset = { length: n, freqHz: new Float64Array(freqs), pk, qp: new Float64Array(n), avg };
    const marks = pickAutomaticPeaksMulti(ds, n, ['PK'], DEFAULT_LIMIT_SPEC, undefined, 6);
    // 绝不能标到 0.99 MHz 半山腰
    expect(marks.some((m) => Math.abs(m.freqHz - 990_000) < 20_000)).toBe(false);
    // 真正的山顶 1.08 MHz 和 1.38 MHz 都应被准确识别
    expect(marks.some((m) => Math.abs(m.freqHz - 1_080_000) < 20_000)).toBe(true);
    expect(marks.some((m) => Math.abs(m.freqHz - 1_380_000) < 20_000)).toBe(true);
  });

  it('轻量峰突度防毛刺：余量相近时优先选高突度窄带尖峰而非平坦底噪随机毛刺', () => {
    const freqs: number[] = [];
    for (let f = 150_000; f <= 30_000_000; f += 10_000) freqs.push(f);
    const n = freqs.length;
    const pk = new Float64Array(n).fill(15);
    const avg = new Float64Array(n).fill(6);
    // 2.0-2.4 MHz 设为 28.0 dB 平坦高台 + 2.20 MHz 仅高出 0.5 dB 的小毛刺 (28.5 dB, 突度 0.5 dB)
    for (let i = 0; i < n; i++) {
      if (freqs[i]! >= 2_000_000 && freqs[i]! <= 2_400_000) pk[i] = 28.0;
    }
    const noiseSpikeIdx = freqs.findIndex((f) => Math.abs(f - 2_200_000) <= 5_000);
    pk[noiseSpikeIdx] = 28.5;
    // 3.50 MHz 放一个从 15 dB 底噪拔地而起的窄带真尖峰 (28.0 dB, 突度 13 dB)
    const sharpIdx = freqs.findIndex((f) => Math.abs(f - 3_500_000) <= 5_000);
    pk[sharpIdx] = 28.0;

    const ds: SweepDataset = { length: n, freqHz: new Float64Array(freqs), pk, qp: new Float64Array(n), avg };
    const top1 = pickAutomaticPeaksMulti(ds, n, ['PK'], DEFAULT_LIMIT_SPEC, undefined, 1);
    expect(top1.length).toBe(1);
    expect(top1[0]?.freqHz).toBeCloseTo(3_500_000, -4);
  });

  it('方案A自动标点：余量小于6dB的风险峰无条件优先入选', () => {
    const freqs: number[] = [];
    for (let f = 150_000; f <= 30_000_000; f += 20_000) freqs.push(f);
    const n = freqs.length;
    const pk = new Float64Array(n).fill(15);
    const avg = new Float64Array(n).fill(8);
    const setPeak = (targetHz: number, pkVal: number, avgVal: number) => {
      const idx = freqs.findIndex((f) => Math.abs(f - targetHz) <= 10_000);
      if (idx > 0 && idx < n - 1) {
        pk[idx] = pkVal;
        avg[idx] = avgVal;
      }
    };
    // 在 2~5 MHz 内放两个间隔足够（>26%）的超标/临界风险峰（限值A=56）
    setPeak(2_190_000, 58, 48); // 超标 -2 dB
    setPeak(3_590_000, 53, 43); // 临界 +3 dB
    const ds: SweepDataset = { length: n, freqHz: new Float64Array(freqs), pk, qp: new Float64Array(n), avg };
    const marks = pickAutomaticPeaksMulti(ds, n, ['PK'], DEFAULT_LIMIT_SPEC, undefined, 6);
    const chosenHz = marks.map((m) => m.freqHz);
    expect(chosenHz).toContain(2_190_000);
    expect(chosenHz).toContain(3_590_000);
  });
});
