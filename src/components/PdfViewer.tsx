/**
 * PDF 预览入口（薄壳）：真正的阅读器在 pdf/PdfReader.tsx ——
 * PDF.js 连续滚动渲染、目录/书签/全文搜索、书页主题、进度记忆与图书馆回流。
 * 这里只保留 import 路径的兼容（FileContentPreview / 图书馆 ReaderPane 都从这里进）。
 */
export { default } from "./pdf/PdfReader";
export type { PdfReaderProps } from "./pdf/PdfReader";
