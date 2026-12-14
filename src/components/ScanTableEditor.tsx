import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { emptyRange, hasSharedRfInputConflict, newScanTable, type ScanRange, type ScanTable } from '../domain/scanTable';

export function ConfigNumber({ label, value, onChange, min }: {
  label: string; value: number; onChange: (value: number) => void; min?: number;
}) {
  return <label className="field"><span>{label}</span><input type="number" step="any" min={min}
    value={Number.isFinite(value) ? value : ''} onChange={(e) => onChange(e.target.valueAsNumber)} /></label>;
}

export function ConfigSelect({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

const BAND_NUMBERS = [
  ['startMhz', 'Start'], ['stopMhz', 'Stop'], ['dwellMs', 'Dwell'], ['stepKhz', 'Step'],
] as const;
const COLUMNS = ['段', '启用', 'Start (MHz)', 'Stop (MHz)', 'RBW (kHz)', 'Dwell (ms)', 'Step (kHz)', 'Att', '前放', 'RF 端口'];
const RF_INPUTS = ['Input 1', 'Input 2'] as const;
const COMBOS = [['Peak', 'AVG', 'PK + AVG'], ['Peak', 'OFF', '仅 PK'], ['QP', 'OFF', '仅 QP'], ['Peak', 'QP', 'PK + QP'], ['AVG', 'OFF', '仅 AVG']] as const;

export function ScanTableEditor({ tables, table, setTable, busy, sharedRfInput }: {
  tables: readonly ScanTable[];
  table: ScanTable;
  setTable: (table: ScanTable) => void;
  busy: boolean;
  sharedRfInput: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const bandTable = useRef<HTMLDivElement>(null);
  const pendingBand = useRef<number | null>(null);
  const visibleRanges = (table.ranges.some((range) => range.index === 1) ? [...table.ranges] :
    [{ ...emptyRange(1), rfInput: table.rfInput }, ...table.ranges]).sort((a, b) => a.index - b.index);
  const nextBand = Array.from({ length: 9 }, (_, i) => i + 2).find((index) =>
    !visibleRanges.some((range) => range.index === index));
  const lastBand = visibleRanges.at(-1)?.index ?? 1;

  useLayoutEffect(() => {
    if (pendingBand.current === null) return;
    const scroller = bandTable.current;
    const row = scroller?.querySelector(`[data-band-index="${pendingBand.current}"]`);
    pendingBand.current = null;
    if (!scroller || !row) return;
    const bottom = row.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom + 2;
    if (bottom > 0) scroller.scrollTop += bottom;
    row.querySelector<HTMLInputElement>('input[type=number]')?.focus({ preventScroll: true });
  }, [table]);
  const saved = tables.find((item) => item.id === table.id);
  const dirty = !saved || JSON.stringify(table) !== JSON.stringify(saved);
  const readyToSwitch = () => !dirty || !table.name || window.confirm('当前扫描表有未保存的修改，确定切换？');
  const switchTable = (next: ScanTable) => {
    if (!readyToSwitch()) return;
    setTable(next);
  };
  const update = (patch: Partial<ScanTable>) => { setTable({ ...table, ...patch }); };
  const updateRow = (row: ScanRange, patch: Partial<ScanRange>) => {
    const ranges = table.ranges.filter((item) => item.index !== row.index);
    update({ ranges: [...ranges, { ...row, ...patch }].sort((a, b) => a.index - b.index) });
  };
  const setRfInput = (rfInput: string) => {
    update({ rfInput, ranges: table.ranges.map((row) => ({ ...row, rfInput })) });
  };
  const rfInputConflict = sharedRfInput && hasSharedRfInputConflict(table);
  const rfInputOptions = (value: string) => <>
    {!RF_INPUTS.some((option) => option === value) && <option value={value} disabled>{value || '请选择'}</option>}
    {RF_INPUTS.map((option) => <option key={option}>{option}</option>)}
  </>;
  const rowNumber = (row: ScanRange, key: typeof BAND_NUMBERS[number][0], label: string) =>
    <td key={key}><input type="number" min="0" step="any" value={row[key] ?? ''} aria-label={`第 ${row.index} 段 ${label}`}
      onChange={(e) => updateRow(row, { [key]: e.target.value === '' ? null : e.target.valueAsNumber })} /></td>;
  const combo = COMBOS.findIndex(([a, b]) => a === table.traDet && b === table.trbDet);
  return <section className="ce-cfg-sec" data-testid="configure-receiver">
    <div className="ce-cfg-sec-h"><b>EMI 接收机 10 段式扫描表（Scan Table · IF RBW / Dwell / Step）</b></div>
    <div className="afro-config-actions">
      <select aria-label="选择扫描表" value={saved?.id ?? ''} disabled={busy}
        onChange={(event) => { const next = tables.find((item) => item.id === event.target.value); if (next) switchTable(next); }}>
        {!saved && <option value="">扫描表草稿</option>}
        {tables.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      <div className="afro-config-menu" data-testid="scan-new-group">
        <button type="button" className="btn tiny ghost" aria-expanded={menuOpen} disabled={busy} onClick={() => setMenuOpen(!menuOpen)}>＋ 新建 / 复制 ▾</button>
        {menuOpen && <div>
          <button type="button" className="btn tiny ghost" onClick={() => { setMenuOpen(false); switchTable(newScanTable('新建扫描表')); }}>新建扫描表</button>
          <button type="button" className="btn tiny ghost" onClick={() => {
            setMenuOpen(false); setTable({ ...table, ...{ id: crypto.randomUUID(), legacy: false, name: `${table.name.slice(0, 115)} 副本` } });
          }}>复制当前表</button>
        </div>}
      </div>
    </div>
    <fieldset disabled={busy} className="afro-scan-fields">
      <div className="ce-cfg-grid-4">
        <ConfigSelect label="扫描表名称"><input value={table.name} maxLength={120} onChange={(e) => update({ name: e.target.value })} /></ConfigSelect>
        {sharedRfInput && <ConfigSelect label="全局 RF 端口"><select
          value={rfInputConflict ? '' : table.rfInput} onChange={(e) => setRfInput(e.target.value)}>
          {rfInputOptions(rfInputConflict ? '' : table.rfInput)}
        </select></ConfigSelect>}
        <ConfigSelect label="接收机耦合（依仪器支持）"><select value={table.coupling} onChange={(e) => update({ coupling: e.target.value })}>
          {[...new Set(['DC', 'AC', table.coupling])].map((v) => <option key={v}>{v}</option>)}</select></ConfigSelect>
        <div className="field"><span>内置前放 / PreSel</span><span className="afro-scan-toggles">
          <select aria-label="内置前放" value={table.preamp ? "1" : "0"} onChange={(e) => update({ preamp: e.target.value === "1" })}><option value="0">前放关</option><option value="1">前放开</option></select>
          <select aria-label="PreSel" value={table.preselector ? "1" : "0"} onChange={(e) => update({ preselector: e.target.value === "1" })}><option value="0">PreSel 关</option><option value="1">PreSel 开</option></select>
        </span></div>
        <ConfigSelect label="预扫检波组合"><select value={combo} onChange={(e) => {
          const det = COMBOS[Number(e.target.value)]; if (det) update({ traDet: det[0], trbDet: det[1] });
        }}><option hidden value={-1}>{table.traDet} / {table.trbDet}</option>
          {COMBOS.map(([, , label], i) => <option key={label} value={i}>{label}</option>)}</select></ConfigSelect>
        <ConfigNumber label="终测时间 / QP (s)" value={table.measTimeS} onChange={(v) => update({ measTimeS: v })} />
      </div>
      {rfInputConflict && <div className="hint" role="status">扫描段的 RF 端口不一致。请选择全局端口，同步整张扫描表。</div>}
      <div ref={bandTable} className="table-wrap ce-cfg-scan-tbl">
        <table className="tbl tbl--ce-pk"><thead><tr>{COLUMNS.map((label) => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{visibleRanges.map((row) => {
            const { index } = row;
            return <tr key={index} data-testid="scan-band" data-band-index={index}>
              <td>{index}</td><td><input type="checkbox" checked={row.enabled} aria-label={`第 ${index} 段启用`} onChange={(e) => updateRow(row, { enabled: e.target.checked })} /></td>
              {BAND_NUMBERS.slice(0, 2).map(([key, label]) => rowNumber(row, key, label))}
              <td><select value={row.rbwKhz} aria-label={`第 ${index} 段 RBW`} onChange={(e) => updateRow(row, { rbwKhz: Number(e.target.value) })}>
                {[...new Set([0.2, 1, 9, 10, 30, 120, row.rbwKhz])].map((value) => <option key={value}>{value}</option>)}</select></td>
              {BAND_NUMBERS.slice(2).map(([key, label]) => rowNumber(row, key, label))}
              <td><select value={row.att} aria-label={`第 ${index} 段 Att`} onChange={(e) => updateRow(row, { att: e.target.value })}>
                {[...new Set(['Auto', '0', '10', '20', '30', '40', row.att])].map((value) => <option key={value}>{value}</option>)}</select></td>
              <td><input type="checkbox" checked={row.preamp} aria-label={`第 ${index} 段前放`} onChange={(e) => updateRow(row, { preamp: e.target.checked })} /></td>
              <td><select value={row.rfInput} aria-label={`第 ${index} 段 RF 端口`} onChange={(e) => {
                if (sharedRfInput) setRfInput(e.target.value);
                else updateRow(row, { rfInput: e.target.value });
              }}>{rfInputOptions(row.rfInput)}</select></td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      <div className="afro-scan-band-actions">
        <button type="button" className="btn tiny ghost" disabled={nextBand === undefined} onClick={() => {
          if (nextBand === undefined) return;
          pendingBand.current = nextBand;
          updateRow(emptyRange(nextBand), { enabled: true, rfInput: table.rfInput });
        }}>＋ 增加扫描段</button>
        {lastBand > 1 && <button type="button" className="btn tiny ghost" onClick={() => {
          const row = table.ranges.find((range) => range.index === lastBand);
          if (row && (row.startMhz !== null || row.stopMhz !== null) && !window.confirm(`移除第 ${lastBand} 段？`)) return;
          update({ ranges: table.ranges.filter((range) => range.index !== lastBand) });
        }}>移除末段</button>}
        <span className="hint">{visibleRanges.length} / 10 段</span>
      </div>
      <details className="afro-scan-advanced"><summary>扫描表高级参数</summary><div className="ce-cfg-grid-4">
        {([['startMhz', '全局 Start (MHz)'], ['stopMhz', '全局 Stop (MHz)'],
          ['disTop', '显示上限'], ['disBot', '显示下限']] as const).map(([key, label]) =>
          <ConfigNumber key={key} label={label} value={table[key]} onChange={(v) => update({ [key]: v })} />)}
        <ConfigSelect label="扫描表频率轴"><select value={table.scanMode} onChange={(e) => update({ scanMode: e.target.value as ScanTable['scanMode'] })}><option>LOG</option><option>LIN</option></select></ConfigSelect>
        {!sharedRfInput && <ConfigSelect label="全局 RF 端口"><select value={table.rfInput}
          onChange={(e) => setRfInput(e.target.value)}>{rfInputOptions(table.rfInput)}</select></ConfigSelect>}
        {([['traDet', 'Trace A 检波器'], ['trbDet', 'Trace B 检波器']] as const).map(([key, label]) =>
          <ConfigSelect key={key} label={label}><input maxLength={40} value={table[key]} onChange={(e) => update({ [key]: e.target.value })} /></ConfigSelect>)}
      </div></details>
    </fieldset>
  </section>;
}
