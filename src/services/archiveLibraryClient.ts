import { loadArchiveDto, type ArchiveDirectoryEntry, type ParsedArchiveResponseDto } from './archiveClient';

export type ArchiveSource = 'local' | 'paradox';
export type ArchiveFormat = 'pdf' | 'docx' | 'xlsx' | 'txt' | 'csv' | 'png' | 'json';
export interface ArchiveListRecord {
  id: string;
  filename: string;
  customer: string;
  testDate: string;
  seqNo: number;
  product: string;
  model: string;
  line: string;
  note: string;
  limitAName: string;
  limitId: string;
  verdict: string;
  worstMargin: number | null;
  simulated: boolean;
  archivePlaceholder?: boolean;
  archiveId?: string;
}

const base = './api/v1/archive-library';

async function fetchArchive(path: string, init?: RequestInit) {
  const response = await fetch(base + path, init);
  if (response.ok) return response;
  const error = await response.json().catch(() => null) as { detail?: unknown } | null;
  throw new Error(typeof error?.detail === 'string' ? error.detail : `档案操作失败（HTTP ${response.status}）`);
}

function json(body: object): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

let localSync: Promise<{ imported: number; skipped: number; failed: number }> | undefined;

export function syncLocalArchives() {
  localSync ??= fetchArchive('/sync-local', { method: 'POST' })
    .then((response) => response.json())
    .finally(() => { localSync = undefined; });
  return localSync;
}

export async function listArchiveRecords(source: ArchiveSource, deleted: boolean): Promise<ArchiveListRecord[]> {
  return (await fetchArchive(`?source=${source}&deleted=${deleted}`)).json() as Promise<ArchiveListRecord[]>;
}

export async function importLibraryFile(file: File) {
  const query = new URLSearchParams({ filename: file.name, kind: /\.db$/i.test(file.name) ? 'db' : 'json' });
  const response = await fetchArchive(`/import?${query}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
  });
  return response.json() as Promise<{ imported: number; skipped: number }>;
}

export async function loadLibraryRecord(id: string, signal?: AbortSignal) {
  const start = performance.now();
  const response = await fetchArchive(`/${id}`, { signal });
  return loadArchiveDto(await response.json() as ParsedArchiveResponseDto, '', start);
}

export async function changeArchiveRecords(action: 'edit' | 'merge' | 'delete' | 'restore', ids: string[], updates = {}) {
  const response = await fetchArchive('/batch', json({ action, ids, ...updates }));
  return response.json() as Promise<{ affected: number; id: string | null }>;
}

export interface NewArchive {
  id: string;
  name: string;
  customer: string;
  date: string;
  nextSeqNo: number;
  filePath?: string;
}

export async function listArchiveCustomers(signal: AbortSignal): Promise<string[]> {
  return (await fetchArchive('/customers', { signal })).json() as Promise<string[]>;
}

export async function createLibraryRecord(customer: string, date: string) {
  const response = await fetchArchive('/new', json({ customer, date }));
  return response.json() as Promise<NewArchive>;
}

export async function exportLibraryRecords(ids: string[], format: ArchiveFormat) {
  const response = await fetchArchive(`/export?format=${format}`, json({ ids }));
  return response.blob();
}

export async function exportOpenedArchive(file: File, index: number, format: ArchiveFormat) {
  const query = new URLSearchParams({ index: String(index), format });
  const response = await fetchArchive(`/export-open?${query}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
  });
  return response.blob();
}

export async function ensureLibraryCopy(file: File, index: number): Promise<string> {
  const query = new URLSearchParams({ filename: file.name, kind: 'json', edit_index: String(index) });
  const response = await fetchArchive(`/import?${query}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
  });
  const { recordIds } = await response.json() as { recordIds: string[] };
  const id = recordIds[0];
  if (!id) throw new Error('旧档没有可编辑的记录');
  return id;
}

export async function saveLibraryRevision(id: string, revision: object) {
  const response = await fetchArchive(`/${id}`, { ...json(revision), method: 'PATCH' });
  return response.json() as Promise<{ verdict: string }>;
}

export async function saveLibraryWaveform(
  id: string,
  payload: {
    freqHz: number[];
    pk: (number | null)[];
    avg: (number | null)[];
    qp?: (number | null)[];
    factorDb?: (number | null)[];
    activeSlots?: Record<string, string>;
    usedFactors?: Array<{ kind: string; id: string; name: string }>;
    markers: object[];
    asNew?: boolean;
  },
) {
  const response = await fetchArchive(`/${id}/waveform`, { ...json(payload), method: 'PATCH' });
  return response.json() as Promise<{ id: string; seqNo: number; verdict: string }>;
}

export async function loadArchiveSession(id: string, selected?: string) {
  const start = performance.now();
  const query = new URLSearchParams({ compact: 'true' });
  if (selected) query.set('selected', selected);
  const response = await fetchArchive(`/${id}/session?${query}`);
  const dto = await response.json() as ParsedArchiveResponseDto & {
    nextSeqNo?: number | null; archiveId?: string | null; directory?: readonly ArchiveDirectoryEntry[];
  };
  return { ...loadArchiveDto(dto, '', start), directory: dto.directory, nextSeqNo: dto.nextSeqNo, archiveId: dto.archiveId };
}

export async function saveArchiveScan(archiveId: string, data: object) {
  const response = await fetchArchive(`/${archiveId}/scan`, {
    ...json(data), headers: { 'Content-Type': 'application/json', 'X-AfroCE-Control': 'AfroCE' },
  });
  return response.json() as Promise<{ id: string; seqNo: number; partial: boolean; status: string; received: number; nextSeqNo: number }>;
}
