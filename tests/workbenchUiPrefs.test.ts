import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BATCH_FINAL_PREFS,
  DEFAULT_CONFIG,
  resolveUiPreferences,
} from '../src/domain/workbenchConfig';

describe('workbench UI preferences persistence helpers', () => {
  it('未设置 ui 字段时返回完整且合理的默认值（兼容旧版配置）', () => {
    const prefs = resolveUiPreferences(undefined);
    expect(prefs.visibility).toEqual({
      pk: true,
      avg: true,
      qp: true,
      limitA: true,
      limitB: true,
    });
    expect(prefs.limitLineStyle).toBe('solid');
    expect(prefs.activeDetector).toBe('PK');
    expect(prefs.autoMarkTarget).toBe('pk_avg');
    expect(prefs.finalDetectors).toBe('qp_avg');
    expect(prefs.bottomTab).toBe('marks');
    expect(prefs.bottomHeight).toBe(224);
    expect(prefs.bottomCollapsed).toBe(false);
    expect(prefs.selectedPhase).toBe('');
    expect(prefs.autoLines).toBe('all');
    expect(prefs.autoFinal).toBe(true);
    expect(prefs.autoFinalMode).toBe('smart');
    expect(prefs.autoConnectReceiver).toBe(false);
    expect(prefs.lastArchiveId).toBe('');
    expect(prefs.lastRecordId).toBe('');
    expect(prefs.batchFinal).toEqual(DEFAULT_BATCH_FINAL_PREFS);
    expect(prefs.batchFinal.peakHoldS).toBe(5);
    expect(prefs.eutDefaults).toEqual({});
  });

  it('部分字段覆写时保留其余默认值并对 bottomHeight 限幅', () => {
    const prefs = resolveUiPreferences({
      visibility: { pk: false, limitB: false },
      limitLineStyle: 'mixed',
      activeDetector: 'AVG',
      autoMarkTarget: 'pk',
      finalDetectors: 'qp',
      bottomTab: 'eut',
      bottomHeight: 999,
      bottomCollapsed: true,
      selectedPhase: 'N',
      autoLines: 'L1',
      autoFinal: false,
      autoFinalMode: 'all',
      autoConnectReceiver: true,
      lastArchiveId: '222_2026-12-04',
      lastRecordId: 'rec-016',
      batchFinal: { pkMode: 'qp', peakMode: 'off', peakHoldS: 8, spanKhz: 12 },
      eutDefaults: { operator: '张工', temp: '23.5℃', humidity: '50%' },
    });

    expect(prefs.visibility).toEqual({
      pk: false,
      avg: true,
      qp: true,
      limitA: true,
      limitB: false,
    });
    expect(prefs.limitLineStyle).toBe('mixed');
    expect(prefs.activeDetector).toBe('AVG');
    expect(prefs.autoMarkTarget).toBe('pk');
    expect(prefs.finalDetectors).toBe('qp');
    expect(prefs.bottomTab).toBe('eut');
    expect(prefs.bottomHeight).toBe(420);
    expect(prefs.bottomCollapsed).toBe(true);
    expect(prefs.selectedPhase).toBe('N');
    expect(prefs.autoLines).toBe('L1');
    expect(prefs.autoFinal).toBe(false);
    expect(prefs.autoFinalMode).toBe('all');
    expect(prefs.autoConnectReceiver).toBe(true);
    expect(prefs.lastArchiveId).toBe('222_2026-12-04');
    expect(prefs.lastRecordId).toBe('rec-016');
    expect(prefs.batchFinal).toEqual({
      ...DEFAULT_BATCH_FINAL_PREFS,
      pkMode: 'qp',
      peakMode: 'off',
      peakHoldS: 8,
      spanKhz: 12,
    });
    expect(prefs.eutDefaults).toEqual({ operator: '张工', temp: '23.5℃', humidity: '50%' });

    expect(resolveUiPreferences({ bottomHeight: 10 }).bottomHeight).toBe(136);
  });

  it('默认工作台配置结构兼容 ui 可选字段', () => {
    expect(DEFAULT_CONFIG.scan.limitA).toBeTruthy();
    expect(resolveUiPreferences(DEFAULT_CONFIG.ui).bottomHeight).toBe(224);
  });
});
