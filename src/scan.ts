// Есть ли на страницах текстовый слой. Отдельно от ocr.ts, чтобы при открытии файла не грузить Tesseract.
import type { PDFDocumentProxy } from "pdfjs-dist";

/** Страница без текстового слоя (скан или картинка) — номера с 1. */
export async function pagesWithoutText(doc: PDFDocumentProxy, limit = doc.numPages) {
  const out: number[] = [];
  for (let n = 1; n <= Math.min(limit, doc.numPages); n++) {
    const page = await doc.getPage(n);
    const tc = await page.getTextContent();
    const chars = tc.items.reduce((s, it) => s + ("str" in it ? it.str.replace(/\s/g, "").length : 0), 0);
    if (chars < 3) out.push(n);
  }
  return out;
}

