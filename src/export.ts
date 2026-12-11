// Картинки страниц для печати и экспорта (форматы — в formats.ts), сама печать и предпросмотр.
import { AnnotationMode, type PDFDocumentProxy } from "pdfjs-dist";
import { printDpi } from "./perf";

export type Progress = (done: number, total: number) => void;

export async function renderPage(doc: PDFDocumentProxy, n: number, dpi: number) {
  const page = await doc.getPage(n);
  const vp = page.getViewport({ scale: dpi / 72 });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff"; // у JPG нет прозрачности; у PNG белый фон, как у бумаги
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // ENABLE_STORAGE: с заполненными полями форм и новыми пометками
  await page.render({ canvas, canvasContext: ctx, viewport: vp, annotationMode: AnnotationMode.ENABLE_STORAGE }).promise;
  page.cleanup();
  return canvas;
}

export const toBlob = (c: HTMLCanvasElement, type: string, quality = 0.92) =>
  new Promise<Blob>((ok, bad) => c.toBlob((b) => (b ? ok(b) : bad(new Error("canvas"))), type, quality));

/**
 * Печать: выбранные страницы (номера с 1) картинками в скрытый блок, затем send — наша печать без
 * системного окна (программа) или window.print() (браузер).
 */
export async function print(doc: PDFDocumentProxy, pages: number[], onProgress: Progress, send: () => unknown = () => window.print(), gray = false) {
  const box = document.createElement("div");
  box.id = "printBox";
  box.classList.toggle("gray", gray);
  try {
    for (const [i, n] of pages.entries()) {
      const img = new Image();
      img.src = URL.createObjectURL(await toBlob(await renderPage(doc, n, printDpi), "image/jpeg"));
      const sheet = document.createElement("div"); // один лист бумаги (стили — @media print в styles.css)
      sheet.className = "sheet";
      sheet.append(img);
      box.append(sheet);
      onProgress(i + 1, pages.length);
    }
    document.body.append(box);
    document.body.classList.add("printing");
    await Promise.all([...box.querySelectorAll("img")].map((i) => i.decode().catch(() => {})));
    await send();
  } finally {
    for (const i of box.querySelectorAll("img")) URL.revokeObjectURL(i.src);
    box.remove();
    document.body.classList.remove("printing");
  }
}

/** Маленькая картинка страницы для предпросмотра в окне печати. */
export async function preview(doc: PDFDocumentProxy, n: number, canvas: HTMLCanvasElement, width: number) {
  const page = await doc.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: (width * Math.min(devicePixelRatio, 2)) / base.width });
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport: vp, annotationMode: AnnotationMode.ENABLE_STORAGE }).promise;
  page.cleanup();
  return base.width > base.height;
}
