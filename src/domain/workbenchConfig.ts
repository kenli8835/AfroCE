import type { ChartColors, LimitLineStyle } from '../canvas/waveformRenderer';
import { LIMIT_PRESET_MAP, resolveArchiveLimitSpec } from './limits';
import type { ScanTable } from './scanTable';
import type { Detector, LimitSpec, ScaleMode, TraceVisibility } from './types';

export const FACTOR_KINDS = ['LISN', '线缆', '限幅器', '放大器', '滤波器', '其他'] as const;
export type FactorKind = typeof FACTOR_KINDS[number];
export type CurvePoint = readonly [frequencyMhz: number, value: number];
export type DraftPoint = readonly [frequency: string, value: string];
export const LISN_CONTROLS = ['auto', '8129RC', 'ENV216', 'ENV4200', 'ENV432', 'ESH2Z5', 'ESH3Z5', 'manual'] as const;
export type LisnControl = typeof LISN_CONTROLS[number];
export const LISN_PHASES = ['L', 'L1', 'L2', 'L3', 'N', 'A', 'B', 'CM', 'DM', 'all'] as const;

export function normalizeLisnPhase(raw: string): string {
  const name = raw.trim().toUpperCase();
  if (['ALL', '全部', '全部测试线', '全线通用'].includes(name)) return 'all';
  if (name === 'L 相' || name === 'L相') return 'L';
  if (name === 'N 相' || name === 'N相') return 'N';
  return name;
}

export function phaseLabel(phase: string): string {
  return phase === 'all' ? '全线通用' : phase;
}

export interface CurveEntry {
  id: string;
  name: string;
  kind: FactorKind | 'QP+AVG' | 'QP' | 'AVG' | 'PK';
  interpolation: ScaleMode;
  phase: string;
  points: readonly CurvePoint[];
  avgPoints?: readonly CurvePoint[] | null;
  category?: string;
  source?: string;
  updatedAt?: string;
  linePoints?: Readonly<Record<string, readonly CurvePoint[]>> | null;
  lisnControl?: LisnControl;
  lisnAuto?: boolean;
}

export function lisnPhases(factor: CurveEntry | undefined): string[] {
  if (!factor?.linePoints) return [];
  const order: readonly string[] = LISN_PHASES;
  const rank = (line: string) => order.includes(line) ? order.indexOf(line) : order.length;
  const lines = Object.keys(factor.linePoints).filter((line) => line !== 'all')
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'zh-CN', { numeric: true }));
  const name = factor.name.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const model = factor.lisnControl && factor.lisnControl !== 'auto' ? factor.lisnControl
    : name.includes('EV216') ? 'ENV216'
    : LISN_CONTROLS.find((item) => item !== 'auto' && item !== 'manual' && name.includes(item === '8129RC' ? '8129' : item)) ?? 'manual';
  if (!factor.linePoints.all || model === 'manual') return lines;
  return model === 'ENV216' || model === 'ESH3Z5' ? ['L', 'N'] : [lines.includes('L') ? 'L' : 'L1', 'L2', 'L3', 'N'];
}

export function factorSlotsWithout(slots: WorkbenchConfig['slots'], factorId: string) {
  return Object.fromEntries(Object.entries(slots).filter(([, id]) => id !== factorId));
}

export interface StandardScript {
  standardId: string;
  standardName: string;
  limitA: string;
  limitB: string;
  startMhz: number;
  stopMhz: number;
  phaseSystem: 'single' | 'three';
}

export const SCRIPT_LINES = { single: ['L', 'N'], three: ['L1', 'L2', 'L3', 'N'] } as const;

export interface MacroEntry {
  quickAuto?: boolean;
  finalAvgMode?: 'smart' | 'all' | 'none';
  id: string;
  name: string;
  lines: string;
  strategy: 'auto_seg' | 'margin' | 'maximum';
  margin: number;
  ranges: readonly CurvePoint[];
  qp: boolean;
  avg: boolean;
  readOnly: boolean;
  autoSave?: boolean;
  standardScript?: StandardScript | null;
}

