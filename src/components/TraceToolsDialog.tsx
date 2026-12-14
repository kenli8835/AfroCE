import { useState } from 'react';
import { DEFAULT_CHART_COLORS, type ChartColors, type ComparisonTrace } from '../canvas/waveformRenderer';

const COLOR_LABELS: Record<keyof ChartColors, string> = {
  limitA: 'Limit A', limitB: 'Limit B', pk: 'PK 峰值', avg: 'AVG 均值',
  qp: 'QP 准峰值', grid: '网格线', reference: '水平参考线',
};

interface Props {
  mode: 'math' | 'color';
  colors: ChartColors;
  referenceDb: number | null;
  slots: readonly ComparisonTrace[];
  canCapture: boolean;
  hasMath: boolean;
  onCapture: (index: number) => void;
  onMath: (op: 'add' | 'subtract' | 'reverse' | 'offset', offset?: number) => string;
  onReference: (db: number | null) => void;
  onClear: () => void;
  onFactor: () => void;
  onColors: (colors: ChartColors) => Promise<boolean>;
  onClose: () => void;
}

export function TraceToolsDialog(props: Props) {
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState(props.colors);
  const [offset, setOffset] = useState('0');
  const [reference, setReference] = useState(props.referenceDb?.toString() ?? '');
  const [status, setStatus] = useState('');
  const isColor = props.mode === 'color';
  const title = isColor ? '波形配色' : '迹线缓存 T1–T3 与数学运算';
  const canCombine = Boolean(props.slots[0]?.freqHz.length && props.slots[1]?.freqHz.length);
  return <dialog ref={element => { if (element && !element.open) element.showModal(); }}
    onCancel={event => { event.preventDefault(); if (!saving) props.onClose(); }}
    aria-label={title} className="fixed inset-0 m-auto w-[min(38rem,calc(100%-2rem))] rounded-xl p-0 shadow-xl backdrop:bg-slate-900/40">
    <div className="panel grid gap-4 p-5">
      <h2 className="text-lg font-semibold">{title}</h2>
      {isColor ? <>
        <div className="grid grid-cols-2 gap-3">{(Object.keys(COLOR_LABELS) as (keyof ChartColors)[]).map(key =>
          <label key={key} className="field"><span>{COLOR_LABELS[key]}</span>
            <input type="color" value={draft[key]} onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
          </label>)}</div>
        <div className="flex justify-end gap-2">
          <button className="btn ghost" onClick={() => setDraft(DEFAULT_CHART_COLORS)}>恢复默认</button>
          <button className="btn ghost" disabled={saving} onClick={props.onClose}>取消</button>
          <button className="btn primary" disabled={saving} onClick={async () => {
          setSaving(true);
          if (!await props.onColors(draft)) {
            setStatus('配色保存失败，请稍后重试。');
            setSaving(false);
          }
        }}>保存配色</button>
        </div>
        {status && <output role="status">{status}</output>}
      </> : <>
        <p className="m-0 text-slate-600">可锁定当前曲线到 T1–T3。运算结果作为独立迹线叠加显示。</p>
        <div className="grid grid-cols-3 gap-2">{props.slots.map((slot, index) => (
          <div key={index} className="grid gap-1">
            <span className="truncate" title={slot.label}>{slot.label || 'T' + (index + 1) + ' · 空'}</span>
            <button className="btn tiny ghost" disabled={!props.canCapture} onClick={() => {
              props.onCapture(index);
              setStatus('已锁定当前迹线到 T' + (index + 1));
            }}>锁定到 T{index + 1}</button>
          </div>))}</div>
        <div className="flex flex-wrap gap-2">
          <button className="btn ghost" disabled={!canCombine} onClick={() => setStatus(props.onMath('add'))}>T1 + T2</button>
          <button className="btn ghost" disabled={!canCombine} onClick={() => setStatus(props.onMath('subtract'))}>T1 − T2</button>
          <button className="btn ghost" disabled={!props.canCapture} onClick={() => setStatus(props.onMath('reverse'))}>正负反转</button>
          <button className="btn ghost" disabled={!props.canCapture} onClick={props.onFactor}>将当前迹线存为因子</button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="field"><span>整体偏移 (dB)</span><input type="number" step="any" value={offset} onChange={event => setOffset(event.target.value)} /></label>
          <label className="field"><span>水平参考线 (dB)</span><input type="number" step="any" value={reference} placeholder="留空隐藏" onChange={event => setReference(event.target.value)} /></label>
          <button className="btn ghost" disabled={!props.canCapture || !offset.trim() || !Number.isFinite(Number(offset))}
            onClick={() => setStatus(props.onMath('offset', Number(offset)))}>应用偏移</button>
          <button className="btn ghost" disabled={!Number.isFinite(Number(reference))} onClick={() => {
            props.onReference(reference.trim() ? Number(reference) : null);
            setStatus(reference.trim() ? '已设置水平参考线' : '已隐藏水平参考线');
          }}>设定参考线</button>
        </div>
        {status && <output role="status">{status}</output>}
        <div className="flex justify-end gap-2">
          <button className="btn ghost" disabled={!props.hasMath} onClick={() => { props.onClear(); setStatus('已清除运算结果'); }}>清除运算结果</button>
          <button className="btn primary" onClick={props.onClose}>完成</button>
        </div>
      </>}
    </div>
  </dialog>;
}
