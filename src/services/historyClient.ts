import type {
  FinalDetectorMode,
  FinalPointStatus,
  FinalTaskStatus,
  PrescanWaveformMetaDto,
  SavedSimRecordDetailDto,
  SimRecordWaveformDto,
} from './finalClient';

export type ReportVerdict =
  | 'pass'
  | 'fail'
  | 'not_selected'
  | 'not_measured'
  | 'failed'
  | 'cancelled'
  | 'unknown';

export interface ReportDetectorCellDto {
  readonly selected: boolean;
  readonly readingDb: number | null;
  readonly limitDb: number | null;
  readonly marginDb: number | null;
  readonly passed: boolean | null;
  readonly verdict: ReportVerdict;
  readonly verdictLabel: string;
}

export interface ReportPointRowDto {
  readonly order: number;
  readonly markerId: string;
  readonly freqHz: number;
  readonly freqLabel: string;
  readonly prescan: ReportDetectorCellDto;
  readonly qp: ReportDetectorCellDto;
  readonly avg: ReportDetectorCellDto;
  readonly status: FinalPointStatus;
  readonly statusLabel: string;
  readonly reason: string;
  readonly lines: number;
}

export interface ReportIssueDto {
  readonly order: number;
  readonly freqLabel: string;
  readonly kind: string;
  readonly kindLabel: string;
  readonly reason: string;
}

export interface ReportPageDto {
  readonly pageNo: number;
  readonly pageType?: 'points' | 'waveform' | 'points_with_waveform';
  readonly firstOrder: number | null;
  readonly lastOrder: number | null;
  readonly rowCount: number;
}

export interface ReportWaveformInfoDto {
  readonly status: 'available' | 'missing' | 'corrupted';
  readonly notice: string;
  readonly pointCount: number;
  readonly totalPoints: number;
  readonly prescanStatus: string;
  readonly prescanComplete: boolean;
  readonly hasPk: boolean;
  readonly hasAvg: boolean;
  readonly hasQp: boolean;
  readonly chartUrl: string | null;
}

export interface ReportPaginationDto {
  readonly pageCount: number;
  readonly rowsPerFullPage: number;
  readonly pages: readonly ReportPageDto[];
}

export interface ReportEutDto {
  readonly product: string;
  readonly model: string;
  readonly line: string;
  readonly note: string;
}

export interface ReportDocumentDto {
  readonly apiVersion: string;
  readonly recordId: string;
  readonly title: string;
  readonly watermark: string;
  readonly isSimulated: boolean;
  readonly modeLabel: string;
  readonly sourceMode: 'offline' | 'service';
  readonly sourceLabel: string;
  readonly prescanTaskId: string | null;
  readonly finalTaskId: string;
  readonly detectors: FinalDetectorMode;
  readonly detectorsLabel: string;
  readonly finalStatus: FinalTaskStatus;
  readonly finalStatusLabel: string;
  readonly createdAt: string;
  readonly eut: ReportEutDto;
  readonly limitAName: string;
  readonly limitBName: string;
  readonly totalPoints: number;
  readonly completedPoints: number;
  readonly failedPoints: number;
  readonly cancelledPoints: number;
  readonly notMeasuredPoints: number;
  readonly complete: boolean;
  readonly incompleteTitle: string;
  readonly incompleteSummary: string;
  readonly issues: readonly ReportIssueDto[];
  readonly rows: readonly ReportPointRowDto[];
  readonly pagination: ReportPaginationDto;
  readonly waveform?: ReportWaveformInfoDto;
  readonly generatedAt: string;
}

