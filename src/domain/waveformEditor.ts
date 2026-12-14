import type { SweepDataset } from './types';

export type WaveformEditTarget = 'pk_avg' | 'pk' | 'avg';

export type PointNudgeMode = 'auto' | 'point' | 'envelope';

export type EnvelopeSpanPreset = 'narrow' | 'medium' | 'wide';

export interface WaveformEditRange {
  readonly startHz: number;
  readonly stopHz: number;
}

export interface NoiseFloorProfile {
  readonly length: number;
  readonly pk: Float64Array;
  readonly avg: Float64Array;
}

export interface PointNudgeResult {
  readonly dataset: SweepDataset;
  readonly affectedStart: number;
  readonly affectedEnd: number;
  readonly usedEnvelope: boolean;
}

/** 默认解锁密码（可在面板右上角钥匙图标中修改并持久化）。 */
export const DEFAULT_WAVEFORM_EDIT_PASSWORD = '888888';
const PASSWORD_STORAGE_KEY = 'afroce.waveformEditPassword.v1';

export function getWaveformEditPassword(): string {
  try {
    const saved = globalThis.localStorage?.getItem(PASSWORD_STORAGE_KEY);
    if (saved && saved.trim().length > 0) return saved.trim();
  } catch {
    // 忽略受限存储环境错误，回退默认密码
  }
  return DEFAULT_WAVEFORM_EDIT_PASSWORD;
}

export function verifyWaveformEditPassword(input: string): boolean {
  return input.trim() === getWaveformEditPassword();
}

export function changeWaveformEditPassword(oldPwd: string, newPwd: string): { ok: boolean; message: string } {
  if (!verifyWaveformEditPassword(oldPwd)) {
    return { ok: false, message: '旧密码不正确' };
  }
  const trimmed = newPwd.trim();
  if (trimmed.length < 4 || trimmed.length > 24) {
    return { ok: false, message: '新密码长度需为 4~24 位' };
  }
  try {
    globalThis.localStorage?.setItem(PASSWORD_STORAGE_KEY, trimmed);
  } catch {
    return { ok: false, message: '无法写入本机密码存储' };
  }
  return { ok: true, message: '密码已更新' };
}

export function cloneSweepDataset(dataset: SweepDataset): SweepDataset {
  return {
    length: dataset.length,
    freqHz: new Float64Array(dataset.freqHz),
    pk: new Float64Array(dataset.pk),
    qp: new Float64Array(dataset.qp),
    avg: new Float64Array(dataset.avg),
  };
}

