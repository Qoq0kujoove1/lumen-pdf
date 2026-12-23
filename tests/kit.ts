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
export { replaceText, replaceParagraph } from "../src/textedit";
export { pageLines, paragraphs } from "../src/lines";
export { ocr } from "../src/ocr";

/** Экспорт с вёрсткой, как в программе, — для tests/layout-accuracy.mjs. */
export async function exportLayout(bytes: Uint8Array, format: string, mode: string) {
  const doc = await open(bytes, undefined, { disableWorkerRendering: true, fontExtraProperties: true });
  const { readLayout } = await import("../src/layout");
  const pages = await readLayout(doc, Array.from({ length: doc.numPages }, (_, i) => i + 1), () => {}, true, mode === "edit");
  if (format === "odt") {
    const files = mode === "edit" ? (await import("../src/flow")).flowFiles(pages) : (await import("../src/rich")).exactFiles(pages);
    return (await import("../src/odt")).toOdt(files);
  }
  return mode === "edit" ? (await import("../src/flow")).toDocxFlow(pages) : (await import("../src/rich")).toDocxLayout(pages);
}

type W = { t: string; x: number; y: number; page: number };
async function wordsOf(bytes: Uint8Array) {
  const doc = await open(bytes);
  const words: W[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n), vp = page.getViewport({ scale: 1 });
    // куски pdf.js собираем в строки, строки — в слова: Word и исходник режут текст на куски по-разному
    const tc = await page.getTextContent(), ctx = document.createElement("canvas").getContext("2d")!;
    const items = tc.items.flatMap((i) => ("str" in i && i.str.trim() ? [{ f: tc.styles[i.fontName]?.fontFamily ?? "sans-serif", s: i.str, w: i.width, a: Math.atan2(i.transform[1], i.transform[0]), p: vp.convertToViewportPoint(i.transform[4], i.transform[5]), h: Math.hypot(i.transform[2], i.transform[3]) }] : []));
    items.sort((a, b) => (Math.abs(a.p[1] - b.p[1]) > 2 ? a.p[1] - b.p[1] : a.p[0] - b.p[0]));
    let cur: (W & { end: number; h: number }) | null = null;
    for (const it of items) {
      // где слово внутри куска — по ширине букв, а не поровну
      ctx.font = `100px ${it.f}`;
      const k = it.w / (ctx.measureText(it.s).width || 1), at = (n: number) => ctx.measureText(it.s.slice(0, n)).width * k;
      for (const m of it.s.matchAll(/\S+/g)) {
        const x = it.p[0] + Math.cos(it.a) * at(m.index), y = it.p[1] - Math.sin(it.a) * at(m.index);
        if (cur && cur.page === n && Math.abs(cur.y - y) < 2 && m.index === 0 && Math.abs(x - cur.end) < it.h * 0.12 && Math.abs(it.a) < 0.05) { cur.t += m[0]; cur.end = x + at(m.index + m[0].length) - at(m.index); }
        else { cur = { t: m[0], x, y, page: n, end: x + at(m.index + m[0].length) - at(m.index), h: it.h }; words.push(cur); }
      }
    }
  }
  return { doc, words };
}

