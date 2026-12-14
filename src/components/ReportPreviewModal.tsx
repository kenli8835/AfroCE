import { formatDb } from '../domain/format';
import { pointResult, verdictLabel } from '../domain/recordVerdict';
import { useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import reportLogo from '../assets/report-logo.png';
import { renderBaseCanvas } from '../canvas/waveformRenderer';
import { BUILT_IN_LIMITS, type ReportHeader } from '../domain/workbenchConfig';
import type { LoadedArchiveRecord } from '../services/archiveClient';
import type { ArchiveFormat } from '../services/archiveLibraryClient';

const DEFAULT_COMPANY = 'AfroCE EMC Lab';
const DEFAULT_ADDRESS = '';
const DEFAULT_WEBSITE = '';
const DEFAULT_TEL = '';

function renderReportPlotDataUrl(record: LoadedArchiveRecord): string {
  if (!record.pointCount) return '';
  const lw = 1040;
  const lh = 438;
  const legendH = 26;
  const dpr = 5;
  const canvas = document.createElement('canvas');
  canvas.width = lw * dpr;
  canvas.height = (lh + legendH) * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  // Match main waveform axis range: expand X-axis to cover limit curves even for partial scans
  let fMinHz = record.defaultViewport.fMinHz;
  let fMaxHz = record.defaultViewport.fMaxHz;
  for (const seg of [...(record.limitSpec.curveA?.segments ?? []), ...(record.limitSpec.curveB?.segments ?? [])]) {
    if (Number.isFinite(seg.f0Hz) && seg.f0Hz > 0) fMinHz = Math.min(fMinHz, seg.f0Hz);
    if (Number.isFinite(seg.f1Hz) && seg.f1Hz > 0) fMaxHz = Math.max(fMaxHz, seg.f1Hz);
  }
  const vp = {
    ...record.defaultViewport,
    fMinHz,
    fMaxHz: fMaxHz > fMinHz ? fMaxHz : fMinHz * 1.02,
    yMinDb: Math.min(-20, record.defaultViewport.yMinDb),
    yMaxDb: Math.max(80, record.defaultViewport.yMaxDb),
  };

  renderBaseCanvas(ctx, lw, lh, dpr, {
    dataset: record.dataset,
    receivedCount: record.pointCount,
    viewport: vp,
    scaleMode: 'LOG',
    limitSpec: record.limitSpec,
    visibility: {
      pk: record.hasPk,
      avg: record.hasAvg,
      qp: record.hasQp,
      limitA: true,
      limitB: true,
    },
    markers: record.savedMarkers,
    selectedMarkerId: null,
    limitLineStyle: 'solid',
    yAxisUnitLabel: `dBμV - ${record.line || 'L'}`,
  });

  // Draw bottom trace legend bar matching legacy report plot
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, lh, lw, legendH);
  const items: Array<{ label: string; color: string }> = [];
  if (record.hasPk) items.push({ label: 'PK', color: '#1d4ed8' });
  if (record.hasAvg) items.push({ label: 'AVG', color: '#0284c7' });
  if (record.hasQp) items.push({ label: 'QP', color: '#b45309' });

  ctx.font = '700 13px "Microsoft YaHei", system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 2.5;
  items.forEach((item, index) => {
    const x = 60 + index * 86;
    const y = lh + 12;
    ctx.strokeStyle = item.color;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + 22, y);
    ctx.stroke();
    ctx.fillStyle = '#172437';
    ctx.fillText(item.label, x + 28, y);
  });
  ctx.restore();

  return canvas.toDataURL('image/png');
}

function formatReportRemark(
  rawRemark: string | undefined,
  marginDb: number | null | undefined,
  result: boolean | null,
  isWorst: boolean,
): string {
  const cleaned = (rawRemark || '').trim();
  const isStandardAscii = cleaned !== '' && /^[!*xA-Za-z0-9\s/+-]{1,12}$/.test(cleaned) && !/delta|df/i.test(cleaned);
  let symbols = '';
  if (isWorst) symbols += '*';
  if (result === false || (marginDb != null && Number.isFinite(marginDb) && marginDb < 0)) {
    symbols += 'x';
  } else if (marginDb != null && Number.isFinite(marginDb) && marginDb < 6) {
    symbols += '!';
  }
  if (symbols) return symbols;
  if (isStandardAscii && /^[!*x]+$/.test(cleaned)) return cleaned;
  return '';
}

