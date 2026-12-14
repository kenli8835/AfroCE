import type { LimitSpec, MarkerRecord, SweepDataset } from '../domain/types';

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateCurve(curve: unknown, field: string): void {
  if (!curve || typeof curve !== 'object' || Array.isArray(curve)) {
    throw new Error(`限值定义 limitSpec.${field} 损坏（不是有效对象）`);
  }
  const c = curve as Record<string, unknown>;
  if (typeof c.id !== 'string' || !c.id.trim() || typeof c.name !== 'string') {
    throw new Error(`限值定义 limitSpec.${field} 缺少有效的 id 或 name`);
  }
  if (!Array.isArray(c.segments)) {
    throw new Error(`限值定义 limitSpec.${field}.segments 损坏`);
  }
  for (let i = 0; i < c.segments.length; i += 1) {
    const seg = c.segments[i];
    if (!seg || typeof seg !== 'object' || Array.isArray(seg)) {
      throw new Error(`限值定义 limitSpec.${field}.segments[${i}] 损坏（包含空项或非对象）`);
    }
    const s = seg as Record<string, unknown>;
    if (!isFiniteNum(s.f0Hz) || s.f0Hz <= 0 || !isFiniteNum(s.f1Hz) || s.f1Hz < s.f0Hz) {
      throw new Error(`限值定义 limitSpec.${field}.segments[${i}] 频率范围无效`);
    }
    if (!isFiniteNum(s.val0) || !isFiniteNum(s.val1)) {
      throw new Error(`限值定义 limitSpec.${field}.segments[${i}] 限值数值无效`);
    }
    if (s.interp !== 'LOG' && s.interp !== 'LIN') {
      throw new Error(`限值定义 limitSpec.${field}.segments[${i}] 插值方式无效`);
    }
  }
}

export function validateLimitSpecSnapshot(raw: unknown): LimitSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('历史波形快照的 limitSpec 损坏（不是有效对象）');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !obj.id.trim()) {
    throw new Error('历史波形快照的 limitSpec.id 缺失或无效');
  }
  if (!Array.isArray(obj.segments)) {
    throw new Error('历史波形快照的 limitSpec.segments 损坏（不是数组）');
  }
  for (let i = 0; i < obj.segments.length; i += 1) {
    const seg = obj.segments[i];
    if (!seg || typeof seg !== 'object' || Array.isArray(seg)) {
      throw new Error(`历史波形快照的 limitSpec.segments[${i}] 损坏（包含空项或非对象）`);
    }
    const s = seg as Record<string, unknown>;
    if (!isFiniteNum(s.f0Hz) || s.f0Hz <= 0 || !isFiniteNum(s.f1Hz) || s.f1Hz < s.f0Hz) {
      throw new Error(`历史波形快照的 limitSpec.segments[${i}] 频率范围无效`);
    }
    if (
      !isFiniteNum(s.limitA0) ||
      !isFiniteNum(s.limitA1) ||
      !isFiniteNum(s.limitB0) ||
      !isFiniteNum(s.limitB1)
    ) {
      throw new Error(`历史波形快照的 limitSpec.segments[${i}] 限值数值无效`);
    }
    if (s.interp !== 'LOG' && s.interp !== 'LIN') {
      throw new Error(`历史波形快照的 limitSpec.segments[${i}] 插值方式无效`);
    }
  }
  if (obj.curveA !== undefined && obj.curveA !== null) {
    validateCurve(obj.curveA, 'curveA');
  }
  if (obj.curveB !== undefined && obj.curveB !== null) {
    validateCurve(obj.curveB, 'curveB');
  }
  return raw as LimitSpec;
}