/** Сверка двух PDF: каждое слово исходника — с ближайшим таким же на той же странице результата. */
export async function compareDocs(a: Uint8Array, b: Uint8Array, pics: boolean) {
  const [A, B] = [await wordsOf(a), await wordsOf(b)];
  const pool = new Map<string, W[]>();
  for (const w of B.words) pool.set(w.t, [...(pool.get(w.t) ?? []), w]);
  const dx: number[] = [], dy: number[] = [];
  const shift: number[] = [], lost: string[] = [];
  for (const w of A.words) {
    const list = pool.get(w.t) ?? [];
    const d = (o: W) => Math.hypot(o.x - w.x, o.y - w.y) + (o.page === w.page ? 0 : 1000);
    const best = list.reduce<W | null>((m, o) => (!m || d(o) < d(m) ? o : m), null);
    if (!best) { lost.push(w.t); continue; }
    list.splice(list.indexOf(best), 1);
    shift.push(d(best));
    dx.push(best.x - w.x); dy.push(best.y - w.y);
  }
  shift.sort((p, q) => p - q);
  const mid = (a: number[]) => [...a].sort((p, q) => p - q)[a.length >> 1] ?? 0, far = (a: number[]) => a.map(Math.abs).sort((p, q) => p - q)[Math.floor(a.length * 0.9)] ?? 0;
  const out: string[] = [];
  let diff = 0, total = 0;
  for (let n = 1; n <= A.doc.numPages; n++) {
    const draw = async (d: typeof A.doc) => {
      const c = document.createElement("canvas");
      if (n > d.numPages) { c.width = c.height = 1; return c; }
      const page = await d.getPage(n), vp = page.getViewport({ scale: 1.2 });
      c.width = vp.width; c.height = vp.height;
      await page.render({ canvas: c, canvasContext: c.getContext("2d")!, viewport: vp }).promise;
      return c;
    };
    const [x, y] = [await draw(A.doc), await draw(B.doc)];
    // отличие — по мелкой сетке: сдвиг буквы на точку не считается, пропавшая картинка или строка — считается
    const small = (c: HTMLCanvasElement) => { const s = document.createElement("canvas"); s.width = Math.ceil(x.width / 8); s.height = Math.ceil(x.height / 8); const g = s.getContext("2d")!; g.fillStyle = "#fff"; g.fillRect(0, 0, s.width, s.height); g.drawImage(c, 0, 0, c.width / 8, c.height / 8); return g.getImageData(0, 0, s.width, s.height).data; };
    const [p, q] = [small(x), small(y)];
    for (let i = 0; i < p.length; i += 4) { total++; if (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2]) > 150) diff++; }
    if (pics) { const c = document.createElement("canvas"); c.width = x.width + y.width + 10; c.height = Math.max(x.height, y.height); const g = c.getContext("2d")!; g.fillStyle = "#888"; g.fillRect(0, 0, c.width, c.height); g.drawImage(x, 0, 0); g.drawImage(y, x.width + 10, 0); out.push(c.toDataURL()); }
  }
  const words = A.words.length || 1;
  return { dx: [mid(dx), far(dx)], dy: [mid(dy), far(dy)], words: A.words.length, found: (shift.length / words) * 100, placed: (shift.filter((s) => s <= 2).length / words) * 100, mid: shift[shift.length >> 1] ?? 0, p95: shift[Math.floor(shift.length * 0.95)] ?? 0, pagesA: A.doc.numPages, pagesB: B.doc.numPages, diff: (diff / total) * 100, lost, pics: out };
}

/** Разбор страниц как есть — посмотреть, что программа увидела в документе. */
/** Все страницы для Excel (без картинок). */
export async function layoutPages(bytes: Uint8Array) {
  const doc = await open(bytes, undefined, { fontExtraProperties: true, disableWorkerRendering: true });
  const { readLayout } = await import("../src/layout");
  return readLayout(doc, Array.from({ length: doc.numPages }, (_, i) => i + 1), () => {}, false);
}

export async function layoutOf(bytes: Uint8Array) {
  const doc = await open(bytes, undefined, { disableWorkerRendering: true, fontExtraProperties: true });
  const { readLayout } = await import("../src/layout");
  return readLayout(doc, Array.from({ length: doc.numPages }, (_, i) => i + 1), () => {});
}

