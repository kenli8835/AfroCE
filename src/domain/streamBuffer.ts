import type { SweepDataset } from './types';

export interface IncomingBatch {
  readonly eventSeq: number;
  readonly startIndex: number;
  readonly count: number;
  readonly freqHz: readonly number[];
  readonly pk: readonly number[];
  readonly avg: readonly number[];
  readonly qp: readonly number[];
}

export type BatchApplyResult =
  | {
      readonly action: 'applied' | 'duplicate';
      readonly confirmedCount: number;
      readonly appendedCount: number;
    }
  | {
      readonly action: 'gap-detected';
      readonly expectedIndex: number;
      readonly receivedStartIndex: number;
    };

/**
 * 增量流式接收缓冲：仅写入已确认到达的连续原始点，绝不预填未到达数据。
 * 支持重复批次去重、部分重叠裁剪以及缺口检测。
 */
export class SweepStreamBuffer {
  readonly capacity: number;
  private readonly freqHz: Float64Array;
  private readonly pk: Float64Array;
  private readonly avg: Float64Array;
  private readonly qp: Float64Array;

  private _confirmedCount = 0;
  private _lastEventSeq = 0;
  private _batchCount = 0;
  private _duplicateBatchCount = 0;
  private _gapCount = 0;

  constructor(capacity: number) {
    this.capacity = Math.max(0, Math.floor(capacity));
    this.freqHz = new Float64Array(this.capacity);
    this.pk = new Float64Array(this.capacity);
    this.avg = new Float64Array(this.capacity);
    this.qp = new Float64Array(this.capacity);
  }

  get confirmedCount(): number {
    return this._confirmedCount;
  }

  get lastEventSeq(): number {
    return this._lastEventSeq;
  }

  get batchCount(): number {
    return this._batchCount;
  }

  get duplicateBatchCount(): number {
    return this._duplicateBatchCount;
  }

  get gapCount(): number {
    return this._gapCount;
  }

  applyBatch(batch: IncomingBatch): BatchApplyResult {
    const start = batch.startIndex;
    const count = Math.min(
      batch.count,
      batch.freqHz.length,
      batch.pk.length,
      batch.avg.length,
      batch.qp.length,
    );

    if (batch.eventSeq > this._lastEventSeq) {
      this._lastEventSeq = batch.eventSeq;
    }

    if (count <= 0) {
      return {
        action: 'duplicate',
        confirmedCount: this._confirmedCount,
        appendedCount: 0,
      };
    }

    // 检测到缺口：拒绝乱序写入，通知上层从 confirmedCount 补收
    if (start > this._confirmedCount) {
      this._gapCount += 1;
      return {
        action: 'gap-detected',
        expectedIndex: this._confirmedCount,
        receivedStartIndex: start,
      };
    }

    const end = Math.min(this.capacity, start + count);
    if (end <= this._confirmedCount) {
      this._duplicateBatchCount += 1;
      return {
        action: 'duplicate',
        confirmedCount: this._confirmedCount,
        appendedCount: 0,
      };
    }

    // 连续写入或部分重叠时，只写入 [confirmedCount, end) 的新点
    const skip = Math.max(0, this._confirmedCount - start);
    let appended = 0;
    for (let srcIdx = skip; srcIdx < end - start; srcIdx += 1) {
      const dstIdx = start + srcIdx;
      this.freqHz[dstIdx] = batch.freqHz[srcIdx] ?? 0;
      this.pk[dstIdx] = batch.pk[srcIdx] ?? 0;
      this.avg[dstIdx] = batch.avg[srcIdx] ?? 0;
      this.qp[dstIdx] = batch.qp[srcIdx] ?? 0;
      appended += 1;
    }

    this._confirmedCount = end;
    this._batchCount += 1;
    return {
      action: 'applied',
      confirmedCount: this._confirmedCount,
      appendedCount: appended,
    };
  }

  /**
   * 仅暴露 [0, confirmedCount) 视图，确保绘图和标点只访问已到达原始点。
   */
  asDataset(): SweepDataset {
    return {
      length: this._confirmedCount,
      freqHz: this.freqHz.subarray(0, this._confirmedCount),
      pk: this.pk.subarray(0, this._confirmedCount),
      avg: this.avg.subarray(0, this._confirmedCount),
      qp: this.qp.subarray(0, this._confirmedCount),
    };
  }
}
