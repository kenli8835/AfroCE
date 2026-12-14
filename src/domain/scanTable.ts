export interface ScanRange {
  index: number;
  enabled: boolean;
  startMhz: number | null;
  stopMhz: number | null;
  rbwKhz: number;
  dwellMs: number;
  stepKhz: number;
  att: string;
  preamp: boolean;
  rfInput: string;
}

export interface ScanTable {
  id: string;
  name: string;
  startMhz: number;
  stopMhz: number;
  scanMode: 'LOG' | 'LIN';
  measTimeS: number;
  disTop: number;
  disBot: number;
  rfInput: string;
  coupling: string;
  traDet: string;
  trbDet: string;
  preselector: boolean;
  preamp: boolean;
  ranges: readonly ScanRange[];
  legacy?: boolean;
}

export const emptyRange = (index: number): ScanRange => ({
  index, enabled: false, startMhz: null, stopMhz: null, rbwKhz: 9,
  dwellMs: 10, stepKhz: 4.5, att: 'Auto', preamp: false, rfInput: 'Input 1',
});

export function newScanTable(name: string): ScanTable {
  return {
    id: crypto.randomUUID(), name, startMhz: 0.15, stopMhz: 30, scanMode: 'LOG', measTimeS: 1,
    disTop: 80, disBot: 0, rfInput: 'Input 1', coupling: 'DC', traDet: 'Peak', trbDet: 'AVG',
    preselector: false, preamp: false,
    ranges: [{ ...emptyRange(1), enabled: true, startMhz: 0.15, stopMhz: 30 }],
  };
}

export const SHARED_RF_INPUTS = ['Input 1', 'Input 2'] as const;

export function hasSharedRfInputConflict(table: ScanTable): boolean {
  const port = table.rfInput.trim().toLowerCase();
  if (port !== 'input 1' && port !== 'input 2') return true;
  return table.ranges.some(
    (row) => row.enabled && row.rfInput.trim().toLowerCase() !== port,
  );
}

export function scanTableProblem(table: ScanTable, options?: { sharedRfInput?: boolean }): string {
  if (!table.name.trim() || table.name.length > 120) return '扫描表名称须为 1–120 个字符。';
  if (!(table.startMhz > 0 && table.stopMhz > table.startMhz && table.measTimeS > 0 &&
    table.disTop > table.disBot)) return '扫描表的全局频率、测量时间或显示范围有误。';
  if ([table.rfInput, table.coupling, table.traDet, table.trbDet].some((text) => !text.trim())) return '扫描表高级参数不能为空。';
  if (!table.ranges.some((row) => row.enabled)) return '请至少启用一段扫描。';
  for (const row of table.ranges) {
    const { startMhz, stopMhz, rbwKhz, dwellMs, stepKhz } = row;
    if (!row.att.trim() || !row.rfInput.trim()) return `第 ${row.index} 段 Att 或 RF 端口不能为空。`;
    if ((startMhz !== null && !(startMhz > 0)) || (stopMhz !== null && !(stopMhz > 0)) ||
      (startMhz !== null && stopMhz !== null && stopMhz <= startMhz) ||
      (row.enabled && (startMhz === null || stopMhz === null)) ||
      !(rbwKhz > 0 && dwellMs > 0 && stepKhz > 0)) return `第 ${row.index} 段频率、RBW、Dwell 或 Step 有误。`;
  }
  if (options?.sharedRfInput) {
    const port = table.rfInput.trim().toLowerCase();
    if (port !== 'input 1' && port !== 'input 2') {
      return '扫描表的全局 RF 端口必须为 Input 1 或 Input 2。';
    }
    if (table.ranges.some((row) => row.enabled && row.rfInput.trim().toLowerCase() !== port)) {
      return '共享端口模式下一次扫描须使用同一 RF 端口，请先在全局 RF 端口选择 Input 1 或 Input 2 统一各启用段。';
    }
  }
  return '';
}

const RANGE_FIELDS = ['StartF', 'StopF', 'RBW', 'Dwt', 'Step', 'Att', 'Amp', 'Inp'] as const;
const onOff = (value: boolean) => value ? 'ON' : 'OFF';

