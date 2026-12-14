import { useRef, useState } from 'react';
import type { CurveEntry } from '../domain/workbenchConfig';

interface Props {
  slot: 'A' | 'B';
  label: string;
  disabled: boolean;
  options: readonly CurveEntry[];
  onSelect: (id: string) => void;
}

export function RecordLimitPicker({ slot, label, disabled, options, onSelect }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const terms = query.toLowerCase().trim().match(/[\p{L}\p{N}]+/gu) ?? [];
  const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const matches = options.filter(option => {
    const compatible = slot === 'A' ? option.kind !== 'AVG' : option.kind === 'AVG' || option.kind === 'QP+AVG';
    return compatible && terms.every(term => normalize(option.name + ' ' + option.id).includes(term));
  });
  function choose(id: string) {
    if (!disabled) onSelect(id);
    panel.current?.hidePopover();
  }
  return <div className="ce-lim-combo">
    <button type="button" className="ce-lim-combo-val text-left" data-testid={`limit-${slot.toLowerCase()}-pill`}
      aria-label={`修改当前记录 Limit ${slot}`} aria-haspopup="dialog"
      disabled={disabled} title={label}
      onClick={event => {
        const popup = panel.current;
        if (!popup) return;
        const rect = event.currentTarget.getBoundingClientRect();
        popup.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 340)) + 'px';
        popup.style.top = rect.bottom + 4 + 'px';
        setQuery('');
        popup.showPopover();
        search.current?.focus();
      }}>{label}</button>
    <span className="ce-combo-caret pointer-events-none">▾</span>
    <div ref={panel} popover="auto" role="dialog" aria-label={`选择当前记录 Limit ${slot}`}
      className="fixed m-0 w-[min(330px,calc(100%-16px))] rounded-lg border border-slate-200 bg-white p-2 shadow-lg">
      <input ref={search} value={query} aria-label="搜索限值" placeholder="搜索名称或编号"
        className="w-full rounded border border-slate-300 px-2 py-1" onChange={event => setQuery(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && matches.length === 1) choose(matches[0]!.id); }} />
      <div className="mt-1 max-h-60 overflow-y-auto">
        {matches.map(option => <button type="button" key={option.id} onClick={() => choose(option.id)}
          className="block w-full rounded px-2 py-1 text-left hover:bg-emerald-50 focus:bg-emerald-50">
          {option.name}
        </button>)}
        {!matches.length && <p className="px-2 py-1 text-slate-500">没有匹配的限值</p>}
      </div>
    </div>
  </div>;
}
