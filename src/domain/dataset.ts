import type { SweepDataset } from './types';

export const TOTAL_POINTS = 20_000;
export const MIN_FREQ_HZ = 150_000;
export const MAX_FREQ_HZ = 30_000_000;
export const MID_KNOT_FREQ_HZ = 500_000;
export const MID_KNOT_INDEX = 4_545;
export const STEP_FREQ_HZ = 5_000_000;
export const STEP_FREQ_INDEX = 13_236;

interface SpurSpec {
  readonly centerHz: number;
  readonly widthHz: number;
  readonly pkGain: number;
  readonly qpRatio: number;
  readonly avgRatio: number;
}

const SPURS: readonly SpurSpec[] = [
  { centerHz: 185_000, widthHz: 14_000, pkGain: 26.5, qpRatio: 0.88, avgRatio: 0.72 },
  { centerHz: 320_000, widthHz: 22_000, pkGain: 23.0, qpRatio: 0.87, avgRatio: 0.69 },
  { centerHz: 492_000, widthHz: 24_000, pkGain: 25.2, qpRatio: 0.90, avgRatio: 0.75 },
  { centerHz: 780_000, widthHz: 38_000, pkGain: 21.8, qpRatio: 0.85, avgRatio: 0.64 },
  { centerHz: 1_350_000, widthHz: 52_000, pkGain: 27.6, qpRatio: 0.91, avgRatio: 0.78 },
  { centerHz: 2_450_000, widthHz: 85_000, pkGain: 22.4, qpRatio: 0.86, avgRatio: 0.66 },
  { centerHz: 3_820_000, widthHz: 110_000, pkGain: 19.5, qpRatio: 0.84, avgRatio: 0.62 },
  { centerHz: 5_000_000, widthHz: 95_000, pkGain: 27.8, qpRatio: 0.92, avgRatio: 0.79 },
  { centerHz: 7_600_000, widthHz: 190_000, pkGain: 24.5, qpRatio: 0.88, avgRatio: 0.71 },
  { centerHz: 13_560_000, widthHz: 260_000, pkGain: 29.4, qpRatio: 0.93, avgRatio: 0.82 },
  { centerHz: 21_400_000, widthHz: 420_000, pkGain: 21.0, qpRatio: 0.84, avgRatio: 0.60 },
  { centerHz: 27_120_000, widthHz: 520_000, pkGain: 23.5, qpRatio: 0.87, avgRatio: 0.67 },
];

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundDb(value: number): number {
  return Math.round(value * 100) / 100;
}

function fillLogFreqSegment(
  freqHz: Float64Array,
  startIdx: number,
  endIdx: number,
  startHz: number,
  endHz: number,
): void {
  const spanCount = endIdx - startIdx;
  const log0 = Math.log(startHz);
  const log1 = Math.log(endHz);
  for (let i = startIdx; i <= endIdx; i += 1) {
    if (i === startIdx) {
      freqHz[i] = startHz;
    } else if (i === endIdx) {
      freqHz[i] = endHz;
    } else {
      const t = (i - startIdx) / spanCount;
      const raw = Math.round(Math.exp(log0 + (log1 - log0) * t));
      const prev = freqHz[i - 1] ?? startHz;
      freqHz[i] = Math.max(prev + 1, raw);
    }
  }
}

/**
 * 生成确定性 20,000 点离线预扫数据集（150 kHz ~ 30 MHz），包含 PK / AVG / QP。
 * 索引 0 为 150,000 Hz，索引 4,545 为 500,000 Hz，索引 13,236 为 5,000,000 Hz，索引 19,999 为 30,000,000 Hz。
 */
export function createDeterministicSweepDataset(seed = 20261124): SweepDataset {
  const freqHz = new Float64Array(TOTAL_POINTS);
  const pk = new Float64Array(TOTAL_POINTS);
  const avg = new Float64Array(TOTAL_POINTS);
  const qp = new Float64Array(TOTAL_POINTS);

  fillLogFreqSegment(freqHz, 0, MID_KNOT_INDEX, MIN_FREQ_HZ, MID_KNOT_FREQ_HZ);
  fillLogFreqSegment(freqHz, MID_KNOT_INDEX, STEP_FREQ_INDEX, MID_KNOT_FREQ_HZ, STEP_FREQ_HZ);
  fillLogFreqSegment(freqHz, STEP_FREQ_INDEX, TOTAL_POINTS - 1, STEP_FREQ_HZ, MAX_FREQ_HZ);

  const rand = createMulberry32(seed);

  for (let i = 0; i < TOTAL_POINTS; i += 1) {
    const f = freqHz[i] ?? MIN_FREQ_HZ;
    const fMhz = f / 1_000_000;
    const logPos = Math.log10(f / MIN_FREQ_HZ) / Math.log10(MAX_FREQ_HZ / MIN_FREQ_HZ);

    // 基础噪声底：低频略高，中频平稳，高频微抬
    const floor = 31.5 - 5.2 * logPos + 2.4 * Math.sin(logPos * Math.PI * 3.1);

    // 开关电源基频谐波包络（约 68 kHz 及其谐波衰减）
    const harmonicPhase = Math.abs(Math.sin((Math.PI * f) / 68_000));
    const harmonicBump = Math.pow(1 - harmonicPhase, 6) * (7.5 * (1 - 0.55 * logPos));

    // 窄带干扰尖峰叠加
    let spurPk = 0;
    let spurQp = 0;
    let spurAvg = 0;
    for (const spur of SPURS) {
      const df = f - spur.centerHz;
      const norm = df / spur.widthHz;
      if (Math.abs(norm) <= 4.5) {
        const g = Math.exp(-0.5 * norm * norm) * spur.pkGain;
        if (g > spurPk) {
          spurPk = g;
          spurQp = g * spur.qpRatio;
          spurAvg = g * spur.avgRatio;
        }
      }
    }

    const n1 = (rand() - 0.5) * 3.8;
    const n2 = (rand() - 0.5) * 1.9;
    const ripple = 1.1 * Math.cos(fMhz * 2.7 + i * 0.015);

    const pkVal = roundDb(floor + harmonicBump + spurPk + n1 + ripple + 3.2);
    const qpGap = 1.4 + rand() * 2.1;
    const rawQp = floor + harmonicBump * 0.78 + spurQp + n2 + ripple * 0.8 + 1.1;
    const qpVal = roundDb(Math.min(pkVal - 0.25, Math.max(rawQp, pkVal - qpGap - 3.5)));

    const avgGap = 2.1 + rand() * 2.8;
    const rawAvg = floor - 4.4 + harmonicBump * 0.45 + spurAvg + n2 * 0.65;
    const avgVal = roundDb(Math.min(qpVal - 0.3, Math.max(rawAvg, qpVal - avgGap - 5.0)));

    pk[i] = pkVal;
    qp[i] = qpVal;
    avg[i] = avgVal;
  }

  return {
    length: TOTAL_POINTS,
    freqHz,
    pk,
    avg,
    qp,
  };
}
