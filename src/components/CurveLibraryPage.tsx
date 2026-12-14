import { useEffect, useRef, useState, type ClipboardEvent, type MouseEvent } from 'react';
import {
  BUILT_IN_LIMITS, FACTOR_KINDS, LISN_PHASES, LISN_CONTROLS, normalizeLisnPhase, phaseLabel, factorSlotsWithout, draftCurveRows, parseCurveText, readCurveRows, upsert,
  type CurveEntry, type CurvePoint, type DraftPoint, type FactorKind, type LisnControl, type WorkbenchConfig,
} from '../domain/workbenchConfig';
import type { ScaleMode } from '../domain/types';

interface CurveLibraryPageProps {
  config: WorkbenchConfig;
  save: (config: WorkbenchConfig, requested?: readonly ('A' | 'B')[]) => Promise<boolean>;
  factors: boolean;
  onConfigure: () => void;
  traceDraft?: readonly CurvePoint[];
}

const EMPTY_POINTS: DraftPoint[] = [['', ''], ['', '']];
const LIMIT_KINDS = ['QP+AVG', 'QP', 'AVG', 'PK'] as const;

const LIMIT_CATS = ['全部', '★ 常用', 'CISPR 32', 'CISPR 14/15', 'CISPR 11/医疗', '自定义'] as const;
type LimitCat = typeof LIMIT_CATS[number];

function matchLimitCategory(item: CurveEntry, cat: LimitCat, builtIn: boolean, favSet: ReadonlySet<string>): boolean {
  if (cat === '全部') return true;
  if (cat === '★ 常用') return favSet.has(item.id);
  if (cat === '自定义') return !builtIn;
  const text = `${item.name} ${item.category ?? ''}`.toUpperCase();
  if (cat === 'CISPR 32') return /CISPR\s*32|55032|9254|FCC/.test(text);
  if (cat === 'CISPR 14/15') return /CISPR\s*1[45]|5501[45]|4343|17743/.test(text);
  if (cat === 'CISPR 11/医疗') return /CISPR\s*11|55011|4824|9706|60601|医疗/.test(text);
  return true;
}

function formatFreqRange(points: readonly CurvePoint[]): string {
  if (!points.length) return '—';
  const min = points[0]![0];
  const max = points[points.length - 1]![0];
  const fmt = (v: number) => (v < 1 ? `${Number(v.toPrecision(3))}` : `${Number(v.toFixed(2))}`);
  return `${fmt(min)}–${fmt(max)} MHz`;
}

function buildNiceLogTicks(minF: number, maxF: number, xFn: (logV: number) => number): number[] {
  const safeMin = Math.max(minF, 1e-6);
  const safeMax = Math.max(maxF, safeMin * 1.001);
  const raw: number[] = [safeMin, safeMax];
  const minDec = Math.floor(Math.log10(safeMin));
  const maxDec = Math.ceil(Math.log10(safeMax));
  const mults = [1, 1.5, 2, 3, 5];
  for (let d = minDec; d <= maxDec; d++) {
    const base = Math.pow(10, d);
    for (const m of mults) {
      const f = Number((m * base).toPrecision(4));
      if (f > safeMin * 1.01 && f < safeMax * 0.99) raw.push(f);
    }
  }
  raw.sort((a, b) => a - b);
  const picked: number[] = [];
  const lastX = xFn(Math.log(safeMax));
  for (const f of raw) {
    const px = xFn(Math.log(f));
    if (f === safeMax) {
      while (picked.length > 1 && lastX - xFn(Math.log(picked[picked.length - 1]!)) < 38) {
        picked.pop();
      }
      picked.push(f);
      continue;
    }
    if (!picked.length || px - xFn(Math.log(picked[picked.length - 1]!)) >= 44) {
      picked.push(f);
    }
  }
  return picked;
}

function buildNiceLinTicks(minF: number, maxF: number): number[] {
  const span = maxF - minF;
  if (span <= 0) return [minF];
  const rough = span / 6;
  const pow = Math.pow(10, Math.floor(Math.log10(rough)));
  const norm = rough / pow;
  const step = (norm <= 1.5 ? 1 : norm <= 3 ? 2 : norm <= 7 ? 5 : 10) * pow;
  const ticks: number[] = [minF];
  const start = Math.ceil(minF / step) * step;
  for (let v = start; v < maxF - step * 0.25; v += step) {
    const clean = Number(v.toPrecision(4));
    if (clean > minF + step * 0.25) ticks.push(clean);
  }
  ticks.push(maxF);
  return ticks;
}

function buildMinorLogTicks(minF: number, maxF: number): number[] {
  const safeMin = Math.max(minF, 1e-6);
  const safeMax = Math.max(maxF, safeMin * 1.001);
  const out: number[] = [];
  const minDec = Math.floor(Math.log10(safeMin));
  const maxDec = Math.ceil(Math.log10(safeMax));
  for (let d = minDec; d <= maxDec; d++) {
    const base = Math.pow(10, d);
    for (let m = 1; m <= 9; m++) {
      const f = Number((m * base).toPrecision(4));
      if (f > safeMin * 1.005 && f < safeMax * 0.995) out.push(f);
    }
  }
  return out;
}

function formatFreqTick(f: number): string {
  if (f >= 10) return String(Number(f.toFixed(1)));
  if (f >= 1) return String(Number(f.toFixed(2)));
  return String(Number(f.toPrecision(3)));
}

function evalCurveAt(pts: readonly CurvePoint[], freq: number, interp: ScaleMode): number | null {
  if (!pts.length) return null;
  if (freq < pts[0]![0] - 1e-9 || freq > pts[pts.length - 1]![0] + 1e-9) return null;
  for (let i = 0; i < pts.length; i++) {
    const [f0, v0] = pts[i]!;
    if (Math.abs(freq - f0) <= 1e-9) return v0;
    const next = pts[i + 1];
    if (!next) continue;
    const [f1, v1] = next;
    if (freq > f0 && freq < f1) {
      if (interp === 'LOG' && f0 > 0 && f1 > 0) {
        const t = (Math.log(freq) - Math.log(f0)) / (Math.log(f1) - Math.log(f0) || 1);
        return v0 + (v1 - v0) * t;
      }
      const t = (freq - f0) / (f1 - f0 || 1);
      return v0 + (v1 - v0) * t;
    }
  }
  return null;
}

interface VertexLabel {
  key: string;
  x: number;
  y: number;
  text: string;
  anchor: 'start' | 'middle' | 'end';
}

function buildVertexLabels(
  pts: readonly CurvePoint[],
  xOf: (f: number) => number,
  yOf: (v: number) => number,
  place: 'above' | 'below',
  plotLeft: number,
  plotRight: number,
  plotTop: number,
  plotBottom: number,
  prefix: string,
): VertexLabel[] {
  if (pts.length === 0 || pts.length > 9) return [];
  const labels: VertexLabel[] = [];
  for (let i = 0; i < pts.length; i++) {
    const [f, v] = pts[i]!;
    const prev = pts[i - 1];
    const next = pts[i + 1];
    // 平坦水平段末端与前一点同值时不重复标注
    if (prev && Math.abs(prev[1] - v) < 1e-6) continue;
    const isStepEnd = Boolean(prev && Math.abs(prev[0] - f) < 1e-9);
    const incomingDown = Boolean(prev && prev[0] < f && prev[1] > v);
    const outgoingDown = Boolean(next && next[0] > f && next[1] < v);
    const px = xOf(f);
    const py = yOf(v);
    let lx = px;
    let anchor: 'start' | 'middle' | 'end' = 'middle';
    if (px - plotLeft < 24 || isStepEnd || (place === 'above' && incomingDown)) {
      lx = px + (isStepEnd ? 8 : 6);
      anchor = 'start';
    } else if (plotRight - px < 24) {
      lx = px - 6;
      anchor = 'end';
    }
    // 斜坡起点处（如 0.15 MHz 向下斜降），将下方标签改置线条右上方空隙，避免压线
    const useAbove = place === 'above' || (place === 'below' && outgoingDown && px - plotLeft < 24);
    let ly = useAbove ? py - 8 : py + 15;
    if (ly < plotTop + 11) ly = py + 15;
    if (ly > plotBottom - 4) ly = py - 8;
    const collides = labels.some((it) => Math.abs(it.x - lx) < 28 && Math.abs(it.y - ly) < 13);
    if (collides) continue;
    labels.push({
      key: `${prefix}-${i}`,
      x: lx,
      y: ly,
      text: Number.isInteger(v) ? String(v) : Number(v.toFixed(1)).toString(),
      anchor,
    });
  }
  return labels;
}

