import type {
  Detector,
  LimitCurveSegment,
  LimitEvaluation,
  LimitSpec,
  ScaleMode,
  SingleLimitCurve,
} from './types';

export type StepEvalSide = 'min' | 'left' | 'right';

export const DEFAULT_LIMIT_SPEC: LimitSpec = {
  id: 'cispr32_b',
  name: 'CISPR 32 / GB 9254.1 Class B',
  labelA: '限值 A (QP/PK)',
  labelB: '限值 B (AVG)',
  segments: [
    {
      f0Hz: 150_000,
      f1Hz: 500_000,
      limitA0: 66.0,
      limitA1: 56.0,
      limitB0: 56.0,
      limitB1: 46.0,
      interp: 'LOG',
    },
    {
      f0Hz: 500_000,
      f1Hz: 5_000_000,
      limitA0: 56.0,
      limitA1: 56.0,
      limitB0: 46.0,
      limitB1: 46.0,
      interp: 'LOG',
    },
    {
      f0Hz: 5_000_000,
      f1Hz: 30_000_000,
      limitA0: 60.0,
      limitA1: 60.0,
      limitB0: 50.0,
      limitB1: 50.0,
      interp: 'LOG',
    },
  ],
};

export const LIMIT_PRESET_MAP: Readonly<Record<string, LimitSpec>> = {
  cispr32_b: DEFAULT_LIMIT_SPEC,
  en55032_b: { ...DEFAULT_LIMIT_SPEC, id: 'en55032_b', name: 'EN 55032 Class B (CE)' },
  fcc15_b: { ...DEFAULT_LIMIT_SPEC, id: 'fcc15_b', name: 'FCC Part 15B Class B' },
  yy9706_b: { ...DEFAULT_LIMIT_SPEC, id: 'yy9706_b', name: 'YY 9706.102-2021 / IEC 60601 Class B' },
  cispr32_a: {
    id: 'cispr32_a',
    name: 'CISPR 32 / GB 9254.1 Class A',
    labelA: '限值 A (QP/PK)',
    labelB: '限值 B (AVG)',
    segments: [
      { f0Hz: 150_000, f1Hz: 500_000, limitA0: 79.0, limitA1: 79.0, limitB0: 66.0, limitB1: 66.0, interp: 'LOG' },
      { f0Hz: 500_000, f1Hz: 30_000_000, limitA0: 73.0, limitA1: 73.0, limitB0: 60.0, limitB1: 60.0, interp: 'LOG' },
    ],
  },
  en55032_a: {
    id: 'en55032_a',
    name: 'EN 55032 Class A (CE)',
    labelA: '限值 A (QP/PK)',
    labelB: '限值 B (AVG)',
    segments: [
      { f0Hz: 150_000, f1Hz: 500_000, limitA0: 79.0, limitA1: 79.0, limitB0: 66.0, limitB1: 66.0, interp: 'LOG' },
      { f0Hz: 500_000, f1Hz: 30_000_000, limitA0: 73.0, limitA1: 73.0, limitB0: 60.0, limitB1: 60.0, interp: 'LOG' },
    ],
  },
  fcc15_a: {
    id: 'fcc15_a',
    name: 'FCC Part 15B Class A',
    labelA: '限值 A (QP/PK)',
    labelB: '限值 B (AVG)',
    segments: [
      { f0Hz: 150_000, f1Hz: 500_000, limitA0: 79.0, limitA1: 79.0, limitB0: 66.0, limitB1: 66.0, interp: 'LOG' },
      { f0Hz: 500_000, f1Hz: 30_000_000, limitA0: 73.0, limitA1: 73.0, limitB0: 60.0, limitB1: 60.0, interp: 'LOG' },
    ],
  },
  yy9706_a: {
    id: 'yy9706_a',
    name: 'YY 9706.102-2021 / IEC 60601 Class A',
    labelA: '限值 A (QP/PK)',
    labelB: '限值 B (AVG)',
    segments: [
      { f0Hz: 150_000, f1Hz: 500_000, limitA0: 79.0, limitA1: 79.0, limitB0: 66.0, limitB1: 66.0, interp: 'LOG' },
      { f0Hz: 500_000, f1Hz: 30_000_000, limitA0: 73.0, limitA1: 73.0, limitB0: 60.0, limitB1: 60.0, interp: 'LOG' },
    ],
  },
  en55014_ce: {
    id: 'en55014_ce',
    name: 'CISPR 14-1 / EN 55014 / GB 4343.1 (CE)',
    labelA: '限值 A (QP/PK)',
    labelB: '限值 B (AVG)',
    segments: [
      { f0Hz: 150_000, f1Hz: 500_000, limitA0: 66.0, limitA1: 56.0, limitB0: 59.0, limitB1: 46.0, interp: 'LOG' },
      { f0Hz: 500_000, f1Hz: 5_000_000, limitA0: 56.0, limitA1: 56.0, limitB0: 46.0, limitB1: 46.0, interp: 'LOG' },
      { f0Hz: 5_000_000, f1Hz: 30_000_000, limitA0: 60.0, limitA1: 60.0, limitB0: 50.0, limitB1: 50.0, interp: 'LOG' },
    ],
  },
  en55014_clamp: {
    id: 'en55014_clamp',
    name: 'EN 55014-1 骚扰功率 Clamp (30–300 MHz)',
    labelA: 'EN 55014-1 骚扰功率 (QP)',
    labelB: 'EN 55014-1 骚扰功率 (AVG)',
    segments: [
      { f0Hz: 30_000_000, f1Hz: 300_000_000, limitA0: 45, limitA1: 55, limitB0: 35, limitB1: 45, interp: 'LIN' },
    ],
  },
  en55015_ce: {
    id: 'en55015_ce',
    name: 'CISPR 15 / EN 55015 / GB 17743 (9k–30M)',
    labelA: '限值 A (QP/PK)',
    labelB: '限值 B (AVG)',
    segments: [
      { f0Hz: 9_000, f1Hz: 50_000, limitA0: 110.0, limitA1: 110.0, limitB0: 110.0, limitB1: 110.0, interp: 'LOG' },
      { f0Hz: 50_000, f1Hz: 150_000, limitA0: 90.0, limitA1: 80.0, limitB0: 80.0, limitB1: 70.0, interp: 'LOG' },
      { f0Hz: 150_000, f1Hz: 500_000, limitA0: 66.0, limitA1: 56.0, limitB0: 56.0, limitB1: 46.0, interp: 'LOG' },
      { f0Hz: 500_000, f1Hz: 5_000_000, limitA0: 56.0, limitA1: 56.0, limitB0: 46.0, limitB1: 46.0, interp: 'LOG' },
      { f0Hz: 5_000_000, f1Hz: 30_000_000, limitA0: 60.0, limitA1: 60.0, limitB0: 50.0, limitB1: 50.0, interp: 'LOG' },
    ],
  },
  isn_b: {
    id: 'isn_b',
    name: 'CISPR 32 ISN 电信端口 Class B (电压)',
    labelA: '限值 A (QP/PK)',
    labelB: '限值 B (AVG)',
    segments: [
      { f0Hz: 150_000, f1Hz: 500_000, limitA0: 84.0, limitA1: 74.0, limitB0: 74.0, limitB1: 64.0, interp: 'LOG' },
      { f0Hz: 500_000, f1Hz: 30_000_000, limitA0: 74.0, limitA1: 74.0, limitB0: 64.0, limitB1: 64.0, interp: 'LOG' },
    ],
  },
  isn_a: {
    id: 'isn_a',
    name: 'CISPR 32 ISN 电信端口 Class A (电压)',
    labelA: '限值 A (QP/PK)',
    labelB: '限值 B (AVG)',
    segments: [
      { f0Hz: 150_000, f1Hz: 500_000, limitA0: 97.0, limitA1: 87.0, limitB0: 84.0, limitB1: 74.0, interp: 'LOG' },
      { f0Hz: 500_000, f1Hz: 30_000_000, limitA0: 87.0, limitA1: 87.0, limitB0: 74.0, limitB1: 74.0, interp: 'LOG' },
    ],
  },
};

