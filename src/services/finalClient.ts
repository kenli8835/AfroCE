import type { Detector, LimitSpec, MarkerRecord } from '../domain/types';

export type FinalDetectorMode = 'qp_avg' | 'qp' | 'avg';
export type FinalPointStatus = 'pending' | 'measuring' | 'completed' | 'failed' | 'cancelled';
export type FinalTaskStatus =
  | 'running'
  | 'completed'
  | 'partial_failed'
  | 'cancelled'
  | 'failed';

export interface FinalPointInputDto {
  readonly markerId: string;
  readonly rawIndex: number;
  readonly freqHz: number;
  readonly prescanDetector: Detector;
  readonly prescanReadingDb: number;
  readonly prescanLimitDb: number | null;
  readonly prescanMarginDb: number | null;
  readonly prescanPass: boolean | null;
  readonly prescanPickMode: string;
}

export interface PrescanSnapshotInputDto {
  readonly pointCount: number;
  readonly totalPoints: number;
  readonly prescanStatus: string;
  readonly limitSpec: LimitSpec;
  readonly markers: readonly MarkerRecord[];
  readonly factorLine?: string;
  readonly traceB64?: string;
}

export interface PrescanWaveformMetaDto {
  readonly pointCount: number;
  readonly totalPoints: number;
  readonly prescanStatus: string;
  readonly prescanComplete: boolean;
  readonly hasPk: boolean;
  readonly hasAvg: boolean;
  readonly hasQp: boolean;
  readonly storedBytes: number;
}

export interface CreateFinalTaskPayload {
  readonly sourceMode: 'offline' | 'service' | 'archive';
  readonly prescanTaskId?: string | null;
  readonly detectors: FinalDetectorMode;
  readonly limitAName: string;
  readonly limitBName: string;
  readonly points: readonly FinalPointInputDto[];
  readonly failIndices?: readonly number[];
  readonly stepDelayMs?: number;
  readonly prescanSnapshot?: PrescanSnapshotInputDto;
  readonly retestLimitSpec?: LimitSpec;
}

export interface FinalPointResultDto {
  readonly markerId: string;
  readonly rawIndex: number;
  readonly freqHz: number;
  readonly isSimulated: boolean;
  readonly prescanDetector: Detector;
  readonly prescanReadingDb: number;
  readonly prescanLimitDb: number | null;
  readonly prescanMarginDb: number | null;
  readonly prescanPass: boolean | null;
  readonly prescanPickMode: string;
  readonly status: FinalPointStatus;
  readonly qpDb: number | null;
  readonly qpLimitDb: number | null;
  readonly qpMarginDb: number | null;
  readonly qpPass: boolean | null;
  readonly avgDb: number | null;
  readonly avgLimitDb: number | null;
  readonly avgMarginDb: number | null;
  readonly avgPass: boolean | null;
  readonly error: string | null;
  readonly measuredAt: number | null;
}

export interface FinalTaskSnapshotDto {
  readonly apiVersion: string;
  readonly taskId: string;
  readonly isSimulated: boolean;
  readonly modeLabel: string;
  readonly sourceMode: 'offline' | 'service';
  readonly prescanTaskId: string | null;
  readonly detectors: FinalDetectorMode;
  readonly status: FinalTaskStatus;
  readonly totalPoints: number;
  readonly completedPoints: number;
  readonly failedPoints: number;
  readonly limitAName: string;
  readonly limitBName: string;
  readonly results: readonly FinalPointResultDto[];
  readonly createdAt: number;
  readonly finishedAt: number | null;
}

export interface EutEnvironment {
  readonly formatName: string;
  readonly voltage: string;
  readonly operator: string;
  readonly site: string;
  readonly temp: string;
  readonly humidity: string;
  readonly airPress: string;
}

export interface SaveSimRecordPayload {
  readonly idempotencyKey: string;
  readonly sourceMode: 'offline' | 'service' | 'archive';
  readonly prescanTaskId?: string | null;
  readonly finalTaskId: string;
  readonly detectors: FinalDetectorMode;
  readonly finalStatus: FinalTaskStatus;
  readonly eutCustomer?: string;
  readonly eutEnvironment?: EutEnvironment;
  readonly eutProduct: string;
  readonly eutModel: string;
  readonly eutLine: string;
  readonly eutNote: string;
  readonly limitAName: string;
  readonly limitBName: string;
  readonly points: readonly FinalPointResultDto[];
}

