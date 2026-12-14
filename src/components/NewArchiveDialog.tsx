import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createLibraryRecord, listArchiveCustomers, type NewArchive } from '../services/archiveLibraryClient';

function today() {
  const date = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
}

export function NewArchiveDialog({ onCancel, onCreated }: {
  onCancel: () => void;
  onCreated: (archive: NewArchive) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const [customers, setCustomers] = useState<string[]>([]);
  const [customer, setCustomer] = useState('');
  const [date, setDate] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [lookupError, setLookupError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const element = dialog.current;
    element?.showModal();
    void listArchiveCustomers(controller.signal).then(setCustomers).catch(() => {
      if (!controller.signal.aborted) setLookupError(true);
    });
    return () => { controller.abort(); element?.close(); };
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current || !customer.trim() || !date) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      onCreated(await createLibraryRecord(customer.trim(), date));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '新建档案失败');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} aria-labelledby="new-archive-heading"
    className="m-auto w-[min(28rem,calc(100%-2rem))] rounded-xl p-0 shadow-xl backdrop:bg-slate-900/40"
    onCancel={(event) => { event.preventDefault(); if (!submitting.current) onCancel(); }}>
    <form className="panel grid gap-3 p-4" onSubmit={(event) => void submit(event)}>
      <b id="new-archive-heading">新建测试档案</b>
      <label className="field"><span>客户名称</span><input autoFocus required maxLength={120}
        placeholder="输入或选择客户" list="archive-customer-options" disabled={busy}
        value={customer} onChange={(event) => setCustomer(event.target.value)} /></label>
      <datalist id="archive-customer-options">{customers.map((name) => <option value={name} key={name} />)}</datalist>
      {lookupError && <small className="hint">客户列表暂时无法读取，可以直接输入客户名称。</small>}
      <label className="field"><span>测试日期</span><input type="date" required disabled={busy}
        value={date} onChange={(event) => setDate(event.target.value)} /></label>
      <label className="field"><span>档案名称</span><input readOnly
        value={customer.trim() && date ? customer.trim() + '_' + date : ''} /></label>
      {error && <div role="alert" className="text-red-700">{error}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>取消</button>
        <button type="submit" className="btn primary" disabled={busy || !customer.trim() || !date}>确认新建</button>
      </div>
    </form>
  </dialog>;
}
