import { FACTOR_KINDS, normalizeLisnPhase, type CurvePoint, type WorkbenchConfig } from './workbenchConfig';

export function configuredFactor(config: WorkbenchConfig, line: string): ((freqHz: number) => number) | undefined {
  const phase = normalizeLisnPhase(line) || 'L';
  const alias = phase === 'L' ? 'L1' : phase === 'L1' ? 'L' : phase;
  const byId = new Map(config.factors.map((item) => [item.id, item]));
  const slot = (key: keyof WorkbenchConfig['slots']) => byId.get(config.slots[key] ?? '');
  const primary = slot('LISN');
  const lisn = (primary?.linePoints ? primary : undefined) ?? slot(`LISN:${phase}`) ??
    slot(`LISN:${alias}`) ?? slot('LISN:all') ?? primary;
  const curves = [lisn, ...FACTOR_KINDS.slice(1).map(slot)].flatMap((item) => {
    if (!item) return [];
    const tag = normalizeLisnPhase(item.phase) || 'all';
    const points = item.linePoints ? item.linePoints[phase] ?? item.linePoints[alias] ?? item.linePoints.all :
      ['all', phase, alias].includes(tag) ? item.points : undefined;
    return points?.length ? [{ points: [...points].sort((a, b) => a[0] - b[0]), sign: item.kind === '放大器' ? -1 : 1 }] : [];
  });
  if (!curves.length) return undefined;
  return (freqHz) => {
    const sum = curves.reduce((total, curve) => total + curve.sign * interpolate(curve.points, freqHz / 1e6), 0);
    return Math.round(sum * 100) / 100;
  };
}

function interpolate(points: readonly CurvePoint[], freq: number): number {
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return 0;
  if (freq <= first[0]) return first[1];
  if (freq >= last[0]) return last[1];
  let lo = 0, hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if ((points[mid]?.[0] ?? Infinity) < freq) lo = mid;
    else hi = mid;
  }
  const a = points[lo] ?? first, b = points[hi] ?? last;
  const k = (Math.log(freq) - Math.log(a[0])) / (Math.log(b[0]) - Math.log(a[0]));
  return a[1] + (b[1] - a[1]) * k;
}
