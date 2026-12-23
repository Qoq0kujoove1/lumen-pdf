// Набор для проверок в браузере (tests/*.mjs подгружают его через дев-сервер Vite).
import { GlobalWorkerOptions, getDocument } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
export { compress } from "../src/compress";
export { diffWords, docWords, myers } from "../src/compare";

GlobalWorkerOptions.workerSrc = workerUrl;
export const open = (data: Uint8Array, password?: string, extra: object = {}) =>
  getDocument({ data: data.slice(), password, cMapUrl: "/pdfjs/cmaps/", standardFontDataUrl: "/pdfjs/standard_fonts/", ...extra }).promise;
export { applyRedactions, findBoxes } from "../src/redact";
export { PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
export { remove as removePages } from "../src/pages";
export { replaceText } from "../src/textedit";
export { pageLines } from "../src/lines";
export { ocr } from "../src/ocr";
