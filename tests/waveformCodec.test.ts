import { describe, expect, it } from 'vitest';
import { createDeterministicSweepDataset } from '../src/domain/dataset';
import { DEFAULT_LIMIT_SPEC } from '../src/domain/limits';
import {
  decodeBase64ToSweepDataset,
  encodeSweepSliceToBase64,
  validateLimitSpecSnapshot,
  validateMarkersSnapshot,
} from '../src/services/waveformCodec';

describe('waveformCodec', () => {
  it('round-trips 20,000 points with NaN missing values at zero precision loss', () => {
    const src = createDeterministicSweepDataset();
    const sliceCount = 20_000;
    const qpWithGap = new Float64Array(src.qp);
    qpWithGap[0] = Number.NaN;
    qpWithGap[13236] = Number.NaN;

    const b64 = encodeSweepSliceToBase64(
      {
        length: src.length,
        freqHz: src.freqHz,
        pk: src.pk,
        avg: src.avg,
        qp: qpWithGap,
      },
      sliceCount,
    );
    const decoded = decodeBase64ToSweepDataset(b64, sliceCount);

    expect(decoded.length).toBe(sliceCount);
    expect(Number.isNaN(decoded.qp[0])).toBe(true);
    expect(Number.isNaN(decoded.qp[13236])).toBe(true);
    for (let i = 0; i < sliceCount; i += 1) {
      expect(decoded.freqHz[i]).toBe(src.freqHz[i]);
      expect(decoded.pk[i]).toBe(src.pk[i]);
      expect(decoded.avg[i]).toBe(src.avg[i]);
      if (i !== 0 && i !== 13236) {
        expect(decoded.qp[i]).toBe(src.qp[i]);
      }
    }
  });

  it('validates limitSpec & markers and rejects corrupted segments without falling back to default', () => {
    expect(validateLimitSpecSnapshot(DEFAULT_LIMIT_SPEC)).toBe(DEFAULT_LIMIT_SPEC);

    const stepSpec = {
      id: 'step-custom',
      name: '同频阶跃',
      labelA: 'A',
      labelB: 'B',
      segments: [
        { f0Hz: 150_000, f1Hz: 500_000, limitA0: 66, limitA1: 56, limitB0: 56, limitB1: 46, interp: 'LOG' },
        { f0Hz: 500_000, f1Hz: 500_000, limitA0: 56, limitA1: 56, limitB0: 46, limitB1: 46, interp: 'LOG' },
      ],
    };
    expect(validateLimitSpecSnapshot(stepSpec)).toBe(stepSpec);

    expect(() => validateLimitSpecSnapshot({ segments: [null] })).toThrow();
    expect(() => validateLimitSpecSnapshot({})).toThrow();
    expect(() =>
      validateMarkersSnapshot([{ id: 'm1', rawIndex: 0, freqHz: 150_000, detector: ['PK'] }], 10),
    ).toThrow();
  });
});
