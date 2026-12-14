import { describe, expect, it } from 'vitest';
import {
  buildConfigureProfile,
  parseConfigureProfileJson,
  resolveConfigureProfile,
  sanitizeProfileFilename,
  serializeConfigureProfile,
} from '../src/domain/configureProfile';
import { newScanTable } from '../src/domain/scanTable';
import { DEFAULT_CONFIG, type WorkbenchConfig } from '../src/domain/workbenchConfig';

function sampleConfig(): WorkbenchConfig {
  return {
    ...DEFAULT_CONFIG,
    limits: [
      { id: 'lim_en55014', name: 'EN55014 CE', kind: 'QP+AVG', interpolation: 'LOG', phase: 'all', points: [[0.15, 66], [30, 60]], avgPoints: [[0.15, 56], [30, 50]] },
    ],
    factors: [
      { id: 'fac_lisn_8129', name: '8129', kind: 'LISN', interpolation: 'LOG', phase: 'all', points: [[0.15, 10], [30, 10]] },
      { id: 'fac_limiter_kp', name: 'KP0001', kind: '限幅器', interpolation: 'LOG', phase: 'all', points: [[0.15, 9.8], [30, 10.1]] },
    ],
    slots: { LISN: 'fac_lisn_8129', 限幅器: 'fac_limiter_kp' },
    scan: {
      ...DEFAULT_CONFIG.scan,
      scanKind: 'spectrum',
      start: 0.15,
      stop: 30,
      rbw: 9,
      vbw: 30,
      sweepTime: 3,
      holdTime: 45,
      attenuation: '10',
      detectors: 'PK + AVG',
      limitA: 'lim_en55014',
      limitB: 'lim_en55014',
      measurementMode: 'Conduction',
      referenceLevel: 85,
      displayRange: 100,
      scale: 'LOG',
      warningDb: 6,
    },
  };
}

describe('configureProfile', () => {
  it('导出与加载 SPE 方案时记录完整频谱仪参数且仅引用限值与因子名称', () => {
    const cfg = sampleConfig();
    const table = newScanTable('EN55032');
    const profile = buildConfigureProfile({
      name: 'EN55014_SPE测试',
      kind: 'spectrum',
      scan: cfg.scan,
      slots: cfg.slots,
      table,
      config: cfg,
    });

    expect(sanitizeProfileFilename(profile.name, 'spectrum')).toBe('EN55014_SPE测试.spe.afroce.json');
    const json = serializeConfigureProfile(profile);
    expect(json).not.toContain('fac_lisn_8129');
    expect(json).toContain('"8129"');
    expect(json).toContain('"EN55014 CE"');

    const parsed = parseConfigureProfileJson(json, 'spectrum');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.profile.spectrum?.sweepTime).toBe(3);
    expect(parsed.profile.spectrum?.holdTime).toBe(45);
    expect(parsed.profile.spectrum?.attenuation).toBe('10');

    const resolved = resolveConfigureProfile({
      profile: parsed.profile,
      config: cfg,
      currentScan: DEFAULT_CONFIG.scan,
      currentTables: [],
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.nextScan.scanKind).toBe('spectrum');
    expect(resolved.nextScan.limitA).toBe('lim_en55014');
    expect(resolved.nextScan.referenceLevel).toBe(85);
    expect(resolved.nextScan.holdTime).toBe(45);
    expect(resolved.nextSlots.LISN).toBe('fac_lisn_8129');
    expect(resolved.nextSlots['限幅器']).toBe('fac_limiter_kp');
  });

  it('导出与加载 REC 方案时记录完整扫描表参数并与 SPE 文件严格隔离', () => {
    const cfg = sampleConfig();
    const table = newScanTable('EN55014_Scan');
    table.measTimeS = 2;
    if (table.ranges[0]) {
      table.ranges[0].dwellMs = 20;
      table.ranges[0].att = '20';
    }

    const profile = buildConfigureProfile({
      name: 'EN55014_REC方案',
      kind: 'receiver',
      scan: { ...cfg.scan, scanKind: 'receiver' },
      slots: cfg.slots,
      table,
      config: cfg,
    });

    expect(sanitizeProfileFilename(profile.name, 'receiver')).toBe('EN55014_REC方案.rec.afroce.json');
    const json = serializeConfigureProfile(profile);

    // 误在 SPE 页签导入 REC 文件必须被拦截
    const wrongTab = parseConfigureProfileJson(json, 'spectrum');
    expect(wrongTab.ok).toBe(false);
    if (!wrongTab.ok) {
      expect(wrongTab.message).toContain('接收机 (REC)');
    }

    const parsed = parseConfigureProfileJson(json, 'receiver');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const resolved = resolveConfigureProfile({
      profile: parsed.profile,
      config: cfg,
      currentScan: DEFAULT_CONFIG.scan,
      currentTables: [],
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.nextScan.scanKind).toBe('receiver');
    expect(resolved.nextTable?.name).toBe('EN55014_Scan');
    expect(resolved.nextTable?.measTimeS).toBe(2);
    expect(resolved.nextTable?.ranges[0]?.dwellMs).toBe(20);
    expect(resolved.nextTables?.length).toBe(1);
  });

  it('缺少限值或因子时拒绝加载并明确列出缺失名称，绝不自动创建', () => {
    const cfg = sampleConfig();
    const profile = buildConfigureProfile({
      name: '跨机导入方案',
      kind: 'spectrum',
      scan: cfg.scan,
      slots: cfg.slots,
      table: newScanTable('T1'),
      config: cfg,
    });

    // 目标机器没有任何自定义限值与因子
    const emptyMachine: WorkbenchConfig = {
      ...DEFAULT_CONFIG,
      limits: [],
      factors: [],
      slots: {},
    };
    const resolved = resolveConfigureProfile({
      profile,
      config: emptyMachine,
      currentScan: DEFAULT_CONFIG.scan,
      currentTables: [],
    });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.missing.some((item) => item.includes('EN55014 CE'))).toBe(true);
    expect(resolved.missing.some((item) => item.includes('8129'))).toBe(true);
    expect(resolved.missing.some((item) => item.includes('KP0001'))).toBe(true);
    expect(emptyMachine.limits.length).toBe(0);
    expect(emptyMachine.factors.length).toBe(0);
  });
});
