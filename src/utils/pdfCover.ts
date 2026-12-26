/**
 * PDF 首页封面渲染：pdfjs-dist 懒加载（几 MB 的库只在这一条路用，主包不背）。
 * 图书馆扫描后对没有封面的 PDF 逐本调用，产物是 jpeg dataURL，
 * 交给 `library_save_cover` 落盘。
 */
import { convertFileSrc } from "@tauri-apps/api/core";

type PdfjsModule = typeof import("pdfjs-dist");

let pdfjsPromise: Promise<PdfjsModule> | null = null;

function loadPdfjs(): Promise<PdfjsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist").then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        "pdfjs-dist/build/pdf.worker.min.mjs",
        import.meta.url,
      ).toString();
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

/** 渲染 PDF 第 1 页为 dataURL（jpeg）。打不开/解不了码时抛错，由调用方记账跳过。 */
export async function renderPdfCover(path: string, targetWidth = 320): Promise<string> {
  const pdfjs = await loadPdfjs();
  const pdf = await pdfjs.getDocument({ url: convertFileSrc(path) }).promise;
  try {
    const page = await pdf.getPage(1);
    const base = page.getViewport({ scale: 1 });
    // 目标宽 320px 足够封面墙用；放大量封顶 2x，避免对稀疏矢量页算出天文数字
    const scale = Math.min(2, Math.max(0.2, targetWidth / base.width));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas 2d 上下文不可用");
    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL("image/jpeg", 0.78);
    if (!dataUrl.startsWith("data:image/")) throw new Error("渲染产物不是图片");
    return dataUrl;
  } finally {
    pdf.destroy();
  }
}