export interface ScanConfig {
  start: number;
  stop: number;
  rbw: number;
  attenuation: string;
  limitA: string;
  limitB: string;
  scanKind?: 'spectrum' | 'receiver';
  scanTableId?: string;
  vbw?: number;
  sweepTime?: number;
  holdTime?: number;
  dwell?: number;
  step?: number;
  detectors?: 'PK + AVG' | 'PK + QP + AVG' | 'PK' | 'AVG' | 'QP';
  measurementMode?: 'Conduction' | 'Clamp' | 'Loop' | 'ISN';
  referenceLevel?: number;
  displayRange?: number;
  scale?: ScaleMode;
  warningDb?: number;
  hideLimitNames?: boolean;
  hideLimits?: boolean;
}

export interface ReceiverConfig {
  model: 'ESR' | 'ESU' | 'ESCI' | 'ESW';
  transport: 'auto' | 'visa' | 'visa32' | 'ni48832' | 'serial' | 'tcp';
  address: number;
  resource: string;
  serial: string;
  host: string;
  port: number;
}

export interface ReportHeader {
  company: string;
  site: string;
  tel: string;
  engineer: string;
  address: string;
}

export interface BatchFinalPrefs {
  readonly pkMode: 'qp_avg' | 'qp';
  readonly peakMode: 'narrow' | 'off';
  readonly settleMode: 'smart' | 'fixed' | 'cispr15';
  readonly mtS: number;
  readonly maxWaitS: number;
  readonly peakHoldS: number;
  readonly spanKhz: number | null;
}

export interface UiPreferences {
  readonly visibility?: Partial<TraceVisibility>;
  readonly limitLineStyle?: LimitLineStyle;
  readonly activeDetector?: Detector;
  readonly autoMarkTarget?: 'pk_avg' | 'pk' | 'avg';
  readonly finalDetectors?: 'qp' | 'avg' | 'qp_avg';
  readonly bottomTab?: 'marks' | 'eut';
  readonly bottomHeight?: number;
  readonly bottomCollapsed?: boolean;
  readonly selectedPhase?: string;
  readonly autoLines?: string;
  readonly autoFinal?: boolean;
  readonly autoFinalMode?: 'smart' | 'all' | 'none';
  readonly autoConnectReceiver?: boolean;
  readonly lastArchiveId?: string;
  readonly lastRecordId?: string;
  readonly activeSpeProfileId?: string;
  readonly activeRecProfileId?: string;
  readonly favoriteLimits?: readonly string[];
  readonly batchFinal?: Partial<BatchFinalPrefs>;
  readonly eutDefaults?: Partial<Record<'operator' | 'site' | 'temp' | 'humidity' | 'airPress', string>>;
}

export const DEFAULT_BATCH_FINAL_PREFS: BatchFinalPrefs = {
  pkMode: 'qp_avg',
  peakMode: 'narrow',
  settleMode: 'smart',
  mtS: 1,
  maxWaitS: 6,
  peakHoldS: 5,
  spanKhz: null,
};

export interface ResolvedUiPreferences {
  readonly visibility: TraceVisibility;
  readonly limitLineStyle: LimitLineStyle;
  readonly activeDetector: Detector;
  readonly autoMarkTarget: 'pk_avg' | 'pk' | 'avg';
  readonly finalDetectors: 'qp' | 'avg' | 'qp_avg';
  readonly bottomTab: 'marks' | 'eut';
  readonly bottomHeight: number;
  readonly bottomCollapsed: boolean;
  readonly selectedPhase: string;
  readonly autoLines: string;
  readonly autoFinal: boolean;
  readonly autoFinalMode: 'smart' | 'all' | 'none';
  readonly autoConnectReceiver: boolean;
  readonly lastArchiveId: string;
  readonly lastRecordId: string;
  readonly activeSpeProfileId: string;
  readonly activeRecProfileId: string;
  readonly favoriteLimits: readonly string[];
  readonly batchFinal: BatchFinalPrefs;
  readonly eutDefaults: Partial<Record<'operator' | 'site' | 'temp' | 'humidity' | 'airPress', string>>;
}