function noiseWindowBound(window: Float64Array, size: number, value: number, afterEqual: boolean): number {
  let lo = 0;
  let hi = size;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const at = window[mid]!;
    if (at < value || (afterEqual && at === value)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 基于原始波形估算每个频点的局部底噪基线（滑动窗口第 25 百分位 + 轻度平滑）。
 * 必须在原始波形上预计算并锁定，避免连续向下调节导致底噪基线被拉低。
 */
function estimateChannelNoiseFloor(values: Float64Array, count: number): Float64Array {
  const safeCount = Math.min(count, values.length);
  const floor = new Float64Array(values.length);
  floor.fill(NaN);
  if (safeCount <= 0) return floor;

  const halfWin = Math.min(50, Math.max(4, Math.floor(safeCount * 0.015)));
  const raw = new Float64Array(safeCount);
  raw.fill(NaN);
  const window = new Float64Array(2 * halfWin + 1);
  let size = 0;
  let next = 0;

  for (let i = 0; i < safeCount; i++) {
    const leaving = i - halfWin - 1;
    // 同值按频点顺序排列，保持原稳定排序的取值规则。
    if (leaving >= 0 && Number.isFinite(values[leaving])) {
      const at = noiseWindowBound(window, size, values[leaving]!, false);
      window.copyWithin(at, at + 1, size);
      size--;
    }
    const right = Math.min(safeCount - 1, i + halfWin);
    while (next <= right) {
      const value = values[next++]!;
      if (!Number.isFinite(value)) continue;
      const at = noiseWindowBound(window, size, value, true);
      window.copyWithin(at + 1, at, size);
      window[at] = value;
      size++;
    }
    // 取 P25 作为局部底噪基准，既不被单个极低凹点拉偏，也不被宽带波峰抬高
    if (size) raw[i] = window[Math.floor((size - 1) * 0.25)]!;
  }

  const smoothHalf = Math.min(10, Math.max(1, Math.floor(halfWin / 4)));
  for (let i = 0; i < safeCount; i++) {
    if (!Number.isFinite(raw[i])) continue;
    let sum = 0;
    let valid = 0;
    const lo = Math.max(0, i - smoothHalf);
    const hi = Math.min(safeCount - 1, i + smoothHalf);
    for (let k = lo; k <= hi; k++) {
      const v = raw[k];
      if (v !== undefined && Number.isFinite(v)) {
        sum += v;
        valid++;
      }
    }
    floor[i] = valid > 0 ? sum / valid : raw[i]!;
  }
  return floor;
}

export function estimateNoiseFloorProfile(dataset: SweepDataset, count: number): NoiseFloorProfile {
  const safeCount = Math.min(count, dataset.length);
  return {
    length: safeCount,
    pk: estimateChannelNoiseFloor(dataset.pk, safeCount),
    avg: estimateChannelNoiseFloor(dataset.avg, safeCount),
  };
}

/** 确定性微小噪底纹理 [0, 1.1] dB，防止压到底噪时削出死直线。 */
function naturalFloorJitter(index: number): number {
  const x = Math.sin(index * 12.9898 + 78.233) * 43758.5453;
  const frac = x - Math.floor(x);
  return frac * 1.1;
}

/**
 * 对单个频点施加增减量并强制底噪下限保护：
 * - 向下调节时绝不低于局部底噪（带自然微纹理）；
 * - 若该点原本就低于或等于底噪，向下调节时保持原值不变；
 * - 向上调节时正常抬升。
 */
function applyPointDeltaWithFloor(
  currentVal: number,
  deltaDb: number,
  floorVal: number | undefined,
  index: number,
): number {
  if (!Number.isFinite(currentVal) || !Number.isFinite(deltaDb) || deltaDb === 0) return currentVal;
  if (deltaDb > 0) return currentVal + deltaDb;

  const hasFloor = floorVal !== undefined && Number.isFinite(floorVal);
  if (!hasFloor) return currentVal + deltaDb;

  const minAllowed = floorVal + naturalFloorJitter(index);
  if (currentVal <= minAllowed) return currentVal;
  return Math.max(minAllowed, currentVal + deltaDb);
}

function envelopeRadiusForPreset(preset: EnvelopeSpanPreset): number {
  if (preset === 'narrow') return 8;
  if (preset === 'wide') return 36;
  return 18;
}

function autoMaxScanForPreset(preset: EnvelopeSpanPreset): number {
  if (preset === 'narrow') return 14;
  if (preset === 'wide') return 55;
  return 28;
}

/**
 * 鼠标光圈悬停频点 + 键盘上下键调节高度：
 * - 单点模式或智能识别为孤立窄带尖峰（宽度 ≤ 3 点）：只调节单频点；
 * - 包络模式或智能识别为宽带鼓包/包络（宽度 > 3 点）：沿鼓包轮廓用平滑余弦钟形权重一起联动调节；
 * - 任何频点向下调节均严格不低于局部底噪。
 */
export function nudgeWaveformAtPoint(
  dataset: SweepDataset,
  count: number,
  target: WaveformEditTarget,
  centerIdx: number,
  deltaDb: number,
  floorProfile: NoiseFloorProfile,
  nudgeMode: PointNudgeMode = 'auto',
  spanPreset: EnvelopeSpanPreset = 'medium',
): PointNudgeResult {
  const next = cloneSweepDataset(dataset);
  const safeCount = Math.min(count, next.length);
  if (safeCount <= 0 || centerIdx < 0 || centerIdx >= safeCount || !Number.isFinite(deltaDb) || deltaDb === 0) {
    return { dataset: next, affectedStart: centerIdx, affectedEnd: centerIdx, usedEnvelope: false };
  }

  let leftIdx = centerIdx;
  let rightIdx = centerIdx;
  let usedEnvelope = false;

  if (nudgeMode === 'envelope') {
    const r = envelopeRadiusForPreset(spanPreset);
    leftIdx = Math.max(0, centerIdx - r);
    rightIdx = Math.min(safeCount - 1, centerIdx + r);
    usedEnvelope = rightIdx > leftIdx;
  } else if (nudgeMode === 'auto') {
    const refSeries = target === 'avg' ? next.avg : next.pk;
    const refFloor = target === 'avg' ? floorProfile.avg : floorProfile.pk;
    const centerVal = refSeries[centerIdx];
    const centerFloor = refFloor[centerIdx];
    if (
      centerVal !== undefined &&
      centerFloor !== undefined &&
      Number.isFinite(centerVal) &&
      Number.isFinite(centerFloor)
    ) {
      const prominence = centerVal - centerFloor;
      // 仅当当前点明显处于隆起结构上时才向两侧追踪包络，孤立尖峰（总宽 ≤ 3 点）自动退化为单点
      const maxScan = autoMaxScanForPreset(spanPreset);
      const threshOffset = Math.max(1.8, prominence * 0.22);

      let l = centerIdx;
      let missL = 0;
      for (let i = centerIdx - 1; i >= Math.max(0, centerIdx - maxScan); i--) {
        const v = refSeries[i];
        const fl = refFloor[i];
        if (v !== undefined && fl !== undefined && Number.isFinite(v) && Number.isFinite(fl) && v > fl + threshOffset) {
          l = i;
          missL = 0;
        } else {
          missL++;
          if (missL >= 2) break;
        }
      }

      let r = centerIdx;
      let missR = 0;
      for (let i = centerIdx + 1; i <= Math.min(safeCount - 1, centerIdx + maxScan); i++) {
        const v = refSeries[i];
        const fl = refFloor[i];
        if (v !== undefined && fl !== undefined && Number.isFinite(v) && Number.isFinite(fl) && v > fl + threshOffset) {
          r = i;
          missR = 0;
        } else {
          missR++;
          if (missR >= 2) break;
        }
      }

      const detectedWidth = r - l + 1;
      if (detectedWidth > 3) {
        // 包络鼓包：左右各向外延展 2 点过渡肩部，避免边缘突兀
        leftIdx = Math.max(0, l - 2);
        rightIdx = Math.min(safeCount - 1, r + 2);
        usedEnvelope = true;
      }
    }
  }

  const leftSpan = centerIdx - leftIdx;
  const rightSpan = rightIdx - centerIdx;

  const applyIdx = (i: number, weight: number) => {
    const step = deltaDb * weight;
    if (target === 'pk' || target === 'pk_avg') {
      const curPk = next.pk[i];
      if (curPk !== undefined && Number.isFinite(curPk)) {
        next.pk[i] = applyPointDeltaWithFloor(curPk, step, floorProfile.pk[i], i);
      }
    }
    if (target === 'avg' || target === 'pk_avg') {
      const curAvg = next.avg[i];
      if (curAvg !== undefined && Number.isFinite(curAvg)) {
        next.avg[i] = applyPointDeltaWithFloor(curAvg, step, floorProfile.avg[i], i);
      }
    }
    // 同步调节 PK+AVG 时，确保 AVG 不会反超 PK
    if (target === 'pk_avg') {
      const p = next.pk[i];
      const a = next.avg[i];
      if (p !== undefined && a !== undefined && Number.isFinite(p) && Number.isFinite(a) && a > p) {
        next.avg[i] = Math.max(floorProfile.avg[i] ?? p - 0.5, p - 0.5);
      }
    }
  };

  if (!usedEnvelope) {
    applyIdx(centerIdx, 1);
  } else {
    for (let i = leftIdx; i <= rightIdx; i++) {
      let weight = 1;
      if (i < centerIdx && leftSpan > 0) {
        const t = (centerIdx - i) / (leftSpan + 1);
        weight = 0.5 * (1 + Math.cos(Math.PI * t));
      } else if (i > centerIdx && rightSpan > 0) {
        const t = (i - centerIdx) / (rightSpan + 1);
        weight = 0.5 * (1 + Math.cos(Math.PI * t));
      }
      applyIdx(i, weight);
    }
  }

  return {
    dataset: next,
    affectedStart: leftIdx,
    affectedEnd: rightIdx,
    usedEnvelope,
  };
}

/**
 * 右键展开竖线范围 + 键盘上下键调节范围内全部波形高度：
 * - 范围内全部频点统一升降，起止边缘自动做轻量余弦羽化过渡，避免边界断崖；
 * - 每一个频点均严格受局部底噪下限保护，绝不低于底噪。
 */
export function nudgeWaveformInRange(
  dataset: SweepDataset,
  count: number,
  target: WaveformEditTarget,
  range: WaveformEditRange,
  deltaDb: number,
  floorProfile: NoiseFloorProfile,
): SweepDataset {
  const next = cloneSweepDataset(dataset);
  const safeCount = Math.min(count, next.length);
  if (safeCount <= 0 || !Number.isFinite(deltaDb) || deltaDb === 0) return next;

  const low = Math.min(range.startHz, range.stopHz);
  const high = Math.max(range.startHz, range.stopHz);
  let startIdx = -1;
  let endIdx = -1;
  for (let i = 0; i < safeCount; i++) {
    const f = next.freqHz[i] ?? 0;
    if (f >= low && f <= high) {
      if (startIdx < 0) startIdx = i;
      endIdx = i;
    }
  }
  if (startIdx < 0 || endIdx < startIdx) return next;

  const span = endIdx - startIdx + 1;
  const feather = span >= 10 ? Math.min(12, Math.max(2, Math.floor(span * 0.1))) : 0;

  for (let i = startIdx; i <= endIdx; i++) {
    let weight = 1;
    if (feather > 0 && span > feather * 2) {
      const distLeft = i - startIdx;
      const distRight = endIdx - i;
      if (distLeft < feather) {
        weight = 0.5 * (1 - Math.cos((Math.PI * (distLeft + 1)) / (feather + 1)));
      } else if (distRight < feather) {
        weight = 0.5 * (1 - Math.cos((Math.PI * (distRight + 1)) / (feather + 1)));
      }
    }
    const step = deltaDb * weight;

    if (target === 'pk' || target === 'pk_avg') {
      const curPk = next.pk[i];
      if (curPk !== undefined && Number.isFinite(curPk)) {
        next.pk[i] = applyPointDeltaWithFloor(curPk, step, floorProfile.pk[i], i);
      }
    }
    if (target === 'avg' || target === 'pk_avg') {
      const curAvg = next.avg[i];
      if (curAvg !== undefined && Number.isFinite(curAvg)) {
        next.avg[i] = applyPointDeltaWithFloor(curAvg, step, floorProfile.avg[i], i);
      }
    }
    if (target === 'pk_avg') {
      const p = next.pk[i];
      const a = next.avg[i];
      if (p !== undefined && a !== undefined && Number.isFinite(p) && Number.isFinite(a) && a > p) {
        next.avg[i] = Math.max(floorProfile.avg[i] ?? p - 0.5, p - 0.5);
      }
    }
  }

  return next;
}

/**
 * 替换因子并逐频点重算波形：新读数(f) = 当前读数(f) - 旧因子(f) + 新因子(f)。
 * 返回重算后的新波形与新的逐点因子数组，支持多次无损连续替换。
 */
export function replaceWaveformFactors(
  dataset: SweepDataset,
  count: number,
  currentFactorDb: Float64Array | null,
  nextFactorFn: ((freqHz: number) => number) | undefined,
): { readonly dataset: SweepDataset; readonly factorDb: Float64Array } {
  const next = cloneSweepDataset(dataset);
  const safeCount = Math.min(count, next.length);
  const nextFactorDb = new Float64Array(next.length);
  nextFactorDb.fill(0);

  for (let i = 0; i < safeCount; i++) {
    const hz = next.freqHz[i];
    if (hz === undefined || !Number.isFinite(hz)) continue;
    const rawOld = currentFactorDb && i < currentFactorDb.length ? currentFactorDb[i] : 0;
    const oldF = rawOld !== undefined && Number.isFinite(rawOld) ? rawOld : 0;
    const rawNew = nextFactorFn ? nextFactorFn(hz) : 0;
    const newF = Number.isFinite(rawNew) ? rawNew : 0;
    const delta = newF - oldF;
    nextFactorDb[i] = Math.round(newF * 100) / 100;

    if (delta !== 0) {
      if (Number.isFinite(next.pk[i])) next.pk[i] = Math.round((next.pk[i]! + delta) * 100) / 100;
      if (Number.isFinite(next.avg[i])) next.avg[i] = Math.round((next.avg[i]! + delta) * 100) / 100;
      if (Number.isFinite(next.qp[i])) next.qp[i] = Math.round((next.qp[i]! + delta) * 100) / 100;
    }
  }

  return { dataset: next, factorDb: nextFactorDb };
}