export function serializeScanTab(table: ScanTable): string {
  const lines = ['Scan table', `StartF:${table.startMhz}`, `StopF:${table.stopMhz}`, `ScanMode:${table.scanMode}`,
    `MeasT:${table.measTimeS}`, `DisTop:${table.disTop}`, `DisBot:${table.disBot}`, `RfInp:${table.rfInput}`,
    `Coupling:${table.coupling}`, `TraDet:${table.traDet}`, `TrbDet:${table.trbDet}`,
    `PreSel:${onOff(table.preselector)}`, `PreAmp:${onOff(table.preamp)}`];
  for (let i = 1; i <= 10; i++) {
    const row = table.ranges.find((range) => range.index === i);
    const values = row ? [row.startMhz, row.stopMhz, row.rbwKhz, row.dwellMs, row.stepKhz, row.att, onOff(row.preamp), row.rfInput] : [];
    lines.push(`Range${i}:${onOff(row?.enabled ?? false)}`,
      ...RANGE_FIELDS.map((field, j) => `Sc${i} ${field}:${values[j] ?? ''}`));
  }
  return [...lines, 'Scan Table End'].join('\r\n') + '\r\n';
}

export function parseScanTab(text: string, name: string): ScanTable {
  const values = new Map<string, string>();
  const flags: { index: number; enabled: boolean }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^([^:]+):(.*)$/.exec(line.trim());
    if (!match?.[1]) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2]?.trim() ?? '';
    const flag = /^range(10|[1-9])$/.exec(key);
    if (flag) {
      if (!/^(ON|OFF)$/i.test(value) || flags.length === 10) throw new Error('扫描段开关格式无效。');
      flags.push({ index: Number(flag[1]), enabled: value.toUpperCase() === 'ON' });
    } else values.set(key, value);
  }
  const value = (key: string, fallback: string) => values.get(key.toLowerCase()) || fallback;
  function num<T extends number | null>(key: string, fallback: T): number | T {
    const raw = value(key, '');
    if (!raw) return fallback;
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(Number(raw))) {
      throw new Error(`${key} 不是有效数字。`);
    }
    return Number(raw);
  }
  const duplicateFlags = new Set(flags.map((flag) => flag.index)).size !== flags.length;
  const legacyAllOff = duplicateFlags && flags.every((flag) => !flag.enabled);
  const ranges: ScanRange[] = [];
  for (let i = 1; i <= 10; i++) {
    const key = (field: string) => `Sc${i} ${field}`;
    const row = emptyRange(i);
    const flag = duplicateFlags ? flags[i - 1] : flags.find((candidate) => candidate.index === i);
    if (!flag?.enabled && !RANGE_FIELDS.some((field) => value(key(field), ''))) continue;
    ranges.push({ ...row, enabled: legacyAllOff || (flag?.enabled ?? true),
      startMhz: num(key('StartF'), null), stopMhz: num(key('StopF'), null), rbwKhz: num(key('RBW'), 9),
      dwellMs: num(key('Dwt'), 10), stepKhz: num(key('Step'), 4.5), att: value(key('Att'), row.att),
      preamp: value(key('Amp'), 'OFF').toUpperCase() === 'ON', rfInput: value(key('Inp'), row.rfInput) });
  }
  if (!ranges.length) throw new Error('文件没有扫描段。');
  return { ...newScanTable(name), startMhz: num('StartF', 0.15), stopMhz: num('StopF', 30),
    scanMode: value('ScanMode', 'LOG').toUpperCase() === 'LIN' ? 'LIN' : 'LOG', measTimeS: num('MeasT', 1),
    disTop: num('DisTop', 80), disBot: num('DisBot', 0), rfInput: value('RfInp', 'Input 1'),
    coupling: value('Coupling', 'DC'), traDet: value('TraDet', 'Peak'), trbDet: value('TrbDet', 'AVG'),
    preselector: value('PreSel', 'OFF').toUpperCase() === 'ON', preamp: value('PreAmp', 'OFF').toUpperCase() === 'ON', ranges };
}