export function resolveUiPreferences(ui?: UiPreferences): ResolvedUiPreferences {
  return {
    visibility: {
      pk: ui?.visibility?.pk ?? true,
      avg: ui?.visibility?.avg ?? true,
      qp: ui?.visibility?.qp ?? true,
      limitA: ui?.visibility?.limitA ?? true,
      limitB: ui?.visibility?.limitB ?? true,
    },
    limitLineStyle: ui?.limitLineStyle ?? 'solid',
    activeDetector: ui?.activeDetector ?? 'PK',
    autoMarkTarget: ui?.autoMarkTarget ?? 'pk_avg',
    finalDetectors: ui?.finalDetectors ?? 'qp_avg',
    bottomTab: ui?.bottomTab ?? 'marks',
    bottomHeight: typeof ui?.bottomHeight === 'number' && Number.isFinite(ui.bottomHeight)
      ? Math.max(136, Math.min(420, Math.round(ui.bottomHeight)))
      : 224,
    bottomCollapsed: Boolean(ui?.bottomCollapsed),
    selectedPhase: ui?.selectedPhase ?? '',
    autoLines: ui?.autoLines || 'all',
    autoFinal: ui?.autoFinal ?? true,
    autoFinalMode: ui?.autoFinalMode ?? 'smart',
    autoConnectReceiver: Boolean(ui?.autoConnectReceiver),
    lastArchiveId: ui?.lastArchiveId ?? '',
    lastRecordId: ui?.lastRecordId ?? '',
    activeSpeProfileId: ui?.activeSpeProfileId ?? '',
    activeRecProfileId: ui?.activeRecProfileId ?? '',
    favoriteLimits: Array.isArray(ui?.favoriteLimits) ? ui.favoriteLimits : [],
    batchFinal: {
      ...DEFAULT_BATCH_FINAL_PREFS,
      ...(ui?.batchFinal ?? {}),
    },
    eutDefaults: ui?.eutDefaults ?? {},
  };
}

export interface SpectrumProfileParams {
  start: number;
  stop: number;
  rbw: number;
  vbw: number;
  sweepTime: number;
  holdTime: number;
  attenuation: string;
  detectors: 'PK + AVG' | 'PK + QP + AVG' | 'PK' | 'AVG' | 'QP';
}

export interface ConfigureDisplayConfig {
  measurementMode: 'Conduction' | 'Clamp' | 'Loop' | 'ISN';
  referenceLevel: number;
  displayRange: number;
  scale: ScaleMode;
  warningDb: number;
  hideLimitNames: boolean;
  hideLimits: boolean;
}

export interface ConfigureProfile {
  id: string;
  name: string;
  kind: 'spectrum' | 'receiver';
  updatedAt?: string;
  display: ConfigureDisplayConfig;
  limitAName: string;
  limitBName: string;
  factors: Partial<Record<FactorKind | `LISN:${string}`, string>>;
  spectrum?: SpectrumProfileParams | null;
  scanTable?: ScanTable | null;
}

export interface WorkbenchConfig {
  limits: readonly CurveEntry[];
  factors: readonly CurveEntry[];
  slots: Partial<Record<FactorKind | `LISN:${string}`, string>>;
  macros: readonly MacroEntry[];
  templates: readonly (ScanConfig & { id: string; name: string })[];
  configureProfiles?: readonly ConfigureProfile[];
  scanTables?: readonly ScanTable[];
  scan: ScanConfig;
  receiver: ReceiverConfig;
  report: ReportHeader;
  chartColors?: Partial<ChartColors>;
  ui?: UiPreferences;
}

export const DEFAULT_CONFIG: WorkbenchConfig = {
  limits: [], factors: [], slots: {}, macros: [], templates: [],
  scan: { start: 0.15, stop: 30, rbw: 9, attenuation: 'auto', limitA: 'cispr32_b', limitB: 'cispr32_b' },
  receiver: { model: 'ESR', transport: 'auto', address: 20, resource: 'GPIB0', serial: '', host: '', port: 5025 },
  report: { company: '', site: '', address: '', tel: '', engineer: '' },
};

export function readCurveRows(rows: readonly DraftPoint[], allowZero = false): CurvePoint[] {
  return rows.filter(([f, v]) => f.trim() !== '' || v.trim() !== '').map(([f, v]) => {
    const freq = Number(f);
    const value = Number(v);
    if (!f.trim() || !v.trim() || !Number.isFinite(freq) || freq < 0 || (!allowZero && freq === 0) || !Number.isFinite(value)) {
      throw new Error('频率须为正数，第二列须为有效数字。');
    }
    return [freq, value];
  });
}

