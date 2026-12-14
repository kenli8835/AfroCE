import { verdictLabel } from '../domain/recordVerdict';
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { renderBaseCanvas } from '../canvas/waveformRenderer';
import type { LoadedArchiveRecord, LoadedArchiveBundle } from '../services/archiveClient';
import {
  changeArchiveRecords, exportLibraryRecords, importLibraryFile,
  listArchiveRecords, loadArchiveSession, loadLibraryRecord, syncLocalArchives, type ArchiveListRecord, type ArchiveSource,
} from '../services/archiveLibraryClient';
import { BUILT_IN_LIMITS, type CurveEntry, type ReportHeader } from '../domain/workbenchConfig';
import { ArchiveExportControls } from './ArchiveExportControls';

const fields = [['customer', '客户名称'], ['product', '样品名称'], ['model', '型号'], ['note', '备注'], ['operator', '操作者']] as const;
const emptyEdit = { customer: '', product: '', model: '', note: '', operator: '', limitId: '' };
const formats = ['本机档案', 'Paradox DB 导入'] as const;
const sources = ['local', 'paradox'] as const;

function dateParts(value: string) {
  const parts = value.split(/[-/]/);
  return [parts[0] || '', parts[1]?.padStart(2, '0') || ''] as const;
}

function archiveFileKey(record: ArchiveListRecord) {
  const raw = (record.filename || '').trim().replace(/\.(json|db)$/i, '');
  return raw || record.testDate || '未命名档案';
}

export function parseSeqRangeInput(raw: string): Set<number> {
  const result = new Set<number>();
  const text = raw.trim();
  if (!text) return result;
  const tokens = text.split(/[,，、;；\s]+/).filter(Boolean);
  for (const token of tokens) {
    const clean = token.replace(/#/g, '');
    const rangeMatch = /^(\d+)\s*[-~～—–到]\s*(\d+)$/.exec(clean);
    if (rangeMatch) {
      let a = Number(rangeMatch[1]);
      let b = Number(rangeMatch[2]);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) continue;
      if (a > b) [a, b] = [b, a];
      const limit = Math.min(b, a + 1000);
      for (let n = a; n <= limit; n++) result.add(n);
      continue;
    }
    if (/^\d+$/.test(clean)) {
      const n = Number(clean);
      if (Number.isFinite(n) && n > 0) result.add(n);
    }
  }
  return result;
}

