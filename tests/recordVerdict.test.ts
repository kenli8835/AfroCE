import { describe, expect, it } from 'vitest';
import type { MarkerRecord } from '../src/domain/types';
import { pointResult, recordVerdict } from '../src/domain/recordVerdict';

const complete = { scanComplete: true, channelsComplete: true };
const pk: MarkerRecord = {
  id: 'pk', detector: 'PK', rawIndex: 0, freqHz: 1e6, readingDb: 61,
  limitDb: 60, marginDb: -1, pass: false, limitSlot: 'A', pickMode: 'archive',
};
const qp: MarkerRecord = { ...pk, id: 'qp', detector: 'QP', readingDb: 60, finalQp: true,
  targetFreqHz: 1e6, freqHz: 1.001e6 };
const avg: MarkerRecord = { ...pk, id: 'avg', detector: 'AVG', readingDb: 50, limitSlot: 'B' };
const marks = [pk, qp, avg];

describe('记录与测点判定', () => {
  it('PK 筛查超限由同一目标频点的终测 QP 覆盖，等于限值通过', () => {
    expect(pointResult(pk)).toBe(false);
    expect(pointResult(qp)).toBe(true);
    expect(recordVerdict(complete, marks)).toBe('pass');
  });
  it('未扫完优先，旧记录缺扫完证据、缺通道及合并证据不全均不能通过', () => {
    expect(recordVerdict({ ...complete, scanComplete: false }, [pk, { ...qp, readingDb: 99 }, avg])).toBe('partial');
    expect(recordVerdict({ ...complete, scanComplete: null }, marks)).toBe('prescan');
    expect(recordVerdict({ ...complete, channelsComplete: false }, marks)).toBe('prescan');
    expect(recordVerdict({ ...complete, mergedEvidenceComplete: false }, marks)).toBe('prescan');
    expect(recordVerdict({ ...complete, archivePlaceholder: true }, [])).toBe('');
  });
  it('要求有 AVG 和终测 QP，且 QP 覆盖每个 PK 候选点', () => {
    expect(recordVerdict(complete, [pk, avg])).toBe('prescan');
    expect(recordVerdict(complete, [pk, qp])).toBe('prescan');
    expect(recordVerdict(complete, [pk, { ...qp, finalQp: false }, avg])).toBe('prescan');
    expect(recordVerdict(complete, [...marks, { ...pk, freqHz: 2e6 }])).toBe('prescan');
  });
  it('缺读数、缺限值和过载均无测点判定，不能作为通过证据', () => {
    for (const invalid of [{ ...qp, limitDb: NaN }, { ...qp, readingDb: NaN }, { ...qp, overload: true }]) {
      expect(pointResult(invalid)).toBeNull();
      expect(recordVerdict(complete, [pk, invalid, avg])).toBe('prescan');
    }
  });
  it('有效终测 QP 或 AVG 超限均为 FAIL，历史测点通过标志不参与比较', () => {
    expect(recordVerdict(complete, [pk, { ...qp, readingDb: 60.01, pass: true }, avg])).toBe('fail');
    expect(recordVerdict(complete, [pk, { ...avg, readingDb: 70, pass: true }])).toBe('fail');
  });
});