/** Скан: первая страница документа картинкой 200 dpi с наклоном angle (градусы) и лёгким шумом. */
export async function scanOf(bytes: Uint8Array, angle: number, n = 1, extras = false) {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await open(bytes), page = await doc.getPage(n), vp = page.getViewport({ scale: 200 / 72 });
  const c = document.createElement("canvas");
  [c.width, c.height] = [vp.width, vp.height];
  await page.render({ canvas: c, canvasContext: c.getContext("2d")!, viewport: vp }).promise;
  if (extras) { // печать поверх текста, подпись от руки и фотография
    const k = c.getContext("2d")!, u = 200 / 72;
    k.save(); k.scale(u, u); k.strokeStyle = k.fillStyle = "#2b47b8"; k.lineWidth = 2;
    for (const r of [46, 34]) { k.beginPath(); k.arc(190, 640, r, 0, 7); k.stroke(); }
    k.font = "bold 9px Arial"; k.textAlign = "center";
    for (let i = 0; i < 22; i++) { k.save(); k.translate(190, 640); k.rotate((i / 22) * 6.28); k.fillText("ОБЩЕСТВО ПРИМЕР АЛМАТЫ"[i], 0, -37); k.restore(); }
    k.fillText("ДЛЯ", 190, 636); k.fillText("ДОКУМЕНТОВ", 190, 648);
    k.beginPath(); k.lineWidth = 1.4; k.moveTo(330, 650); k.bezierCurveTo(350, 590, 360, 690, 378, 640); k.bezierCurveTo(390, 610, 395, 670, 430, 632); k.stroke();
    const g2 = k.createLinearGradient(430, 700, 540, 780); g2.addColorStop(0, "#27506b"); g2.addColorStop(0.5, "#8a6a3c"); g2.addColorStop(1, "#3f6b35");
    k.fillStyle = g2; k.fillRect(430, 700, 110, 80); k.restore();
  }
  const o = document.createElement("canvas");
  [o.width, o.height] = [c.width, c.height];
  const g = o.getContext("2d")!;
  g.fillStyle = "#fbfaf6"; g.fillRect(0, 0, o.width, o.height);
  g.translate(o.width / 2, o.height / 2); g.rotate((angle * Math.PI) / 180); g.drawImage(c, -c.width / 2, -c.height / 2); g.resetTransform();
  const d = g.getImageData(0, 0, o.width, o.height);
  let seed = 7; // шум одинаковый при каждом запуске
  for (let i = 0; i < d.data.length; i += 4) { seed = (seed * 16807) % 2147483647; const v = (seed % 24) - 12; for (let k = 0; k < 3; k++) d.data[i + k] += v; }
  g.putImageData(d, 0, 0);
  const jpg = await new Promise<Blob>((r) => o.toBlob((b) => r(b!), "image/jpeg", 0.8));
  const pdf = await PDFDocument.create();
  const p = pdf.addPage([vp.width * 72 / 200, vp.height * 72 / 200]);
  p.drawImage(await pdf.embedJpg(await jpg.arrayBuffer()), { x: 0, y: 0, width: p.getWidth(), height: p.getHeight() });
  return pdf.save();
}

/** Распознать скан с наклоном и сравнить слова с исходником: доля найденных, что потеряно, сколько таблиц увидел экспорт. */
export async function ocrScore(bytes: Uint8Array, angle: number, extras = false) {
  const scan = await scanOf(bytes, angle, 1, extras);
  const { ocr } = await import("../src/ocr");
  const t0 = performance.now();
  const done = await ocr(await open(scan), scan.slice(), [1], () => {}, new AbortController().signal);
  const ms = performance.now() - t0;
  const { doc, words } = await wordsOf(bytes);
  const truth = words.filter((w) => w.page === 1).map((w) => w.t);
  const pool = (await wordsOf(done)).words.map((w) => w.t);
  const lost: string[] = [];
  for (const t of truth) { const i = pool.indexOf(t); if (i < 0) lost.push(t); else pool.splice(i, 1); }
  void doc;
  const lay = (await layoutOf(done))[0];
  const text = (await layoutOf(bytes))[0].rows.flatMap((r) => r.segs.flat()), got = lay.rows.flatMap((r) => r.segs.flat());
  // жирные слова: сколько угадано и сколько лишних
  const bold = (l: typeof got) => l.filter((r) => r.bold).flatMap((r) => r.text.split(/\s+/)).filter((t) => /\p{L}{3}/u.test(t));
  const [want, have] = [bold(text), bold(got)].map((l) => l.map((t) => t.replace(/ё/g, "е").replace(/Ё/g, "Е")));
  const fonts = [...new Set(got.map((r) => r.font))];
  return { style: { bold: `${want.filter((t) => have.includes(t)).length}/${want.length}`, wrong: have.filter((t) => !want.includes(t)), fonts, colors: [...new Set(got.map((r) => r.color))], pictures: lay.pictures.map((p) => [p.x, p.y, p.w, p.h].map(Math.round)) }, file: (globalThis as { KEEP?: boolean }).KEEP ? btoa(Array.from(done, (v) => String.fromCharCode(v)).join("")) : "", total: truth.length, lost, extra: pool, ms, tables: lay.tables.map((t) => [t.ys.length - 1, t.xs.length - 1]), rows: lay.rows.length, turned: lay.turned.length };
}