function pointsToCurve(
  id: string,
  name: string,
  points: ReadonlyArray<readonly number[]>,
  interpRaw?: string,
): SingleLimitCurve | null {
  const valid = points
    .filter((p) => p.length >= 2 && Number.isFinite(p[0]) && (p[0] ?? -1) >= 0 && Number.isFinite(p[1]))
    .map((p) => [Math.round((p[0] ?? 0) * 1_000_000), p[1] ?? 0] as const)
    .sort((a, b) => a[0] - b[0]);

  if (valid.length === 0) return null;
  const interp: 'LOG' | 'LIN' =
    String(interpRaw ?? 'LOG').toUpperCase() === 'LIN' ? 'LIN' : 'LOG';
  const segments: LimitCurveSegment[] = [];

  for (let i = 0; i < valid.length - 1; i += 1) {
    const cur = valid[i];
    const nxt = valid[i + 1];
    if (!cur || !nxt) continue;
    // Match the legacy LOG origin at 1 Hz while preserving the LIN value at that frequency.
    const zeroOrigin = cur[0] === 0 && nxt[0] > 0;
    const val0 = zeroOrigin && interp === 'LIN' ? cur[1] + (nxt[1] - cur[1]) / nxt[0] : cur[1];
    segments.push({
      f0Hz: Math.max(1, cur[0]),
      f1Hz: Math.max(1, cur[0], nxt[0]),
      val0,
      val1: nxt[1],
      interp,
    });
  }
  if (segments.length === 0) {
    const only = valid[0];
    if (only) {
      segments.push({
        f0Hz: Math.max(1, only[0]),
        f1Hz: Math.max(1, only[0]),
        val0: only[1],
        val1: only[1],
        interp,
      });
    }
  }
  return { id, name, segments };
}