function ReportPageView({
  record,
  meta,
  index,
  total,
}: {
  record: LoadedArchiveRecord;
  meta?: ReportHeader;
  index: number;
  total: number;
}) {
  const plotUrl = useMemo(() => renderReportPlotDataUrl(record), [record]);
  const verdict = record.verdict;
  const seqTxt = '#' + String(record.seqNo || 1).padStart(3, '0');
  const hasCustomCompany = Boolean(meta?.company?.trim());
  const company = meta?.company?.trim() || DEFAULT_COMPANY;
  const address = meta?.address?.trim() || (hasCustomCompany ? '' : DEFAULT_ADDRESS);
  const tel = meta?.tel?.trim() || (hasCustomCompany ? '' : DEFAULT_TEL);
  const website = hasCustomCompany ? '' : DEFAULT_WEBSITE;
  const contactLine = [website, tel ? `Tel: ${tel}` : ''].filter(Boolean).join('   ');
  const site = record.site || meta?.site || 'EMC 1#';
  const engineer = record.operator || meta?.engineer || '________';
  const envStr = [
    record.temp,
    record.humidity,
    record.airPress ? (/(?:mbar|hpa|kpa|pa)\s*$/i.test(record.airPress) ? record.airPress : `${record.airPress} mbar`) : '',
  ].filter(Boolean).join(' · ');
  const rawLimitName = record.limitSpec.curveA?.name || record.limitSpec.curveB?.name || '';
  const strippedId = rawLimitName.replace(/\s*\((?:QP|AVG|PK)\)\s*$/i, '').trim();
  const matchedBuiltIn = BUILT_IN_LIMITS.find((item) => item.id === strippedId || item.id === rawLimitName);
  const limitName = matchedBuiltIn?.name || strippedId || '—';

  return (
    <article className="ce-rpt-page" data-testid={`report-page-${index + 1}`}>
      <header className="ce-rpt-hd">
        <img src={reportLogo} className="ce-rpt-logo" alt="logo" />
        <div className="ce-rpt-co">
          <b>{company}</b>
          {address && <div>{address}</div>}
          {contactLine && <div>{contactLine}</div>}
        </div>
        <div className="ce-rpt-pg">
          <div>Site: {site}</div>
          <div>File: {seqTxt} · Page {index + 1}/{total}</div>
        </div>
      </header>

      <div className="ce-rpt-title">Conducted Emission Measurement Report</div>

      <table className="ce-rpt-meta">
        <tbody>
          <tr>
            <th>Company:</th>
            <td>{record.customer || '—'}</td>
            <th>Date / Time:</th>
            <td>{record.testDate || '—'}</td>
          </tr>
          <tr>
            <th>EUT:</th>
            <td>{record.product || '—'}</td>
            <th>M/N:</th>
            <td>{record.model || '—'}</td>
          </tr>
          <tr>
            <th>Limit:</th>
            <td>{limitName}</td>
            <th>Phase / Probe:</th>
            <td>{record.line || 'L'}</td>
          </tr>
          <tr>
            <th>Power:</th>
            <td>{record.voltage || '—'}</td>
            <th>Env (T/H/P):</th>
            <td>{envStr || '—'}</td>
          </tr>
          <tr>
            <th>Test Mode:</th>
            <td>{record.formatName || '—'}</td>
            <th>Test Result:</th>
            <td><b data-testid="report-record-verdict" className={verdict === 'fail' ? 'bad' : verdict === 'pass' ? 'ok' : ''}>{verdictLabel(verdict)}</b></td>
          </tr>
          <tr>
            <th>Note:</th>
            <td colSpan={3} className="whitespace-pre-wrap">{record.note || '—'}</td>
          </tr>
        </tbody>
      </table>

      <div className="ce-rpt-plot">
        {plotUrl ? (
          <img src={plotUrl} alt="CE Spectrum Plot" />
        ) : (
          <div className="py-10 text-center text-xs text-slate-400">暂无频谱曲线数据</div>
        )}
      </div>

      <table className="ce-rpt-tbl">
        <thead>
          <tr>
            <th>No.</th>
            <th>Frequency<br />(MHz)</th>
            <th>Reading<br />(dBμV)</th>
            <th>Factor<br />(dB)</th>
            <th>Level<br />(dBμV)</th>
            <th>Limit<br />(dBμV)</th>
            <th>Margin<br />(dB)</th>
            <th>Detector</th>
            <th>Point P/F</th>
            <th>Remark</th>
          </tr>
        </thead>
        <tbody>
          {record.savedMarkers.length ? (() => {
            let worstIdx = -1;
            let worstMargin = Infinity;
            record.savedMarkers.forEach((mk, idx) => {
              if (mk.marginDb != null && Number.isFinite(mk.marginDb) && mk.marginDb < worstMargin) {
                worstMargin = mk.marginDb;
                worstIdx = idx;
              }
            });
            return record.savedMarkers.map((m, i) => {
              const result = pointResult(m);
              const remarkText = formatReportRemark(m.remark, m.marginDb, result, i === worstIdx);
              return (
                <tr key={m.id || i}>
                  <td>{i + 1}</td>
                  <td>{(m.freqHz / 1e6).toFixed(4)}</td>
                  <td>{formatDb(m.rawDb ?? m.readingDb)}</td>
                  <td>{m.factorDb == null ? '—' : formatDb(m.factorDb)}</td>
                  <td><b>{formatDb(m.readingDb)}</b></td>
                  <td>{formatDb(m.limitDb)}</td>
                  <td className={result === null ? '' : result ? 'ok' : 'bad'}>{formatDb(m.marginDb)}</td>
                  <td>{m.detector}</td>
                  <td><span className={result === null ? '' : result ? 'ok' : 'bad'}>{result === null ? '—' : result ? 'PASS' : 'FAIL'}</span></td>
                  <td><b>{remarkText}</b></td>
                </tr>
              );
            });
          })() : (
            <tr>
              <td colSpan={10} style={{ textAlign: 'center', color: '#64748b' }}>暂无离散 Mark / 终测数据点</td>
            </tr>
          )}
        </tbody>
      </table>

      <footer className="ce-rpt-ft">
        <span>*:Maximum data &nbsp;&nbsp; x:Over limit &nbsp;&nbsp; !:over margin</span>
        <span>Engineer Signature: <u>&nbsp;{engineer}&nbsp;</u></span>
      </footer>
    </article>
  );
}

