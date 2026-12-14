import { getLimitForDetector } from './limits';
import type {
  Detector,
  FrequencyRange,
  LimitSpec,
  MarkerCandidate,
  PickMode,
  SweepDataset,
} from './types';

export function getDetectorReading(
  dataset: SweepDataset,
  rawIndex: number,
  detector: Detector,
): number | null {
  if (rawIndex < 0 || rawIndex >= dataset.length) return null;
  const arr =
    detector === 'PK' ? dataset.pk : detector === 'AVG' ? dataset.avg : dataset.qp;
  const value = arr[rawIndex];
  return value !== undefined && Number.isFinite(value) ? value : null;
}

export function buildMarkerCandidate(
  dataset: SweepDataset,
  rawIndex: number,
  detector: Detector,
  limitSpec: LimitSpec,
  pickMode: PickMode,
  correction?: (freqHz: number) => number,
): MarkerCandidate | null {
  const freqHz = dataset.freqHz[rawIndex];
  const rawDb = getDetectorReading(dataset, rawIndex, detector);
  if (freqHz === undefined || rawDb === null) return null;

  const factorDb = correction?.(freqHz);
  const readingDb = rawDb + (factorDb ?? 0);
  const { limitDb, limitSlot } = getLimitForDetector(limitSpec, freqHz, detector);
  const hasLimit = Number.isFinite(limitDb);
  const marginDb = hasLimit ? limitDb - readingDb : Number.NaN;

  return {
    rawIndex,
    freqHz,
    detector,
    readingDb,
    ...(factorDb === undefined ? {} : { rawDb, factorDb }),
    limitDb: hasLimit ? limitDb : Number.NaN,
    limitSlot,
    marginDb,
    pass: marginDb >= 0,
    pickMode,
  };
}

/**
 * 二分查找大于等于 targetHz 的最小索引（范围 [0, upperExclusive)）。
 */