export interface SimRecordPageDto {
  readonly apiVersion: string;
  readonly records: readonly SavedSimRecordSummaryDtoLite[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

/** 列表行只用到摘要字段，别名到 finalClient 的摘要类型，避免重复声明整份 DTO。 */
export type SavedSimRecordSummaryDtoLite = {
  readonly recordId: string;
  readonly isSimulated: boolean;
  readonly modeLabel: string;
  readonly sourceMode: 'offline' | 'service';
  readonly prescanTaskId: string | null;
  readonly finalTaskId: string;
  readonly detectors: FinalDetectorMode;
  readonly finalStatus: FinalTaskStatus;
  readonly eutProduct: string;
  readonly eutModel: string;
  readonly eutLine: string;
  readonly limitAName: string;
  readonly limitBName: string;
  readonly totalPoints: number;
  readonly completedPoints: number;
  readonly failedPoints: number;
  readonly createdAt: string;
  readonly hasWaveform?: boolean;
  readonly waveformMeta?: PrescanWaveformMetaDto | null;
};

export interface SimRecordQuery {
  readonly page: number;
  readonly pageSize: number;
  readonly dateFrom: string;
  readonly dateTo: string;
  readonly product: string;
  readonly model: string;
}

async function readErrorMessage(resp: Response, fallback: string): Promise<string> {
  try {
    const body = (await resp.json()) as { detail?: string };
    if (body.detail) return body.detail;
  } catch {
    // 非 JSON 错误体，落到兜底文案
  }
  return `${fallback}（HTTP ${resp.status}）`;
}

export function buildSimRecordQueryString(query: SimRecordQuery): string {
  const params = new URLSearchParams();
  params.set('page', String(query.page));
  params.set('pageSize', String(query.pageSize));
  const from = query.dateFrom.trim();
  const to = query.dateTo.trim();
  const product = query.product.trim();
  const model = query.model.trim();
  if (from) params.set('dateFrom', from);
  if (to) params.set('dateTo', to);
  if (product) params.set('product', product);
  if (model) params.set('model', model);
  return params.toString();
}

export async function openSimMonthlyArchive(file: File): Promise<{ imported: number; skipped: number; path: string }> {
  const response = await fetch('./api/v1/sim-records/monthly-archive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
  if (!response.ok) throw new Error(await readErrorMessage(response, '打开 AfroCE 月档失败'));
  return response.json();
}

export async function listSimRecordPage(
  query: SimRecordQuery,
  signal?: AbortSignal,
): Promise<SimRecordPageDto> {
  const resp = await fetch(`./api/v1/sim-records?${buildSimRecordQueryString(query)}`, { signal });
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '读取模拟历史记录失败'));
  }
  return (await resp.json()) as SimRecordPageDto;
}

export async function getSimRecordReport(recordId: string): Promise<ReportDocumentDto> {
  const resp = await fetch(`./api/v1/sim-records/${encodeURIComponent(recordId)}/report`);
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '读取报告快照失败'));
  }
  return (await resp.json()) as ReportDocumentDto;
}

export function simRecordReportPdfUrl(recordId: string): string {
  return `./api/v1/sim-records/${encodeURIComponent(recordId)}/report.pdf`;
}

export async function fetchSimRecordReportPdf(recordId: string): Promise<Blob> {
  const resp = await fetch(simRecordReportPdfUrl(recordId), { cache: 'no-store' });
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '生成报告 PDF 失败'));
  }
  return await resp.blob();
}

export async function getSimRecordDetail(recordId: string): Promise<SavedSimRecordDetailDto> {
  const resp = await fetch(`./api/v1/sim-records/${encodeURIComponent(recordId)}`);
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '读取模拟记录详情失败'));
  }
  return (await resp.json()) as SavedSimRecordDetailDto;
}

export async function getSimRecordWaveform(
  recordId: string,
  signal?: AbortSignal,
): Promise<SimRecordWaveformDto> {
  const resp = await fetch(`./api/v1/sim-records/${encodeURIComponent(recordId)}/waveform`, {
    signal,
    cache: 'no-store',
  });
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '读取预扫波形快照失败'));
  }
  return (await resp.json()) as SimRecordWaveformDto;
}
