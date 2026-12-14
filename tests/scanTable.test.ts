import { describe, expect, it } from 'vitest';
import { emptyRange, hasSharedRfInputConflict, newScanTable, scanTableProblem } from '../src/domain/scanTable';

describe('scanTable shared RF input validation', () => {
  it('flags conflict when global rfInput and enabled band rfInput disagree', () => {
    const base = newScanTable('共享端口测试表');
    const conflicting = {
      ...base,
      rfInput: 'Input 2',
      coupling: 'DC',
      ranges: [
        { ...emptyRange(1), enabled: true, startMhz: 0.15, stopMhz: 30, rfInput: 'Input 1' },
      ],
    };

    expect(hasSharedRfInputConflict(conflicting)).toBe(true);
    expect(scanTableProblem(conflicting, { sharedRfInput: true })).toContain('同一 RF 端口');
    expect(scanTableProblem(conflicting, { sharedRfInput: false })).toBe('');
  });

  it('passes when global and all enabled bands are unified on Input 2 even if disabled bands differ', () => {
    const base = newScanTable('共享端口统一表');
    const unified = {
      ...base,
      rfInput: 'Input 2',
      coupling: 'DC',
      ranges: [
        { ...emptyRange(1), enabled: true, startMhz: 0.15, stopMhz: 5, rfInput: 'Input 2' },
        { ...emptyRange(2), enabled: true, startMhz: 5, stopMhz: 30, rfInput: 'Input 2' },
        { ...emptyRange(3), enabled: false, startMhz: null, stopMhz: null, rfInput: 'Input 1' },
      ],
    };

    expect(hasSharedRfInputConflict(unified)).toBe(false);
    expect(scanTableProblem(unified, { sharedRfInput: true })).toBe('');
  });

  it('rejects unsupported global rfInput under sharedRfInput mode', () => {
    const base = newScanTable('非法端口表');
    const invalidGlobal = {
      ...base,
      rfInput: 'Input 3',
      ranges: [
        { ...emptyRange(1), enabled: true, startMhz: 0.15, stopMhz: 30, rfInput: 'Input 3' },
      ],
    };

    expect(hasSharedRfInputConflict(invalidGlobal)).toBe(true);
    expect(scanTableProblem(invalidGlobal, { sharedRfInput: true })).toContain('Input 1 或 Input 2');
  });
});