export function lowerBoundFreq(
  freqHz: Float64Array,
  upperExclusive: number,
  targetHz: number,
): number {
  let lo = 0;
  let hi = upperExclusive;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const f = freqHz[mid] ?? 0;
    if (f < targetHz) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * 在已接收原始采样点 [0, receivedCount - 1] 中查找距离 targetFreqHz 最近的原始点。
 * 距离完全相等时返回较低索引。
 */
export function findNearestReceivedPoint(
  dataset: SweepDataset,
  receivedCount: number,
  targetFreqHz: number,
  detector: Detector,
  limitSpec: LimitSpec,
  correction?: (freqHz: number) => number,
): MarkerCandidate | null {
  const limit = Math.min(receivedCount, dataset.length);
  if (limit <= 0) return null;

  const idx = lowerBoundFreq(dataset.freqHz, limit, targetFreqHz);
  let bestIdx = 0;

  if (idx === 0) {
    bestIdx = 0;
  } else if (idx >= limit) {
    bestIdx = limit - 1;
  } else {
    const leftF = dataset.freqHz[idx - 1] ?? 0;
    const rightF = dataset.freqHz[idx] ?? 0;
    const leftDist = Math.abs(targetFreqHz - leftF);
    const rightDist = Math.abs(rightF - targetFreqHz);
    bestIdx = leftDist <= rightDist ? idx - 1 : idx;
  }

  return buildMarkerCandidate(dataset, bestIdx, detector, limitSpec, 'nearest', correction);
}

/**
 * 在已接收原始采样点中，筛选落在 [range.startHz, range.endHz] 内的原始点，
 * 返回余量（limit - reading）最小的原始点；余量相同时取较低索引。
 */
export function findMinMarginPointInRange(
  dataset: SweepDataset,
  receivedCount: number,
  range: FrequencyRange,
  detector: Detector,
  limitSpec: LimitSpec,
  correction?: (freqHz: number) => number,
): MarkerCandidate | null {
  const limit = Math.min(receivedCount, dataset.length);
  if (limit <= 0) return null;

  const startHz = Math.min(range.startHz, range.endHz);
  const endHz = Math.max(range.startHz, range.endHz);

  const lo = lowerBoundFreq(dataset.freqHz, limit, startHz);
  let best: MarkerCandidate | null = null;

  for (let i = lo; i < limit; i += 1) {
    const f = dataset.freqHz[i] ?? 0;
    if (f > endHz) break;

    const candidate = buildMarkerCandidate(
      dataset,
      i,
      detector,
      limitSpec,
      'range-min-margin',
      correction,
    );
    if (!candidate || !Number.isFinite(candidate.marginDb)) continue;

    if (!best || candidate.marginDb < best.marginDb) {
      best = candidate;
    }
  }

  return best;
}

const RISK_MARGIN_DB = 6;
const STRICT_LOG_GAP = 0.10;
const STRICT_MIN_HZ = 35_000;
const RELAXED_LOG_GAP = 0.045;
const RELAXED_MIN_HZ = 18_000;
/** 局部峰邻域抑制窗口：滤除大峰两侧“半山腰/肩膀”假峰（如 0.99 MHz 贴在 1.08 MHz 大峰坡上）。 */
const PEAK_NMS_LOG_HALF_WINDOW = 0.04;
const PEAK_NMS_MIN_HALF_HZ = 40_000;
/** 轻量峰突度（Peak Excursion）奖励上限与权重：余量相近时优先选真正尖峰、避开底噪随机毛刺。 */
const PROMINENCE_CAP_DB = 8;
const PROMINENCE_WEIGHT = 0.25;

interface RankedFreqPeak {
  readonly rawIndex: number;
  readonly freqHz: number;
  readonly scoreMarginDb: number;
  readonly prominenceDb: number;
}

function isLogSpaced(freqHz: number, selected: readonly RankedFreqPeak[], logGap: number, minHz: number): boolean {
  const logF = Math.log10(Math.max(1, freqHz));
  return selected.every((other) => {
    const absGap = Math.abs(freqHz - other.freqHz);
    if (absGap < minHz) return false;
    const otherLogF = Math.log10(Math.max(1, other.freqHz));
    return Math.abs(logF - otherLogF) >= logGap;
  });
}

function extractLocalPeaks(
  dataset: SweepDataset,
  count: number,
  detector: Detector,
  limitSpec: LimitSpec,
  correction?: (freqHz: number) => number,
): RankedFreqPeak[] {
  const points = Array.from({ length: count }, (_, i) =>
    buildMarkerCandidate(dataset, i, detector, limitSpec, 'auto-peak', correction));
  const rawPeaks: MarkerCandidate[] = [];
  for (let i = 1; i < count - 1; i++) {
    const left = points[i - 1];
    const peak = points[i];
    if (!peak) continue;
    let worst = peak;
    while (i + 1 < count && points[i + 1]?.readingDb === peak.readingDb) {
      const same = points[++i]!;
      if (same.marginDb < worst.marginDb) worst = same;
    }
    const right = points[i + 1];
    if (left && right && left.readingDb < peak.readingDb && right.readingDb < peak.readingDb
      && Number.isFinite(worst.marginDb)) {
      rawPeaks.push(worst);
    }
  }
  // 邻域非极大值抑制（NMS）+ 轻量峰突度（Peak Excursion）计算：
  // 1) 若左右邻域内存在更高点，则当前点只是大峰半山腰，滤除；
  // 2) 记录相对左右邻域谷底的突度 prominenceDb，用于余量相近时优先选真尖峰、避开平坦底噪毛刺。
  const peaks: RankedFreqPeak[] = [];
  for (const cand of rawPeaks) {
    const f = cand.freqHz;
    const logF = Math.log10(Math.max(1, f));
    const minFreq = Math.min(f - PEAK_NMS_MIN_HALF_HZ, Math.pow(10, logF - PEAK_NMS_LOG_HALF_WINDOW));
    const maxFreq = Math.max(f + PEAK_NMS_MIN_HALF_HZ, Math.pow(10, logF + PEAK_NMS_LOG_HALF_WINDOW));
    let higherNearby = false;
    let leftMin = cand.readingDb;
    let rightMin = cand.readingDb;
    for (let j = cand.rawIndex - 1; j >= 0; j--) {
      const other = points[j];
      if (!other || other.freqHz < minFreq) break;
      if (other.readingDb > cand.readingDb + 0.05) { higherNearby = true; break; }
      if (other.readingDb < leftMin) leftMin = other.readingDb;
    }
    if (higherNearby) continue;
    for (let j = cand.rawIndex + 1; j < count; j++) {
      const other = points[j];
      if (!other || other.freqHz > maxFreq) break;
      if (other.readingDb > cand.readingDb + 0.05) { higherNearby = true; break; }
      if (other.readingDb < rightMin) rightMin = other.readingDb;
    }
    if (higherNearby) continue;
    const prominenceDb = Math.max(0, cand.readingDb - Math.max(leftMin, rightMin));
    peaks.push({
      rawIndex: cand.rawIndex,
      freqHz: cand.freqHz,
      scoreMarginDb: cand.marginDb,
      prominenceDb,
    });
  }
  return peaks;
}

function rankScoreOf(peak: RankedFreqPeak): number {
  // 超标或临界风险峰（余量 < 6 dB）严格按真实余量排最前，不受突度微调影响
  if (peak.scoreMarginDb < RISK_MARGIN_DB) return peak.scoreMarginDb - 1000;
  return peak.scoreMarginDb - Math.min(peak.prominenceDb, PROMINENCE_CAP_DB) * PROMINENCE_WEIGHT;
}

function selectRepresentativeFrequencies(
  candidates: readonly RankedFreqPeak[],
  maxCount = 6,
): RankedFreqPeak[] {
  if (!candidates.length) return [];
  const sorted = [...candidates].sort((a, b) => rankScoreOf(a) - rankScoreOf(b) || a.scoreMarginDb - b.scoreMarginDb || a.freqHz - b.freqHz);
  const selected: RankedFreqPeak[] = [];

  // 全局最危险真实山顶优先 + 对数间距防扎堆（不再让纯底噪低能频段强占名额挤掉真大峰）
  for (const [logGap, minHz] of [[STRICT_LOG_GAP, STRICT_MIN_HZ], [RELAXED_LOG_GAP, RELAXED_MIN_HZ]] as const) {
    if (selected.length >= maxCount) break;
    for (const cand of sorted) {
      if (selected.length >= maxCount) break;
      if (isLogSpaced(cand.freqHz, selected, logGap, minHz)) {
        selected.push(cand);
      }
    }
  }

  return selected.sort((a, b) => a.freqHz - b.freqHz);
}

/**
 * 自动标点规则（常规峰值检索）：
 * - 对每个目标检波器（如 PK、AVG）各自独立在全频段提取真实山顶（邻域 NMS 过滤半山腰假峰 + 计算轻量峰突度）；
 * - 按全局距限值余量最小优先（余量相近时优先高突度真尖峰、避开平坦底噪毛刺），并用对数比例间距防扎堆；
 * - PK 与 AVG 各自独立选出最多 6 个真实最高/最危险峰，互不迁就。
 */
export function pickAutomaticPeaksMulti(
  dataset: SweepDataset,
  receivedCount: number,
  detectors: readonly Detector[],
  limitSpec: LimitSpec,
  correction?: (freqHz: number) => number,
  maxFreqCount = 6,
): MarkerCandidate[] {
  const count = Math.min(receivedCount, dataset.length);
  if (count <= 0 || !detectors.length) return [];

  const result: MarkerCandidate[] = [];
  for (const detector of detectors) {
    const peaks = extractLocalPeaks(dataset, count, detector, limitSpec, correction);
    if (!peaks.length) continue;
    const chosenFreqs = selectRepresentativeFrequencies(peaks, maxFreqCount);
    for (const freq of chosenFreqs) {
      const cand = buildMarkerCandidate(dataset, freq.rawIndex, detector, limitSpec, 'auto-peak', correction);
      if (cand && Number.isFinite(cand.marginDb)) {
        result.push(cand);
      }
    }
  }
  return result.sort((a, b) => a.freqHz - b.freqHz || a.detector.localeCompare(b.detector));
}

export function pickAutomaticPeaks(
  dataset: SweepDataset,
  receivedCount: number,
  detector: Detector,
  limitSpec: LimitSpec,
  correction?: (freqHz: number) => number,
): MarkerCandidate[] {
  return pickAutomaticPeaksMulti(dataset, receivedCount, [detector], limitSpec, correction, 6);
}