function presetToSingleCurve(preset: LimitSpec, slot: 'A' | 'B'): SingleLimitCurve {
  return {
    id: preset.id,
    name: preset.name,
    segments: preset.segments.map((s) => ({
      f0Hz: s.f0Hz,
      f1Hz: s.f1Hz,
      val0: slot === 'A' ? s.limitA0 : s.limitB0,
      val1: slot === 'A' ? s.limitA1 : s.limitB1,
      interp: s.interp,
    })),
  };
}

export interface ResolveArchiveLimitInput {
  readonly limitId: string;
  readonly limitBId?: string;
  readonly limitAName?: string;
  readonly limitBName?: string;
  readonly limitAPoints?: ReadonlyArray<readonly number[]>;
  readonly limitAInterp?: string;
  readonly limitBPoints?: ReadonlyArray<readonly number[]>;
  readonly limitBInterp?: string;
}

/**
 * 分别独立解析旧档的限值 A 与限值 B：
 * 1) 优先使用随档保存的 custom points；
 * 2) 其次分别按 limitId / (limitBId || limitId) 匹配已知预设；
 * 3) 若某条限值缺失或未知，绝不回退默认曲线，而是置 missingLimitA/B = true 并给出明确提示。
 */
export function resolveArchiveLimitSpec(input: ResolveArchiveLimitInput): LimitSpec {
  const idA = (input.limitId || '').trim();
  const idB = (input.limitBId || '').trim();
  const effectiveBId = idB || idA;

  const presetA = idA ? LIMIT_PRESET_MAP[idA] : undefined;
  const presetB = effectiveBId ? LIMIT_PRESET_MAP[effectiveBId] : undefined;

  const customCurveA =
    input.limitAPoints && input.limitAPoints.length > 0
      ? pointsToCurve(idA || 'custom_a', input.limitAName || idA || 'Limit A', input.limitAPoints, input.limitAInterp)
      : null;
  const customCurveB =
    input.limitBPoints && input.limitBPoints.length > 0
      ? pointsToCurve(effectiveBId || 'custom_b', input.limitBName || effectiveBId || 'Limit B', input.limitBPoints, input.limitBInterp)
      : null;

  const curveA = customCurveA ?? (presetA ? presetToSingleCurve(presetA, 'A') : null);
  const curveB = customCurveB ?? (presetB ? presetToSingleCurve(presetB, 'B') : null);

  const missingLimitA = curveA === null;
  const missingLimitB = curveB === null;

  const missingItems: string[] = [];
  if (missingLimitA) {
    missingItems.push(`限值 A（${input.limitAName || idA || '未指定'}）`);
  }
  if (missingLimitB) {
    missingItems.push(`限值 B（${input.limitBName || effectiveBId || '未指定'}）`);
  }

  const missingNotice =
    missingItems.length > 0
      ? `未找到原限值曲线：${missingItems.join('、')}，已隐藏对应曲线并保留档案中已保存的标点读数、限值和判定。`
      : null;

  const labelAName = input.limitAName?.trim() || curveA?.name || idA || '未知限值 A';
  const labelBName = input.limitBName?.trim() || curveB?.name || effectiveBId || '未知限值 B';

  return {
    id: idA || 'unknown',
    name: missingLimitA && missingLimitB
      ? `${labelAName} (缺失)`
      : idB && idB !== idA
        ? `${labelAName} / ${labelBName}`
        : labelAName,
    labelA: missingLimitA ? `${labelAName} (缺失)` : `${labelAName} (QP)`,
    labelB: missingLimitB ? `${labelBName} (缺失)` : `${labelBName} (AVG)`,
    segments: [],
    curveA,
    curveB,
    missingLimitA,
    missingLimitB,
    missingNotice,
  };
}

