import type { MarkerRecord } from './types';

export type RecordVerdict = '' | 'partial' | 'prescan' | 'pass' | 'fail';

const verdictLabels: Record<RecordVerdict, string> = {
  '': '待测', partial: '未测完', prescan: 'PRE-SCAN', pass: 'PASS', fail: 'FAIL',
};

export function verdictLabel(verdict: string): string {
  return verdictLabels[verdict.toLowerCase() as RecordVerdict] ?? '—';
}

export function pointResult(mark: MarkerRecord): boolean | null {
  if (mark.overload || !Number.isFinite(mark.readingDb) || !Number.isFinite(mark.limitDb)) return null;
  return mark.readingDb <= mark.limitDb;
}

export interface ScanEvidence {
  scanComplete: boolean | null;
  channelsComplete: boolean;
  mergedEvidenceComplete?: boolean;
  archivePlaceholder?: boolean;
}

export function recordVerdict(scan: ScanEvidence, marks: readonly MarkerRecord[]): RecordVerdict {
  if (scan.archivePlaceholder) return '';
  if (scan.scanComplete === false) return 'partial';
  const finals = marks.filter(mark => mark.detector === 'QP' && mark.finalQp && !mark.overload);
  const averages = marks.filter(mark => mark.detector === 'AVG');
  if ([...finals, ...averages].some(mark => pointResult(mark) === false)) return 'fail';
  if (!scan.scanComplete || !scan.channelsComplete || scan.mergedEvidenceComplete === false ||
      !finals.length || !averages.length) return 'prescan';
  const covers = (pk: MarkerRecord) => finals.some(qp =>
    Math.abs((qp.targetFreqHz ?? qp.freqHz) - (pk.targetFreqHz ?? pk.freqHz)) < 100);
  const passed = marks.every(mark => mark.detector === 'PK'
    ? pointResult(mark) !== null && covers(mark)
    : pointResult(mark) === true);
  return passed ? 'pass' : 'prescan';
}