export function CurvePreview({
  points,
  secondaryPoints,
  comparePrimary,
  compareSecondary,
  axis,
  curveInterpolation,
  factor,
}: {
  points: readonly CurvePoint[];
  secondaryPoints?: readonly CurvePoint[];
  comparePrimary?: readonly CurvePoint[];
  compareSecondary?: readonly CurvePoint[];
  axis: ScaleMode;
  curveInterpolation?: ScaleMode;
  factor?: boolean;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 720, h: 240 });
  const [hoverFreq, setHoverFreq] = useState<number | null>(null);

  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const nw = Math.max(320, Math.round(rect.width));
      const nh = Math.max(165, Math.round(rect.height));
      setSize((prev) => (prev.w === nw && prev.h === nh ? prev : { w: nw, h: nh }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const sec = secondaryPoints ?? [];
  const cmpA = comparePrimary ?? [];
  const cmpB = compareSecondary ?? [];
  const all = [...points, ...sec, ...cmpA, ...cmpB];
  if (all.length === 0) {
    return (
      <div ref={boxRef} className="ce-curve-preview-box grid h-full place-items-center text-[11.5px] font-semibold text-slate-400">
        请在表格中输入有效的 Frequency 与 dB 数据
      </div>
    );
  }

  const { w, h } = size;
  const padL = 48;
  const padR = 20;
  const padT = 26;
  const padB = 34;
  const plotW = Math.max(120, w - padL - padR);
  const plotH = Math.max(80, h - padT - padB);
  const plotRight = padL + plotW;
  const plotBottom = padT + plotH;
  const snap = (v: number) => Math.round(v) + 0.5;

  const xMap = (f: number) => (axis === 'LOG' ? Math.log(Math.max(f, 1e-6)) : f);
  const allXs = all.map(([f]) => xMap(f));
  const allYs = all.map(([, v]) => v);
  const minX = Math.min(...allXs);
  const maxX = Math.max(...allXs);
  const rawMinY = Math.min(...allYs);
  const rawMaxY = Math.max(...allYs);
  const rawSpanY = rawMaxY - rawMinY;
  const yStep = rawSpanY <= 15 ? 5 : rawSpanY <= 65 ? 10 : 20;
  let minY = Math.floor(rawMinY / yStep) * yStep;
  let maxY = Math.ceil(rawMaxY / yStep) * yStep;
  // 上下各留出舒展余量，避免曲线与拐点标注贴边
  if (rawMinY - minY < yStep * 0.55) minY -= yStep;
  if (maxY - rawMaxY < yStep * 0.55) maxY += yStep;
  if (maxY <= minY) maxY = minY + yStep * 2;
  const yTicks: number[] = [];
  for (let v = minY; v <= maxY + 1e-9; v += yStep) yTicks.push(Number(v.toFixed(2)));

  const x = (mapped: number) => padL + plotW * ((mapped - minX) / (maxX - minX || 1));
  const xOf = (f: number) => x(xMap(f));
  const y = (v: number) => plotBottom - plotH * ((v - minY) / (maxY - minY || 1));
  const primaryColor = factor ? '#145a9e' : '#dc2626';
  const secondaryColor = '#16a34a';
  const interpMode = curveInterpolation ?? axis;

  const minFreq = axis === 'LOG' ? Math.exp(minX) : minX;
  const maxFreq = axis === 'LOG' ? Math.exp(maxX) : maxX;
  const xTicks = axis === 'LOG'
    ? buildNiceLogTicks(minFreq, maxFreq, x)
    : buildNiceLinTicks(minFreq, maxFreq);
  const minorLogTicks = axis === 'LOG' ? buildMinorLogTicks(minFreq, maxFreq) : [];

  const qpLabels = !factor
    ? buildVertexLabels(points, xOf, y, 'above', padL, plotRight, padT, plotBottom, 'qp')
    : [];
  const avgLabels = !factor
    ? buildVertexLabels(sec, xOf, y, 'below', padL, plotRight, padT, plotBottom, 'avg')
    : [];

  // 图例项按实际右边界动态排布，零重叠、零拉伸
  const legendItems: { label: string; color: string; dashed?: boolean }[] = [];
  if (!factor) {
    if (cmpA.length > 0 || cmpB.length > 0) {
      legendItems.push({ label: '当前生效对比', color: '#94a3b8', dashed: true });
    }
    if (points.length > 0) {
      legendItems.push({ label: 'QP (LimA)', color: primaryColor });
    }
    if (sec.length > 0) {
      legendItems.push({ label: 'AVG (LimB)', color: secondaryColor });
    }
  }

  const hoverX = hoverFreq !== null ? xOf(hoverFreq) : null;
  const hoverQp = hoverFreq !== null ? evalCurveAt(points, hoverFreq, interpMode) : null;
  const hoverAvg = hoverFreq !== null ? evalCurveAt(sec, hoverFreq, interpMode) : null;

  const handleMouseMove = (event: MouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    if (mx < padL || mx > plotRight || my < padT || my > plotBottom) {
      if (hoverFreq !== null) setHoverFreq(null);
      return;
    }
    const ratio = (mx - padL) / (plotW || 1);
    const mapped = minX + ratio * (maxX - minX);
    const freq = axis === 'LOG' ? Math.exp(mapped) : mapped;
    setHoverFreq(freq);
  };

  return (
    <div ref={boxRef} className="ce-curve-preview-box">
      <svg
        width={w}
        height={h}
        viewBox={`0 0 ${w} ${h}`}
        className="block size-full select-none"
        role="img"
        aria-label={factor ? '因子实时预览' : '限值实时预览'}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverFreq(null)}
      >
        {/* 绘图区底框 */}
        <rect
          x={snap(padL)}
          y={snap(padT)}
          width={Math.round(plotW)}
          height={Math.round(plotH)}
          fill="#ffffff"
        />

        {/* 纵轴单位 */}
        <text
          x={padL}
          y={16}
          fontSize="11"
          fontWeight="600"
          fill="#475569"
          fontFamily='"Segoe UI", "Microsoft YaHei", system-ui, sans-serif'
        >
          {factor ? 'dB' : 'dBμV'}
        </text>

        {/* 对数次网格线 */}
        {minorLogTicks.map((freq) => {
          const px = snap(xOf(freq));
          return <line key={`m-${freq}`} x1={px} y1={padT} x2={px} y2={plotBottom} stroke="#f1f5f9" strokeWidth="1" />;
        })}

        {/* 水平主网格与 Y 轴刻度 */}
        {yTicks.map((value) => {
          const py = snap(y(value));
          return (
            <g key={`y-${value}`}>
              <line x1={padL} y1={py} x2={plotRight} y2={py} stroke="#e6edf3" strokeWidth="1" />
              <line x1={padL - 4} y1={py} x2={padL} y2={py} stroke="#94a3b8" strokeWidth="1" />
              <text
                x={padL - 8}
                y={py + 3.5}
                textAnchor="end"
                fontSize="11"
                fontWeight="500"
                fill="#475569"
                fontFamily='"Segoe UI", system-ui, sans-serif'
              >
                {value}
              </text>
            </g>
          );
        })}

        {/* 垂直主网格与 X 轴刻度 */}
        {xTicks.map((frequency) => {
          const px = snap(xOf(frequency));
          return (
            <g key={`x-${frequency}`}>
              <line x1={px} y1={padT} x2={px} y2={plotBottom} stroke="#e2e8f0" strokeWidth="1" />
              <line x1={px} y1={plotBottom} x2={px} y2={plotBottom + 4} stroke="#94a3b8" strokeWidth="1" />
              <text
                x={px}
                y={plotBottom + 16}
                textAnchor="middle"
                fontSize="11"
                fontWeight="500"
                fill="#475569"
                fontFamily='"Segoe UI", system-ui, sans-serif'
              >
                {formatFreqTick(frequency)}
              </text>
            </g>
          );
        })}

        {/* 外边框 */}
        <rect
          x={snap(padL)}
          y={snap(padT)}
          width={Math.round(plotW)}
          height={Math.round(plotH)}
          fill="none"
          stroke="#cbd5e1"
          strokeWidth="1"
        />

        {/* 当前生效限值虚线对比 */}
        {cmpA.length > 0 && (
          <polyline
            fill="none"
            stroke="#94a3b8"
            strokeWidth="1.5"
            strokeDasharray="5 4"
            strokeLinejoin="round"
            points={cmpA.map(([f, v]) => `${xOf(f)},${y(v)}`).join(' ')}
          />
        )}
        {cmpB.length > 0 && (
          <polyline
            fill="none"
            stroke="#cbd5e1"
            strokeWidth="1.5"
            strokeDasharray="4 3"
            strokeLinejoin="round"
            points={cmpB.map(([f, v]) => `${xOf(f)},${y(v)}`).join(' ')}
          />
        )}

        {/* QP / 主限值实线 */}
        {points.length > 0 && (
          <g>
            <polyline
              fill="none"
              stroke={primaryColor}
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={points.map(([f, v]) => `${xOf(f)},${y(v)}`).join(' ')}
            />
            {points.length <= 24 && points.map(([f, v], i) => (
              <circle
                key={`p${i}`}
                cx={xOf(f)}
                cy={y(v)}
                r="3.4"
                fill="#ffffff"
                stroke={primaryColor}
                strokeWidth="1.9"
              />
            ))}
            {qpLabels.map((lbl) => (
              <text
                key={lbl.key}
                x={lbl.x}
                y={lbl.y}
                textAnchor={lbl.anchor}
                fontSize="10.5"
                fontWeight="700"
                fill="#b91c1c"
                fontFamily='"Segoe UI", system-ui, sans-serif'
              >
                {lbl.text}
              </text>
            ))}
          </g>
        )}

        {/* AVG / 辅助限值实线 */}
        {sec.length > 0 && (
          <g>
            <polyline
              fill="none"
              stroke={secondaryColor}
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={sec.map(([f, v]) => `${xOf(f)},${y(v)}`).join(' ')}
            />
            {sec.length <= 24 && sec.map(([f, v], i) => (
              <circle
                key={`s${i}`}
                cx={xOf(f)}
                cy={y(v)}
                r="3.4"
                fill="#ffffff"
                stroke={secondaryColor}
                strokeWidth="1.9"
              />
            ))}
            {avgLabels.map((lbl) => (
              <text
                key={lbl.key}
                x={lbl.x}
                y={lbl.y}
                textAnchor={lbl.anchor}
                fontSize="10.5"
                fontWeight="700"
                fill="#15803d"
                fontFamily='"Segoe UI", system-ui, sans-serif'
              >
                {lbl.text}
              </text>
            ))}
          </g>
        )}

        {/* 鼠标悬浮十字准线与聚焦点 */}
        {hoverX !== null && (
          <g pointerEvents="none">
            <line x1={snap(hoverX)} y1={padT} x2={snap(hoverX)} y2={plotBottom} stroke="#94a3b8" strokeWidth="1" strokeDasharray="3 3" />
            {hoverQp !== null && (
              <circle cx={hoverX} cy={y(hoverQp)} r="4.5" fill={primaryColor} stroke="#ffffff" strokeWidth="1.8" />
            )}
            {hoverAvg !== null && (
              <circle cx={hoverX} cy={y(hoverAvg)} r="4.5" fill={secondaryColor} stroke="#ffffff" strokeWidth="1.8" />
            )}
          </g>
        )}

        {/* 底部居中横轴标题，不与最右刻度重叠 */}
        <text
          x={padL + plotW / 2}
          y={h - 5}
          textAnchor="middle"
          fontSize="10.5"
          fontWeight="600"
          fill="#64748b"
          fontFamily='"Segoe UI", "Microsoft YaHei", system-ui, sans-serif'
        >
          频率 (MHz · {axis})
        </text>
      </svg>

      {/* 顶部右侧 1:1 清晰实线图例 */}
      {legendItems.length > 0 && (
        <div className="ce-curve-legend" aria-hidden="true">
          {legendItems.map((it) => (
            <span key={it.label} className="ce-curve-legend-item">
              <i
                className={`ce-curve-legend-line ${it.dashed ? 'is-dashed' : ''}`}
                style={{ borderTopColor: it.color }}
              />
              <span style={{ color: it.dashed ? '#64748b' : it.color }}>{it.label}</span>
            </span>
          ))}
        </div>
      )}

      {/* 悬浮频点读数徽章 */}
      {hoverFreq !== null && (hoverQp !== null || hoverAvg !== null) && (
        <div className="ce-curve-hover-badge" aria-hidden="true">
          <b>{formatFreqTick(hoverFreq)} MHz</b>
          {hoverQp !== null && (
            <span className="is-qp">{factor ? '因子' : 'QP'} {hoverQp.toFixed(1)} {factor ? 'dB' : 'dBμV'}</span>
          )}
          {hoverAvg !== null && (
            <span className="is-avg">AVG {hoverAvg.toFixed(1)} dBμV</span>
          )}
        </div>
      )}
    </div>
  );
}