export function resolveLimitSpec(
  limitId: string,
  limitAName?: string,
  limitBName?: string,
): LimitSpec {
  return resolveArchiveLimitSpec({ limitId, limitAName, limitBName });
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function getCurveA(spec: LimitSpec): SingleLimitCurve | null {
  if (spec.curveA !== undefined) return spec.curveA;
  if (spec.segments.length === 0) return null;
  return presetToSingleCurve(spec, 'A');
}

function getCurveB(spec: LimitSpec): SingleLimitCurve | null {
  if (spec.curveB !== undefined) return spec.curveB;
  if (spec.segments.length === 0) return null;
  return presetToSingleCurve(spec, 'B');
}

function evalSingleCurveAtHz(
  curve: SingleLimitCurve | null,
  freqHz: number,
  side: StepEvalSide,
): number {
  if (!curve || curve.segments.length === 0) return Number.NaN;
  const segs = curve.segments;
  const f = Math.max(1, freqHz);

  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!seg) continue;
    const next = segs[i + 1];

    if (next && f === seg.f1Hz && f === next.f0Hz) {
      const left = seg.f0Hz === f ? seg.val0 : seg.val1;
      let right = next.val0;
      // Consecutive points at the same frequency encode a vertical step.
      for (let j = i + 1; j < segs.length; j += 1) {
        const segment = segs[j];
        if (!segment || segment.f0Hz !== f) break;
        right = segment.f1Hz === f ? segment.val1 : segment.val0;
        if (segment.f1Hz !== f) break;
      }
      if (side === 'left') return left;
      if (side === 'right') return right;
      return Math.min(left, right);
    }

    if (f <= seg.f1Hz || i === segs.length - 1) {
      const f0 = Math.max(1, seg.f0Hz);
      const f1 = Math.max(f0 + 1e-6, seg.f1Hz);
      const fc = clamp(f, f0, f1);
      const ratio =
        seg.interp === 'LIN'
          ? (fc - f0) / (f1 - f0)
          : (Math.log(fc) - Math.log(f0)) / (Math.log(f1) - Math.log(f0));
      return seg.val0 + (seg.val1 - seg.val0) * ratio;
    }
  }

  const last = segs[segs.length - 1];
  return last ? last.val1 : Number.NaN;
}