export function ReportPreviewModal({
  records,
  meta,
  busy,
  notice,
  pdfOnly,
  onPrint,
  onExport,
  onClose,
}: {
  records: readonly LoadedArchiveRecord[];
  meta?: ReportHeader;
  busy?: boolean;
  notice?: string;
  pdfOnly?: boolean;
  onPrint: () => void;
  onExport: (format: ArchiveFormat) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const singleRecord = records.length === 1 && !pdfOnly;

  return createPortal(
    <div
      className="ce-workbench ce-rpt-mask fixed inset-0 z-50 grid place-items-center bg-slate-900/45 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="CE 传导发射 A4 报告预览"
    >
      <section className="ce-rpt-modal flex max-h-[92vh] w-full max-w-[960px] flex-col overflow-hidden rounded-xl bg-white text-slate-900 shadow-2xl">
        <div className="ce-rpt-modal-h flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-3">
          <h3 className="m-0 text-[15px] font-bold text-slate-900">CE 传导发射 A4 报告预览</h3>
          <span className="grow" />
          <button
            type="button"
            className="btn primary tiny"
            disabled={busy}
            onClick={onPrint}
          >
            🖨 打印 / 另存 PDF
          </button>
          {singleRecord && (
            <>
              <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => onExport('docx')}>Word (.docx)</button>
              <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => onExport('xlsx')}>Excel (.xlsx)</button>
              <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => onExport('txt')}>Trace (.txt)</button>
              <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => onExport('png')}>PNG 图</button>
            </>
          )}
          <button type="button" className="btn tiny ghost" onClick={onClose}>关闭</button>
        </div>
        {notice && <div role="status" className="border-b border-slate-200 bg-slate-50 px-4 py-1.5 text-xs text-slate-700">{notice}</div>}
        <div className="ce-rpt-modal-b min-h-0 flex-1 overflow-auto p-[18px]" style={{ background: '#eef2ef' }}>
          <div id="ceReportPages">
            {records.map((rec, idx) => (
              <ReportPageView
                key={`${rec.libraryId ?? rec.recordIndex}-${idx}`}
                record={rec}
                meta={meta}
                index={idx}
                total={records.length}
              />
            ))}
          </div>
        </div>
      </section>
    </div>,
    document.body,
  );
}