export function CurveLibraryPage({ config, save, factors, onConfigure, traceDraft }: CurveLibraryPageProps) {
  const entries = factors ? config.factors : [...BUILT_IN_LIMITS, ...config.limits];
  const initial = factors ? undefined : entries.find((entry) => entry.id === config.scan.limitA);
  const [entry, setEntry] = useState<CurveEntry | undefined>(initial);
  const [name, setName] = useState(initial?.name ?? (traceDraft ? '迹线转因子' : ''));
  const [kind, setKind] = useState<CurveEntry['kind']>(initial?.kind ?? (factors ? traceDraft ? '线缆' : 'LISN' : 'QP+AVG'));
  const [limitTab, setLimitTab] = useState<'QP' | 'AVG'>('QP');
  const [phase, setPhase] = useState<string | null>(null);
  const [phaseRows, setPhaseRows] = useState<Record<string, readonly CurvePoint[]>>({});
  const [phaseChoice, setPhaseChoice] = useState('');
  const [customPhase, setCustomPhase] = useState('');
  const [importedRows, setImportedRows] = useState<DraftPoint[]>([]);
  const [lisnControl, setLisnControl] = useState<LisnControl>('auto');
  const [lisnAuto, setLisnAuto] = useState(false);
  const [rowLimit, setRowLimit] = useState(50);
  const [saving, setSaving] = useState(false);
  const [rows, setRows] = useState<DraftPoint[]>(traceDraft ? draftCurveRows(traceDraft) : initial ? draftCurveRows(initial.points) : EMPTY_POINTS);
  const [avgRows, setAvgRows] = useState<DraftPoint[]>(initial?.avgPoints ? draftCurveRows(initial.avgPoints) : EMPTY_POINTS);
  const [interpolation, setInterpolation] = useState<ScaleMode>(initial?.interpolation ?? 'LOG');
  const [axis, setAxis] = useState<ScaleMode>('LOG');
  const [selected, setSelected] = useState(0);
  const [filter, setFilter] = useState('');
  const [group, setGroup] = useState<string>('全部');
  const [limitCat, setLimitCat] = useState<LimitCat>('全部');
  const [compareActive, setCompareActive] = useState(false);
  const [splitDualEdit, setSplitDualEdit] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; rowIndex: number } | null>(null);
  const [limitRows, setLimitRows] = useState(200);
  const [origin, setOrigin] = useState('全部');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCtxMenu(null); };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);
  const favSet = new Set(config.ui?.favoriteLimits ?? []);
  const toggleFavorite = (id: string) => {
    const next = favSet.has(id)
      ? (config.ui?.favoriteLimits ?? []).filter((item) => item !== id)
      : [...(config.ui?.favoriteLimits ?? []), id];
    void save({ ...config, ui: { ...(config.ui ?? {}), favoriteLimits: next } });
  };
  const upload = useRef<HTMLInputElement>(null);
  const isLisn = factors && kind === 'LISN';
  const isDualLimit = !factors && kind === 'QP+AVG';
  const editingAvgTab = isDualLimit && limitTab === 'AVG';
  const activeRows = editingAvgTab ? avgRows : rows;
  const setActiveRows = editingAvgTab ? setAvgRows : setRows;
  const hasGrid = !isLisn || phase !== null;
  const isBuiltIn = !factors && entry !== undefined && BUILT_IN_LIMITS.some((preset) => preset.id === entry.id);

  function edit(next?: CurveEntry, preferredTab: 'QP' | 'AVG' = 'QP') {
    setEntry(next);
    setName(next?.name ?? '');
    const nextKind = next?.kind ?? (factors ? 'LISN' : 'QP+AVG');
    setKind(nextKind);
    setLimitTab(nextKind === 'QP+AVG' ? preferredTab : 'QP');
    setPhase(null);
    setPhaseChoice('');
    setCustomPhase('');
    setImportedRows([]);
    setLisnControl(next?.lisnControl ?? 'auto');
    setLisnAuto(next?.lisnAuto ?? false);
    setPhaseRows(next?.kind === 'LISN' ? { ...(next.linePoints ?? { [normalizeLisnPhase(next.phase) || 'all']: next.points }) } : {});
    setRows(next && next.kind !== 'LISN' ? draftCurveRows(next.points) : EMPTY_POINTS);
    setAvgRows(next?.avgPoints ? draftCurveRows(next.avgPoints) : EMPTY_POINTS);
    setInterpolation(next?.interpolation ?? 'LOG');
    setSplitDualEdit(false);
    setSelected(0);
    setNotice('');
  }

  function changeCell(row: number, col: number, value: string) {
    setActiveRows((current) => {
      const next = current.slice();
      for (let i = next.length; i <= row; i++) next.push(['', '']);
      const [f, v] = next[row] ?? ['', ''];
      next[row] = col === 0 ? [value, v] : [f, value];
      return next;
    });
  }

  function addRow() {
    const next = Math.min(selected + 1, activeRows.length);
    setActiveRows((current) => [...current.slice(0, next), ['', ''], ...current.slice(next)]);
    setSelected(next);
  }

  function paste(event: ClipboardEvent, index: number) {
    const value = event.clipboardData.getData('text');
    if (!/[\r\n\t]/.test(value.trim())) return;
    event.preventDefault();
    try {
      const imported = parseCurveText(value);
      setActiveRows((current) => {
        const next = current.slice();
        for (let i = next.length; i < index; i++) next.push(['', '']);
        next.splice(index, imported.length, ...imported);
        return next;
      });
      setNotice('');
    } catch (error) {
      setNotice((error as Error).message);
    }
  }

  function factorPoints(): CurvePoint[] {
    const points = readCurveRows(rows).map(([f, v]): CurvePoint => [Number(f.toFixed(4)), Number(v.toFixed(3))])
      .sort((a, b) => a[0] - b[0]);
    if (points.some(([f], i) => f <= 0 || (i > 0 && f === points[i - 1]?.[0]))) {
      throw new Error('频率保留四位小数后须大于零且不能重复。');
    }
    return points;
  }

  function currentPhases(requirePoints: boolean) {
    const next = { ...phaseRows };
    if (phase === null) return next;
    const points = factorPoints();
    if (points.length > 0) next[phase] = points;
    else if (requirePoints || Object.hasOwn(phaseRows, phase)) throw new Error('请填入当前相线的频点与 dB 值。');
    return next;
  }

  function switchPhase(next: string, adding = false) {
    try {
      if (!next || next.length > 40) throw new Error('请选择或输入最多 40 字的相线名称。');
      if (adding && (phase === next || Object.hasOwn(phaseRows, next))) throw new Error('这条相线已存在，请点「编辑」。');
      if (phase === next) return;
      const drafts = currentPhases(false);
      setPhaseRows(drafts);
      setRows(adding && importedRows.length ? importedRows : draftCurveRows(drafts[next] ?? []));
      if (adding) setImportedRows([]);
      setPhase(next);
      setPhaseChoice('');
      setCustomPhase('');
      setSelected(0);
      setNotice('');
    } catch (error) {
      setNotice((error as Error).message);
    }
  }

  async function saveDraft(slot?: 'limitA' | 'limitB') {
    if (saving) return;
    setSaving(true);
    try {
      if (!name.trim()) throw new Error('请输入名称。');
      if (factors && config.factors.some((item) => item.id !== entry?.id && item.kind === kind &&
          item.name.toLowerCase() === name.trim().toLowerCase())) throw new Error('同类别同名因子已存在，请先选择该因子。');
      const linePoints = isLisn ? currentPhases(true) : undefined;
      if (linePoints && !Object.keys(linePoints).length) {
        if (entry?.kind === 'LISN' && (entry.linePoints ?? entry.points.length) &&
            window.confirm('最后一条相线已移除。保存后删除此因子？')) {
          const slots = factorSlotsWithout(config.slots, entry.id);
          if (await save({ ...config, factors: config.factors.filter((row) => row.id !== entry.id), slots })) {
            edit();
            setNotice('最后一条相线和因子已删除');
          }
          return;
        }
        throw new Error('请先新增一条相线，再填入频点与 dB。');
      }
      const points = factors ? (isLisn ? [] : factorPoints()) : readCurveRows(rows, true).sort((a, b) => a[0] - b[0]);
      if (!factors && (points.length < 2 || (points.at(-1)?.[0] ?? 0) <= (points[0]?.[0] ?? 0))) {
        throw new Error(isDualLimit ? 'QP 限值请填写至少两个不同的正频率。' : '请填写至少两个不同的正频率。');
      }
      let parsedAvgPoints: CurvePoint[] | undefined;
      if (isDualLimit) {
        parsedAvgPoints = readCurveRows(avgRows, true).sort((a, b) => a[0] - b[0]);
        if (parsedAvgPoints.length < 2 || (parsedAvgPoints.at(-1)?.[0] ?? 0) <= (parsedAvgPoints[0]?.[0] ?? 0)) {
          throw new Error('AVG 限值请填写至少两个不同的正频率（或切换检波器类型为单曲线 QP / AVG）。');
        }
      }
      if (factors && !isLisn && !points.length) throw new Error('请填写至少一个有效频点。');
      const trimmedName = name.trim();
      let next: CurveEntry = {
        id: !entry || isBuiltIn ? crypto.randomUUID() : entry.id, name: trimmedName, kind, phase: isLisn ? entry?.phase ?? '' : '',
        interpolation, points, ...(parsedAvgPoints ? { avgPoints: parsedAvgPoints } : {}),
        category: entry?.category, source: entry?.source,
        updatedAt: new Date().toLocaleString('sv-SE'), ...(linePoints ? { linePoints, lisnControl, lisnAuto } : {}),
      };
      let mergedPartnerId: string | null = null;
      let nextLimits = config.limits;
      let nextScan = config.scan;
      if (!factors) {
        if (kind === 'QP' || kind === 'AVG') {
          const opposite = kind === 'QP' ? 'AVG' : 'QP';
          const partner = config.limits.find(
            (item) => item.id !== next.id && item.kind === opposite && item.interpolation === interpolation
              && item.name.trim().toLowerCase() === trimmedName.toLowerCase(),
          );
          if (partner) {
            mergedPartnerId = partner.id;
            next = {
              ...next,
              id: kind === 'QP' ? next.id : partner.id,
              kind: 'QP+AVG',
              points: kind === 'QP' ? points : partner.points,
              avgPoints: kind === 'AVG' ? points : partner.points,
            };
            nextLimits = upsert(config.limits.filter((item) => item.id !== mergedPartnerId && item.id !== entry?.id), next);
            nextScan = {
              ...nextScan,
              limitA: nextScan.limitA === mergedPartnerId ? next.id : nextScan.limitA,
              limitB: nextScan.limitB === mergedPartnerId ? next.id : nextScan.limitB,
            };
          } else {
            nextLimits = upsert(config.limits, next);
          }
        } else {
          nextLimits = upsert(config.limits, next);
        }
        if (entry && isBuiltIn && !slot) {
          if (nextScan.limitA === entry.id && next.kind !== 'AVG') nextScan = { ...nextScan, limitA: next.id };
          if (nextScan.limitB === entry.id && (next.kind === 'AVG' || next.kind === 'QP+AVG')) nextScan = { ...nextScan, limitB: next.id };
        }
        const matchA = next.kind !== 'AVG';
        const matchB = next.kind === 'AVG' || next.kind === 'QP+AVG';
        if ((!matchA && (slot === 'limitA' || nextScan.limitA === next.id)) ||
            (!matchB && (slot === 'limitB' || nextScan.limitB === next.id))) {
          throw new Error('该限值类型与所选限值槽不匹配。');
        }
        if (slot) nextScan = { ...nextScan, [slot]: next.id };
      }
      let slots = config.slots;
      if (factors && entry && entry.kind !== kind) slots = factorSlotsWithout(slots, entry.id);
      const updated = factors
        ? { ...config, factors: upsert(config.factors, next), slots }
        : { ...config, limits: nextLimits, scan: nextScan };
      if (await save(updated, slot ? [slot === 'limitA' ? 'A' : 'B'] : undefined)) {
        edit(next, editingAvgTab ? 'AVG' : 'QP');
        if (phase && linePoints?.[phase]) {
          setPhase(phase);
          setRows(draftCurveRows(linePoints[phase]));
        }
        setNotice(mergedPartnerId ? '已自动与同名限值合并为 QP+AVG 双曲线限值' : '已保存');
      }
    } catch (error) {
      setNotice((error as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function mount(next: CurveEntry, slot?: 'limitA' | 'limitB' | 'both') {
    if (slot === 'both') void save({ ...config, scan: { ...config.scan, limitA: next.id, limitB: next.id } }, ['A', 'B']);
    else if (slot) void save({ ...config, scan: { ...config.scan, [slot]: next.id } }, [slot === 'limitA' ? 'A' : 'B']);
    else {
      const phaseKey = normalizeLisnPhase(next.phase);
      const namedPhase = next.kind === 'LISN' && phaseKey && phaseKey !== 'all';
      const key = namedPhase ? `LISN:${phaseKey}` as const : next.kind as FactorKind;
      const slots = Object.values(config.slots).includes(next.id)
        ? factorSlotsWithout(config.slots, next.id)
        : { ...config.slots, [key]: next.id };
      void save({ ...config, slots });
    }
  }

  function remove(next: CurveEntry) {
    if (factors) {
      const slots = factorSlotsWithout(config.slots, next.id);
      void save({ ...config, factors: config.factors.filter((item) => item.id !== next.id), slots });
    } else {
      const { limitA, limitB } = config.scan;
      void save({
        ...config, limits: config.limits.filter((item) => item.id !== next.id),
        scan: { ...config.scan, limitA: limitA === next.id ? 'cispr32_b' : limitA, limitB: limitB === next.id ? 'cispr32_b' : limitB },
      });
    }
    if (entry?.id === next.id) edit();
  }

  let points: CurvePoint[] = [];
  try { points = readCurveRows(rows, !factors).sort((a, b) => a[0] - b[0]); } catch { /* editing an incomplete cell */ }
  let previewAvgPoints: CurvePoint[] = [];
  if (isDualLimit) {
    try { previewAvgPoints = readCurveRows(avgRows, true).sort((a, b) => a[0] - b[0]); } catch { /* editing an incomplete cell */ }
  }
  const visible = entries.filter((item) => {
    if (!factors) {
      const builtIn = BUILT_IN_LIMITS.includes(item);
      return matchLimitCategory(item, limitCat, builtIn, favSet)
        && item.name.toLowerCase().includes(filter.toLowerCase());
    }
    const matchGroup = group === '全部' || item.kind === group;
    return matchGroup && item.name.toLowerCase().includes(filter.toLowerCase()) &&
      (origin === '全部' || (origin === '内置标准') === BUILT_IN_LIMITS.includes(item));
  });
  const freqsAligned = isDualLimit
    && rows.length === avgRows.length
    && rows.every((r, i) => (r[0] ?? '').trim() === (avgRows[i]?.[0] ?? '').trim());
  const canUnifiedDual = isDualLimit && !splitDualEdit && freqsAligned;

  function buildCopyText(rowOnlyIndex?: number): { text: string; count: number } {
    if (!factors && canUnifiedDual) {
      const list: [string, string, string][] = rowOnlyIndex !== undefined
        ? [[rows[rowOnlyIndex]?.[0] ?? '', rows[rowOnlyIndex]?.[1] ?? '', avgRows[rowOnlyIndex]?.[1] ?? '']]
        : rows.map(([f, q], i): [string, string, string] => [f, q, avgRows[i]?.[1] ?? '']).filter(([f, q, a]) => f.trim() || q.trim() || a.trim());
      return { text: list.map((cols) => cols.join('\t')).join('\n'), count: list.length };
    }
    const src = activeRows;
    const list = rowOnlyIndex !== undefined
      ? [[src[rowOnlyIndex]?.[0] ?? '', src[rowOnlyIndex]?.[1] ?? '']]
      : src.filter(([f, v]) => f.trim() || v.trim());
    return { text: list.map(([f, v]) => `${f}\t${v}`).join('\n'), count: list.length };
  }

  async function copyTableText(rowOnlyIndex?: number) {
    const { text, count } = buildCopyText(rowOnlyIndex);
    if (!text.trim()) {
      setNotice('当前表格没有可复制的数据');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setNotice(rowOnlyIndex !== undefined ? `已复制第 ${rowOnlyIndex + 1} 行到剪贴板` : `已复制 ${count} 行数据到剪贴板（可直接粘贴到 Excel）`);
    } catch {
      setNotice('剪贴板访问受限，请用 Ctrl+C 复制');
    }
  }

  async function pasteFromClipboard(index: number) {
    try {
      const raw = (await navigator.clipboard.readText()).trim();
      if (!raw) return;
      const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const cols = lines.map((line) => line.split(/[\t,; ]+/).filter(Boolean));
      if (!factors && canUnifiedDual && cols.every((c) => c.length >= 3)) {
        const qpImported: DraftPoint[] = cols.map((c) => [c[0]!, c[1]!]);
        const avgImported: DraftPoint[] = cols.map((c) => [c[0]!, c[2]!]);
        setRows((cur) => {
          const next = cur.slice();
          for (let i = next.length; i < index; i++) next.push(['', '']);
          next.splice(index, qpImported.length, ...qpImported);
          return next;
        });
        setAvgRows((cur) => {
          const next = cur.slice();
          for (let i = next.length; i < index; i++) next.push(['', '']);
          next.splice(index, avgImported.length, ...avgImported);
          return next;
        });
        setNotice(`已从剪贴板粘贴 ${qpImported.length} 行（Freq / QP / AVG）`);
        return;
      }
      const imported = parseCurveText(raw);
      setActiveRows((current) => {
        const next = current.slice();
        for (let i = next.length; i < index; i++) next.push(['', '']);
        next.splice(index, imported.length, ...imported);
        return next;
      });
      setNotice(`已从剪贴板粘贴 ${imported.length} 行`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '读取剪贴板失败，请直接用 Ctrl+V 粘贴');
    }
  }

  function clearTableRows() {
    if (!factors && canUnifiedDual) {
      setRows(EMPTY_POINTS);
      setAvgRows(EMPTY_POINTS);
    } else {
      setActiveRows(EMPTY_POINTS);
    }
    setSelected(0);
    setNotice('已清空当前表格数据');
  }

  function openTableMenu(event: MouseEvent, rowIndex: number) {
    event.preventDefault();
    setSelected(rowIndex);
    setCtxMenu({ x: Math.min(event.clientX, window.innerWidth - 210), y: Math.min(event.clientY, window.innerHeight - 190), rowIndex });
  }

  const tableContextMenu = ctxMenu ? (
    <div
      className="ce-tbl-ctxmenu"
      style={{ left: ctxMenu.x, top: ctxMenu.y }}
      role="menu"
      onClick={(e) => e.stopPropagation()}
    >
      <button type="button" role="menuitem" onClick={() => { setCtxMenu(null); void copyTableText(); }}>全选并复制整表（Excel 格式）</button>
      <button type="button" role="menuitem" onClick={() => { setCtxMenu(null); void copyTableText(ctxMenu.rowIndex); }}>复制当前第 {ctxMenu.rowIndex + 1} 行</button>
      <button type="button" role="menuitem" onClick={() => { setCtxMenu(null); void pasteFromClipboard(ctxMenu.rowIndex); }}>从剪贴板粘贴到此行</button>
      <div className="ce-tbl-ctxsep" />
      <button type="button" role="menuitem" className="is-danger" onClick={() => { setCtxMenu(null); clearTableRows(); }}>清空表格数据</button>
    </div>
  ) : null;

  function changeUnifiedCell(row: number, col: 0 | 1 | 2, value: string) {
    if (col === 0 || col === 1) {
      setRows((cur) => {
        const next = cur.slice();
        for (let i = next.length; i <= row; i++) next.push(['', '']);
        const [f, v] = next[row] ?? ['', ''];
        next[row] = col === 0 ? [value, v] : [f, value];
        return next;
      });
    }
    if (col === 0 || col === 2) {
      setAvgRows((cur) => {
        const next = cur.slice();
        for (let i = next.length; i <= row; i++) next.push(['', '']);
        const [f, v] = next[row] ?? ['', ''];
        next[row] = col === 0 ? [value, v] : [f, value];
        return next;
      });
    }
  }

  function addUnifiedRow() {
    const next = Math.min(selected + 1, rows.length);
    setRows((cur) => [...cur.slice(0, next), ['', ''], ...cur.slice(next)]);
    setAvgRows((cur) => [...cur.slice(0, next), ['', ''], ...cur.slice(next)]);
    setSelected(next);
  }

  function removeUnifiedRow() {
    if (rows.length <= 1) return;
    setRows((prev) => prev.filter((_, index) => index !== selected));
    setAvgRows((prev) => prev.filter((_, index) => index !== selected));
    setSelected(Math.max(0, Math.min(selected, rows.length - 2)));
  }

  function pasteUnified(event: ClipboardEvent, index: number) {
    const raw = event.clipboardData.getData('text').trim();
    if (!/[\r\n\t]/.test(raw)) return;
    const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const cols = lines.map((line) => line.split(/[\t,; ]+/).filter(Boolean));
    if (cols.every((c) => c.length >= 3 && cols.length > 0)) {
      event.preventDefault();
      const qpImported: DraftPoint[] = cols.map((c) => [c[0]!, c[1]!]);
      const avgImported: DraftPoint[] = cols.map((c) => [c[0]!, c[2]!]);
      setRows((cur) => {
        const next = cur.slice();
        for (let i = next.length; i < index; i++) next.push(['', '']);
        next.splice(index, qpImported.length, ...qpImported);
        return next;
      });
      setAvgRows((cur) => {
        const next = cur.slice();
        for (let i = next.length; i < index; i++) next.push(['', '']);
        next.splice(index, avgImported.length, ...avgImported);
        return next;
      });
      setNotice('');
      return;
    }
    paste(event, index);
  }

  const activeLimitA = !factors ? entries.find((item) => item.id === config.scan.limitA) : undefined;
  const activeLimitB = !factors ? entries.find((item) => item.id === config.scan.limitB) : undefined;
  const compareA = compareActive && activeLimitA && activeLimitA.id !== entry?.id ? activeLimitA.points : undefined;
  const compareB = compareActive && activeLimitB && activeLimitB.id !== entry?.id
    ? (activeLimitB.avgPoints && activeLimitB.avgPoints.length > 0 ? activeLimitB.avgPoints : activeLimitB.points)
    : undefined;
  const scope = factors ? 'fac' : 'lim';
  const shownRows = factors
    ? Array.from({ length: Math.max(rowLimit, activeRows.length) }, (_, i): DraftPoint => activeRows[i] ?? ['', ''])
    : Array.from({ length: Math.max(10, activeRows.length) }, (_, i): DraftPoint => activeRows[i] ?? ['', '']);
  const phases = Object.keys(phaseRows).sort((a, b) => {
    const rank = (value: string) => value === 'all' ? 100 : LISN_PHASES.findIndex((key) => key === value) < 0
      ? LISN_PHASES.length : LISN_PHASES.findIndex((key) => key === value);
    return rank(a) - rank(b) || a.localeCompare(b, 'zh-CN', { numeric: true });
  });
  const grid = (
    <table className={`ce-sheet-tbl ${factors ? 'ce-fac-tbl-num' : 'ce-lim-sheet-tbl'}`}>
      <thead><tr><th className="sh-idx">#</th><th>Freq. (MHz)</th><th>{factors ? '因子 (dB)' : '限值 (dBμV)'}</th></tr></thead>
      <tbody>{shownRows.map(([f, v], index) => (
        <tr className={selected === index ? 'is-sel' : undefined} key={index} onContextMenu={(e) => openTableMenu(e, index)}>
          <td className="sh-idx"><button type="button" onClick={() => setSelected(index)}>{index + 1}</button></td>
          <td><input type="text" inputMode="decimal" aria-label={`频率 ${index + 1}`} value={f} onFocus={() => setSelected(index)} onPaste={(e) => paste(e, index)} onChange={(e) => changeCell(index, 0, e.target.value)} /></td>
          <td><input type="text" inputMode="decimal" aria-label={`数值 ${index + 1}`} value={v} onFocus={() => setSelected(index)} onChange={(e) => changeCell(index, 1, e.target.value)} /></td>
        </tr>
      ))}</tbody>
    </table>
  );
  if (!factors) {
    const unifiedRowCount = Math.max(10, rows.length);
    const unifiedRows = Array.from({ length: unifiedRowCount }, (_, i): DraftPoint => rows[i] ?? ['', '']);
    const unifiedTable = canUnifiedDual ? (
      <table className="ce-sheet-tbl ce-lim-sheet-tbl ce-lim-unified-tbl">
        <thead>
          <tr>
            <th className="sh-idx">#</th>
            <th>Freq (MHz)</th>
            <th className="is-qp-col">QP 限值 (dBμV)</th>
            <th className="is-avg-col">AVG 限值 (dBμV)</th>
          </tr>
        </thead>
        <tbody>
          {unifiedRows.map(([f, qpVal], index) => (
            <tr className={selected === index ? 'is-sel' : undefined} key={index} onContextMenu={(e) => openTableMenu(e, index)}>
              <td className="sh-idx"><button type="button" onClick={() => setSelected(index)}>{index + 1}</button></td>
              <td><input type="text" inputMode="decimal" aria-label={`频率 ${index + 1}`} value={f} onFocus={() => setSelected(index)} onPaste={(e) => pasteUnified(e, index)} onChange={(e) => changeUnifiedCell(index, 0, e.target.value)} /></td>
              <td><input type="text" inputMode="decimal" aria-label={`QP 数值 ${index + 1}`} value={qpVal} onFocus={() => setSelected(index)} onChange={(e) => changeUnifiedCell(index, 1, e.target.value)} /></td>
              <td><input type="text" inputMode="decimal" aria-label={`AVG 数值 ${index + 1}`} value={avgRows[index]?.[1] ?? ''} onFocus={() => setSelected(index)} onChange={(e) => changeUnifiedCell(index, 2, e.target.value)} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    ) : grid;

    return (
      <section id="view-ceLimits" className="view is-active ce-lim2-page" data-testid="view-ceLimits">
        {/* 顶部单行生效限值状态条 */}
        <div className="panel ce-lim2-topbar">
          <div className="ce-lim2-active-group">
            <span className="ce-lim2-top-lbl">当前生效</span>
            <button type="button" className="ce-lim2-active-pill is-a" disabled={!activeLimitA} onClick={() => edit(activeLimitA, 'QP')} title="点击定位到当前 Limit A">
              <i className="ce-lim2-dot" />
              <b>Limit A (QP)</b>
              <span>{activeLimitA?.name ?? '—'}</span>
            </button>
            <button type="button" className="ce-lim2-active-pill is-b" disabled={!activeLimitB} onClick={() => edit(activeLimitB, 'AVG')} title="点击定位到当前 Limit B">
              <i className="ce-lim2-dot" />
              <b>Limit B (AVG)</b>
              <span>{activeLimitB?.name ?? '—'}</span>
            </button>
          </div>
          <div className="ce-lim2-top-acts">
            <button type="button" className="btn primary tiny" onClick={() => edit()}>+ 新建自定义限值</button>
          </div>
        </div>

        {/* 主体左右双栏：左 40% 限值库列表 + 右 60% 实时曲线预览与同屏编辑工作台 */}
        <div className="ce-lim2-split">
          <aside className="panel ce-lim2-left">
            <div className="ce-lim2-left-head">
              <div className="ce-lim2-left-title">
                <b>标准与自定义限值库</b>
                <span className="ce-lim2-cnt">{visible.length} / {entries.length}</span>
              </div>
              <div className="ce-lim2-search-wrap">
                <input
                  className="ce-lim2-search"
                  aria-label="筛选限值名称"
                  placeholder="搜索标准号或限值名称（如 55032 / Class B / FCC）…"
                  value={filter}
                  onChange={(e) => { setFilter(e.target.value); setLimitRows(200); }}
                />
                {filter && (
                  <button type="button" className="ce-lim2-search-clr" aria-label="清空搜索" onClick={() => setFilter('')}>×</button>
                )}
              </div>
              <div className="ce-lim2-cats" role="tablist" aria-label="限值标准分类">
                {LIMIT_CATS.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    role="tab"
                    aria-selected={limitCat === cat}
                    className={`ce-lim2-cat-btn ${limitCat === cat ? 'is-active' : ''}`}
                    onClick={() => { setLimitCat(cat); setLimitRows(200); }}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            </div>

            <div className="ce-lim2-list">
              {visible.slice(0, limitRows).map((item) => {
                const builtIn = BUILT_IN_LIMITS.includes(item);
                const isSelected = entry?.id === item.id;
                const isA = config.scan.limitA === item.id;
                const isB = config.scan.limitB === item.id;
                const isFav = favSet.has(item.id);
                const hasDual = Boolean(item.avgPoints && item.avgPoints.length > 0);
                return (
                  <div
                    key={item.id}
                    className={`ce-lim2-item ${isSelected ? 'is-selected' : ''}`}
                    onClick={() => edit(item)}
                  >
                    <button
                      type="button"
                      className={`ce-lim2-star ${isFav ? 'is-on' : ''}`}
                      aria-label={isFav ? '取消常用收藏' : '加入常用收藏'}
                      title={isFav ? '取消常用收藏' : '加入常用收藏'}
                      onClick={(e) => { e.stopPropagation(); toggleFavorite(item.id); }}
                    >
                      {isFav ? '★' : '☆'}
                    </button>
                    <div className="ce-lim2-item-main">
                      <div className="ce-lim2-item-top">
                        <span className="ce-lim2-item-name" title={item.name}>{item.name}</span>
                        <span className={`ce-lim-tag is-${item.kind.toLowerCase().replace('+', '-')}`}>{item.kind}</span>
                      </div>
                      <div className="ce-lim2-item-sub">
                        <span>{formatFreqRange(item.points)} · {item.interpolation}</span>
                        <span className={`ce-lim2-src ${builtIn ? '' : 'is-custom'}`}>{builtIn ? '内置' : item.source || '自定义'}</span>
                        {isA && <span className="ce-lim2-badge-a">生效 A</span>}
                        {isB && <span className="ce-lim2-badge-b">生效 B</span>}
                      </div>
                    </div>
                    {isSelected && (
                      <button
                        type="button"
                        className="btn primary tiny ce-lim2-quick-apply"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (hasDual) mount(item, 'both');
                          else if (item.kind === 'AVG') mount(item, 'limitB');
                          else mount(item, 'limitA');
                        }}
                      >
                        {hasDual ? '设为 A+B' : item.kind === 'AVG' ? '设为 LimB' : '设为 LimA'}
                      </button>
                    )}
                  </div>
                );
              })}
              {visible.length > limitRows && (
                <div className="ce-lim2-more">
                  <button type="button" className="btn tiny ghost" onClick={() => setLimitRows((c) => c + 200)}>
                    加载更多（{limitRows} / {visible.length}）
                  </button>
                </div>
              )}
              {visible.length === 0 && (
                <div className="ce-fac-empty">
                  {limitCat === '★ 常用' ? '暂无常用收藏，点击列表左侧星标 ☆ 即可收藏常用标准' : '没有匹配的限值'}
                </div>
              )}
            </div>
          </aside>

          <div className="ce-lim2-right">
            {/* 右上：选中限值标题与一键应用/保存操作栏 */}
            <div className="panel ce-lim2-detail-head">
              <div className="ce-lim2-detail-title">
                <b title={name || '新建自定义限值'}>{name || '新建自定义限值'}</b>
                <span className={`ce-lim-tag ${isBuiltIn ? 'is-builtin' : 'is-custom'}`}>
                  {!entry ? '新建中' : isBuiltIn ? '内置标准' : '自定义'}
                </span>
              </div>
              <div className="ce-lim2-detail-acts">
                {entry && entry.avgPoints && entry.avgPoints.length > 0 && (
                  <button
                    type="button"
                    className="btn primary tiny"
                    disabled={saving}
                    onClick={() => mount(entry, 'both')}
                    title="同时应用到主界面 Limit A (QP) 和 Limit B (AVG)"
                  >
                    设为 A+B
                  </button>
                )}
                <button type="button" className="btn tiny ghost" disabled={saving || kind === 'AVG'} onClick={() => entry ? mount(entry, 'limitA') : void saveDraft('limitA')}>
                  设为 LimA
                </button>
                <button type="button" className="btn tiny ghost" disabled={saving || (kind !== 'AVG' && kind !== 'QP+AVG')} onClick={() => entry ? mount(entry, 'limitB') : void saveDraft('limitB')}>
                  设为 LimB
                </button>
                <span className="ce-tb-sep" aria-hidden="true" />
                <button type="button" className="btn tiny ghost" onClick={() => edit(entry)}>还原</button>
                <button type="button" className="btn tiny ce-dt-add" disabled={saving} onClick={() => void saveDraft()}>
                  {isBuiltIn ? '另存自定义' : '保存修改'}
                </button>
                {entry && !isBuiltIn && (
                  <button type="button" className="btn tiny danger-ghost" onClick={() => {
                    if (window.confirm(`确定删除自定义限值「${entry.name}」吗？`)) remove(entry);
                  }}>删除</button>
                )}
              </div>
            </div>

            {/* 右中：高清矢量实时限值曲线预览 + 叠加当前生效对比 */}
            <div className="panel ce-lim2-chart-card">
              <div className="ce-lim2-card-bar">
                <b>实时限值曲线预览 (dBμV)</b>
                <div className="ce-lim2-chart-tools">
                  <label className="ce-lim2-cmp-chk" title="用浅灰虚线叠加显示当前生效的 Limit A/B，便于直观对比严苛度">
                    <input type="checkbox" checked={compareActive} onChange={(e) => setCompareActive(e.target.checked)} />
                    <span>叠加当前生效对比</span>
                  </label>
                  <div className="ce-lim-axis-seg">
                    {(['LOG', 'LIN'] as const).map((item) => (
                      <button key={item} type="button" className={`ce-lim-axis-btn ${axis === item ? 'is-active' : ''}`} onClick={() => setAxis(item)}>{item}</button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="ce-lim2-chart-wrap">
                <CurvePreview
                  points={points}
                  secondaryPoints={isDualLimit ? previewAvgPoints : undefined}
                  comparePrimary={compareA}
                  compareSecondary={compareB}
                  axis={axis}
                  curveInterpolation={interpolation}
                  factor={false}
                />
              </div>
            </div>

            {/* 右下：元数据 + 同屏并排拐点参数表 */}
            <div className="panel ce-lim2-editor-card">
              <div className="ce-lim2-card-bar">
                <div className="ce-lim2-ed-bar-l">
                  <b>限值拐点参数表</b>
                  {isDualLimit && (
                    <div className="ce-lim-axis-seg" role="group" aria-label="双限值编辑模式">
                      <button
                        type="button"
                        className={`ce-lim-axis-btn ${canUnifiedDual ? 'is-active' : ''}`}
                        disabled={!freqsAligned}
                        title={freqsAligned ? 'QP 与 AVG 共用同一频点列并排编辑' : '当前 QP 与 AVG 拐点频点不同，请使用分频独立编辑'}
                        onClick={() => setSplitDualEdit(false)}
                      >
                        同频三列
                      </button>
                      <button
                        type="button"
                        className={`ce-lim-axis-btn ${!canUnifiedDual ? 'is-active' : ''}`}
                        title="当 QP 和 AVG 拐点频点不同时，可切换为分频独立录入"
                        onClick={() => setSplitDualEdit(true)}
                      >
                        分频独立
                      </button>
                    </div>
                  )}
                  {isDualLimit && !canUnifiedDual && (
                    <div className="ce-lim-curve-tabs" role="tablist" aria-label="双限值曲线切换">
                      <button type="button" role="tab" aria-selected={limitTab === 'QP'} className={`ce-lim-curve-tab is-qp ${limitTab === 'QP' ? 'is-active' : ''}`}
                        onClick={() => { setLimitTab('QP'); setSelected(0); }}>QP / LimA ({points.length}点)</button>
                      <button type="button" role="tab" aria-selected={limitTab === 'AVG'} className={`ce-lim-curve-tab is-avg ${limitTab === 'AVG' ? 'is-active' : ''}`}
                        onClick={() => { setLimitTab('AVG'); setSelected(0); }}>AVG / LimB ({previewAvgPoints.length}点)</button>
                    </div>
                  )}
                </div>
                <div className="ce-lim-grid-acts flex gap-1.5">
                  <button type="button" className="btn tiny ghost" title="复制整张参数表（可直接粘贴到 Excel，亦可在表格内右键操作）" onClick={() => void copyTableText()}>复制表格</button>
                  <button type="button" className="btn tiny ghost" onClick={canUnifiedDual ? addUnifiedRow : addRow}>+ 增行</button>
                  <button
                    type="button"
                    className="btn tiny ghost"
                    disabled={(canUnifiedDual ? rows.length : activeRows.length) <= 1}
                    onClick={canUnifiedDual ? removeUnifiedRow : () => {
                      setActiveRows((prev) => prev.filter((_, index) => index !== selected));
                      setSelected(Math.max(0, Math.min(selected, activeRows.length - 2)));
                    }}
                  >
                    删行
                  </button>
                </div>
              </div>

              <div className="ce-lim2-ed-body">
                <div className="ce-lim2-meta">
                  <label className="field">
                    <span>限值名称 *</span>
                    <input className="sel" value={name} onChange={(e) => setName(e.target.value)} placeholder="输入限值名称" />
                  </label>
                  <div className="ce-lim2-meta-row2">
                    <label className="field">
                      <span>检波器类型</span>
                      <select className="sel" value={kind} onChange={(e) => {
                        const next = e.target.value as CurveEntry['kind'];
                        setKind(next);
                        if (next === 'QP+AVG') {
                          setAvgRows((cur) => cur.some(([f, v]) => f || v) ? cur : rows.map(([f, v]): DraftPoint => [f, v ? String(Number(v) - 10) : '']));
                        } else {
                          setLimitTab('QP');
                        }
                      }}>
                        {LIMIT_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                      </select>
                    </label>
                    <label className="field">
                      <span>坐标插值</span>
                      <select className="sel" value={interpolation} onChange={(e) => setInterpolation(e.target.value as ScaleMode)}>
                        <option value="LOG">LOG 对数</option>
                        <option value="LIN">LIN 线性</option>
                      </select>
                    </label>
                  </div>
                  <div className="ce-lim2-tip">
                    支持 Excel <code>Ctrl+V</code> 粘贴两列（Freq / dB）或三列（Freq / QP / AVG）；阶跃限值可在同一频点录两行。
                  </div>
                  {notice && <output role="status" className="ce-lim2-notice">{notice}</output>}
                </div>

                <div className="ce-lim2-table-wrap">
                  {unifiedTable}
                </div>
              </div>
            </div>
          </div>
        </div>
        {tableContextMenu}
      </section>
    );
  }

  return (
    <section id={factors ? 'view-ceFactors' : 'view-ceLimits'} className="view is-active flex min-h-full flex-col gap-3" data-testid={factors ? 'view-ceFactors' : 'view-ceLimits'}>
      {factors ? (
        <div className="panel ce-fac-slots-bar">
          <div className="ce-fac-slots-left">
            <span className="ce-fac-slots-lbl">5 通道链路槽位</span>
            <div className="ce-fac-slot-pills">{FACTOR_KINDS.map((slot, index) => (
              <button key={slot} className="ce-fac-slot-pill" onClick={onConfigure}>
                <b>{index + 1}.{slot}</b> {config.factors.find((item) => item.id === config.slots[slot])?.name ?? '未装配 · 0 dB'}
              </button>
            ))}</div>
          </div>
          <div className="ce-fac-slots-acts">
            <button className="btn tiny ghost" onClick={onConfigure}>⚙ 在 Configure 修改 5 通道装配</button>
            <button className="btn tiny ghost" disabled title="正式因子重算将在测量链路接入后启用">重算当前迹线与 Mark (New Trace)</button>
          </div>
        </div>
      ) : (
        <div className="panel ce-lim-slots-bar">
          <span className="ce-lim-slots-lbl">当前生效限值</span>
          <div className="ce-lim-slots">{(['limitA', 'limitB'] as const).map((slot) => {
            const active = entries.find((item) => item.id === config.scan[slot]);
            return <div key={slot} className={`ce-lim-slot ${slot === 'limitA' ? 'is-a' : 'is-b'}`}>
              <div className="ce-lim-slot-main"><i className="ce-lim-slot-dot" /><span className="ce-lim-slot-tag">{slot === 'limitA' ? 'Limit A (主限值 / QP)' : 'Limit B (辅助限值 / AVG)'}</span><span className="ce-lim-slot-name">{active?.name ?? '—'}</span></div>
              <button className="ce-lim-slot-btn" disabled={!active} onClick={() => edit(active, slot === 'limitB' ? 'AVG' : 'QP')}>编辑</button>
            </div>;
          })}</div>
        </div>
      )}
      <div className={`panel ce-${scope}-editor-card`}>
        <div className={`ce-${scope}-ed-head`}>
          <div className={`ce-${scope}-ed-title`}><b>{factors ? 'Factor Table 因子表编辑器' : 'LIMIT TABLE 限值表编辑器'}</b>
            {factors ? <span className="ce-fac-ed-hint">选中起始单元格，按 Ctrl+V 粘贴 Excel 频率和 dB 两列</span> : <span className="ce-lim-badge is-new">{entry ? '编辑中' : '新建中'}</span>}
          </div>
          <div className={`ce-${scope}-ed-acts`}>
            <button className="btn tiny ghost" onClick={() => edit()}>{factors ? '+ 新建因子' : '+ 新建限值'}</button>
            {factors && <>
              <input ref={upload} type="file" hidden accept=".csv,.txt,.tsv" onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                void file.text().then((value) => {
                  const imported = parseCurveText(value);
                  const currentKind = kind;
                  edit();
                  setKind(currentKind);
                  setName(file.name.replace(/\.[^.]+$/, ''));
                  if (currentKind === 'LISN') setImportedRows(imported);
                  else setRows(imported);
                }).catch((error: Error) => setNotice(error.message));
              }} />
              <button className="btn tiny ghost" onClick={() => upload.current?.click()}>导入 CSV / TXT</button>
            </>}
            <button className="btn tiny ghost" onClick={() => edit(entry)}>还原</button>
            <button className="btn primary tiny" disabled={saving} onClick={() => void saveDraft()}>{factors ? '保存因子' : '💾 Save 保存限值'}</button>
            {!factors && <>
              <button className="btn tiny ghost" onClick={() => void saveDraft('limitA')}>设为 LimA</button>
              <button className="btn tiny ghost" onClick={() => void saveDraft('limitB')}>设为 LimB</button>
            </>}
          </div>
        </div>
        <div className={`ce-${scope}-ed-body`}>
          <div className={factors ? 'ce-fac-ed-meta' : 'ce-lim-ed-left'}>
            <div className={factors ? "ce-fac-ed-fields" : "grid gap-2 p-1"}>
              <label className="field"><span>{factors ? '因子名称 *' : '限值名称 *'}</span><input className="sel" value={name} list={factors ? 'factor-name-options' : undefined}
                onChange={(e) => setName(e.target.value)} onBlur={() => {
                  if (!factors || entry) return;
                  const match = entries.find((item) => item.kind === kind && item.name.toLowerCase() === name.trim().toLowerCase());
                  if (match && (!rows.some(([f, v]) => f || v) && !phase && !importedRows.length)) edit(match);
                }} placeholder={factors ? '选择已有因子或输入新名称' : '输入限值名称'} /></label>
              {factors && <datalist id="factor-name-options">{entries.filter((item) => item.kind === kind).map((item) => <option key={item.id} value={item.name} />)}</datalist>}
              <label className="field"><span>{factors ? '所属通道 / 类别' : '检波器类型'}</span><select className="sel" value={kind} onChange={(e) => {
                const next = e.target.value as CurveEntry['kind'];
                if (factors && (phase || phases.length) && !window.confirm('切换类别将清空当前相线编辑，是否继续？')) return;
                setKind(next);
                if (!factors) {
                  if (next === 'QP+AVG') {
                    setAvgRows((cur) => cur.some(([f, v]) => f || v) ? cur : rows.map(([f, v]): DraftPoint => [f, v ? String(Number(v) - 10) : '']));
                  } else {
                    setLimitTab('QP');
                  }
                }
                if (factors && (kind === 'LISN' || next === 'LISN') && !(importedRows.length && next !== 'LISN')) {
                  setRows(EMPTY_POINTS); setPhase(null); setPhaseRows({});
                }
                if (factors && importedRows.length && next !== 'LISN') { setRows(importedRows); setImportedRows([]); }
              }}>{(factors ? FACTOR_KINDS : LIMIT_KINDS).map((k) => <option key={k} value={k}>{k === 'QP+AVG' ? 'QP+AVG（设为A用QP / 设为B用AVG）' : k}</option>)}</select></label>
              {isLisn && <>
                <section className="ce-fac-phase-section">
                  <b>已有相线</b>
                  <ul className="ce-fac-phase-list">
                    {phases.length ? phases.map((item) => <li key={item} className={item === phase ? 'is-current' : undefined}>
                      <span className="ce-fac-phase-name">{phaseLabel(item)}</span>
                      <button className="btn tiny ghost" type="button" aria-label={`编辑 ${phaseLabel(item)}`} onClick={() => switchPhase(item)}>编辑</button>
                      <button className="btn tiny danger-ghost" type="button" aria-label={`删除 ${phaseLabel(item)}`} onClick={() => {
                        setPhaseRows((current) => { const next = { ...current }; delete next[item]; return next; });
                        if (phase === item) { setPhase(null); setRows(EMPTY_POINTS); }
                        setNotice('删除将在保存因子后生效。');
                      }}>删除</button>
                    </li>) : <li className="hint">暂无相线</li>}
                  </ul>
                </section>
                <section className="ce-fac-phase-section">
                  <label className="field"><span>新增相线</span>
                    <select className="sel sm" value={phaseChoice} onChange={(e) => setPhaseChoice(e.target.value)}>
                      <option value="">请选择相线</option>
                      {LISN_PHASES.filter((item) => item !== phase && !Object.hasOwn(phaseRows, item)).map((item) => <option key={item} value={item}>{phaseLabel(item)}</option>)}
                      <option value=":custom">手动输入…</option>
                    </select>
                  </label>
                  {phaseChoice === ':custom' && <input aria-label="自定义相线名称" maxLength={40} value={customPhase} onChange={(e) => setCustomPhase(e.target.value)} />}
                  <button type="button" className="btn tiny ghost" disabled={!name.trim() || !phaseChoice}
                    onClick={() => switchPhase(normalizeLisnPhase(phaseChoice === ':custom' ? customPhase : phaseChoice), true)}>添加</button>
                </section>
                <details className="ce-fac-lisn-control">
                  <summary>接收机远控</summary>
                  <label className="ce-fac-lisn-auto"><input type="checkbox" checked={lisnAuto} onChange={(e) => setLisnAuto(e.target.checked)} /> 允许自动控制</label>
                  <label className="field"><span>远控型号</span>
                    <select className="sel sm" value={lisnControl} onChange={(e) => setLisnControl(e.target.value as LisnControl)}>
                      {LISN_CONTROLS.map((model) => <option key={model} value={model}>{model === 'auto' ? '按因子名称识别' : model === 'manual' ? '手动' : model.replace(/^ESH(\d)Z/, 'ESH$1-Z')}</option>)}
                    </select>
                  </label>
                  <p className="hint">远控配置保存在本机。仪器控制在实机阶段启用。</p>
                </details>
              </>}
              {!factors && <label className="field"><span>坐标插值</span><select className="sel" value={interpolation} onChange={(e) => setInterpolation(e.target.value as ScaleMode)}><option value="LOG">LOG 对数</option><option value="LIN">LIN 线性</option></select></label>}
              <div className="ce-lim-ed-tip">{factors ? '支持 Excel 两列粘贴，以及 CSV / TXT 文件导入。' : '阶跃限值可在同一频点录两行。可用 Ctrl+V 批量粘贴两列。'}</div>
              {notice && <output role="status" className="text-amber-800">{notice}</output>}
            </div>
          </div>
          <div className={factors ? 'ce-fac-ed-grid' : 'ce-lim-ed-mid'}>
            {factors && <div className="ce-fac-editing-phase">{isLisn ? phase ? `${Object.hasOwn(phaseRows, phase) ? '编辑' : '新增'} · ${phaseLabel(phase)}` : '相线频点' : '因子频点'}</div>}
            <div className={`ce-${scope}-grid-bar`}>
              {factors ? <>
                <div className="ce-fac-grid-btns"><label className="ce-fac-row-limit">行数 <select className="sel sm"
                  value={rowLimit} onChange={(event) => {
                    const next = Number(event.target.value);
                    if (rows.slice(next).some(([f, v]) => f || v)) { setNotice('所选行数之外还有数据，请清空后再缩减。'); return; }
                    setRows(rows.slice(0, next)); setRowLimit(next);
                  }}><option>50</option><option>100</option><option>200</option></select></label>
                  <button className="btn tiny ghost" disabled={!hasGrid} onClick={() => {
                    try { setRows(draftCurveRows(factorPoints())); setNotice('已按频率升序排列'); }
                    catch (error) { setNotice((error as Error).message); }
                  }}>按频率排序</button>
                  <button type="button" className="btn tiny ghost" disabled={!hasGrid} title="复制因子表数据（可直接粘贴到 Excel，亦可在表格内右键操作）" onClick={() => void copyTableText()}>复制表格</button>
                </div>
                <span className="ce-fac-pt-cnt">{points.length} 点</span>
              </> : <>
                {isDualLimit ? (
                  <div className="ce-lim-curve-tabs" role="tablist" aria-label="双限值曲线切换">
                    <button type="button" role="tab" aria-selected={limitTab === 'QP'} className={`ce-lim-curve-tab is-qp ${limitTab === 'QP' ? 'is-active' : ''}`}
                      onClick={() => { setLimitTab('QP'); setSelected(0); }}>QP / LimA ({points.length}点)</button>
                    <button type="button" role="tab" aria-selected={limitTab === 'AVG'} className={`ce-lim-curve-tab is-avg ${limitTab === 'AVG' ? 'is-active' : ''}`}
                      onClick={() => { setLimitTab('AVG'); setSelected(0); }}>AVG / LimB ({previewAvgPoints.length}点)</button>
                  </div>
                ) : <b>折点数据 ({points.length} 点)</b>}
                <div className="ce-lim-grid-acts flex gap-1">
                  <button className="btn tiny ghost" onClick={addRow}>插行</button>
                  <button className="btn tiny ghost" disabled={activeRows.length <= 1} onClick={() => {
                    setActiveRows((prev) => prev.filter((_, index) => index !== selected));
                    setSelected(Math.max(0, Math.min(selected, activeRows.length - 2)));
                  }}>删行</button>
                </div>
              </>}
            </div>
            {hasGrid ? <div className={factors ? 'ce-fac-grid-scroll' : 'ce-lim-grid-wrap'}>{grid}</div> :
              <p className="hint ce-fac-grid-empty">{importedRows.length ? '先添加相线，再载入刚导入的频点。' : '编辑已有相线，或先添加一条相线再录入频点。'}</p>}
          </div>
          <div className={factors ? 'ce-fac-ed-chart' : 'ce-lim-ed-right'}>
            <div className={`ce-${scope}-chart-bar`}>
              <b>{factors ? '因子曲线实时预览' : '实时限值曲线预览 (dBμV)'}</b>
              <div className="ce-lim-axis-seg">{(['LOG', 'LIN'] as const).map((item) => <button key={item} className={`ce-lim-axis-btn ${axis === item ? 'is-active' : ''}`} onClick={() => setAxis(item)}>{item}</button>)}</div>
            </div>
            <div className={`ce-${scope}-chart-wrap min-h-[180px]`}><CurvePreview points={points} secondaryPoints={isDualLimit ? previewAvgPoints : undefined} axis={axis} factor={factors} /></div>
          </div>
        </div>
      </div>
      <div className={`panel ce-${scope}-lib-card`}>
        <div className={`ce-${scope}-lib-head`}>
          <b>{factors ? '因子库列表' : '标准与导入限值库'} ({entries.length} 条)</b>
          <div className={`ce-${scope}-lib-tools`}>
            <input className="ce-fac-search" aria-label="搜索名称" placeholder={factors ? '搜索因子名称…' : '筛选限值名称…'} value={filter} onChange={(e) => { setFilter(e.target.value); setLimitRows(200); }} />
            <div className="ce-lim-pills">{['全部', ...(factors ? FACTOR_KINDS : LIMIT_KINDS)].map((item) => <button key={item} className={`ce-lim-pill ${group === item ? 'is-active' : ''}`} onClick={() => { setGroup(item); setLimitRows(200); }}>{item}</button>)}</div>
            {!factors && <div className="ce-lim-pills">{['全部', '内置标准', '自定义'].map((item) => <button key={item} className={`ce-lim-pill ${origin === item ? 'is-active' : ''}`} onClick={() => { setOrigin(item); setLimitRows(200); }}>{item}</button>)}</div>}
          </div>
        </div>
        <div className={factors ? 'ce-fac-lib-scroll' : 'ce-lim-lib-wrap'}>
          <table className="ce-config-tbl">
            <thead><tr>{(factors ? ['装配状态', '因子名称', '类别', '适用线', '频点数', '更新时间', '操作'] : ['名称', '检波器', '插值', '来源', '关键折点', '操作']).map((label) => <th key={label}>{label}</th>)}</tr></thead>
            <tbody>{(factors ? visible : visible.slice(0, limitRows)).map((item) => {
              const mounted = Object.values(config.slots).includes(item.id);
              const builtIn = !factors && BUILT_IN_LIMITS.includes(item);
              return <tr key={item.id}>
                {factors ? <><td>{mounted ? '已装配' : '未装配'}</td><td><b>{item.name}</b></td><td>{item.category || item.kind}</td><td>{item.linePoints ? Object.keys(item.linePoints).map(phaseLabel).join(' / ') : item.phase || '通用（单因子）'}</td><td>{item.linePoints ? Object.values(item.linePoints).reduce((count, phase) => count + phase.length, 0) : item.points.length}</td><td>{item.updatedAt || '—'}</td></> :
                  <><td><b>{item.name}</b></td><td><span className={`ce-lim-tag is-${item.kind.toLowerCase().replace('+', '-')}`}>{item.kind}</span></td><td>{item.interpolation}</td><td><span className={`ce-lim-tag ${builtIn ? 'is-builtin' : 'is-custom'}`}>{builtIn ? '内置标准' : item.source || '自定义'}</span></td><td className="ce-lim-pts-mono">{item.avgPoints && item.avgPoints.length > 0 ? <div className="ce-lim-pts-dual"><span className="is-qp"><b>QP</b>{item.points.slice(0, 5).map(([f, v]) => `${f}:${v}`).join(' → ')}</span><span className="is-avg"><b>AVG</b>{item.avgPoints.slice(0, 5).map(([f, v]) => `${f}:${v}`).join(' → ')}</span></div> : item.points.slice(0, 6).map(([f, v]) => `${f}:${v}`).join(' → ')}</td></>}
                <td className="row-acts">
                  <button className="btn tiny ghost" onClick={() => edit(item)}>{builtIn ? '编辑/另存' : '编辑'}</button>
                  {factors ? <button className="btn tiny ghost" onClick={() => mount(item)}>{mounted ? '卸下槽位' : '装入槽位'}</button> : <>
                    {item.avgPoints && item.avgPoints.length > 0 && (
                      <button className="btn tiny ghost" aria-pressed={config.scan.limitA === item.id && config.scan.limitB === item.id} onClick={() => mount(item, 'both')} title="同时设为 Limit A (QP) 和 Limit B (AVG)">设为A+B</button>
                    )}
                    <button className="btn tiny ghost" aria-pressed={config.scan.limitA === item.id} disabled={item.kind === 'AVG'} onClick={() => mount(item, 'limitA')}>设为LimA</button>
                    <button className="btn tiny ghost" aria-pressed={config.scan.limitB === item.id} disabled={item.kind !== 'AVG' && item.kind !== 'QP+AVG'} onClick={() => mount(item, 'limitB')}>设为LimB</button>
                  </>}
                  {!builtIn && <button className="btn tiny ghost" onClick={() => remove(item)}>删除</button>}
                </td>
              </tr>;
            })}{!factors && visible.length > limitRows && <tr><td colSpan={6}>
              <button className="btn tiny ghost" onClick={() => setLimitRows((count) => count + 200)}>显示更多（{limitRows} / {visible.length}）</button>
            </td></tr>}{visible.length === 0 && <tr><td colSpan={factors ? 7 : 6} className="ce-fac-empty">{factors ? '暂无添加因子（当前按 0 dB 计算）' : '没有匹配的限值'}</td></tr>}</tbody>
          </table>
        </div>
      </div>
      {tableContextMenu}
    </section>
  );
}
