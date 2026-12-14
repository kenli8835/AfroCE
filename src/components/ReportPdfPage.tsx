import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

interface ReportPdfPageProps {
  readonly pdf: Blob;
  readonly pageIndex: number;
  readonly onPageCount: (count: number) => void;
}

export default function ReportPdfPage({ pdf, pageIndex, onPageCount }: ReportPdfPageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [readyPage, setReadyPage] = useState<number | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    let loading: ReturnType<typeof getDocument> | undefined;
    void (async () => {
      try {
        const bytes = await pdf.arrayBuffer();
        if (!active) return;
        loading = getDocument({ data: bytes, useWasm: false });
        const loaded = await loading.promise;
        if (!active) return;
        setDocument(loaded);
        onPageCount(loaded.numPages);
      } catch {
        if (active) setError(true);
      }
    })();
    return () => {
      active = false;
      void loading?.destroy().catch(() => undefined);
    };
  }, [pdf, onPageCount]);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!document || !canvas) return;
    setReadyPage(null);
    let active = true;
    let render: RenderTask | undefined;
    void (async () => {
      try {
        const page = await document.getPage(pageIndex + 1);
        if (!active) return;
        const viewport = page.getViewport({ scale: 1.5 * window.devicePixelRatio });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        render = page.render({ canvas, viewport });
        await render.promise;
        if (active) setReadyPage(pageIndex);
      } catch {
        if (active) setError(true);
      }
    })();
    return () => {
      active = false;
      render?.cancel();
    };
  }, [document, pageIndex]);

  const ready = readyPage === pageIndex;
  return (
    <div className="mx-auto w-full max-w-[794px]" data-testid={`report-page-${pageIndex + 1}`}>
      {error ? (
        <p role="alert" className="p-3 text-red-700">无法显示 PDF 预览。可返回记录详情后重新预览，或导出 PDF 查看。</p>
      ) : !ready ? (
        <p role="status" className="p-3 text-slate-600">正在渲染第 {pageIndex + 1} 页…</p>
      ) : null}
      <canvas
        key={pageIndex}
        ref={canvasRef}
        role="img"
        aria-label={`PDF 报告第 ${pageIndex + 1} 页`}
        data-testid="report-pdf-canvas"
        data-page-ready={ready && !error ? pageIndex + 1 : undefined}
        className={ready && !error ? 'block h-auto w-full bg-white shadow' : 'hidden'}
      />
    </div>
  );
}