export function parseCurveText(text: string): DraftPoint[] {
  const rows = text.trim().split(/\r?\n/).filter((line) => line.trim()).map((line): DraftPoint => {
    const cells = line.trim().split(/[,;\s]+/);
    if (cells.length !== 2 || cells[0] === undefined || cells[1] === undefined) {
      throw new Error('每行需要两列，使用逗号、制表符或空格分隔。');
    }
    return [cells[0], cells[1]];
  });
  if (rows.length > 5000) throw new Error('最多导入 5,000 行。');
  readCurveRows(rows);
  return rows;
}

export function draftCurveRows(points: readonly CurvePoint[]): DraftPoint[] {
  return points.map(([f, value]) => [String(f), String(value)]);
}

export const BUILT_IN_LIMITS: CurveEntry[] = Object.values(LIMIT_PRESET_MAP).map((preset) => {
  const points: CurvePoint[] = [];
  const avgPoints: CurvePoint[] = [];
  for (const s of preset.segments) {
    const prevA = points.at(-1);
    if (!prevA || prevA[0] !== s.f0Hz / 1e6 || prevA[1] !== s.limitA0) {
      points.push([s.f0Hz / 1e6, s.limitA0]);
    }
    points.push([s.f1Hz / 1e6, s.limitA1]);

    const prevB = avgPoints.at(-1);
    if (!prevB || prevB[0] !== s.f0Hz / 1e6 || prevB[1] !== s.limitB0) {
      avgPoints.push([s.f0Hz / 1e6, s.limitB0]);
    }
    avgPoints.push([s.f1Hz / 1e6, s.limitB1]);
  }
  return {
    id: preset.id,
    name: preset.name,
    kind: 'QP+AVG',
    interpolation: preset.segments[0]?.interp ?? 'LOG',
    phase: '',
    points,
    avgPoints,
  };
});

export function configuredLimits(config: WorkbenchConfig): LimitSpec {
  const { limitA, limitB } = config.scan;
  const a = config.limits.find((item) => item.id === limitA);
  const b = config.limits.find((item) => item.id === limitB);
  const bPoints = b?.avgPoints && b.avgPoints.length > 0 ? b.avgPoints : b?.points;
  return resolveArchiveLimitSpec({
    limitId: limitA, limitBId: limitB,
    ...(a ? { limitAPoints: a.points, limitAInterp: a.interpolation, limitAName: a.name } : {}),
    ...(b && bPoints ? { limitBPoints: bPoints, limitBInterp: b.interpolation, limitBName: b.name } : {}),
  });
}

export function upsert<T extends { id: string }>(entries: readonly T[], entry: T): T[] {
  return entries.some((candidate) => candidate.id === entry.id)
    ? entries.map((candidate) => candidate.id === entry.id ? entry : candidate)
    : [...entries, entry];
}

export const CE6: readonly CurvePoint[] = [
  [0.15, 0.3], [0.3, 0.5], [0.5, 2.5], [2.5, 5], [5, 20], [20, 30],
];

export interface ScriptStandard extends Omit<StandardScript, 'phaseSystem'> {
  qpBand: readonly [number, number];
  avgBand: readonly [number, number];
}

function curveBand(points: readonly CurvePoint[]): [number, number] {
  const frequencies = points.map(([mhz]) => mhz);
  return [Math.min(...frequencies), Math.max(...frequencies)];
}

export function scriptStandards(config: WorkbenchConfig): ScriptStandard[] {
  const curves = [...new Map([...BUILT_IN_LIMITS, ...config.limits].map((entry) => [entry.id, entry])).values()];
  const mains = curves.filter((entry) => {
    if (/^(Clamp|Loop|RE|Car)$/i.test(entry.category ?? '')) return false;
    return !/(?:clamp|loop|骚扰功率|电信端口|电流|(?:^|[\s_（(-])(?:ISN|NET|DC|PV|CURRENT|POWER)(?:$|[\s_）)-])|CEPV)/i.test(entry.name);
  });
  const standards: ScriptStandard[] = [];
  for (const qp of mains) {
    if (qp.kind !== 'QP' && qp.kind !== 'QP+AVG') continue;
    const paired = qp.kind === 'QP+AVG' ? [qp] : mains.filter((entry) =>
      entry.kind === 'AVG' && entry.name.trim().toLowerCase() === qp.name.trim().toLowerCase());
    const avg = paired.length === 1 ? paired[0] : undefined;
    if (!avg) continue;
    const qpBand = curveBand(qp.points);
    const avgBand = curveBand(avg.kind === 'QP+AVG' ? avg.avgPoints ?? [] : avg.points);
    const startMhz = Math.max(qpBand[0], avgBand[0]);
    const stopMhz = Math.min(qpBand[1], avgBand[1]);
    if (!Number.isFinite(startMhz) || !Number.isFinite(stopMhz) || stopMhz <= startMhz || startMhz < 0) continue;
    standards.push({ standardId: qp.id, standardName: qp.name, limitA: qp.id, limitB: avg.id,
      startMhz, stopMhz, qpBand, avgBand });
  }
  return standards;
}

