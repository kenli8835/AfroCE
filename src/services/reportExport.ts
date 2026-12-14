import { fetchSimRecordReportPdf } from './historyClient';

export type ExportStatus = 'saved' | 'cancelled' | 'error';

export interface ExportResult {
  readonly status: ExportStatus;
  readonly path?: string;
  readonly message?: string;
}

/** launcher.py 通过 pywebview js_api 暴露的保存桥。 */
export interface DesktopPdfApi {
  save_report_pdf: (fileName: string, dataBase64: string) => Promise<unknown>;
}

declare global {
  interface Window {
    pywebview?: { api?: partial_desktop_api };
  }
}

/** pywebview 注入的是动态代理对象，这里只声明我们实际调用的方法。 */
export type partial_desktop_api = {
  readonly save_archive_export?: (fileName: string, dataBase64: string) => Promise<unknown>;
  readonly save_report_pdf?: (fileName: string, dataBase64: string) => Promise<unknown>;
  readonly save_configure_profile?: (kind: 'spectrum' | 'receiver', fileName: string, textContent: string) => Promise<unknown>;
  readonly pick_configure_profile?: (kind: 'spectrum' | 'receiver') => Promise<unknown>;
};

export interface ReportExporter {
  /** 从服务端取报告 PDF（预览与导出同一份快照）。 */
  readonly fetchPdf: (recordId: string) => Promise<Blob>;
  /** 落盘：桌面桥弹保存对话框写文件；浏览器模式直接下载。 */
  readonly saveBytes: (fileName: string, dataBase64: string) => Promise<unknown>;
  readonly kind: 'desktop' | 'browser';
}

const BASE64_CHUNK = 0x8000;

export function bytesToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK);
    binary += String.fromCharCode.apply(null, Array.from(slice));
  }
  return btoa(binary);
}

export function defaultReportFileName(recordId: string): string {
  const safe = recordId.replace(/[^0-9A-Za-z_-]/g, '');
  return `模拟测试报告-${safe || 'record'}.pdf`;
}

export function desktopExporter(api?: partial_desktop_api | null): ReportExporter | null {
  const bridge = api ?? (typeof window === 'undefined' ? null : window.pywebview?.api);
  const save = bridge?.save_report_pdf;
  if (typeof save !== 'function') return null;
  return {
    kind: 'desktop',
    fetchPdf: fetchSimRecordReportPdf,
    saveBytes: (fileName, dataBase64) => save(fileName, dataBase64),
  };
}

export function browserExporter(): ReportExporter {
  return {
    kind: 'browser',
    fetchPdf: fetchSimRecordReportPdf,
    saveBytes: async (fileName, dataBase64) => {
      const binary = atob(dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      return { status: 'saved', path: fileName };
    },
  };
}

/** 有桌面桥用桌面桥（EXE 里可自选路径），否则退回浏览器下载。 */
export function pickExporter(): ReportExporter {
  return desktopExporter() ?? browserExporter();
}

function normalizeBridgeResult(raw: unknown): ExportResult {
  if (raw && typeof raw === 'object') {
    const obj = raw as { status?: unknown; path?: unknown; message?: unknown };
    const status = obj.status;
    if (status === 'saved') {
      return {
        status: 'saved',
        path: typeof obj.path === 'string' ? obj.path : undefined,
      };
    }
    if (status === 'cancelled') {
      return { status: 'cancelled' };
    }
    if (status === 'error') {
      return {
        status: 'error',
        message: typeof obj.message === 'string' ? obj.message : '写入 PDF 失败',
      };
    }
  }
  return { status: 'error', message: '保存接口返回了无法识别的内容' };
}

/**
 * 导出流程：取 PDF 字节 -> 交给保存端。
 *
 * 无论哪一步失败都只返回错误、不抛出，调用方可以拿同一条记录重试；
 * 记录快照本身不因导出失败而改变。
 */
export async function exportReportPdf(
  recordId: string,
  exporter: ReportExporter,
  fileName: string = defaultReportFileName(recordId),
): Promise<ExportResult> {
  let blob: Blob;
  try {
    blob = await exporter.fetchPdf(recordId);
  } catch (error) {
    return {
      status: 'error',
      message: error instanceof Error ? error.message : '无法获取报告 PDF',
    };
  }
  let base64: string;
  try {
    base64 = bytesToBase64(await blob.arrayBuffer());
  } catch {
    return { status: 'error', message: '读取 PDF 数据失败，请重试' };
  }
  try {
    return normalizeBridgeResult(await exporter.saveBytes(fileName, base64));
  } catch (error) {
    return {
      status: 'error',
      message: error instanceof Error ? error.message : '写入 PDF 失败，请重试',
    };
  }
}

export async function saveArchiveBlob(fileName: string, blob: Blob): Promise<ExportResult> {
  try {
    const save = window.pywebview?.api?.save_archive_export;
    if (typeof save === 'function') {
      return normalizeBridgeResult(await save(fileName, bytesToBase64(await blob.arrayBuffer())));
    }
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    return { status: 'saved', path: fileName };
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : '导出失败' };
  }
}

export async function saveConfigureProfileFile(
  kind: 'spectrum' | 'receiver',
  fileName: string,
  jsonText: string,
): Promise<ExportResult> {
  try {
    const saveNative = window.pywebview?.api?.save_configure_profile;
    if (typeof saveNative === 'function') {
      return normalizeBridgeResult(await saveNative(kind, fileName, jsonText));
    }
    return saveArchiveBlob(fileName, new Blob([jsonText], { type: 'application/json;charset=utf-8' }));
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : '导出配置文件失败' };
  }
}

export type PickConfigureProfileResult =
  | { readonly status: 'picked'; readonly content: string; readonly path: string; readonly name: string }
  | { readonly status: 'cancelled' }
  | { readonly status: 'unsupported' }
  | { readonly status: 'error'; readonly message: string };

export async function pickConfigureProfileFile(
  kind: 'spectrum' | 'receiver',
): Promise<PickConfigureProfileResult> {
  const pickNative = window.pywebview?.api?.pick_configure_profile;
  if (typeof pickNative !== 'function') {
    return { status: 'unsupported' };
  }
  try {
    const raw = await pickNative(kind);
    if (!raw || typeof raw !== 'object') {
      return { status: 'error', message: '打开配置文件失败。' };
    }
    const obj = raw as Record<string, unknown>;
    if (obj.status === 'cancelled') return { status: 'cancelled' };
    if (obj.status === 'picked' && typeof obj.content === 'string') {
      return {
        status: 'picked',
        content: obj.content,
        path: typeof obj.path === 'string' ? obj.path : '',
        name: typeof obj.name === 'string' ? obj.name : '',
      };
    }
    return {
      status: 'error',
      message: typeof obj.message === 'string' && obj.message ? obj.message : '读取配置文件失败。',
    };
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : '打开配置文件失败。' };
  }
}
