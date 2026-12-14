import { newScanTable, type ScanTable } from './scanTable';
import {
  BUILT_IN_LIMITS,
  phaseLabel,
  type ConfigureDisplayConfig,
  type ConfigureProfile,
  type CurveEntry,
  type FactorKind,
  type ScanConfig,
  type SpectrumProfileParams,
  type WorkbenchConfig,
} from './workbenchConfig';

export const CONFIGURE_PROFILE_FORMAT = 'afroce-configure-profile' as const;
export const CONFIGURE_PROFILE_SCHEMA_VERSION = 1 as const;

export type ConfigureProfileKind = 'spectrum' | 'receiver';

export interface ConfigureProfileFilePayload {
  format: typeof CONFIGURE_PROFILE_FORMAT;
  schemaVersion: typeof CONFIGURE_PROFILE_SCHEMA_VERSION;
  kind: ConfigureProfileKind;
  name: string;
  exportedAt: string;
  display: ConfigureDisplayConfig;
  limits: {
    limitAName: string;
    limitBName: string;
  };
  factors: Partial<Record<FactorKind | `LISN:${string}`, string>>;
  spectrum?: SpectrumProfileParams;
  scanTable?: ScanTable;
}

export type ResolveProfileResult =
  | {
      ok: true;
      nextScan: ScanConfig;
      nextSlots: WorkbenchConfig['slots'];
      nextTable?: ScanTable;
      nextTables?: readonly ScanTable[];
    }
  | {
      ok: false;
      missing: string[];
      message: string;
    };

export function profileFileExtension(kind: ConfigureProfileKind): string {
  return kind === 'spectrum' ? '.spe.afroce.json' : '.rec.afroce.json';
}

export function profileKindLabel(kind: ConfigureProfileKind): string {
  return kind === 'spectrum' ? '频谱仪 (SPE)' : '接收机 (REC)';
}

export function sanitizeProfileFilename(name: string, kind: ConfigureProfileKind): string {
  const cleaned = name
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\.(spe|rec)\.afroce\.json$/i, '')
    .replace(/\.json$/i, '')
    .trim();
  const base = cleaned || (kind === 'spectrum' ? 'SPE方案' : 'REC方案');
  return `${base}${profileFileExtension(kind)}`;
}

function allLimitsOf(config: WorkbenchConfig): CurveEntry[] {
  return [...new Map([...BUILT_IN_LIMITS, ...config.limits].map((item) => [item.id, item])).values()];
}

function slotDisplayLabel(slotKey: string): string {
  if (slotKey === 'LISN') return 'LISN 多相线因子';
  if (slotKey === 'LISN:all') return '全线通用 LISN / 天线';
  if (slotKey.startsWith('LISN:')) return `LISN (${phaseLabel(slotKey.slice(5))})`;
  return `${slotKey}因子`;
}