export function ArchiveLibraryView({ source, onSource, onSimulated, onLoad, onCompare, customLimits, reportMeta }: {
  source: ArchiveSource;
  onSource: (source: ArchiveSource) => void;
  onSimulated?: (() => void) | undefined;
  onLoad: (bundle: Awaited<ReturnType<typeof loadArchiveSession>>, row: ArchiveListRecord) => void;
  onCompare: (bundles: LoadedArchiveBundle[]) => void;
  customLimits: readonly CurveEntry[];
  reportMeta?: ReportHeader;
}) {
  const [records, setRecords] = useState<ArchiveListRecord[]>([]);
  const [folder, setFolder] = useState({ customer: '', year: '', month: '', file: '' });
  const [verdict, setVerdict] = useState('all');
  const [deleted, setDeleted] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [activeId, setActiveId] = useState('');
  const [preview, setPreview] = useState<LoadedArchiveRecord | null>(null);
  const previewCanvas = useRef<HTMLCanvasElement>(null);
  const [previewStatus, setPreviewStatus] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  const syncedLocal = useRef(false);
  const [status, setStatus] = useState('');
  const [seqQuery, setSeqQuery] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [dialog, setDialog] = useState<'edit' | 'delete' | null>(null);
  const [edit, setEdit] = useState(emptyEdit);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const jsonInput = useRef<HTMLInputElement>(null);
  const ezInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      if (source === 'local' && !deleted && !syncedLocal.current) {
        // Read the existing index before the disk scan can hold a write lock.
        let indexLoaded = false;
        try {
          const indexed = await listArchiveRecords(source, deleted);
          if (active) setRecords(indexed);
          indexLoaded = true;
        } catch (error) {
          if (active) setStatus(error instanceof Error ? error.message : '无法读取本机档案列表');
        }
        if (!active) return;
        try {
          const result = await syncLocalArchives();
          syncedLocal.current = true;
          if (active && result.failed) setStatus(`有 ${result.failed} 个旧档未能读取`);
          if (indexLoaded && !result.imported) return;
        } catch (error) {
          if (active) setStatus(error instanceof Error ? error.message : '无法同步本机旧档');
        }
      }
      if (!active) return;
      const rows = await listArchiveRecords(source, deleted);
      if (active) setRecords(rows);
    }
    void load().catch((error: Error) => { if (active) setStatus(error.message); });
    return () => { active = false; };
  }, [source, deleted, refresh]);

  const directory = useMemo(() => {
    const tree = new Map<string, Map<string, Map<string, { count: number; files: Map<string, { count: number; latestDate: string }> }>>>();
    for (const record of records) {
      const customer = record.customer || '未填写客户';
      const [year, month] = dateParts(record.testDate);
      const fileKey = archiveFileKey(record);
      const years = tree.get(customer) ?? new Map<string, Map<string, { count: number; files: Map<string, { count: number; latestDate: string }> }>>();
      const months = years.get(year) ?? new Map<string, { count: number; files: Map<string, { count: number; latestDate: string }> }>();
      const monthEntry = months.get(month) ?? { count: 0, files: new Map<string, { count: number; latestDate: string }>() };
      monthEntry.count += 1;
      const prevFile = monthEntry.files.get(fileKey);
      const latestDate = prevFile && prevFile.latestDate > (record.testDate || '') ? prevFile.latestDate : (record.testDate || '');
      monthEntry.files.set(fileKey, { count: (prevFile?.count ?? 0) + 1, latestDate });
      months.set(month, monthEntry);
      years.set(year, months);
      tree.set(customer, years);
    }
    return tree;
  }, [records]);

  const shown = useMemo(() => {
    return records.filter((record) => {
      const [year, month] = dateParts(record.testDate);
      return (!folder.customer || (record.customer || '未填写客户') === folder.customer) &&
        (!folder.year || year === folder.year) && (!folder.month || month === folder.month) &&
        (!folder.file || archiveFileKey(record) === folder.file) &&
        (verdict === 'all' || verdict === record.verdict.toLowerCase());
    });
  }, [records, folder, verdict]);
  const active = shown.find((row) => row.id === activeId);
  const ids = shown.filter(({ id }) => checked.has(id)).map(({ id }) => id);
  const seqMatchedIds = useMemo(() => {
    const wanted = parseSeqRangeInput(seqQuery);
    if (wanted.size === 0) return [] as string[];
    return [...shown]
      .filter((row) => row.seqNo > 0 && wanted.has(row.seqNo))
      .sort((a, b) => a.seqNo - b.seqNo)
      .map((row) => row.id);
  }, [shown, seqQuery]);
  const applySeqSelection = () => {
    if (!seqQuery.trim()) return;
    if (seqMatchedIds.length === 0) {
      setStatus(`当前列表未找到匹配序号「${seqQuery.trim()}」的记录`);
      return;
    }
    setChecked(new Set(seqMatchedIds));
    setStatus(`已按序号勾选 ${seqMatchedIds.length} 条记录`);
  };
  const customers = [...directory.keys()].sort((a, b) => a.localeCompare(b, 'zh'));
  const years = [...new Set(records.map((row) => dateParts(row.testDate)[0]).filter(Boolean))].sort().reverse();
  const months = [...new Set(records.filter((row) => !folder.year || dateParts(row.testDate)[0] === folder.year)
    .map((row) => dateParts(row.testDate)[1]).filter(Boolean))].sort().reverse();

  useEffect(() => {
    if (collapsed || deleted || !activeId) return;
    setPreview(null);
    setPreviewStatus('');
    let available = true;
    void loadLibraryRecord(activeId).then(({ records }) => {
      if (!available) return;
      setPreview(records[0] ?? null);
      if (!records[0]?.pointCount) setPreviewStatus('该档案暂无频谱数据');
    }).catch((error: Error) => { if (available) setPreviewStatus(error.message); });
    return () => { available = false; };
  }, [activeId, collapsed, deleted, refresh]);

  useEffect(() => {
    const canvas = previewCanvas.current;
    if (!canvas || !preview?.pointCount || collapsed || deleted) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    let frame = 0;
    const draw = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const { width, height } = canvas.getBoundingClientRect();
        if (width < 50 || height < 30) return;
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        renderBaseCanvas(ctx, width, height, dpr, {
          compact: true, dataset: preview.dataset, receivedCount: preview.pointCount,
          viewport: preview.defaultViewport, scaleMode: 'LOG', limitSpec: preview.limitSpec,
          visibility: { pk: preview.hasPk, avg: preview.hasAvg, qp: preview.hasQp, limitA: true, limitB: true },
          markers: [], selectedMarkerId: null, limitLineStyle: 'solid',
        });
      });
    };
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    draw();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [preview, active, collapsed, deleted]);

  function activate(id: string) {
    if (id === activeId) return;
    setActiveId(id);
    setPreview(null);
    setPreviewStatus('');
  }

  function chooseFolder(customer = '', year = '', month = '', file = '') {
    setFolder({ customer, year, month, file });
    setChecked(new Set());
    activate('');
  }

  function refreshList() {
    setRefresh((n) => n + 1);
    setChecked(new Set());
  }

  async function run(action: () => Promise<void>) {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setStatus('');
    try { await action(); }
    catch (error) { setStatus(error instanceof Error ? error.message : '档案操作失败'); }
    finally { operation.current = false; setBusy(false); }
  }

  function importFiles(event: ChangeEvent<HTMLInputElement>, target: ArchiveSource) {
    const files = Array.from(event.currentTarget.files ?? [])
      .filter((file) => target === 'local' ? /\.json$/i.test(file.name) : /\.db$/i.test(file.name));
    event.currentTarget.value = '';
    if (!files.length) return;
    void run(async () => {
      let imported = 0;
      let skipped = 0;
      const errors: string[] = [];
      for (const file of files) {
        try {
          const result = await importLibraryFile(file);
          imported += result.imported;
          skipped += result.skipped;
        } catch (error) { errors.push(file.name + ' · ' + (error as Error).message); }
      }
      onSource(target);
      setDeleted(false);
      chooseFolder();
      refreshList();
      setStatus('已导入 ' + imported + ' 条，已存在 ' + skipped + ' 条' +
        (errors.length ? '。' + errors.length + ' 个文件失败。' + errors.slice(0, 3).join('；') : ''));
    });
  }

  function toggle(id: string, checkedNow: boolean) {
    setChecked((old) => {
      const next = new Set(old);
      if (checkedNow) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function load(row: ArchiveListRecord) {
    return run(async () => {
      const bundle = await loadArchiveSession(row.id, row.archivePlaceholder ? undefined : row.id)
        .catch(async () => ({ ...await loadLibraryRecord(row.id), directory: undefined, archiveId: null, nextSeqNo: null }));
      onLoad(bundle, row);
    });
  }

  function batch(action: 'edit' | 'merge' | 'delete' | 'restore') {
    return run(async () => {
      const result = await changeArchiveRecords(action, action === 'delete' && deleteId ? [deleteId] : ids, action === 'edit' ? edit : {});
      setDialog(null);
      refreshList();
      if (action === 'edit' || action === 'merge') chooseFolder();
      activate(result.id ?? '');
      setStatus(action === 'merge' ? '已合并为新记录，原记录保留。' :
        '已处理 ' + result.affected + ' 条' + (action === 'delete' ? '，可在回收站恢复。' : '。'));
    });
  }

  return <section id="view-ceHistory" data-testid="view-ceHistory" className="view is-active ce-archive-library flex h-full min-h-0 flex-col gap-2">
    <div className="panel ce-hist-toolbar">
      <div className="ce-hist-tb-left">
        <div className="ce-hist-src-seg" role="group" aria-label="档案来源">
          {sources.map((item, index) => <button type="button" key={item}
            className={'ce-hist-src-btn' + (item === source ? ' is-active' : '')}
            aria-pressed={item === source} disabled={busy}
            onClick={() => {
              if (item === source && !deleted) return;
              onSource(item); setRecords([]); setDeleted(false); chooseFolder();
            }}>
            {formats[index]}
          </button>)}
          {onSimulated && <button type="button" className="ce-hist-src-btn" onClick={onSimulated}>模拟档案</button>}
        </div>
        <select className="sel sm ce-hist-sel" aria-label="客户" disabled={busy} value={folder.customer}
          onChange={(e) => chooseFolder(e.target.value)}>
          <option value="">全部客户</option>{customers.map((customer) => <option key={customer} value={customer}>{customer}</option>)}
        </select>
        <select className="sel sm ce-hist-sel" aria-label="年份" value={folder.year}
          onChange={(e) => chooseFolder(folder.customer, e.target.value)}>
          <option value="">全部年份</option>{years.map((year) => <option key={year}>{year}</option>)}
        </select>
        <select className="sel sm ce-hist-sel" aria-label="月份" value={folder.month}
          onChange={(e) => chooseFolder(folder.customer, folder.year, e.target.value)}>
          <option value="">全部月份</option>{months.map((month) => <option key={month}>{month}</option>)}
        </select>
        <div className="ce-hist-vpills" role="group" aria-label="判定筛选">
          {['all', 'partial', 'prescan', 'pass', 'fail'].map((key) => <button type="button" key={key}
            className={'ce-hist-vpill is-' + key + (verdict === key ? ' is-active' : '')}
            aria-pressed={key === verdict} onClick={() => setVerdict(key)}>{key === 'all' ? '全部' : verdictLabel(key)}</button>)}
        </div>
      </div>
      <div className="ce-hist-tb-right">
        <input ref={jsonInput} type="file" accept=".json" multiple hidden onChange={(event) => importFiles(event, 'local')} />
        <input ref={folderInput} type="file" {...{ webkitdirectory: '' }} multiple hidden onChange={(event) => importFiles(event, 'local')} />
        <input ref={ezInput} type="file" accept=".db" multiple hidden onChange={(event) => importFiles(event, 'paradox')} />
        <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => jsonInput.current?.click()}>导入档案</button>
        <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => folderInput.current?.click()}>导入目录</button>
        <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => ezInput.current?.click()}>Paradox DB 批量导入</button>

      </div>
    </div>
    {status && <div className="rounded border border-slate-200 bg-white px-3 py-1 text-xs" role="status" data-testid="archive-operation">{status}</div>}
    <div className="ce-hist-split">
      <aside className="panel ce-hist-left" aria-label="客户档案目录">
        <div className="ce-hist-left-h"><div className="ce-hist-left-t"><b>客户档案目录</b><span className="ce-hist-cnt-badge">{directory.size}</span></div>
          <button type="button" className="btn tiny ghost" onClick={() => chooseFolder()}>全部客户</button>
        </div>
        <div className="ce-hist-arch-list">
          {[...directory].sort(([a], [b]) => a.localeCompare(b, 'zh')).map(([customer, branch]) =>
            <details key={customer} className={'ce-hist-arch-card' + (folder.customer === customer ? ' is-selected' : '')}>
              <summary className="cursor-pointer font-semibold" onClick={() => chooseFolder(customer)}>{customer}</summary>
              {[...branch].sort(([a], [b]) => b.localeCompare(a)).map(([year, yearMonths]) =>
                <details key={year} className="ml-3 mt-1">
                  <summary className="cursor-pointer" onClick={() => chooseFolder(customer, year)}>{year ? year + ' 年' : '未标日期'}</summary>
                  {[...yearMonths].sort(([a], [b]) => b.localeCompare(a)).map(([month, monthEntry]) =>
                    <details key={month} className="ml-3 mt-1">
                      <summary
                        className={'ce-archive-month-summary' + (folder.month === month && folder.customer === customer && folder.year === year && !folder.file ? ' is-active' : '')}
                        onClick={() => chooseFolder(customer, year, month)}>
                        <span>{month ? month + ' 月' : '未标月份'}</span>
                        <span className="ce-hist-cnt-badge">{monthEntry.count}</span>
                      </summary>
                      {[...monthEntry.files]
                        .sort(([nameA, a], [nameB, b]) => b.latestDate.localeCompare(a.latestDate) || nameB.localeCompare(nameA, 'zh'))
                        .map(([fileKey, fileMeta]) =>
                          <button
                            type="button"
                            key={fileKey}
                            title={fileKey}
                            className={'ce-archive-file' + (folder.file === fileKey && folder.month === month && folder.customer === customer && folder.year === year ? ' is-active' : '')}
                            onClick={() => chooseFolder(customer, year, month, fileKey)}>
                            <span className="ce-archive-file-name">{fileKey}</span>
                            <span className="ce-hist-cnt-badge">{fileMeta.count}</span>
                          </button>)}
                    </details>)}
                </details>)}
            </details>)}
          {!directory.size && <span className="p-2 text-xs text-slate-500">请选择档案文件或目录导入。</span>}
        </div>
        <div className="border-t border-slate-200 p-2">
          <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => {
            setDeleted(!deleted); setRecords([]); chooseFolder();
          }}>{deleted ? '返回档案库' : '回收站'}</button>
        </div>
      </aside>
      <div className="ce-hist-right">
        <div className="panel ce-hist-detail-card">
          <div className="ce-hist-detail-h">
            <div className="ce-hist-detail-title"><h3>{deleted ? '回收站' : [folder.customer || '全部客户档案', folder.year && folder.year + '年', folder.month && folder.month + '月', folder.file].filter(Boolean).join(' · ')}</h3>
              <div className="ce-hist-stats">
                <span className="ce-hist-stat-pill">共 {shown.length} 条</span>
                <span className="ce-hist-stat-pill is-p">{shown.filter((row) => row.verdict.toLowerCase() === 'pass').length} PASS</span>
                <span className="ce-hist-stat-pill is-f">{shown.filter((row) => row.verdict.toLowerCase() === 'fail').length} FAIL</span>
              </div>
            </div>
            {!deleted ? (
              <div className="ce-hist-seq-pick" aria-label="按序号或范围选择与导出">
                <input
                  type="text"
                  className="ce-hist-seq-input"
                  aria-label="输入序号或范围"
                  placeholder="序号/范围，如 1-5,8,12"
                  title="支持单号与范围，例如：1,3,5 或 1-10 或 1-5,8,12-15（回车立即勾选）"
                  value={seqQuery}
                  onChange={(e) => setSeqQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      applySeqSelection();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn tiny ghost ce-hist-seq-btn"
                  disabled={busy || !seqQuery.trim()}
                  onClick={applySeqSelection}
                >
                  按序号勾选{seqMatchedIds.length > 0 ? ` (${seqMatchedIds.length})` : ''}
                </button>
                <ArchiveExportControls
                  key={`seq-${seqMatchedIds.join(',')}`}
                  pdfOnly
                  previewLabel={seqMatchedIds.length > 0 ? `按序号导出 (${seqMatchedIds.length})` : '按序号导出'}
                  buttonClassName="btn primary tiny ce-hist-seq-btn"
                  name="CE按序号报告"
                  disabled={busy || seqMatchedIds.length === 0 || seqMatchedIds.length > 50}
                  reportMeta={reportMeta}
                  loadPreviewRecords={async () => {
                    setChecked(new Set(seqMatchedIds));
                    return (await Promise.all(seqMatchedIds.map((id) => loadLibraryRecord(id)))).flatMap((bundle) => bundle.records);
                  }}
                  fetchExport={(format) => exportLibraryRecords(seqMatchedIds, format)}
                />
              </div>
            ) : (
              <span className="ce-hist-kb-hint">勾选记录后可批量恢复到档案库</span>
            )}
          </div>
          {ids.length > 0 && (
            <div className="ce-hist-batch-bar" role="region" aria-label="批量操作工具栏">
              <div className="ce-hist-batch-left">
                <span className="ce-hist-batch-cnt">已选 <strong>{ids.length}</strong> 条</span>
                {deleted ? (
                  <button className="ce-hist-b-btn is-brand" type="button" disabled={busy} onClick={() => void batch('restore')}>恢复所选</button>
                ) : (
                  <>
                    <ArchiveExportControls key={ids.join(',')} pdfOnly previewLabel="批量导出报告"
                      buttonClassName="ce-hist-b-btn is-brand" name="CE批量报告" disabled={busy || ids.length > 50}
                      reportMeta={reportMeta}
                      loadPreviewRecords={async () => {
                        const ordered = [...shown]
                          .filter((row) => checked.has(row.id))
                          .sort((a, b) => a.seqNo - b.seqNo)
                          .map((row) => row.id);
                        return (await Promise.all(ordered.map((id) => loadLibraryRecord(id)))).flatMap((bundle) => bundle.records);
                      }}
                      fetchExport={(format) => exportLibraryRecords(ids, format)} />
                    <button type="button" className="ce-hist-b-btn" disabled={ids.length > 3 || busy} onClick={() => void run(async () =>
                      onCompare(await Promise.all(ids.map((id) => loadLibraryRecord(id)))))}>叠加对比 (限3条)</button>
                    <button type="button" className="ce-hist-b-btn" disabled={busy} onClick={() => { setEdit(emptyEdit); setDialog('edit'); }}>批量改信息</button>
                    <button type="button" className="ce-hist-b-btn" disabled={ids.length < 2 || busy} onClick={() => void batch('merge')}>合并 (MergeRec)</button>
                  </>
                )}
                <button type="button" className="ce-hist-b-clr" disabled={busy} onClick={() => setChecked(new Set())}>取消选择</button>
              </div>
              {!deleted && (
                <button type="button" className="ce-hist-b-btn is-danger" disabled={busy} onClick={() => { setDeleteId(null); setDialog('delete'); }}>
                  批量删除
                </button>
              )}
            </div>
          )}
          <div className="ce-hist-tbl-wrap" tabIndex={0} aria-label="历史档案记录" onKeyDown={(e) => {
            if (e.target !== e.currentTarget || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
            e.preventDefault();
            const index = shown.findIndex(({ id }) => id === activeId);
            const next = shown[Math.max(0, Math.min(shown.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1)))];
            if (next) activate(next.id);
          }}>
            <table className="tbl ce-hist-tbl">
              <thead><tr>
                <th className="c-chk"><input type="checkbox" aria-label="选择当前全部档案" disabled={busy || !shown.length}
                  checked={shown.length > 0 && shown.every(({ id }) => checked.has(id))}
                  onChange={(event) => setChecked(event.target.checked ? new Set(shown.map(({ id }) => id)) : new Set())} /></th>
                {['编号', '测试日期', '样品名称 / 型号', '相线', '工况与备注', '限值标准', '最差余量 (dB)', '记录判定', '操作']
                  .map((heading) => <th key={heading}>{heading}</th>)}
              </tr></thead>
              <tbody>{shown.map((row) => <tr key={row.id} data-testid="legacy-library-row"
                className={activeId === row.id ? 'is-active' : row.verdict.toLowerCase() === 'fail' ? 'is-fail' : ''} onClick={() => activate(row.id)}
                onDoubleClick={() => { if (!deleted) void load(row); }}>
                <td className="c-chk"><input type="checkbox" aria-label={'勾选记录 ' + row.seqNo} disabled={busy}
                  checked={checked.has(row.id)} onClick={(e) => e.stopPropagation()} onChange={(e) => toggle(row.id, e.target.checked)} /></td>
                <td className="c-seq">{row.seqNo ? '#' + String(row.seqNo).padStart(3, '0') : '—'}</td>
                <td>{row.testDate || '—'}</td>
                <td><b>{row.product || (row.archivePlaceholder ? row.filename : '—')}</b> <span className="text-slate-500">{row.model || ''}</span></td>
                <td className="c-cen">{row.line ? <span className="ce-hist-phase">{row.line}</span> : '—'}</td>
                <td>{[row.simulated && '模拟', row.note].filter(Boolean).join(' · ') || '—'}</td>
                <td>{row.limitAName || row.limitId || '—'}</td>
                <td className="c-num">{row.worstMargin?.toFixed(2) ?? '—'}</td>
                <td className="c-cen"><span className={'ce-hist-v-' + row.verdict.toLowerCase()}>{verdictLabel(row.archivePlaceholder ? '' : row.verdict)}</span></td>
                <td><div className="ce-hist-row-acts" onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
                  <button type="button" className="ce-hist-ico-btn is-load" aria-label="加载" title="加载到主界面"
                    disabled={deleted || busy} onClick={() => void load(row)}>▶</button>
                  {!deleted && <>
                    <ArchiveExportControls iconOnly previewLabel="报告" name={'CE档案-' + row.seqNo}
                      reportMeta={reportMeta}
                      loadPreviewRecords={async () => (await loadLibraryRecord(row.id)).records}
                      fetchExport={(format) => exportLibraryRecords([row.id], format)} disabled={busy} />
                    <button type="button" className="ce-hist-ico-btn is-del" aria-label="删除记录" title="移到回收站"
                      disabled={busy} onClick={() => { setDeleteId(row.id); setDialog('delete'); }}>▥</button>
                  </>}
                </div></td>
              </tr>)}</tbody>
            </table>
          </div>
        </div>
        <section className={'panel ce-hist-preview-card' + (collapsed ? ' is-collapsed' : '')}>
          <div className="ce-hist-prev-h"><div className="ce-hist-prev-title"><i className="ce-hist-prev-dot" />
            <b>快速 CE 传导频谱预览</b><span className="ce-hist-prev-tag">{active ? '#' + active.seqNo + ' · ' + active.line : '未选中记录'}</span>
          </div><div className="ce-hist-prev-tools"><span className="ce-hist-prev-legend">QP 限值 · AVG 限值 · PK · AVG</span>
            <button type="button" className="btn tiny ghost" onClick={() => setCollapsed(!collapsed)}>{collapsed ? '展开 ▸' : '收起 ▾'}</button></div></div>
          <div className="ce-hist-prev-body">
            <div className="ce-hist-prev-canvas-wrap grid place-items-center text-xs text-slate-500">
              {active && !!preview?.pointCount && !deleted ? <canvas id="ceHistPreviewCanvas" ref={previewCanvas} role="img" aria-label="旧档快速频谱" /> :
                (active && !deleted ? previewStatus || '读取频谱…' : '选择上方任意测试记录以预览 CE 传导频谱')}
            </div>
            <div className="ce-hist-prev-side">
              <div className="ce-hist-prev-meta">
                <div><span className="lbl">EUT型号 </span>{active?.model || '—'}</div>
                <div><span className="lbl">测试相线 </span>{active?.line || '—'}</div>
                <div><span className="lbl">客户 </span>{active?.customer || '—'}</div>
                <div><span className="lbl">最差余量 </span>{active?.worstMargin?.toFixed(2) ?? '—'}</div>
                <div><span className="lbl">工况备注 </span>{active?.note || '—'}</div>
                <div><span className="lbl">测试日期 </span>{active?.testDate || '—'}</div>
              </div>
              <div className="ce-hist-prev-btns">
                <button type="button" className="btn primary tiny" disabled={!active || deleted || busy} onClick={() => { if (active) void load(active); }}>▶ 加载到主界面</button>
                {active && !deleted && <ArchiveExportControls key={active.id} name={'CE档案-' + active.seqNo}
                  reportMeta={reportMeta}
                  previewRecords={preview ? [preview] : undefined}
                  loadPreviewRecords={async () => (await loadLibraryRecord(active.id)).records}
                  fetchExport={(format) => exportLibraryRecords([active.id], format)} disabled={busy} />}
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
    {dialog && <div role="dialog" aria-modal="true" aria-label={dialog === 'edit' ? '批量改信息' : '确认批量删除'}
      className="fixed inset-0 z-40 grid place-items-center bg-slate-900/40">
      <form className="panel grid min-w-96 gap-3 p-4" onSubmit={(event) => {
        event.preventDefault();
        void batch(dialog);
      }}>
        <b>{dialog === 'edit' ? '批量改信息（空值保留原数据）' : '将 ' + (deleteId ? 1 : ids.length) + ' 条记录移至回收站？'}</b>
        {dialog !== 'delete' && fields.map(([key, label]) =>
          <label className="field" key={key}><span>{label}</span><input maxLength={120}
            value={edit[key]} onChange={(e) => setEdit({ ...edit, [key]: e.target.value })} /></label>)}
        {dialog === 'edit' && <label className="field"><span>限值 A</span><select value={edit.limitId}
          onChange={(e) => setEdit({ ...edit, limitId: e.target.value })}><option value="">保留原限值</option>
          {[...BUILT_IN_LIMITS, ...customLimits].map((curve) => <option key={curve.id} value={curve.id}>{curve.name}</option>)}
        </select></label>}
        <div className="flex justify-end gap-2"><button type="button" className="btn ghost" onClick={() => setDialog(null)}>取消</button>
          <button type="submit" className="btn primary" disabled={busy}>{dialog === 'delete' ? '移入回收站' : '确认保存'}</button></div>
      </form>
    </div>}
  </section>;
}
