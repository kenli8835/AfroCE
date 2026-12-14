/**
 * 档案页筛选/分页/格式化的纯函数。
 *
 * 服务端负责「筛选整个库 + 分页」，这里只做输入规范化、区间校验和空值显示口径，
 * 保证界面上不会出现 NaN / undefined / 空字符串占位。
 */

export interface HistoryFilterInput {
  readonly dateFrom: string;
  readonly dateTo: string;
  readonly product: string;
  readonly model: string;
}

export const EMPTY_FILTER: HistoryFilterInput = {
  dateFrom: '',
  dateTo: '',
  product: '',
  model: '',
};

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 空值显示为长破折号（要求：空值显示 —，且不补造老记录缺失的产品/型号）。 */
export const EMPTY_CELL = '—';

export function displayText(value: string | null | undefined): string {
  if (value === null || value === undefined) return EMPTY_CELL;
  const text = value.trim();
  return text === '' ? EMPTY_CELL : text;
}

export function formatLevel(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return EMPTY_CELL;
  return value.toFixed(2);
}

export function formatMargin(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return EMPTY_CELL;
  const text = value.toFixed(2);
  return value > 0 ? `+${text}` : text;
}

export function formatFreqValue(freqHz: number | null | undefined): string {
  // 频率为正数才有意义；0/负数/NaN 一律显示破折号，避免出现 "-0"
  if (freqHz === null || freqHz === undefined || !(freqHz > 0)) return EMPTY_CELL;
  const mhz = freqHz / 1_000_000;
  const fixed = mhz >= 1 ? mhz.toFixed(3) : mhz.toFixed(4);
  return `${fixed.replace(/\.?0+$/, '') || '0'}`;
}

/** 保存时间：2026-11-24T19:12:33+08:00 -> 2026-11-24 19:12:33（原样保留本地时间，不做时区换算）。 */
export function formatSavedAt(iso: string): string {
  const text = (iso ?? '').trim();
  if (!text) return EMPTY_CELL;
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(text);
  if (match) return `${match[1]} ${match[2]}`;
  return text;
}

export type FilterProblem = string | null;

/** 形状对还不够：2026-13-40 也要当场拒掉，不把无效日期丢给服务端。 */
function isRealDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

/** 校验日期区间：只接受 YYYY-MM-DD 且必须是真实日期，起止可留空，起不得晚于止。 */
export function validateFilter(filter: HistoryFilterInput): FilterProblem {
  const from = filter.dateFrom.trim();
  const to = filter.dateTo.trim();
  if (from && !isRealDate(from)) return '起始日期格式应为 YYYY-MM-DD';
  if (to && !isRealDate(to)) return '结束日期格式应为 YYYY-MM-DD';
  if (from && to && from > to) return '起始日期不能晚于结束日期';
  return null;
}

export function countPages(total: number, pageSize: number): number {
  const size = Math.max(1, Math.trunc(pageSize));
  const safeTotal = Math.max(0, Math.trunc(total));
  return Math.max(1, Math.ceil(safeTotal / size));
}

/** 数据量变化后把页码夹回有效范围，避免删库/换筛选后停在空白页。 */
export function clampPage(page: number, total: number, pageSize: number): number {
  const pages = countPages(total, pageSize);
  if (!Number.isFinite(page)) return 1;
  return Math.min(Math.max(1, Math.trunc(page)), pages);
}

export function pageRangeLabel(page: number, pageSize: number, total: number): string {
  if (total <= 0) return '共 0 条';
  const safePage = clampPage(page, total, pageSize);
  const first = (safePage - 1) * pageSize + 1;
  const last = Math.min(total, safePage * pageSize);
  return `第 ${first}–${last} 条 / 共 ${total} 条`;
}

export type VerdictTone = 'pass' | 'fail' | 'warn' | 'muted';

export function verdictTone(verdict: string): VerdictTone {
  if (verdict === 'pass') return 'pass';
  if (verdict === 'fail' || verdict === 'failed') return 'fail';
  if (verdict === 'cancelled' || verdict === 'not_measured') return 'warn';
  return 'muted';
}

export type FinalStatusTone = 'pass' | 'fail' | 'warn' | 'muted';

export function finalStatusTone(status: string): FinalStatusTone {
  if (status === 'completed') return 'pass';
  if (status === 'failed' || status === 'partial_failed') return 'fail';
  if (status === 'cancelled' || status === 'running') return 'warn';
  return 'muted';
}

export const FINAL_STATUS_LABEL: Readonly<Record<string, string>> = {
  running: '模拟终测进行中',
  completed: '模拟终测已完成',
  partial_failed: '部分测点失败',
  cancelled: '已取消',
  failed: '终测失败',
};

export const SOURCE_LABEL: Readonly<Record<string, string>> = {
  offline: '离线模拟',
  service: '服务模拟',
};

export const DETECTOR_LABEL: Readonly<Record<string, string>> = {
  qp_avg: 'QP + AVG',
  qp: '仅 QP',
  avg: '仅 AVG',
};

export function labelOf(table: Readonly<Record<string, string>>, key: string): string {
  return table[key] ?? key;
}