export function buildConfigureProfile(params: {
  id?: string;
  name: string;
  kind: ConfigureProfileKind;
  scan: ScanConfig;
  slots: WorkbenchConfig['slots'];
  table: ScanTable;
  config: WorkbenchConfig;
}): ConfigureProfile {
  const { name, kind, scan, slots, table, config } = params;
  const allLimits = allLimitsOf(config);
  const findLimitName = (id: string) => {
    const trimmed = (id || '').trim();
    if (!trimmed) return '';
    const hit = allLimits.find((item) => item.id === trimmed);
    return hit ? hit.name : trimmed;
  };
  const factorNames: Partial<Record<FactorKind | `LISN:${string}`, string>> = {};
  for (const [slotKey, factorId] of Object.entries(slots)) {
    if (!factorId) continue;
    const hit = config.factors.find((item) => item.id === factorId);
    if (hit) {
      factorNames[slotKey as FactorKind | `LISN:${string}`] = hit.name;
    }
  }

  const display: ConfigureDisplayConfig = {
    measurementMode: scan.measurementMode ?? 'Conduction',
    referenceLevel: scan.referenceLevel ?? 80,
    displayRange: scan.displayRange ?? 80,
    scale: scan.scale ?? 'LOG',
    warningDb: scan.warningDb ?? 6,
    hideLimitNames: Boolean(scan.hideLimitNames),
    hideLimits: Boolean(scan.hideLimits),
  };

  const base: ConfigureProfile = {
    id: params.id || `cfg_${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim(),
    kind,
    updatedAt: new Date().toISOString(),
    display,
    limitAName: findLimitName(scan.limitA),
    limitBName: findLimitName(scan.limitB),
    factors: factorNames,
  };

  if (kind === 'spectrum') {
    const att = /^auto$/i.test(scan.attenuation || '') ? 'Auto' : (scan.attenuation || 'Auto');
    base.spectrum = {
      start: scan.start,
      stop: scan.stop,
      rbw: scan.rbw,
      vbw: scan.vbw ?? 30,
      sweepTime: scan.sweepTime ?? 3,
      holdTime: scan.holdTime ?? 45,
      attenuation: att,
      detectors: scan.detectors ?? 'PK + AVG',
    };
  } else {
    base.scanTable = structuredClone(table);
  }
  return base;
}

export function serializeConfigureProfile(profile: ConfigureProfile): string {
  const payload: ConfigureProfileFilePayload = {
    format: CONFIGURE_PROFILE_FORMAT,
    schemaVersion: CONFIGURE_PROFILE_SCHEMA_VERSION,
    kind: profile.kind,
    name: profile.name,
    exportedAt: new Date().toISOString(),
    display: profile.display,
    limits: {
      limitAName: profile.limitAName,
      limitBName: profile.limitBName,
    },
    factors: profile.factors,
    ...(profile.kind === 'spectrum' && profile.spectrum ? { spectrum: profile.spectrum } : {}),
    ...(profile.kind === 'receiver' && profile.scanTable ? { scanTable: profile.scanTable } : {}),
  };
  return JSON.stringify(payload, null, 2);
}

export function parseConfigureProfileJson(
  rawText: string,
  expectedKind: ConfigureProfileKind,
): { ok: true; profile: ConfigureProfile } | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, message: '配置文件不是有效的 JSON 格式，请检查文件内容。' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, message: '配置文件内容为空或格式错误。' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== CONFIGURE_PROFILE_FORMAT) {
    return { ok: false, message: '不是 AfroCE Configure 方案文件（缺少标准格式标识）。' };
  }
  const kind = obj.kind;
  if (kind !== 'spectrum' && kind !== 'receiver') {
    return { ok: false, message: '方案文件缺少有效的扫描模式标识（spectrum / receiver）。' };
  }
  if (kind !== expectedKind) {
    const fileLabel = profileKindLabel(kind);
    const tabLabel = kind === 'spectrum' ? '频谱仪扫描 (Spectrum)' : '接收机扫描 (Receiver Scan)';
    return {
      ok: false,
      message: `该文件属于【${fileLabel}】配置方案，请切换到「${tabLabel}」页签后再导入。`,
    };
  }

  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : `${profileKindLabel(kind)}导入方案`;
  const displayObj = (obj.display && typeof obj.display === 'object' ? obj.display : {}) as Record<string, unknown>;
  const limitsObj = (obj.limits && typeof obj.limits === 'object' ? obj.limits : {}) as Record<string, unknown>;
  const factorsObj = (obj.factors && typeof obj.factors === 'object' ? obj.factors : {}) as Record<string, unknown>;

  const factors: Partial<Record<FactorKind | `LISN:${string}`, string>> = {};
  for (const [k, v] of Object.entries(factorsObj)) {
    if (typeof v === 'string' && v.trim()) {
      factors[k as FactorKind | `LISN:${string}`] = v.trim();
    }
  }

  const display: ConfigureDisplayConfig = {
    measurementMode: (['Conduction', 'Clamp', 'Loop', 'ISN'].includes(String(displayObj.measurementMode))
      ? displayObj.measurementMode
      : 'Conduction') as ConfigureDisplayConfig['measurementMode'],
    referenceLevel: Number.isFinite(Number(displayObj.referenceLevel)) ? Number(displayObj.referenceLevel) : 80,
    displayRange: Number.isFinite(Number(displayObj.displayRange)) && Number(displayObj.displayRange) > 0
      ? Number(displayObj.displayRange)
      : 80,
    scale: displayObj.scale === 'LIN' ? 'LIN' : 'LOG',
    warningDb: Number.isFinite(Number(displayObj.warningDb)) && Number(displayObj.warningDb) >= 0
      ? Number(displayObj.warningDb)
      : 6,
    hideLimitNames: Boolean(displayObj.hideLimitNames),
    hideLimits: Boolean(displayObj.hideLimits),
  };

  const limitAName = typeof limitsObj.limitAName === 'string'
    ? limitsObj.limitAName.trim()
    : (typeof obj.limitAName === 'string' ? obj.limitAName.trim() : '');
  const limitBName = typeof limitsObj.limitBName === 'string'
    ? limitsObj.limitBName.trim()
    : (typeof obj.limitBName === 'string' ? obj.limitBName.trim() : '');

  if (kind === 'spectrum') {
    const sp = (obj.spectrum && typeof obj.spectrum === 'object' ? obj.spectrum : null) as Record<string, unknown> | null;
    if (!sp) {
      return { ok: false, message: 'SPE 方案文件缺少频谱仪扫描参数（spectrum）。' };
    }
    const start = Number(sp.start);
    const stop = Number(sp.stop);
    const rbw = Number(sp.rbw);
    const vbw = Number(sp.vbw ?? 30);
    const sweepTime = Number(sp.sweepTime ?? 3);
    const holdTime = Number(sp.holdTime ?? 45);
    if (![start, stop, rbw, vbw, sweepTime, holdTime].every((n) => Number.isFinite(n) && n > 0) || stop <= start) {
      return { ok: false, message: 'SPE 方案文件中的频率、带宽或扫描时间参数无效。' };
    }
    const detectors = (['PK + AVG', 'PK + QP + AVG', 'PK', 'AVG', 'QP'].includes(String(sp.detectors))
      ? sp.detectors
      : 'PK + AVG') as SpectrumProfileParams['detectors'];
    return {
      ok: true,
      profile: {
        id: `cfg_spectrum_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        kind: 'spectrum',
        updatedAt: new Date().toISOString(),
        display,
        limitAName,
        limitBName,
        factors,
        spectrum: {
          start,
          stop,
          rbw,
          vbw,
          sweepTime,
          holdTime,
          attenuation: typeof sp.attenuation === 'string' && sp.attenuation.trim() ? sp.attenuation.trim() : 'Auto',
          detectors,
        },
      },
    };
  }

  const st = (obj.scanTable && typeof obj.scanTable === 'object' ? obj.scanTable : null) as ScanTable | null;
  if (!st || !Array.isArray(st.ranges) || st.ranges.length === 0) {
    return { ok: false, message: 'REC 方案文件缺少有效的接收机扫描表参数（scanTable）。' };
  }
  return {
    ok: true,
    profile: {
      id: `cfg_receiver_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      kind: 'receiver',
      updatedAt: new Date().toISOString(),
      display,
      limitAName,
      limitBName,
      factors,
      scanTable: {
        ...newScanTable(st.name || name),
        ...st,
        legacy: false,
      },
    },
  };
}

export function resolveConfigureProfile(params: {
  profile: ConfigureProfile;
  config: WorkbenchConfig;
  currentScan: ScanConfig;
  currentTables: readonly ScanTable[];
}): ResolveProfileResult {
  const { profile, config, currentScan, currentTables } = params;
  const allLimits = allLimitsOf(config);
  const missing: string[] = [];

  const matchLimit = (targetName: string, label: string): string => {
    const needle = targetName.trim();
    if (!needle) return '';
    const hit = allLimits.find((item) => item.name.trim() === needle)
      ?? allLimits.find((item) => item.id.trim() === needle);
    if (!hit) {
      missing.push(`${label}「${needle}」`);
      return '';
    }
    return hit.id;
  };

  const limitAId = matchLimit(profile.limitAName, '限值 A');
  const limitBId = matchLimit(profile.limitBName, '限值 B');

  const nextSlots: WorkbenchConfig['slots'] = {};
  for (const [slotKey, rawName] of Object.entries(profile.factors ?? {})) {
    const needle = (rawName ?? '').trim();
    if (!needle) continue;
    const expectedKind = slotKey.startsWith('LISN') ? 'LISN' : slotKey;
    const hit = config.factors.find((item) => item.kind === expectedKind && item.name.trim() === needle)
      ?? config.factors.find((item) => item.name.trim() === needle);
    if (!hit) {
      missing.push(`${slotDisplayLabel(slotKey)}「${needle}」`);
      continue;
    }
    nextSlots[slotKey as FactorKind | `LISN:${string}`] = hit.id;
  }

  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      message: `加载失败：软件内未找到以下限值或因子（不会自动创建），请先创建后再加载：${missing.join('、')}`,
    };
  }

  const nextScan: ScanConfig = {
    ...currentScan,
    scanKind: profile.kind,
    measurementMode: profile.display.measurementMode,
    referenceLevel: profile.display.referenceLevel,
    displayRange: profile.display.displayRange,
    scale: profile.display.scale,
    warningDb: profile.display.warningDb,
    hideLimitNames: profile.display.hideLimitNames,
    hideLimits: profile.display.hideLimits,
    limitA: limitAId || currentScan.limitA,
    limitB: limitBId || currentScan.limitB,
  };

  if (profile.kind === 'spectrum' && profile.spectrum) {
    nextScan.start = profile.spectrum.start;
    nextScan.stop = profile.spectrum.stop;
    nextScan.rbw = profile.spectrum.rbw;
    nextScan.vbw = profile.spectrum.vbw;
    nextScan.sweepTime = profile.spectrum.sweepTime;
    nextScan.holdTime = profile.spectrum.holdTime;
    nextScan.attenuation = profile.spectrum.attenuation;
    nextScan.detectors = profile.spectrum.detectors;
    return { ok: true, nextScan, nextSlots };
  }

  if (profile.kind === 'receiver' && profile.scanTable) {
    const existingByName = currentTables.find(
      (item) => item.name.trim() === profile.scanTable!.name.trim(),
    );
    const resolvedTable: ScanTable = {
      ...structuredClone(profile.scanTable),
      id: existingByName ? existingByName.id : (profile.scanTable.id || `scan_${Date.now().toString(36)}`),
      legacy: false,
    };
    const nextTables = existingByName
      ? currentTables.map((item) => (item.id === existingByName.id ? resolvedTable : item))
      : [...currentTables, resolvedTable];
    nextScan.scanTableId = resolvedTable.id;
    return { ok: true, nextScan, nextSlots, nextTable: resolvedTable, nextTables };
  }

  return { ok: true, nextScan, nextSlots };
}
