import { describe, expect, it } from 'vitest';
import { SweepStreamBuffer } from '../src/domain/streamBuffer';

describe('SweepStreamBuffer', () => {
  it('连续写入且只暴露已到达点，绝不预填未到达数据', () => {
    const buf = new SweepStreamBuffer(10);
    expect(buf.confirmedCount).toBe(0);
    expect(buf.asDataset().length).toBe(0);

    const r1 = buf.applyBatch({
      eventSeq: 1,
      startIndex: 0,
      count: 3,
      freqHz: [150_000, 160_000, 170_000],
      pk: [40, 41, 42],
      avg: [30, 31, 32],
      qp: [35, 36, 37],
    });
    expect(r1).toEqual({ action: 'applied', confirmedCount: 3, appendedCount: 3 });
    expect(buf.asDataset().length).toBe(3);
    expect(buf.asDataset().freqHz[2]).toBe(170_000);
  });

  it('支持重复批次去重、部分重叠裁剪、尾批不足以及缺口检测', () => {
    const buf = new SweepStreamBuffer(5);
    buf.applyBatch({
      eventSeq: 1,
      startIndex: 0,
      count: 2,
      freqHz: [150_000, 200_000],
      pk: [50, 51],
      avg: [40, 41],
      qp: [45, 46],
    });

    // 完全重复
    const dup = buf.applyBatch({
      eventSeq: 1,
      startIndex: 0,
      count: 2,
      freqHz: [150_000, 200_000],
      pk: [50, 51],
      avg: [40, 41],
      qp: [45, 46],
    });
    expect(dup).toEqual({ action: 'duplicate', confirmedCount: 2, appendedCount: 0 });
    expect(buf.duplicateBatchCount).toBe(1);

    // 缺口检测
    const gap = buf.applyBatch({
      eventSeq: 3,
      startIndex: 4,
      count: 1,
      freqHz: [500_000],
      pk: [55],
      avg: [45],
      qp: [50],
    });
    expect(gap).toEqual({
      action: 'gap-detected',
      expectedIndex: 2,
      receivedStartIndex: 4,
    });
    expect(buf.confirmedCount).toBe(2);

    // 部分重叠（startIndex=1，只应写入 index 2..4）
    const overlap = buf.applyBatch({
      eventSeq: 4,
      startIndex: 1,
      count: 4,
      freqHz: [200_000, 300_000, 400_000, 500_000],
      pk: [51, 52, 53, 54],
      avg: [41, 42, 43, 44],
      qp: [46, 47, 48, 49],
    });
    expect(overlap).toEqual({ action: 'applied', confirmedCount: 5, appendedCount: 3 });
    expect(buf.asDataset().freqHz[4]).toBe(500_000);
  });
});