export function validateMarkersSnapshot(raw: unknown, pointCount: number): readonly MarkerRecord[] {
  if (!Array.isArray(raw)) {
    throw new Error('历史波形快照的 markers 损坏（不是数组）');
  }
  for (let i = 0; i < raw.length; i += 1) {
    const mk = raw[i];
    if (!mk || typeof mk !== 'object' || Array.isArray(mk)) {
      throw new Error(`历史波形快照的 markers[${i}] 损坏`);
    }
    const m = mk as Record<string, unknown>;
    if (
      typeof m.rawIndex !== 'number' ||
      !Number.isInteger(m.rawIndex) ||
      m.rawIndex < 0 ||
      m.rawIndex >= pointCount
    ) {
      throw new Error(`历史波形快照的 markers[${i}].rawIndex 越界或无效`);
    }
    if (!isFiniteNum(m.freqHz) || m.freqHz <= 0) {
      throw new Error(`历史波形快照的 markers[${i}].freqHz 无效`);
    }
    if (m.detector !== undefined && m.detector !== null) {
      if (m.detector !== 'PK' && m.detector !== 'AVG' && m.detector !== 'QP') {
        throw new Error(`历史波形快照的 markers[${i}].detector 无效`);
      }
    }
  }
  return raw as readonly MarkerRecord[];
}

/**
 * 将 SweepDataset 的 [0..count) 切片编码为连续 little-endian float64 base64。
 * 通道顺序：freqHz, pk, avg, qp（各 count 个 float64），保留 NaN 缺失值与 IEEE-754 原始精度。
 */
export function encodeSweepSliceToBase64(dataset: SweepDataset, count: number): string {
  const n = Math.max(0, Math.min(count, dataset.length));
  if (n === 0) return '';

  const bytes = new Uint8Array(n * 4 * 8);
  const view = new DataView(bytes.buffer);
  const pkOff = n * 8;
  const avgOff = n * 16;
  const qpOff = n * 24;

  for (let i = 0; i < n; i += 1) {
    view.setFloat64(i * 8, dataset.freqHz[i] ?? Number.NaN, true);
    view.setFloat64(pkOff + i * 8, dataset.pk[i] ?? Number.NaN, true);
    view.setFloat64(avgOff + i * 8, dataset.avg[i] ?? Number.NaN, true);
    view.setFloat64(qpOff + i * 8, dataset.qp[i] ?? Number.NaN, true);
  }

  // 分块转 binary string 避免 20,000 点（640 KB）触发 Function.apply 参数长度限制
  const CHUNK = 0x8000;
  let binary = '';
  for (let off = 0; off < bytes.length; off += CHUNK) {
    const sub = bytes.subarray(off, Math.min(off + CHUNK, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

/**
 * 从后端返回的 float64 LE base64 字符串无损还原 SweepDataset。
 */
export function decodeBase64ToSweepDataset(traceB64: string, pointCount: number): SweepDataset {
  const n = Math.max(0, pointCount);
  if (n === 0 || !traceB64) {
    return {
      length: 0,
      freqHz: new Float64Array(0),
      pk: new Float64Array(0),
      avg: new Float64Array(0),
      qp: new Float64Array(0),
    };
  }

  const binary = atob(traceB64);
  const expectedBytes = n * 4 * 8;
  if (binary.length !== expectedBytes) {
    throw new Error(
      `波形数据长度异常：期望 ${expectedBytes} 字节（${n} 点），实际 ${binary.length} 字节`,
    );
  }

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const freqHz = new Float64Array(n);
  const pk = new Float64Array(n);
  const avg = new Float64Array(n);
  const qp = new Float64Array(n);

  const pkOff = n * 8;
  const avgOff = n * 16;
  const qpOff = n * 24;

  for (let i = 0; i < n; i += 1) {
    freqHz[i] = view.getFloat64(i * 8, true);
    pk[i] = view.getFloat64(pkOff + i * 8, true);
    avg[i] = view.getFloat64(avgOff + i * 8, true);
    qp[i] = view.getFloat64(qpOff + i * 8, true);
  }

  return { length: n, freqHz, pk, avg, qp };
}
