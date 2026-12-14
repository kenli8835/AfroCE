import type { ChangeEvent } from 'react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  clampPage,
  countPages,
  DETECTOR_LABEL,
  displayText,
  EMPTY_FILTER,
  FINAL_STATUS_LABEL,
  finalStatusTone,
  formatLevel,
  formatMargin,
  formatSavedAt,
  labelOf,
  pageRangeLabel,
  SOURCE_LABEL,
  validateFilter,
  verdictTone,
  type HistoryFilterInput,
  type VerdictTone,
} from '../domain/historyFilter';
import type { SavedSimRecordDetailDto, SimRecordWaveformDto } from '../services/finalClient';
import {
  fetchSimRecordReportPdf,
  getSimRecordDetail,
  getSimRecordReport,
  getSimRecordWaveform,
  listSimRecordPage,
  openSimMonthlyArchive,
  type ReportDetectorCellDto,
  type ReportDocumentDto,
  type ReportPointRowDto,
  type SavedSimRecordSummaryDtoLite,
} from '../services/historyClient';
import { exportReportPdf, pickExporter, type ExportResult } from '../services/reportExport';
import { SimWaveformReplayPanel } from './SimWaveformReplayPanel';

const ReportPdfPage = lazy(() => import('./ReportPdfPage'));
const PAGE_SIZES = [20, 50, 100] as const;

const TONE_TEXT: Readonly<Record<VerdictTone, string>> = {
  pass: 'text-emerald-700',
  fail: 'text-red-700 font-semibold',
  warn: 'text-amber-700',
  muted: 'text-slate-400',
};

const TONE_BADGE: Readonly<Record<VerdictTone, string>> = {
  pass: 'std-badge std-badge--ok',
  fail: 'std-badge std-badge--void',
  warn: 'std-badge std-badge--warn',
  muted: 'std-badge std-badge--nopdf',
};

interface DetectorGroupProps {
  readonly title: string;
  readonly cell: ReportDetectorCellDto;
  readonly testPrefix: string;
}

function DetectorGroup({ title, cell, testPrefix }: DetectorGroupProps) {
  const tone = verdictTone(cell.verdict);
  return (
    <>
      <td
        className="border-b border-slate-100 px-2 py-1 text-right tabular-nums text-slate-700"
        data-testid={`${testPrefix}-reading`}
      >
        {formatLevel(cell.readingDb)}
      </td>
      <td className="border-b border-slate-100 px-2 py-1 text-right tabular-nums text-slate-600">
        {formatLevel(cell.limitDb)}
      </td>
      <td className="border-b border-slate-100 px-2 py-1 text-right tabular-nums text-slate-600">
        {formatMargin(cell.marginDb)}
      </td>
      <td
        className={`border-b border-slate-100 px-2 py-1 text-center ${TONE_TEXT[tone]}`}
        data-testid={`${testPrefix}-verdict`}
        title={title}
      >
        {cell.verdictLabel}
      </td>
    </>
  );
}

interface PointTableProps {
  readonly rows: readonly ReportPointRowDto[];
  readonly showReason: boolean;
}