export interface SavedSimRecordSummaryDto {
  readonly recordId: string;
  readonly idempotencyKey: string;
  readonly isSimulated: boolean;
  readonly modeLabel: string;
  readonly sourceMode: 'offline' | 'service';
  readonly prescanTaskId: string | null;
  readonly finalTaskId: string;
  readonly detectors: FinalDetectorMode;
  readonly finalStatus: FinalTaskStatus;
  readonly eutCustomer?: string;
  readonly eutProduct: string;
  readonly eutModel: string;
  readonly eutLine: string;
  readonly limitAName: string;
  readonly limitBName: string;
  readonly totalPoints: number;
  readonly completedPoints: number;
  readonly failedPoints: number;
  readonly createdAt: string;
  readonly hasWaveform?: boolean;
  readonly waveformMeta?: PrescanWaveformMetaDto | null;
}

export interface SimRecordWaveformDto {
  readonly apiVersion: string;
  readonly recordId: string;
  readonly isSimulated: boolean;
  readonly modeLabel: string;
  readonly sourceMode: 'offline' | 'service';
  readonly prescanTaskId: string | null;
  readonly finalTaskId: string;
  readonly pointCount: number;
  readonly totalPoints: number;
  readonly prescanStatus: string;
  readonly prescanComplete: boolean;
  readonly hasPk: boolean;
  readonly hasAvg: boolean;
  readonly hasQp: boolean;
  readonly storedBytes: number;
  readonly encoding: string;
  readonly traceB64: string;
  readonly limitSpec: LimitSpec;
  readonly markers: readonly MarkerRecord[];
}

export interface SavedSimRecordDetailDto extends SavedSimRecordSummaryDto {
  readonly eutEnvironment?: EutEnvironment;
  readonly eutNote: string;
  readonly points: readonly FinalPointResultDto[];
}

export interface SaveSimRecordResponseDto {
  readonly apiVersion: string;
  readonly isSimulated: boolean;
  readonly duplicate: boolean;
  readonly classifiedPath?: string;
  readonly record: SavedSimRecordDetailDto;
}

async function readErrorMessage(resp: Response, fallback: string): Promise<string> {
  try {
    const body = (await resp.json()) as { detail?: string };
    if (body.detail) return body.detail;
  } catch {
    // ignore non-json body
  }
  return `${fallback}（HTTP ${resp.status}）`;
}

export async function createFinalTask(
  payload: CreateFinalTaskPayload,
): Promise<FinalTaskSnapshotDto> {
  const resp = await fetch('./api/v1/final-tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '启动模拟终测失败'));
  }
  return (await resp.json()) as FinalTaskSnapshotDto;
}

export async function getFinalTask(taskId: string): Promise<FinalTaskSnapshotDto> {
  const resp = await fetch(`./api/v1/final-tasks/${encodeURIComponent(taskId)}`);
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '查询模拟终测状态失败'));
  }
  return (await resp.json()) as FinalTaskSnapshotDto;
}

export async function cancelFinalTask(taskId: string): Promise<FinalTaskSnapshotDto> {
  const resp = await fetch(`./api/v1/final-tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: 'POST',
  });
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '取消模拟终测失败'));
  }
  return (await resp.json()) as FinalTaskSnapshotDto;
}

export async function saveSimRecord(
  payload: SaveSimRecordPayload,
): Promise<SaveSimRecordResponseDto> {
  const resp = await fetch('./api/v1/sim-records', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '保存模拟记录失败'));
  }
  return (await resp.json()) as SaveSimRecordResponseDto;
}

export async function listSimRecords(limit = 50): Promise<readonly SavedSimRecordSummaryDto[]> {
  const resp = await fetch(`./api/v1/sim-records?limit=${limit}`);
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '读取模拟记录列表失败'));
  }
  const body = (await resp.json()) as { records: SavedSimRecordSummaryDto[] };
  return body.records;
}

export async function getSimRecord(recordId: string): Promise<SavedSimRecordDetailDto> {
  const resp = await fetch(`./api/v1/sim-records/${encodeURIComponent(recordId)}`);
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, '读取模拟记录详情失败'));
  }
  return (await resp.json()) as SavedSimRecordDetailDto;
}