export function evalLimitPairAtHz(
  spec: LimitSpec,
  freqHz: number,
  side: StepEvalSide = 'min',
): LimitEvaluation {
  return {
    limitA: evalSingleCurveAtHz(getCurveA(spec), freqHz, side),
    limitB: evalSingleCurveAtHz(getCurveB(spec), freqHz, side),
  };
}

export function getLimitForDetector(
  spec: LimitSpec,
  freqHz: number,
  detector: Detector,
): { limitDb: number; limitSlot: 'A' | 'B' } {
  const pair = evalLimitPairAtHz(spec, freqHz, 'min');
  if (detector === 'AVG') {
    return { limitDb: pair.limitB, limitSlot: 'B' };
  }
  return { limitDb: pair.limitA, limitSlot: 'A' };
}

export interface LimitPolylinePoint {
  readonly freqHz: number;
  readonly limitA: number;
  readonly limitB: number;
}

export function buildLimitPolyline(
  spec: LimitSpec,
  fMinHz: number,
  fMaxHz: number,
  scaleMode: ScaleMode = 'LOG',
): LimitPolylinePoint[] {
  const curveA = getCurveA(spec);
  const curveB = getCurveB(spec);
  if (!curveA && !curveB) return [];

  const lo = Math.max(1, Math.min(fMinHz, fMaxHz));
  const hi = Math.max(lo + 1, Math.max(fMinHz, fMaxHz));
  const knotSet = new Set<number>([lo, hi]);

  const addSegKnots = (seg: LimitCurveSegment) => {
    if (seg.f0Hz > lo && seg.f0Hz < hi) knotSet.add(seg.f0Hz);
    if (seg.f1Hz > lo && seg.f1Hz < hi) knotSet.add(seg.f1Hz);
    if (scaleMode === 'LIN' && seg.interp === 'LOG' && seg.f1Hz > seg.f0Hz) {
      const sLo = Math.max(lo, seg.f0Hz);
      const sHi = Math.min(hi, seg.f1Hz);
      if (sHi > sLo) {
        if (seg.f0Hz === 150_000 && seg.f1Hz === 500_000) {
          const geoMid = Math.sqrt(150_000 * 500_000);
          if (geoMid > lo && geoMid < hi) knotSet.add(geoMid);
        }
        const steps = 24;
        for (let k = 1; k < steps; k += 1) {
          const f = sLo + ((sHi - sLo) * k) / steps;
          if (f > lo && f < hi) knotSet.add(f);
        }
      }
    }
  };

  for (const seg of curveA?.segments ?? []) addSegKnots(seg);
  for (const seg of curveB?.segments ?? []) addSegKnots(seg);

  const knots = Array.from(knotSet).sort((a, b) => a - b);
  const points: LimitPolylinePoint[] = [];

  for (const f of knots) {
    const leftA = evalSingleCurveAtHz(curveA, f, 'left');
    const rightA = evalSingleCurveAtHz(curveA, f, 'right');
    const leftB = evalSingleCurveAtHz(curveB, f, 'left');
    const rightB = evalSingleCurveAtHz(curveB, f, 'right');

    const stepA = Number.isFinite(leftA) && Number.isFinite(rightA) && leftA !== rightA;
    const stepB = Number.isFinite(leftB) && Number.isFinite(rightB) && leftB !== rightB;

    if (f > lo && f < hi && (stepA || stepB)) {
      points.push({ freqHz: f, limitA: leftA, limitB: leftB });
      points.push({ freqHz: f, limitA: rightA, limitB: rightB });
    } else if (f === lo) {
      points.push({ freqHz: f, limitA: rightA, limitB: rightB });
    } else if (f === hi) {
      points.push({ freqHz: f, limitA: leftA, limitB: leftB });
    } else {
      points.push({
        freqHz: f,
        limitA: evalSingleCurveAtHz(curveA, f, 'min'),
        limitB: evalSingleCurveAtHz(curveB, f, 'min'),
      });
    }
  }

  return points;
}