function ReportPointTable({ rows, showReason }: PointTableProps) {
  return (
    <div className="thin-scroll max-h-full overflow-auto rounded border border-slate-200">
      <table className="w-full border-collapse text-[11.5px]" data-testid="report-point-table">
        <thead className="sticky top-0 z-10 bg-slate-100 text-slate-600">
          <tr>
            <th className="border-b border-slate-200 px-2 py-1" rowSpan={2}>
              序号
            </th>
            <th className="border-b border-slate-200 px-2 py-1" rowSpan={2}>
              频率 MHz
            </th>
            <th className="border-b border-l border-slate-200 px-2 py-1" colSpan={4}>
              预扫原值
            </th>
            <th className="border-b border-l border-slate-200 px-2 py-1" colSpan={4}>
              QP 终测
            </th>
            <th className="border-b border-l border-slate-200 px-2 py-1" colSpan={4}>
              AVG 终测
            </th>
            <th className="border-b border-l border-slate-200 px-2 py-1" rowSpan={2}>
              状态
            </th>
            {showReason ? (
              <th className="border-b border-l border-slate-200 px-2 py-1" rowSpan={2}>
                说明
              </th>
            ) : null}
          </tr>
          <tr>
            {['读数', '限值', '余量', '判定'].map((label) => (
              <th
                key={`p-${label}`}
                className="border-b border-l border-slate-200 px-2 py-1 font-medium"
              >
                {label}
              </th>
            ))}
            {['读数', '限值', '余量', '判定'].map((label) => (
              <th
                key={`q-${label}`}
                className="border-b border-l border-slate-200 px-2 py-1 font-medium"
              >
                {label}
              </th>
            ))}
            {['读数', '限值', '余量', '判定'].map((label) => (
              <th
                key={`a-${label}`}
                className="border-b border-l border-slate-200 px-2 py-1 font-medium"
              >
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const statusTone = verdictTone(
              row.status === 'completed' ? 'pass' : row.status === 'failed' ? 'failed' : row.status,
            );
            const prefix = `row-${row.order}`;
            return (
              <tr key={row.markerId} data-testid={`report-point-row-${row.order}`}>
                <td className="border-b border-slate-100 px-2 py-1 text-center tabular-nums text-slate-500">
                  {row.order}
                </td>
                <td className="border-b border-slate-100 px-2 py-1 text-right tabular-nums text-slate-700">
                  {row.freqLabel}
                </td>
                <DetectorGroup
                  title="预扫原值（来自预扫快照）"
                  cell={row.prescan}
                  testPrefix={`${prefix}-prescan`}
                />
                <DetectorGroup title="QP 终测" cell={row.qp} testPrefix={`${prefix}-qp`} />
                <DetectorGroup title="AVG 终测" cell={row.avg} testPrefix={`${prefix}-avg`} />
                <td className="border-b border-l border-slate-100 px-2 py-1 text-center">
                  <span className={TONE_BADGE[statusTone]}>{row.statusLabel}</span>
                </td>
                {showReason ? (
                  <td className="border-b border-l border-slate-100 px-2 py-1 text-left text-[11px] text-slate-500">
                    {displayText(row.reason)}
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function MetaItem({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className="flex min-w-0 gap-1.5 text-[11.5px]">
      <span className="shrink-0 text-slate-400">{label}</span>
      <span className="truncate font-medium text-slate-700" data-testid={testId}>
        {value}
      </span>
    </div>
  );
}

export function HistoryView({ initialReportId, onOpenArchive, onLegacy }: {
  initialReportId: string | null;
  onLegacy: () => void;
  onOpenArchive: (event: ChangeEvent<HTMLInputElement>) => void;
}) {
  const archiveInput = useRef<HTMLInputElement>(null);
  const monthlyInput = useRef<HTMLInputElement>(null);
  const [openingMonthly, setOpeningMonthly] = useState(false);
  const [monthlyResult, setMonthlyResult] = useState<{ text: string; failed: boolean } | null>(null);
  const [quickId, setQuickId] = useState<string | null>(null);
  const [quickFailed, setQuickFailed] = useState(false);
  const [quickCollapsed, setQuickCollapsed] = useState(false);
  const [draft, setDraft] = useState<HistoryFilterInput>(EMPTY_FILTER);
  const [applied, setApplied] = useState<HistoryFilterInput>(EMPTY_FILTER);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(20);

  const [rows, setRows] = useState<readonly SavedSimRecordSummaryDtoLite[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [filterError, setFilterError] = useState<string | null>(null);

  const [detail, setDetail] = useState<SavedSimRecordDetailDto | null>(null);
  const [report, setReport] = useState<ReportDocumentDto | null>(null);
  const [stage, setStage] = useState<'none' | 'detail' | 'report' | 'waveform'>('none');
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [previewPage, setPreviewPage] = useState(0);
  const [previewPageCount, setPreviewPageCount] = useState(0);
  const [previewPdf, setPreviewPdf] = useState<Blob | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewSeqRef = useRef(0);

  const [waveformData, setWaveformData] = useState<SimRecordWaveformDto | null>(null);
  const [waveformLoading, setWaveformLoading] = useState(false);
  const [waveformError, setWaveformError] = useState<string | null>(null);

  const [exporting, setExporting] = useState(false);
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);

  // 迟到响应守卫：只接受最后一次查询的回包（换筛选/翻页/关页都会推进代号）
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const waveformSeqRef = useRef(0);

  const loadPage = useCallback(
    async (query: HistoryFilterInput, nextPage: number, nextSize: number) => {
      const seq = listSeqRef.current + 1;
      listSeqRef.current = seq;
      setLoading(true);
      setListError(null);
      try {
        const pageData = await listSimRecordPage({
          page: nextPage,
          pageSize: nextSize,
          dateFrom: query.dateFrom,
          dateTo: query.dateTo,
          product: query.product,
          model: query.model,
        });
        if (listSeqRef.current !== seq) return;
        setRows(pageData.records);
        setTotal(pageData.total);
        setPage(clampPage(pageData.page, pageData.total, pageData.pageSize || nextSize));
      } catch (error) {
        if (listSeqRef.current !== seq) return;
        setRows([]);
        setTotal(0);
        setListError(error instanceof Error ? error.message : '读取模拟历史记录失败');
      } finally {
        if (listSeqRef.current === seq) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadPage(applied, page, pageSize);
    return () => {
      listSeqRef.current += 1;
    };
  }, [applied, page, pageSize, loadPage]);

  async function handleMonthlyArchive(event: ChangeEvent<HTMLInputElement>) {
    const [file] = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    if (!file) return;
    setOpeningMonthly(true);
    setMonthlyResult(null);
    try {
      const result = await openSimMonthlyArchive(file);
      setMonthlyResult({ text: `已打开月档，恢复 ${result.imported} 条，已存在 ${result.skipped} 条`, failed: false });
      setQuickId(null);
      setDraft(EMPTY_FILTER);
      setPage(1);
      setApplied({ ...EMPTY_FILTER });
    } catch (error) {
      setMonthlyResult({ text: error instanceof Error ? error.message : '打开月档失败', failed: true });
    } finally {
      setOpeningMonthly(false);
    }
  }

  const handleApply = useCallback(() => {
    const problem = validateFilter(draft);
    setFilterError(problem);
    if (problem) return;
    setPage(1);
    setApplied({
      dateFrom: draft.dateFrom.trim(),
      dateTo: draft.dateTo.trim(),
      product: draft.product.trim(),
      model: draft.model.trim(),
    });
  }, [draft]);

  const handleReset = useCallback(() => {
    setDraft(EMPTY_FILTER);
    setFilterError(null);
    setPage(1);
    setApplied(EMPTY_FILTER);
  }, []);

  const handlePageSize = useCallback((next: number) => {
    setPage(1);
    setPageSize(next);
  }, []);

  const closeOverlay = useCallback(() => {
    detailSeqRef.current += 1;
    waveformSeqRef.current += 1;
    previewSeqRef.current += 1;
    setStage('none');
    setDetail(null);
    setReport(null);
    setDetailError(null);
    setWaveformData(null);
    setWaveformError(null);
    setWaveformLoading(false);
    setExportResult(null);
    setPreviewPage(0);
  }, []);

  const openRecord = useCallback(async (recordId: string) => {
    const seq = detailSeqRef.current + 1;
    detailSeqRef.current = seq;
    waveformSeqRef.current += 1;
    setStage('detail');
    setDetail(null);
    setReport(null);
    setDetailError(null);
    setWaveformData(null);
    setWaveformError(null);
    setWaveformLoading(false);
    setExportResult(null);
    setPreviewPage(0);
    setDetailLoading(true);
    try {
      const [detailDto, reportDto] = await Promise.all([
        getSimRecordDetail(recordId),
        getSimRecordReport(recordId),
      ]);
      if (detailSeqRef.current !== seq) return;
      setDetail(detailDto);
      setReport(reportDto);
      return true;
    } catch (error) {
      if (detailSeqRef.current !== seq) return;
      setDetailError(error instanceof Error ? error.message : '读取记录详情失败');
    } finally {
      if (detailSeqRef.current === seq) setDetailLoading(false);
    }
  }, []);

  const openWaveform = useCallback(async () => {
    if (!detail || !detail.hasWaveform) return;
    if (waveformData && waveformData.recordId === detail.recordId) {
      setWaveformError(null);
      setStage('waveform');
      return;
    }
    const seq = waveformSeqRef.current + 1;
    waveformSeqRef.current = seq;
    setWaveformLoading(true);
    setWaveformError(null);
    try {
      const wf = await getSimRecordWaveform(detail.recordId);
      if (waveformSeqRef.current !== seq) return;
      setWaveformData(wf);
      setStage('waveform');
    } catch (error) {
      if (waveformSeqRef.current !== seq) return;
      setWaveformData(null);
      setWaveformError(error instanceof Error ? error.message : '读取预扫波形快照失败');
      setStage('waveform');
    } finally {
      if (waveformSeqRef.current === seq) setWaveformLoading(false);
    }
  }, [detail, waveformData]);

  const openReportPreview = useCallback(async (recordId: string) => {
    const seq = ++previewSeqRef.current;
    setPreviewPage(0);
    setPreviewPageCount(0);
    setPreviewPdf(null);
    setPreviewError(null);
    setExportResult(null);
    setStage('report');
    try {
      const pdf = await fetchSimRecordReportPdf(recordId);
      if (previewSeqRef.current === seq) setPreviewPdf(pdf);
    } catch (error) {
      if (previewSeqRef.current !== seq) return;
      setPreviewError(error instanceof Error ? error.message : '无法加载报告 PDF');
    }
  }, []);

  useEffect(() => {
    if (!initialReportId) return;
    let live = true;
    void openRecord(initialReportId).then((ok) => {
      if (live && ok) void openReportPreview(initialReportId);
    });
    return () => { live = false; };
  }, [initialReportId, openRecord, openReportPreview]);

  const handleExport = useCallback(async () => {
    if (!report || !previewPdf) return;
    const seq = previewSeqRef.current;
    setExporting(true);
    setExportResult(null);
    const result = await exportReportPdf(report.recordId, {
      ...pickExporter(),
      fetchPdf: async () => previewPdf,
    });
    setExporting(false);
    if (previewSeqRef.current === seq) setExportResult(result);
  }, [report, previewPdf]);

  const pageCount = countPages(total, pageSize);
  const quickRow = rows.find((row) => row.recordId === quickId);

  return (
    <section
      className="view is-active flex h-full min-h-0 flex-col gap-2"
      id="view-ceHistory"
      data-testid="view-ceHistory"
    >
      <div className="panel ce-hist-toolbar ce-sim-history-toolbar">
        <div className="ce-hist-tb-left">
          <button type="button" className="ce-hist-src-btn" onClick={onLegacy}>本机档案</button>
          <b className="text-[13px] text-slate-800">模拟历史记录</b>
          <span className="std-badge std-badge--fam">独立 SQLite · 只读</span>
          <span className="text-[11.5px] text-slate-500" data-testid="history-total">
            {loading ? '读取中…' : `共 ${total} 条`}
          </span>
          <span className="ml-auto text-[11.5px] text-slate-500" data-testid="history-page-label">
            {pageRangeLabel(page, pageSize, total)}
          </span>
        </div>

        <div className="ce-hist-tb-right text-[11.5px]">
          <label className="flex flex-col gap-0.5">
            <span className="text-slate-500">起始日期</span>
            <input
              type="date"
              data-testid="history-date-from"
              value={draft.dateFrom}
              onChange={(event) => setDraft((prev) => ({ ...prev, dateFrom: event.target.value }))}
              className="h-7 rounded border border-slate-300 px-2 text-[11.5px]"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-slate-500">结束日期</span>
            <input
              type="date"
              data-testid="history-date-to"
              value={draft.dateTo}
              onChange={(event) => setDraft((prev) => ({ ...prev, dateTo: event.target.value }))}
              className="h-7 rounded border border-slate-300 px-2 text-[11.5px]"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-slate-500">产品</span>
            <input
              type="text"
              data-testid="history-product"
              value={draft.product}
              placeholder="包含匹配"
              onChange={(event) => setDraft((prev) => ({ ...prev, product: event.target.value }))}
              className="h-7 w-32 rounded border border-slate-300 px-2 text-[11.5px]"
            />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-slate-500">型号</span>
            <input
              type="text"
              data-testid="history-model"
              value={draft.model}
              placeholder="包含匹配"
              onChange={(event) => setDraft((prev) => ({ ...prev, model: event.target.value }))}
              className="h-7 w-28 rounded border border-slate-300 px-2 text-[11.5px]"
            />
          </label>
          <button type="button" className="btn tiny" data-testid="history-apply" onClick={handleApply}>
            查询
          </button>
          <button type="button" className="btn tiny" data-testid="history-reset" onClick={handleReset}>
            重置
          </button>
          <label className="ml-auto flex items-center gap-1 text-slate-500">
            每页
            <select
              data-testid="history-page-size"
              value={pageSize}
              onChange={(event) => handlePageSize(Number(event.target.value))}
              className="h-7 rounded border border-slate-300 px-1 text-[11.5px]"
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
            条
          </label>
          <button
            type="button"
            className="btn tiny"
            data-testid="history-prev"
            disabled={loading || page <= 1}
            onClick={() => setPage((prev) => Math.max(1, prev - 1))}
          >
            上一页
          </button>
          <span data-testid="history-page-index" className="text-slate-600">
            第 {page} / {pageCount} 页
          </span>
          <button
            type="button"
            className="btn tiny"
            data-testid="history-next"
            disabled={loading || page >= pageCount}
            onClick={() => setPage((prev) => Math.min(pageCount, prev + 1))}
          >
            下一页
          </button>
        </div>

        {filterError ? (
          <div className="text-[11.5px] text-amber-700" data-testid="history-filter-error">
            {filterError}
          </div>
        ) : null}
        {listError ? (
          <div className="text-[11.5px] text-red-700" data-testid="history-error">
            {listError}
          </div>
        ) : null}
      </div>

      <div className="ce-hist-split">
        <aside className="panel ce-hist-left">
          <div className="ce-hist-left-h"><span className="ce-hist-left-t"><b>档案来源</b></span><span className="ce-hist-cnt-badge">{total}</span></div>
          <div className="ce-hist-arch-list">
            <div className="ce-hist-arch-card is-selected">
              <b>本机模拟档案</b>
              <p className="mt-1 text-xs text-slate-500">独立 SQLite · 只读</p>
          <input ref={monthlyInput} type="file" accept=".db" hidden data-testid="monthly-archive-input"
            onChange={(event) => void handleMonthlyArchive(event)} />
          <button type="button" className="btn tiny mt-2" onClick={() => monthlyInput.current?.click()} disabled={openingMonthly}>
            {openingMonthly ? '正在打开月档…' : '打开 AfroCE 月档 DB'}
          </button>
        {monthlyResult && <p role={monthlyResult.failed ? 'alert' : 'status'} data-testid="monthly-archive-result"
          className={monthlyResult.failed ? 'mt-2 text-xs text-red-700' : 'mt-2 text-xs text-emerald-700'}>
          {monthlyResult.text}
        </p>}
            </div>
            <div className="ce-hist-arch-card">
              <b>历史档案文件</b>
              <p className="my-1 text-xs text-slate-500">选择本机 JSON 档案，只读查看。</p>
              <button type="button" className="btn tiny ghost" onClick={() => archiveInput.current?.click()}>OPEN 打开旧档</button>
              <input type="file" accept=".json,application/json" ref={archiveInput} onChange={onOpenArchive} hidden />
            </div>
          </div>
        </aside>
        <div className="ce-hist-right">
          <div className="panel ce-hist-detail-card">
            <div className="ce-hist-detail-h"><div className="ce-hist-detail-title"><h3>记录列表</h3></div></div>
        <div className="thin-scroll h-full overflow-auto">
          <table className="w-full border-collapse text-[11.5px]" data-testid="history-table">
            <thead className="sticky top-0 z-10 bg-slate-100 text-slate-600">
              <tr>
                <th className="border-b border-slate-200 px-2 py-1.5 text-left">记录编号</th>
                <th className="border-b border-slate-200 px-2 py-1.5 text-left">保存时间</th>
                <th className="border-b border-slate-200 px-2 py-1.5 text-left">产品</th>
                <th className="border-b border-slate-200 px-2 py-1.5 text-left">型号</th>
                <th className="border-b border-slate-200 px-2 py-1.5 text-left">来源</th>
                <th className="border-b border-slate-200 px-2 py-1.5 text-left">检波方式</th>
                <th className="border-b border-slate-200 px-2 py-1.5 text-center">终测状态</th>
                <th className="border-b border-slate-200 px-2 py-1.5 text-right">测点</th>
                <th className="border-b border-slate-200 px-2 py-1.5 text-center">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr
                  key={row.recordId}
                  data-testid={`history-row-${index}`}
                  className={quickId === row.recordId ? 'bg-teal-50' : 'hover:bg-teal-50/40'}
                  onClick={() => { if (quickId !== row.recordId) { setQuickFailed(false); setQuickId(row.recordId); } }}
                >
                  <td className="border-b border-slate-100 px-2 py-1 font-mono text-[11px] text-slate-700">
                    {row.recordId}
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1 tabular-nums text-slate-600">
                    {formatSavedAt(row.createdAt)}
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1 text-slate-700" data-testid={`history-product-cell-${index}`}>
                    {displayText(row.eutProduct)}
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1 text-slate-700" data-testid={`history-model-cell-${index}`}>
                    {displayText(row.eutModel)}
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1 text-slate-600">
                    {labelOf(SOURCE_LABEL, row.sourceMode)}
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1 text-slate-600">
                    {labelOf(DETECTOR_LABEL, row.detectors)}
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1 text-center">
                    <span className={TONE_BADGE[finalStatusTone(row.finalStatus)]}>
                      {labelOf(FINAL_STATUS_LABEL, row.finalStatus)}
                    </span>
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1 text-right tabular-nums text-slate-600">
                    {row.completedPoints}/{row.totalPoints}
                    {row.failedPoints > 0 ? (
                      <span className="ml-1 text-red-600">失败 {row.failedPoints}</span>
                    ) : null}
                  </td>
                  <td className="border-b border-slate-100 px-2 py-1 text-center">
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid={`history-open-${index}`}
                      onClick={(event) => { event.stopPropagation(); void openRecord(row.recordId); }}
                    >
                      打开记录
                    </button>
                  </td>
                </tr>
              ))}
              {!loading && rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={9}
                    className="px-3 py-8 text-center text-[12px] text-slate-400"
                    data-testid="history-empty"
                  >
                    {listError ? '读取失败，请重试' : '当前筛选条件下没有模拟记录'}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

          <section className={`panel ce-hist-preview-card ${quickCollapsed ? 'is-collapsed' : ''}`}>
            <div className="ce-hist-prev-h">
              <div className="ce-hist-prev-title"><i className="ce-hist-prev-dot" /><b>频谱速览</b></div>
              <button type="button" className="btn tiny ghost" onClick={() => setQuickCollapsed(!quickCollapsed)}>{quickCollapsed ? '展开' : '收起'}</button>
            </div>
            <div className="ce-hist-prev-body">
              <div className="ce-hist-prev-canvas-wrap grid place-items-center text-xs text-slate-500">
                {quickRow?.hasWaveform && !quickFailed && !quickCollapsed ?
                  <img className="h-full max-h-[112px] w-full object-contain" src={`./api/v1/sim-records/${encodeURIComponent(quickRow.recordId)}/report-chart.png`} alt="预扫频谱速览" onError={() => setQuickFailed(true)} /> :
                  (quickFailed ? '频谱速览不可用，请在详情查看原记录。' : quickRow ? '该记录未保存波形' : '选择一条记录查看频谱速览')}
              </div>
              <div className="ce-hist-prev-side">
                <span className="ce-hist-prev-meta">{quickRow ? displayText(quickRow.eutProduct) : '未选择记录'}</span>
                <button type="button" className="btn tiny ghost" disabled={!quickRow} onClick={() => { if (quickRow) void openRecord(quickRow.recordId); }}>查看记录详情</button>
              </div>
            </div>
          </section>
        </div>
      </div>

      {stage !== 'none' ? (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/40 p-4"
          data-testid="record-overlay"
        >
          <div className={`flex h-[92vh] w-full flex-col gap-2 rounded-lg bg-white p-3 shadow-2xl ${stage === 'report' ? 'max-w-[874px]' : 'max-w-[1320px]'}`}>
            <div className="flex items-center gap-2">
              <b className="text-[13px] text-slate-800">
                {stage === 'detail'
                  ? '模拟记录详情（只读）'
                  : stage === 'waveform'
                    ? '预扫波形只读回看'
                    : 'CE 传导发射 A4 报告预览'}
              </b>
              {detail || report ? (
                <span className="std-badge std-badge--warn">模拟测试</span>
              ) : null}
              {stage === 'detail' && report ? (
                <span className="text-[11.5px] text-slate-500">
                  {report.totalPoints} 点 · 完成 {report.completedPoints} · 失败 {report.failedPoints} · 取消{' '}
                  {report.cancelledPoints} · 未测 {report.notMeasuredPoints}
                </span>
              ) : null}
              <div className="ml-auto flex items-center gap-2">
                {stage === 'detail' ? (
                  <>
                    {detail && !detail.hasWaveform ? (
                      <span
                        data-testid="record-no-waveform"
                        className="std-badge std-badge--nopdf"
                      >
                        该记录未保存波形
                      </span>
                    ) : null}
                    {detail && detail.hasWaveform ? (
                      <button
                        type="button"
                        className="btn primary tiny"
                        data-testid="record-open-waveform"
                        disabled={waveformLoading}
                        onClick={() => void openWaveform()}
                      >
                        {waveformLoading ? '加载波形中…' : '查看波形'}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid="record-open-report"
                      disabled={!report}
                      onClick={() => report && void openReportPreview(report.recordId)}
                    >
                      预览报告
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid="record-back-detail"
                    onClick={() => setStage('detail')}
                  >
                    返回详情
                  </button>
                )}
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="record-close"
                  onClick={closeOverlay}
                >
                  关闭
                </button>
              </div>
            </div>

            {detailLoading ? (
              <div className="px-3 py-8 text-center text-[12px] text-slate-500" data-testid="record-loading">
                读取中…
              </div>
            ) : null}
            {detailError ? (
              <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700" data-testid="record-error">
                {detailError}
              </div>
            ) : null}
            {waveformError && stage !== 'waveform' ? (
              <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700" data-testid="record-waveform-error">
                {waveformError}
              </div>
            ) : null}

            {stage === 'waveform' && detail && (waveformError || !waveformData) ? (
              <div className="flex flex-1 flex-col items-start justify-center gap-3 rounded-lg border border-red-200 bg-red-50 p-5" data-testid="waveform-corrupted-error">
                <div className="text-[14px] font-semibold text-red-800">
                  无法打开历史波形快照
                </div>
                <div className="text-[12px] leading-relaxed text-red-700">
                  {waveformError || '历史波形快照数据不完整或已损坏。原记录已保留，未使用默认限值替代；您仍可返回查看记录详情并导出 PDF 报告。'}
                </div>
                <button
                  type="button"
                  className="btn tiny ghost"
                  data-testid="waveform-back-detail"
                  onClick={() => {
                    setWaveformError(null);
                    setStage('detail');
                  }}
                >
                  ← 返回记录详情
                </button>
              </div>
            ) : stage === 'waveform' && detail && waveformData ? (
              <SimWaveformReplayPanel
                waveform={waveformData}
                eutCustomer={detail.eutCustomer}
                eutEnvironment={detail.eutEnvironment}
                eutProduct={detail.eutProduct}
                eutModel={detail.eutModel}
                eutLine={detail.eutLine}
                eutNote={detail.eutNote}
                onBackToDetail={() => setStage('detail')}
              />
            ) : detail && report ? (
              <>
                {stage === 'detail' && <div className="grid grid-cols-2 gap-x-6 gap-y-1 rounded border border-slate-200 bg-slate-50 px-3 py-2">
                  <MetaItem label="记录编号" value={report.recordId} testId="record-id" />
                  <MetaItem label="保存时间" value={formatSavedAt(report.createdAt)} testId="record-saved-at" />
                  <MetaItem label="来源" value={report.sourceLabel} testId="record-source" />
                  <MetaItem label="检波方式" value={report.detectorsLabel} testId="record-detectors" />
                  <MetaItem label="产品" value={displayText(report.eut.product)} testId="record-product" />
                  <MetaItem label="型号" value={displayText(report.eut.model)} testId="record-model" />
                  <MetaItem label="线缆/工况" value={displayText(report.eut.line)} testId="record-line" />
                  <MetaItem label="终测状态" value={report.finalStatusLabel} testId="record-final-status" />
                  <MetaItem label="限值 A" value={displayText(report.limitAName.replace(/^限值 A /, ''))} />
                  <MetaItem label="限值 B" value={displayText(report.limitBName.replace(/^限值 B /, ''))} />
                  <MetaItem label="预扫任务" value={displayText(report.prescanTaskId)} />
                  <MetaItem label="终测任务" value={report.finalTaskId} />
                  <MetaItem label="备注" value={displayText(report.eut.note)} testId="record-note" />
                  <MetaItem
                    label="分页"
                    value={`${report.pagination.pageCount} 页 · 满页 ${report.pagination.rowsPerFullPage} 行`}
                    testId="record-pagination"
                  />
                </div>}

                {!report.complete && stage === 'detail' ? (
                  <div
                    className="rounded border border-red-300 bg-red-50 px-3 py-2 text-[12px] text-red-800"
                    data-testid="record-incomplete-banner"
                  >
                    <b className="mr-2">{report.incompleteTitle}</b>
                    <span data-testid="record-incomplete-summary">{report.incompleteSummary}</span>
                    {report.issues.length > 0 ? (
                      <ul className="mt-1 max-h-24 overflow-auto text-[11.5px]">
                        {report.issues.map((issue) => (
                          <li key={`${issue.order}-${issue.kind}`} data-testid={`record-issue-${issue.order}`}>
                            #{issue.order} · {issue.freqLabel} MHz · {issue.kindLabel} · {issue.reason}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}

                {stage === 'detail' ? (
                  <div className="min-h-0 flex-1" data-testid="record-points">
                    <ReportPointTable rows={report.rows} showReason />
                  </div>
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="report-preview">
                    <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                      <span className="std-badge std-badge--warn">模拟测试 · 非正式报告</span>
                      {!report.complete && <span className="std-badge std-badge--warn">{report.incompleteTitle}</span>}
                      <span className="text-slate-500" data-testid="report-preview-pager">
                        {previewPageCount ? `预览第 ${previewPage + 1} / ${previewPageCount} 页` : 'PDF 预览'}
                      </span>
                      <div className="ml-auto flex items-center gap-2">
                        <button
                          type="button"
                          className="btn tiny"
                          data-testid="report-prev-page"
                          disabled={previewPage <= 0}
                          onClick={() => setPreviewPage((prev) => Math.max(0, prev - 1))}
                        >
                          上一页
                        </button>
                        <button
                          type="button"
                          className="btn tiny"
                          data-testid="report-next-page"
                          disabled={previewPage >= previewPageCount - 1}
                          onClick={() =>
                            setPreviewPage((prev) =>
                              Math.min(previewPageCount - 1, prev + 1),
                            )
                          }
                        >
                          下一页
                        </button>
                        <button
                          type="button"
                          className="btn tiny"
                          data-testid="report-export"
                          disabled={exporting || !previewPdf}
                          onClick={() => void handleExport()}
                        >
                          {exporting ? '正在导出…' : '导出 PDF'}
                        </button>
                      </div>
                    </div>

                    {exportResult ? (
                      <div
                        className={`rounded border px-3 py-1.5 text-[11.5px] ${
                          exportResult.status === 'saved'
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                            : exportResult.status === 'cancelled'
                              ? 'border-slate-200 bg-slate-50 text-slate-600'
                              : 'border-red-200 bg-red-50 text-red-700'
                        }`}
                        data-testid="report-export-status"
                        data-export-status={exportResult.status}
                      >
                        {exportResult.status === 'saved'
                          ? `已保存：${exportResult.path ?? '已下载'}`
                          : exportResult.status === 'cancelled'
                            ? '已取消导出（可用同一条记录重新导出）'
                            : `导出失败：${exportResult.message ?? '未知错误'}（可重试）`}
                        {exportResult.status === 'error' ? (
                          <button
                            type="button"
                            className="btn tiny ml-2"
                            data-testid="report-export-retry"
                            onClick={() => void handleExport()}
                          >
                            重试
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {report.waveform && report.waveform.status !== 'available' ? (
                      <div
                        className={`rounded border px-3 py-1.5 text-[11.5px] ${
                          report.waveform.status === 'corrupted'
                            ? 'border-red-200 bg-red-50 text-red-700'
                            : 'border-slate-200 bg-slate-50 text-slate-600'
                        }`}
                        data-testid="report-waveform-notice"
                      >
                        预扫波形：{report.waveform.notice || '该记录未保存波形'}
                      </div>
                    ) : null}

                    <div className="min-h-0 flex-1 overflow-auto rounded border border-slate-300 bg-slate-100 p-2 shadow-inner">
                      {previewPdf ? (
                        <Suspense fallback={<p role="status" className="p-3">正在加载 PDF 阅读器…</p>}>
                          <ReportPdfPage pdf={previewPdf} pageIndex={previewPage} onPageCount={setPreviewPageCount} />
                        </Suspense>
                      ) : previewError ? (
                        <div role="alert" className="flex items-center gap-2 p-3 text-red-700">
                          {previewError}
                          <button type="button" className="btn tiny" onClick={() => void openReportPreview(report.recordId)}>
                            重试预览
                          </button>
                        </div>
                      ) : (
                        <p role="status" className="p-3">正在生成报告 PDF…</p>
                      )}
                    </div>
                  </div>
                )}
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
