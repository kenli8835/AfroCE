// 报告预览使用 ReportPreviewModal（矢量 HTML + HiDPI Canvas + @media print）以保证打印与导出清晰度。
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { ReportHeader } from '../domain/workbenchConfig';
import type { LoadedArchiveRecord } from '../services/archiveClient';
import type { ArchiveFormat } from '../services/archiveLibraryClient';
import { saveArchiveBlob } from '../services/reportExport';
import { ReportPreviewModal } from './ReportPreviewModal';

const ReportPage = lazy(() => import('./ReportPdfPage'));
const exportOptions: readonly [ArchiveFormat, string][] = [
  ['docx', 'Word (.docx)'], ['xlsx', 'Excel (.xlsx)'], ['txt', 'Trace (.txt)'],
  ['png', 'PNG 图'], ['csv', 'CSV'], ['json', '档案 JSON'],
];

type FetchExport = (type: ArchiveFormat) => Promise<Blob>;

export function ArchiveExportControls({
  fetchExport,
  name,
  previewLabel = '导出单份报告',
  disabled,
  iconOnly,
  inlineFormats,
  pdfOnly,
  buttonClassName,
  previewRecords,
  loadPreviewRecords,
  reportMeta,
}: {
  fetchExport: FetchExport;
  name: string;
  previewLabel?: string;
  disabled?: boolean;
  iconOnly?: boolean;
  inlineFormats?: boolean;
  pdfOnly?: boolean;
  buttonClassName?: string;
  previewRecords?: readonly LoadedArchiveRecord[];
  loadPreviewRecords?: () => Promise<readonly LoadedArchiveRecord[]>;
  reportMeta?: ReportHeader;
}) {
  const [preview, setPreview] = useState<Blob | null>(null);
  const [vectorRecords, setVectorRecords] = useState<readonly LoadedArchiveRecord[] | null>(null);
  const [page, setPage] = useState(0);
  const [pageCount, setPageCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const previewButton = useRef<HTMLButtonElement>(null);
  const modalOpen = Boolean(preview || vectorRecords);

  useEffect(() => {
    if (!inlineFormats) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'F8' || modalOpen || !previewButton.current || previewButton.current.disabled) return;
      event.preventDefault();
      previewButton.current.click();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [inlineFormats, modalOpen]);

  const triggerVectorPrint = useCallback(() => {
    document.body.classList.add('is-ce-printing');
    const cleanup = () => {
      document.body.classList.remove('is-ce-printing');
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    window.setTimeout(() => {
      window.print();
    }, 120);
  }, []);

  useEffect(() => () => {
    document.body.classList.remove('is-ce-printing');
  }, []);

  async function openAndPrint() {
    if (previewRecords?.length) {
      setNotice('');
      setVectorRecords(previewRecords);
      triggerVectorPrint();
      return;
    }
    await run('pdf', preview ?? undefined, true);
  }

  async function openPreview() {
    if (previewRecords?.length) {
      setNotice('');
      setVectorRecords(previewRecords);
      return;
    }
    if (loadPreviewRecords) {
      setBusy(true);
      setNotice('');
      try {
        const loaded = await loadPreviewRecords();
        if (loaded.length) {
          setVectorRecords(loaded);
          return;
        }
      } catch (error) {
        setNotice(error instanceof Error ? error.message : '载入报告预览失败');
        return;
      } finally {
        setBusy(false);
      }
    }
    await run('pdf');
  }

  async function run(type: ArchiveFormat, exportBlob?: Blob, savePdf = false) {
    setBusy(true);
    setNotice('');
    try {
      const data = exportBlob ?? await fetchExport(type);
      if (type === 'pdf' && !exportBlob && !savePdf) {
        setPage(0);
        setPageCount(0);
        setPreview(data);
      } else {
        const result = await saveArchiveBlob(name + '.' + type, data);
        setNotice(result.status === 'saved' ? '已保存 ' + (result.path ?? '') :
          result.status === 'cancelled' ? '已取消导出' : result.message || '导出失败');
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '导出失败');
    } finally {
      setBusy(false);
    }
  }

  const renderExportButtons = (options: typeof exportOptions, usePreviewStyle = false) => options.map(([type, label]) =>
    <button type="button" key={type} disabled={disabled || busy} className={usePreviewStyle ? 'btn tiny ce-exp-preview' : 'btn tiny ghost'} onClick={() => void run(type)}>{label}</button>
  );

  const exportButtons = renderExportButtons(exportOptions, Boolean(inlineFormats));

  return <>
    <button ref={previewButton} type="button" disabled={disabled || busy} className={buttonClassName || (iconOnly ? 'ce-hist-ico-btn' : 'btn tiny ghost')}
      aria-label={previewLabel} title={previewLabel} onClick={() => void openPreview()}>{iconOnly ? '▤' : previewLabel}</button>
    {inlineFormats && <button type="button" disabled={disabled || busy} className="btn primary tiny"
      onClick={() => void openAndPrint()}>打印 / 另存 PDF</button>}
    {!iconOnly && !pdfOnly && (inlineFormats ? exportButtons : <details className="ce-archive-export-menu">
      <summary className="btn tiny ghost">其他格式</summary>
      <div className="ce-archive-export-options">{exportButtons}</div>
    </details>)}
    {notice && !modalOpen && <span role="status" className="text-xs text-slate-600">{notice}</span>}
    {vectorRecords && (
      <ReportPreviewModal
        records={vectorRecords}
        meta={reportMeta}
        busy={busy}
        notice={notice}
        pdfOnly={pdfOnly}
        onPrint={triggerVectorPrint}
        onExport={(format) => void run(format)}
        onClose={() => { setVectorRecords(null); setNotice(''); }}
      />
    )}
    {preview && !vectorRecords && <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/45 p-4" role="dialog" aria-modal="true" aria-label="历史档案报告预览">
      <section className="flex max-h-[92vh] w-full max-w-[960px] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-900 shadow-xl">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-3">
          <b className="mr-auto">CE 传导发射 A4 报告预览</b>
          {pageCount > 1 && <>
            <span className="text-xs text-slate-500">第 {page + 1} / {pageCount} 页</span>
            <button type="button" className="btn tiny ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</button>
            <button type="button" className="btn tiny ghost" disabled={page + 1 >= pageCount} onClick={() => setPage(page + 1)}>下一页</button>
          </>}
          <button type="button" className="btn primary tiny" disabled={busy} onClick={() => void run('pdf', preview)}>🖨 打印 / 另存 PDF</button>
          {!pdfOnly && renderExportButtons(exportOptions.slice(0, 4))}
          <button type="button" className="btn tiny ghost" onClick={() => { setPreview(null); setNotice(''); }}>关闭</button>
        </div>
        {notice && <div role="status" className="px-4 py-1 text-xs">{notice}</div>}
        <div className="min-h-0 max-h-[76vh] flex-1 overflow-auto bg-[#eef2ef] p-3">
          <Suspense fallback={<p>正在载入报告…</p>}>
            <ReportPage pdf={preview} pageIndex={page} onPageCount={setPageCount} />
          </Suspense>
        </div>
      </section>
    </div>}
  </>;
}
