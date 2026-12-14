import { resolveArchiveLimitSpec } from '../domain/limits';
import type {
  Detector,
  LimitSpec,
  MarkerRecord,
  SweepDataset,
  Viewport,
} from '../domain/types';

export interface ParsedArchiveMarkerDto {
  readonly finalQp: boolean;
  readonly overload: boolean;
  readonly readingAvailable: boolean;
  readonly limitAvailable: boolean;
  readonly validReading: boolean;
  readonly targetFreqHz?: number | null;
  readonly id: string;
  readonly rawIndex: number;
  readonly freqHz: number;
  readonly detector: Detector;
  readonly readingDb: number;
  readonly limitDb: number;
  readonly limitSlot: 'A' | 'B';
  readonly marginDb: number;
  readonly pass: boolean;
  readonly rawDb: number | null;
  readonly factorDb: number | null;
  readonly remark: string;
  readonly checked?: boolean | null;
}

export interface UsedFactorEntry {
  readonly kind: string;
  readonly id: string;
  readonly name: string;
}

export interface ParsedArchiveRecordDto {
  readonly archivePlaceholder?: boolean;
  readonly scanComplete: boolean | null;
  readonly channelsComplete: boolean;
  readonly mergedEvidenceComplete: boolean;
  readonly recordIndex: number;
  readonly libraryId?: string | null;
  readonly seqNo: number;
  readonly line: string;
  readonly customer: string;
  readonly product: string;
  readonly model: string;
  readonly testDate: string;
  readonly temp?: string;
  readonly humidity?: string;
  readonly airPress?: string;
  readonly operator?: string;
  readonly site?: string;
  readonly voltage?: string;
  readonly formatName?: string;
  readonly note?: string;
  readonly verdict: string;
  readonly limitId: string;
  readonly limitBId: string;
  readonly limitAName: string;
  readonly limitBName: string;
  readonly limitAPoints?: ReadonlyArray<readonly number[]>;
  readonly limitAInterp?: string;
  readonly limitBPoints?: ReadonlyArray<readonly number[]>;
  readonly limitBInterp?: string;
  readonly traceFormat: string;
  readonly pointCount: number;
  readonly hasPk: boolean;
  readonly hasAvg: boolean;
  readonly hasQp: boolean;
  readonly freqHz: readonly number[];
  readonly pk: ReadonlyArray<number | null>;
  readonly avg: ReadonlyArray<number | null>;
  readonly qp: ReadonlyArray<number | null>;
  readonly factorDb?: ReadonlyArray<number | null>;
  readonly activeSlots?: Readonly<Record<string, string>>;
  readonly usedFactors?: readonly UsedFactorEntry[];
  readonly marks: readonly ParsedArchiveMarkerDto[];
}

export interface ParsedArchiveResponseDto {
  readonly apiVersion: string;
  readonly readOnly: boolean;
  readonly fileName: string;
  readonly archiveFormat: string;
  readonly customer: string;
  readonly testDate: string;
  readonly recordCount: number;
  readonly records: readonly ParsedArchiveRecordDto[];
}

export interface LoadedArchiveRecord {
  readonly archivePlaceholder?: boolean;
  readonly scanComplete: boolean | null;
  readonly channelsComplete: boolean;
  readonly mergedEvidenceComplete: boolean;
  readonly recordIndex: number;
  readonly libraryId?: string | null;
  readonly seqNo: number;
  readonly line: string;
  readonly customer: string;
  readonly product: string;
  readonly model: string;
  readonly testDate: string;
  readonly temp: string;
  readonly humidity: string;
  readonly airPress: string;
  readonly operator: string;
  readonly site: string;
  readonly voltage: string;
  readonly formatName: string;
  readonly note: string;
  readonly verdict: string;
  readonly traceFormat: string;
  readonly pointCount: number;
  readonly hasPk: boolean;
  readonly hasAvg: boolean;
  readonly hasQp: boolean;
  readonly dataset: SweepDataset;
  readonly factorDb: Float64Array | null;
  readonly activeSlots: Readonly<Record<string, string>>;
  readonly usedFactors: readonly UsedFactorEntry[];
  readonly limitSpec: LimitSpec;
  readonly defaultViewport: Viewport;
  readonly savedMarkers: readonly MarkerRecord[];
}

export interface LoadedArchiveBundle {
  readonly fileName: string;
  readonly archiveFormat: string;
  readonly customer: string;
  readonly testDate: string;
  readonly loadMs: number;
  readonly records: readonly LoadedArchiveRecord[];
  readonly directory?: readonly ArchiveDirectoryEntry[];
}

export interface ArchiveDirectoryEntry {
  readonly libraryId: string;
  readonly seqNo: number;
  readonly line: string;
}

function toFloat64WithNaN(src: ReadonlyArray<number | null>): Float64Array {
  const out = new Float64Array(src.length);
  for (let i = 0; i < src.length; i += 1) {
    const v = src[i];
    out[i] = v === null || v === undefined || !Number.isFinite(v) ? Number.NaN : v;
  }
  return out;
}