export function standardScriptRanges(start: number, stop: number): readonly CurvePoint[] {
  if (!(Number.isFinite(start) && Number.isFinite(stop) && start > 0 && stop > start))
    throw new Error('请填写有效的脚本起止频率。');
  if (start === 0.15 && stop === 30) return CE6;
  const edges = [start];
  for (let i = 1; i < 6; i++) edges.push(Number((start * (stop / start) ** (i / 6)).toPrecision(12)));
  edges.push(stop);
  return edges.slice(1).map((end, i) => [edges[i]!, end]);
}

export const BUILT_IN_MACROS: readonly MacroEntry[] = [
  { id: 'l_n', name: 'L+N 双线全自动传导（预扫 + 6区间标点 + QP/AVG 终测 + 自动存盘）', lines: 'L,N', autoSave: true, strategy: 'auto_seg', margin: 6, ranges: CE6, qp: true, avg: true, readOnly: false },
  { id: 'ce6', name: 'CISPR 32 经典 6 区间自动 QP/AVG 终测（单线）', lines: '', strategy: 'auto_seg', margin: 6, ranges: CE6, qp: true, avg: true, readOnly: false },
  { id: 'cispr14', name: 'CISPR 14 家电 11 区间自动标点 + QP/AVG 终测', lines: '', strategy: 'auto_seg', margin: 6, ranges: [[0.15, 0.25], [0.25, 0.35], [0.35, 0.5], [0.5, 1], [1, 2], [2, 3.5], [3.5, 5], [5, 10], [10, 15], [15, 22], [22, 30]], qp: true, avg: true, readOnly: false },
  { id: 'read', name: '读取接收机现成迹线 + 分段最大值终测', autoSave: true, lines: '', strategy: 'auto_seg', margin: 6, ranges: CE6, qp: true, avg: true, readOnly: true },
];

/** Import the numeric settings and markers from the legacy macro format. */
export function parseLegacyMacro(text: string, name: string): MacroEntry {
  const tokens = text.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('//'));
  const ranges: CurvePoint[] = [];
  let start = 0.15;
  let stop = 30;
  let margin = 6;
  let readTrace = false;
  let autoSave = false;
  let lines = '';
  let qp = false;
  let avg = false;
  let recognized = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const command = tokens[index]?.toLowerCase();
    switch (command) {
      case 'start': start = Number(tokens[++index]); recognized = true; break;
      case 'stop': stop = Number(tokens[++index]); recognized = true; break;
      case 'margin': margin = Math.abs(Number(tokens[++index])); recognized = true; break;
      case 'pc_peak': {
        const low = Number(tokens[++index]);
        const high = Number(tokens[++index]);
        if (!(Number.isFinite(high) && low > 0 && high > low)) throw new Error('宏文件的 Pc_peak 区间无效。');
        ranges.push([low, high]);
        recognized = true;
        break;
      }
      case 'polarization': lines = normalizeLisnPhase(tokens[++index] ?? ''); recognized = true; break;
      case 'save_trace': autoSave = true; recognized = true; break;
      case 'read_trace': readTrace = true; recognized = true; break;
      case 'read_qp': qp = true; recognized = true; break;
      case 'read_avg': avg = true; recognized = true; break;
    }
  }
  if (!recognized || !Number.isFinite(margin) || !Number.isFinite(stop) || !(start > 0 && stop > start)) {
    throw new Error('宏文件缺少有效的扫描参数。');
  }
  return {
    id: '', name, lines, autoSave, strategy: ranges.length ? 'auto_seg' : 'maximum', margin,
    ranges: ranges.length ? ranges : [[start, stop]],
    qp: qp || !avg, avg: avg || !qp, readOnly: readTrace && !ranges.length,
  };
}
