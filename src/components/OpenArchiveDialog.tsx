import { useEffect, useRef, useState } from 'react';
import { listArchiveRecords, syncLocalArchives, type ArchiveListRecord } from '../services/archiveLibraryClient';

export function OpenArchiveDialog({ onCancel, onOpen, onFile }: {
  onCancel: () => void;
  onOpen: (row: ArchiveListRecord) => Promise<void>;
  onFile: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState<ArchiveListRecord[]>([]);
  const [customer, setCustomer] = useState('');
  const [year, setYear] = useState('');
  const [month, setMonth] = useState('');
  const [id, setId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    let live = true;
    void syncLocalArchives().then(() => listArchiveRecords('local', false)).then((records) => {
      if (live) setRows(records);
    }).catch((failure: Error) => { if (live) setError(failure.message); });
    return () => { live = false; element?.close(); };
  }, []);

  const customers = [...new Set(rows.map((row) => row.customer).filter(Boolean))].sort();
  const forCustomer = rows.filter((row) => row.customer === customer);
  const years = [...new Set(forCustomer.map((row) => row.testDate.slice(0, 4)).filter(Boolean))].sort().reverse();
  const forYear = forCustomer.filter((row) => row.testDate.startsWith(year + '-'));
  const months = [...new Set(forYear.map((row) => row.testDate.slice(5, 7)).filter(Boolean))].sort().reverse();
  const byFile = new Map<string, ArchiveListRecord>();
  for (const row of forYear.filter((item) => item.testDate.slice(5, 7) === month)) {
    const key = row.testDate + '/' + row.filename;
    if (!byFile.has(key) || row.archivePlaceholder) byFile.set(key, row);
  }
  const selected = [...byFile.values()].find((row) => row.id === id);

  return <dialog ref={dialog} aria-labelledby="open-archive-heading"
    className="m-auto w-[min(30rem,calc(100%-2rem))] rounded-xl p-0 shadow-xl backdrop:bg-slate-900/40"
    onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}>
    <form className="panel grid gap-3 p-4" onSubmit={async (event) => {
      event.preventDefault();
      if (!selected || busy) return;
      setBusy(true);
      setError('');
      try { await onOpen(selected); } catch (failure) {
        setError(failure instanceof Error ? failure.message : '打开档案失败');
        setBusy(false);
      }
    }}>
      <b id="open-archive-heading">OPEN 打开 CE 档案</b>
      <label className="field"><span>客户</span><select autoFocus value={customer} disabled={busy} onChange={(event) => {
        setCustomer(event.target.value); setYear(''); setMonth(''); setId('');
      }}><option value="">选择客户</option>{customers.map((name) => <option key={name}>{name}</option>)}</select></label>
      <div className="grid grid-cols-2 gap-3">
        <label className="field"><span>年份</span><select value={year} disabled={busy || !customer} onChange={(event) => {
          setYear(event.target.value); setMonth(''); setId('');
        }}><option value="">选择年份</option>{years.map((value) => <option key={value}>{value}</option>)}</select></label>
        <label className="field"><span>月份</span><select value={month} disabled={busy || !year} onChange={(event) => {
          setMonth(event.target.value); setId('');
        }}><option value="">选择月份</option>{months.map((value) => <option key={value}>{value}</option>)}</select></label>
      </div>
      <label className="field"><span>档案</span><select value={id} disabled={busy || !month} onChange={(event) => setId(event.target.value)}>
        <option value="">选择档案</option>{[...byFile.values()].map((row) => <option key={row.id} value={row.id}>{row.filename}</option>)}
      </select></label>
      {error && <div role="alert" className="text-red-700">{error}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn ghost mr-auto" disabled={busy} onClick={onFile}>打开旧档文件</button>
        <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>取消</button>
        <button type="submit" className="btn primary" disabled={busy || !selected}>打开</button>
      </div>
    </form>
  </dialog>;
}
