import { useRef, type ChangeEvent } from 'react';
import { formatFreqHz } from '../domain/format';
import type { LoadedArchiveBundle } from '../services/archiveClient';

export interface ArchiveToolbarProps {
  readonly bundle: LoadedArchiveBundle | null;
  readonly activeRecordIndex: number;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onOpenFile: (file: File) => void;
  readonly onSelectRecord: (index: number) => void;
  readonly onCloseArchive: () => void;
}

const VERDICT_LABELS: Readonly<Record<string, { readonly text: string; readonly cls: string }>> = {
  partial: { text: '未测完', cls: 'bg-slate-100 text-slate-700 border-slate-300' },
  pass: { text: 'PASS', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  fail: { text: 'FAIL', cls: 'bg-red-50 text-red-700 border-red-200' },
  prescan: { text: 'PRE-SCAN', cls: 'bg-slate-100 text-slate-700 border-slate-300' },
};

export function ArchiveToolbar(props: ArchiveToolbarProps) {
  const { bundle, activeRecordIndex, loading, error, onOpenFile, onSelectRecord, onCloseArchive } =
    props;
  const inputRef = useRef<HTMLInputElement | null>(null);

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      onOpenFile(file);
    }
  };

  const activeRec = bundle?.records[activeRecordIndex] ?? null;

  return (
    <section className="flex flex-col gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={inputRef}
            type="file"
            accept=".json,application/json"
            data-testid="archive-file-input"
            onChange={handleFileChange}
            className="hidden"
          />
          <button
            type="button"
            data-testid="archive-btn-open"
            disabled={loading}
            onClick={() => inputRef.current?.click()}
            className="rounded-md bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-teal-800 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            {loading ? '解析中…' : '选择旧档 JSON'}
          </button>

          {bundle && (
            <button
              type="button"
              data-testid="archive-btn-close"
              onClick={onCloseArchive}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100"
            >
              关闭旧档
            </button>
          )}

          <span
            data-testid="archive-readonly-badge"
            className="inline-flex items-center rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 text-[11px] font-semibold text-sky-800"
          >
            只读打开 · 不触发采集/保存/迁移
          </span>
        </div>

        {bundle && activeRec ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-700 tabular-nums">
            <span data-testid="archive-meta" className="font-medium">
              {bundle.fileName}
              {bundle.customer ? ` · 客户 ${bundle.customer}` : ''}
              {bundle.testDate ? ` · ${bundle.testDate}` : ''}
            </span>
            <span className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px]">
              {activeRec.traceFormat} · {formatFreqHz(activeRec.pointCount)} 点
            </span>
            <span
              data-testid="archive-qp-badge"
              className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${
                activeRec.hasQp
                  ? 'border-purple-200 bg-purple-50 text-purple-700'
                  : 'border-amber-200 bg-amber-50 text-amber-800'
              }`}
            >
              {activeRec.hasQp ? '含 PK / AVG / QP' : '含 PK / AVG · QP 缺失'}
            </span>
            <span data-testid="archive-load-ms" className="font-mono text-[11px] text-slate-500">
              载入 {bundle.loadMs} ms
            </span>
          </div>
        ) : (
          <span className="text-xs text-slate-500">
            支持旧版 CE 档案（traceCol v3 / v2 / 原始 trace JSON）
          </span>
        )}
      </div>

      {bundle && bundle.records.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2">
          <span className="mr-1 text-xs font-medium text-slate-500">
            档案记录（{bundle.records.length} 条）：
          </span>
          {bundle.records.map((rec, idx) => {
            const active = idx === activeRecordIndex;
            const vMeta = VERDICT_LABELS[rec.verdict] ?? {
              text: rec.verdict || '记录',
              cls: 'bg-slate-100 text-slate-700 border-slate-200',
            };
            return (
              <button
                key={`${rec.seqNo}-${idx}`}
                type="button"
                data-testid={`archive-rec-${idx}`}
                onClick={() => onSelectRecord(idx)}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition ${
                  active
                    ? 'border-teal-600 bg-teal-50 font-semibold text-teal-900 shadow-2xs'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                <span className="font-mono">#{rec.seqNo}</span>
                {rec.line && <span>{rec.line}</span>}
                <span className="text-[11px] text-slate-500">
                  ({rec.savedMarkers.length} 标点)
                </span>
                <span className={`rounded border px-1 py-0 text-[10px] ${vMeta.cls}`}>
                  {vMeta.text}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {error && (
        <div
          data-testid="archive-error-banner"
          className="rounded-md border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700"
        >
          {error}
        </div>
      )}
    </section>
  );
}
