import { describe, expect, it, vi } from 'vitest';
import {
  bytesToBase64,
  defaultReportFileName,
  desktopExporter,
  exportReportPdf,
  pickExporter,
  type ReportExporter,
} from '../src/services/reportExport';

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);

function fakeExporter(saveResult: unknown): ReportExporter & { saveBytes: ReturnType<typeof vi.fn> } {
  return {
    kind: 'desktop',
    fetchPdf: async () => new Blob([PDF_BYTES], { type: 'application/pdf' }),
    saveBytes: vi.fn(async () => saveResult),
  };
}

describe('reportExport 字节与文件名', () => {
  it('把 ArrayBuffer 转成 base64（大文件分块也不越栈）', () => {
    expect(bytesToBase64(PDF_BYTES.buffer as ArrayBuffer)).toBe('JVBERi0xLjc=');
    const big = new Uint8Array(200_000).fill(65);
    expect(bytesToBase64(big.buffer as ArrayBuffer).slice(0, 8)).toBe('QUFBQUFB');
  });

  it('文件名保留记录号且剔除路径字符', () => {
    expect(defaultReportFileName('sim_abc123')).toBe('模拟测试报告-sim_abc123.pdf');
    expect(defaultReportFileName('../evil/name')).toBe('模拟测试报告-evilname.pdf');
    expect(defaultReportFileName('***')).toBe('模拟测试报告-record.pdf');
  });
});

describe('reportExport 保存桥', () => {
  it('没有桌面桥时返回 null，并回退到浏览器下载', () => {
    expect(desktopExporter(null)).toBeNull();
    expect(pickExporter().kind).toBe('browser');
  });

  it('有桥时走桌面桥，参数原样透传', async () => {
    const calls: Array<[string, string]> = [];
    const exporter = desktopExporter({
      save_report_pdf: async (fileName: string, dataBase64: string) => {
        calls.push([fileName, dataBase64]);
        return { status: 'saved', path: 'D:\\out\\报告.pdf' };
      },
    });
    expect(exporter?.kind).toBe('desktop');
    const saved = await (exporter as ReportExporter).saveBytes(
      '模拟测试报告-sim_abc123.pdf',
      'JVBERi0xLjc=',
    );
    expect(saved).toEqual({ status: 'saved', path: 'D:\\out\\报告.pdf' });
    expect(calls).toEqual([['模拟测试报告-sim_abc123.pdf', 'JVBERi0xLjc=']]);
  });
});

describe('reportExport 结果归一', () => {
  it('用户取消保存返回 cancelled，不报错', async () => {
    const result = await exportReportPdf('sim_1', fakeExporter({ status: 'cancelled' }));
    expect(result).toEqual({ status: 'cancelled' });
  });

  it('默认文件名由记录号推导，并原样交给保存端', async () => {
    const exporter = fakeExporter({ status: 'saved', path: 'D:\\ok.pdf' });
    await exportReportPdf('sim_abc123', exporter);
    expect(exporter.saveBytes).toHaveBeenCalledWith('模拟测试报告-sim_abc123.pdf', 'JVBERi0xLjc=');
  });

  it('写文件失败带原因，同一条记录可以重试成功', async () => {
    const failing = fakeExporter({ status: 'error', message: '磁盘已满' });
    const first = await exportReportPdf('sim_1', failing);
    expect(first).toEqual({ status: 'error', message: '磁盘已满' });

    const exporter = fakeExporter({ status: 'saved', path: 'D:\\ok.pdf' });
    const retried = await exportReportPdf('sim_1', exporter);
    expect(retried).toEqual({ status: 'saved', path: 'D:\\ok.pdf' });
  });

  it('桥返回空值/异常形状/抛异常都归为可重试的错误', async () => {
    expect(await exportReportPdf('sim_1', fakeExporter(null))).toEqual({
      status: 'error',
      message: '保存接口返回了无法识别的内容',
    });
    expect(await exportReportPdf('sim_1', fakeExporter({ status: 'weird' }))).toEqual({
      status: 'error',
      message: '保存接口返回了无法识别的内容',
    });
    const throwing = fakeExporter(undefined);
    throwing.saveBytes.mockImplementation(async () => {
      throw new Error('IPC 中断');
    });
    expect(await exportReportPdf('sim_1', throwing)).toEqual({
      status: 'error',
      message: 'IPC 中断',
    });
  });

  it('取 PDF 失败时导出失败但不抛异常', async () => {
    const exporter: ReportExporter = {
      kind: 'browser',
      fetchPdf: async () => {
        throw new Error('服务端返回 503 缺少中文字体');
      },
      saveBytes: vi.fn(async () => ({ status: 'saved' })),
    };
    const result = await exportReportPdf('sim_1', exporter);
    expect(result.status).toBe('error');
    expect(result.message).toContain('503');
    expect(exporter.saveBytes).not.toHaveBeenCalled();
  });
});