export async function parseArchiveFile(file: File): Promise<LoadedArchiveBundle> {
  const t0 = performance.now();
  const text = await file.text();
  const query = new URLSearchParams({ filename: file.name });
  const resp = await fetch(`./api/v1/archives/parse?${query.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: text,
  });

  if (!resp.ok) {
    let detail = `旧档解析失败（HTTP ${resp.status}）`;
    try {
      const err = (await resp.json()) as { detail?: string };
      if (err.detail) detail = err.detail;
    } catch {
      // ignore non-json error
    }
    throw new Error(detail);
  }

  const dto = (await resp.json()) as ParsedArchiveResponseDto;
  return loadArchiveDto(dto, file.name, t0);
}

export function loadArchiveDto(dto: ParsedArchiveResponseDto, fileName: string, start: number): LoadedArchiveBundle {
  const records: LoadedArchiveRecord[] = dto.records.map((rec) => {
    const freqHz = Float64Array.from(rec.freqHz);
    const limitSpec = resolveArchiveLimitSpec({
      limitId: rec.limitId,
      limitBId: rec.limitBId,
      limitAName: rec.limitAName,
      limitBName: rec.limitBName,
      limitAPoints: rec.limitAPoints,
      limitAInterp: rec.limitAInterp,
      limitBPoints: rec.limitBPoints,
      limitBInterp: rec.limitBInterp,
    });
    let fMinHz = freqHz[0] ?? 150_000;
    let fMaxHz = freqHz[freqHz.length - 1] ?? 30_000_000;
    for (const seg of [...(limitSpec.curveA?.segments ?? []), ...(limitSpec.curveB?.segments ?? [])]) {
      if (Number.isFinite(seg.f0Hz) && seg.f0Hz > 0) fMinHz = Math.min(fMinHz, seg.f0Hz);
      if (Number.isFinite(seg.f1Hz) && seg.f1Hz > 0) fMaxHz = Math.max(fMaxHz, seg.f1Hz);
    }
    const savedMarkers: MarkerRecord[] = rec.marks.map((mk) => ({
      id: mk.id,
      rawIndex: mk.rawIndex,
      freqHz: mk.freqHz,
      ...(mk.targetFreqHz == null ? {} : { targetFreqHz: mk.targetFreqHz }),
      detector: mk.detector,
      finalQp: mk.finalQp,
      overload: mk.overload,
      readingDb: mk.readingAvailable ? mk.readingDb : NaN,
      limitDb: mk.limitAvailable ? mk.limitDb : NaN,
      limitSlot: mk.limitSlot,
      marginDb: mk.validReading ? mk.marginDb : NaN,
      pass: mk.pass,
      pickMode: 'archive',
      rawDb: mk.rawDb,
      factorDb: mk.factorDb,
      remark: mk.remark,
      ...(mk.checked == null ? {} : { archiveChecked: mk.checked }),
    }));

    return {
      recordIndex: rec.recordIndex,
      libraryId: rec.libraryId ?? null,
      seqNo: rec.seqNo,
      line: rec.line,
      customer: rec.customer || dto.customer || '',
      product: rec.product || '',
      model: rec.model || '',
      testDate: rec.testDate || dto.testDate || '',
      archivePlaceholder: rec.archivePlaceholder === true,
      temp: rec.temp || '',
      humidity: rec.humidity || '',
      airPress: rec.airPress || '',
      operator: rec.operator || '',
      site: rec.site || '',
      voltage: rec.voltage || '',
      formatName: rec.formatName || '',
      note: rec.note || '',
      verdict: rec.verdict,
      scanComplete: rec.scanComplete,
      channelsComplete: rec.channelsComplete,
      mergedEvidenceComplete: rec.mergedEvidenceComplete,
      traceFormat: rec.traceFormat,
      pointCount: rec.pointCount,
      hasPk: rec.hasPk,
      hasAvg: rec.hasAvg,
      hasQp: rec.hasQp,
      dataset: {
        length: rec.freqHz.length,
        freqHz,
        pk: toFloat64WithNaN(rec.pk),
        avg: toFloat64WithNaN(rec.avg),
        qp: toFloat64WithNaN(rec.qp),
      },
      factorDb: rec.factorDb && rec.factorDb.length === rec.freqHz.length ? toFloat64WithNaN(rec.factorDb) : null,
      activeSlots: rec.activeSlots ? { ...rec.activeSlots } : {},
      usedFactors: rec.usedFactors ? [...rec.usedFactors] : [],
      limitSpec,
      defaultViewport: {
        fMinHz,
        fMaxHz: fMaxHz > fMinHz ? fMaxHz : fMinHz * 1.02,
        yMinDb: 0,
        yMaxDb: 80,
      },
      savedMarkers,
    };
  });

  return {
    fileName: dto.fileName || fileName,
    archiveFormat: dto.archiveFormat,
    customer: dto.customer,
    testDate: dto.testDate,
    loadMs: Math.round((performance.now() - start) * 100) / 100,
    records,
  };
}
