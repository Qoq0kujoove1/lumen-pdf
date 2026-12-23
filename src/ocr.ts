// Распознавание сканов (OCR) без интернета: Tesseract (русский, казахский, английский) из public/ocr.
// Распознанный текст вшивается в PDF невидимым слоем поверх картинки, как делают сканеры:
// страница выглядит так же, но текст выделяется, копируется и ищется — и в других программах тоже.
import type { PDFDocumentProxy, PageViewport } from "pdfjs-dist";
import {
  PDFArray, PDFName, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, type PDFPage,
  PDFDocument, TextRenderingMode, beginText, endText, rotateAndSkewTextRadiansAndTranslate,
  setCharacterSqueeze, setFontAndSize, setTextRenderingMode, showText,
} from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { OEM, PSM, createWorker, type Line, type Worker } from "tesseract.js";
import { cleanSave } from "./clean";
import { columnOrder } from "./columns";
import { back, rotated, skewOf } from "./deskew";
import { findTables, rasterSegs, type Table } from "./tables";

const OCR = new URL("ocr/", document.baseURI).href;
// невидимый текст — шрифтом интерфейса Golos: в нём есть и казахские буквы (в Liberation Sans из pdf.js их нет)
const FONT = new URL("fonts/golos.ttf", document.baseURI).href;
import { ocrWorkers, ocrDpi } from "./perf";
export { pagesWithoutText } from "./scan";
// 300 dpi — лучше узнаёт мелкий шрифт; на слабых компьютерах 250: снимок страницы вдвое легче
const DPI = ocrDpi;

export type OcrProgress = (page: number, done: number, total: number, part: number) => void;

async function render(doc: PDFDocumentProxy, n: number) {
  const page = await doc.getPage(n);
  const viewport = page.getViewport({ scale: DPI / 72 });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  page.cleanup();
  return { canvas, viewport };
}

/** Зерно и желтизна бумаги — в белое (только на копии для чтения): снимок легче, распознавание быстрее. */
function whiten(canvas: HTMLCanvasElement) {
  const g = canvas.getContext("2d", { willReadFrequently: true })!, w = canvas.width, h = canvas.height;
  const STRIP = 256; // полосами: целый снимок ещё раз в памяти — это 35 МБ
  for (let y = 0; y < h; y += STRIP) {
    const img = g.getImageData(0, y, w, Math.min(STRIP, h - y)), d = img.data;
    // тон бумаги — свой у каждой полосы и её шестнадцатой части: тени по краям скана не мешают
    const part = Math.ceil(w / 16);
    for (let px = 0; px < w; px += part) {
      const hist = new Uint32Array(256), end = Math.min(w, px + part);
      let n = 0;
      for (let yy = 0; yy < img.height; yy += 4) for (let x = px; x < end; x += 4) { hist[d[(yy * w + x) * 4 + 1]]++; n++; }
      let paper = 255;
      let seen = 0;
      while (paper > 0 && (seen += hist[paper]) < n * 0.4) paper--;
      if (paper < 150) continue; // тёмный кусок (фото, плашка) — не трогаем
      const lim = paper - 28;
      for (let yy = 0; yy < img.height; yy++) for (let x = px; x < end; x++) {
        const i = (yy * w + x) * 4;
        if (d[i] > lim && d[i + 1] > lim && d[i + 2] > lim) d[i] = d[i + 1] = d[i + 2] = 255;
      }
    }
    g.putImageData(img, 0, y);
  }
}

/** Слова строки с линией шрифта: по ней ставим невидимый текст, чтобы выделение совпало с буквами. */
function* words(lines: Line[]) {
  for (const line of lines) {
    const b = line.baseline;
    const baseAt = (x: number) =>
      b && b.x1 !== b.x0 ? b.y0 + ((b.y1 - b.y0) * (x - b.x0)) / (b.x1 - b.x0) : line.bbox.y1;
    for (const w of line.words) {
      const text = w.text.trim();
      if (!text || w.confidence < 20 || /^[|¦;=~_]+$/.test(text)) continue; // одинокая черта — остаток рамки, а не слово
      yield { text, x0: w.bbox.x0, x1: w.bbox.x1, y0: baseAt(w.bbox.x0), y1: baseAt(w.bbox.x1), h: line.bbox.y1 - line.bbox.y0 };
    }
  }
}

/**
 * Распознаёт страницы pages (номера с 1) и возвращает новый PDF с текстовым слоем.
 * doc и bytes — один и тот же документ: по doc рисуем страницы, в bytes пишем текст.
 */
const options = (logger: (m: { status: string; progress: number }) => void = () => {}) => ({
  workerPath: OCR + "worker.min.js",
  corePath: OCR,
  langPath: OCR,
  gzip: true,
  cacheMethod: "none", // модели и так лежат рядом, в кэш браузера не пишем
  workerBlobURL: false,
  logger,
});

// ---------- Латиница среди русского ----------
// Модель rus+eng читает «RUB» как «КОВ»: буквы похожи, а русский словарь перевешивает. Подозрительные слова
// (все буквы — кириллица, похожая на латиницу, или низкая уверенность) перечитываем одной английской моделью
// по их рамке и берём латиницу, только если она уверенней и это не те же буквы («ООО» остаётся кириллицей).
const LOOK: Record<string, string> = { А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", Х: "X", У: "Y", а: "a", е: "e", о: "o", р: "p", с: "c", у: "y", х: "x" };
const CYR = /\p{Script=Cyrillic}/u;
// буквы, которых нет в русском: слово с ними — казахское, латиницей его не перечитываем
const KAZ = /[ӘәІіҢңҒғҮүҰұҚқӨөҺһ]/;
const core = (t: string) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
const asLatin = (t: string) => [...t].map((c) => LOOK[c] ?? c).join("");
type Word = Line["words"][number];
/** Все буквы — заглавные кириллические, похожие на латинские («КОВ», «ООО»). */
const lookalike = (t: string) => [...t].every((c) => !/\p{L}/u.test(c) || (c in LOOK && c === c.toUpperCase()));
export function suspicious(w: Word) {
  const t = core(w.text);
  if (t.length < 2 || !CYR.test(t) || KAZ.test(t)) return false;
  return w.confidence < 75 || lookalike(t);
}
/**
 * Брать ли английское прочтение eng (уверенность engConf) вместо русского слова w. Обе модели бывают уверены
 * одинаково («КОВ» 96 и «RUB» 96) — тогда решает строка: есть в ней другие латинские слова — значит, латиница.
 */
export function preferLatin(w: Word, eng: string, engConf: number, latinNearby: boolean) {
  const e = core(eng);
  if (!/[A-Za-z]/.test(e) || CYR.test(e) || !/^[A-Za-z0-9.,:;\-/&%@()'"]+$/.test(e) || e === asLatin(core(w.text))) return false;
  if (lookalike(core(w.text))) return engConf >= 70 && (engConf > w.confidence + 5 || (latinNearby && engConf >= w.confidence - 5));
  // невнятное кириллическое слово: латиница — только среди латинских слов и с уверенным прочтением
  // (иначе слова незнакомого модели языка, например казахского, превращались в «Keningik»)
  return latinNearby && engConf >= 85 && engConf > w.confidence + 10;
}

async function fixLatin(lines: Line[], canvas: HTMLCanvasElement, eng: () => Promise<Worker>) {
  for (const line of lines) {
    // соседей смотрим по исходному прочтению: заменённое слово не должно тянуть за собой остальные
    const latin = line.words.map((o) => /[A-Za-z]{2}/.test(o.text) && !CYR.test(o.text));
    for (const [i, w] of line.words.entries()) {
      if (!suspicious(w)) continue;
      const latinNearby = latin.some((l, k) => l && k !== i);
      const pad = Math.round((w.bbox.y1 - w.bbox.y0) * 0.25);
      // вырезаем слово: целый снимок страницы ради каждого слова кодировался бы заново (полсекунды на слово)
      const [ww, wh] = [Math.round(w.bbox.x1 - w.bbox.x0 + 2 * pad), Math.round(w.bbox.y1 - w.bbox.y0 + 2 * pad)];
      if (ww < 4 || wh < 4) continue;
      const cut = document.createElement("canvas");
      [cut.width, cut.height] = [ww, wh];
      const cg = cut.getContext("2d")!;
      cg.fillStyle = "#fff";
      cg.fillRect(0, 0, ww, wh);
      cg.drawImage(canvas, pad - w.bbox.x0, pad - w.bbox.y0);
      const { data } = await (await eng()).recognize(cut);
      cut.width = cut.height = 0;
      const text = data.text.trim();
      if (preferLatin(w, text, data.confidence, latinNearby)) w.text = text;
    }
  }
}

// ---------- Таблицы на скане ----------
// Рамка таблицы читается буквами и прилипает к словам («|Бумага», «!Картридж»), а короткие слова в ячейках
// теряются. Находим сетку на снимке, стираем её линии (только на копии для распознавания), а ячейки, где краска
// есть, а слов нет, читаем отдельно и крупнее.
const GRID = 150 / 72; // сетку ищем при 150 dpi: на крупном снимке линии толще, чем рассчитан поиск
const MAX_CELLS = 120;

function gridOf(canvas: HTMLCanvasElement) {
  const k = DPI / 72, small = document.createElement("canvas");
  [small.width, small.height] = [Math.round((canvas.width * GRID) / k), Math.round((canvas.height * GRID) / k)];
  const sg = small.getContext("2d", { willReadFrequently: true })!;
  sg.imageSmoothingQuality = "high";
  sg.drawImage(canvas, 0, 0, small.width, small.height);
  const tables = findTables(rasterSegs(sg.getImageData(0, 0, small.width, small.height).data, small.width, small.height, GRID));
  small.width = small.height = 0;
  return tables;
}

function eraseGrid(tables: Table[], canvas: HTMLCanvasElement) {
  const g = canvas.getContext("2d", { willReadFrequently: true })!, k = DPI / 72;
  const reach = Math.round(2.2 * k), step = Math.round(9 * k); // линия может идти чуть под углом — ведём стирание кусками вдоль неё
  for (const s of tables.flatMap((t) => t.segs)) {
    const horiz = s.y0 === s.y1, mid = Math.round((horiz ? s.y0 : s.x0) * k), a = (horiz ? s.x0 : s.y0) * k, b = (horiz ? s.x1 : s.y1) * k;
    for (let p = Math.floor(a) - 4; p < b + 4; p += step) {
      const len = Math.min(step, Math.ceil(b) + 4 - p), size = 2 * reach + 1;
      const [x, y] = horiz ? [p, mid - reach] : [mid - reach, p];
      const img = horiz ? g.getImageData(x, y, len, size) : g.getImageData(x, y, size, len), d = img.data;
      const at = (along: number, across: number) => (horiz ? across * len + along : along * size + across) * 4;
      // бумага — самый частый тон вокруг; полоса — где темнее почти весь кусок (буква столько не закрывает)
      const tone = median(Array.from({ length: len * size }, (_, i) => d[i * 4 + 1]));
      const dark = Array.from({ length: size }, (_, q) => { let n = 0; for (let i = 0; i < len; i++) if (d[at(i, q) + 1] < tone - 18) n++; return n > len * 0.7; });
      if (!dark.includes(true)) continue;
      const paper = [0, 1, 2].map((c) => median(Array.from({ length: len * size }, (_, i) => d[i * 4 + c])));
      for (let q = 0; q < size; q++) {
        if (!dark[q] && !dark[q - 1] && !dark[q + 1] && !dark[q - 2] && !dark[q + 2]) continue;
        for (let i = 0; i < len; i++) for (let c = 0; c < 3; c++) d[at(i, q) + c] = paper[c];
      }
      g.putImageData(img, x, y);
    }
  }
}

async function missedCells(tables: Table[], lines: Line[], canvas: HTMLCanvasElement, worker: Worker) {
  const k = DPI / 72;
  const g = canvas.getContext("2d", { willReadFrequently: true })!;
  // одинокий знак прямо на линии сетки — огрызок рамки, а не буква
  for (const { segs } of tables) for (const l of lines) l.words = l.words.filter(({ text, bbox: b, confidence }) => text.trim().length > 1
    || (confidence > 40 && !segs.some((v) => b.x1 > (v.x0 - 1) * k && b.x0 < (v.x1 + 1) * k && b.y1 > (v.y0 - 1) * k && b.y0 < (v.y1 + 1) * k)));
  let left = MAX_CELLS, psm = false;
  for (const t of tables) for (const row of t.rows) for (const c of row) {
    if (c.vmerge === "continue" || left <= 0) continue;
    let r1 = c.r;
    while (c.vmerge === "restart" && t.rows[r1 + 1]?.find((x) => x.c === c.c)?.vmerge === "continue") r1++;
    // внутренность ячейки без линий рамки
    const x0 = Math.round((t.xs[c.c] + 1.5) * k), x1 = Math.round((t.xs[c.c + c.span] - 1.5) * k), y0 = Math.round((t.ys[c.r] + 1.5) * k), y1 = Math.round((t.ys[r1 + 1] - 1.5) * k);
    const w = x1 - x0, h = y1 - y0;
    if (w < 12 || h < 12) continue;
    const inside = lines.flatMap((l) => l.words.map((word) => ({ l, word }))).filter(({ word: { bbox: b } }) => (b.x0 + b.x1) / 2 > x0 && (b.x0 + b.x1) / 2 < x1 && (b.y0 + b.y1) / 2 > y0 && (b.y0 + b.y1) / 2 < y1);
    const good = inside.filter(({ word }) => word.confidence >= 20 && word.text.trim());
    const px = g.getImageData(x0, y0, w, h).data;
    // краска вне уже прочитанных слов
    let ink = 0, bx0 = w, bx1 = 0, by0 = h, by1 = 0;
    const paper = median([...Array(200)].map((_, i) => px[Math.floor((i / 200) * w * h) * 4 + 1]));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (px[(y * w + x) * 4 + 1] > paper - 70) continue;
      const [X, Y] = [x + x0, y + y0];
      if (good.some(({ word: { bbox: b } }) => X >= b.x0 - 6 && X <= b.x1 + 6 && Y >= b.y0 - 8 && Y <= b.y1 + 8)) continue;
      ink++;
      if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
    }
    // точка, соринка или остаток линии — не слово
    if (ink < 60 || bx1 - bx0 < 6 || by1 - by0 < 14 || ink > (bx1 - bx0) * (by1 - by0) * 0.75) continue;
    left--;
    // читаем всю ячейку крупно, с белыми полями
    const zoom = 1.6, pad = 30, cut = document.createElement("canvas");
    [cut.width, cut.height] = [Math.round(w * zoom) + 2 * pad, Math.round(h * zoom) + 2 * pad];
    const cg = cut.getContext("2d")!;
    cg.fillStyle = `rgb(${paper},${paper},${paper})`;
    cg.fillRect(0, 0, cut.width, cut.height);
    cg.imageSmoothingQuality = "high";
    cg.drawImage(canvas, x0, y0, w, h, pad, pad, w * zoom, h * zoom);
    if (!psm) { await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK }); psm = true; }
    const { data } = await worker.recognize(cut, {}, { blocks: true, text: false });
    cut.width = cut.height = 0;
    const X = (v: number) => (v - pad) / zoom + x0, Y = (v: number) => (v - pad) / zoom + y0;
    const box = (b: Line["bbox"]) => ({ x0: X(b.x0), x1: X(b.x1), y0: Y(b.y0), y1: Y(b.y1) });
    const fresh = (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines)).map((l) => ({
      ...l, bbox: box(l.bbox), baseline: { ...l.baseline, ...box(l.baseline) },
      words: l.words.filter((v) => v.confidence >= 45 && /[\p{L}\p{N}№%]/u.test(v.text)).map((v) => ({ ...v, bbox: box(v.bbox) })),
    })).filter((l) => l.words.length);
    // лучше то прочтение, где больше уверенно узнанных букв
    const weight = (ws: Word[]) => ws.reduce((s, v) => s + v.text.trim().length * v.confidence, 0);
    if (weight(fresh.flatMap((l) => l.words)) <= weight(good.map((v) => v.word)) * 1.05) continue;
    for (const { l, word } of inside) l.words.splice(l.words.indexOf(word), 1);
    lines.push(...(fresh as Line[]));
  }
  if (psm) await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
}
const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1];

/** Кружок списка читается как «е», «“ —», «*»: одинокий знак в начале строки, а до текста — широкий отступ. */
function bullet(l: Line) {
  const [a, b, c] = l.words, h = l.bbox.y1 - l.bbox.y0;
  if (!b || !/^[“”"'„*°·•●©®¢eе]$/.test(a.text.trim())) return;
  const dash = c && /^[—–-]$/.test(b.text.trim()), next = dash ? c : b;
  if (next.bbox.x0 - a.bbox.x1 < h * 0.45) return;
  a.text = "•";
  if (dash) l.words.splice(1, 1);
}

/** Слова прочитаны на выровненном снимке — возвращаем их на место, на наклонённую страницу. */
function unskew(lines: Line[], angle: number, w: number, h: number) {
  for (const l of lines) {
    const b = l.baseline, flat = b && b.x1 !== b.x0;
    const base = (x: number) => (flat ? b.y0 + ((b.y1 - b.y0) * (x - b.x0)) / (b.x1 - b.x0) : l.bbox.y1);
    const at = (x: number) => back(x, base(x), angle, w, h);
    for (const word of l.words) {
      const [p, q] = [at(word.bbox.x0), at(word.bbox.x1)], up = word.bbox.y1 - word.bbox.y0;
      word.bbox = { x0: p[0], x1: q[0], y0: Math.min(p[1], q[1]) - up, y1: Math.max(p[1], q[1]) };
    }
    const [p, q] = [at(l.bbox.x0), at(l.bbox.x1)];
    l.baseline = { ...b, x0: p[0], y0: p[1], x1: q[0], y1: q[1] };
    // высота строки (по ней — размер шрифта) от поворота не меняется
    l.bbox = { x0: p[0], x1: q[0], y0: p[1] - (l.bbox.y1 - l.bbox.y0), y1: p[1] };
  }
}

/** Распознанная страница: номер (с 1), снимок области страницы (для перевода координат) и строки со словами. */
export type OcrPage = { n: number; viewport: PageViewport; lines: Line[] };

/**
 * Распознаёт страницы pages (номера с 1) документа doc. Файл не меняет — это делает writeOcr, поэтому
 * распознавание может идти в фоне по копии документа, пока человек работает с ним дальше.
 */
export async function recognize(doc: PDFDocumentProxy, pages: number[], onProgress: OcrProgress, signal: AbortSignal): Promise<OcrPage[]> {
  // на обычном компьютере две страницы сразу; при 4 ГБ — по одной
  const pool = pages.length > 1 ? ocrWorkers : 1;
  let next = 0, done = 0;
  const parts = new Map<number, number>(); // страница → доля прочитанного
  const report = (n: number) => onProgress(n, done, pages.length, Math.min(pages.length - done, [...parts.values()].reduce((a, b) => a + b, 0)));
  const workers: Worker[] = [];
  // английская модель для перепроверки — только если на страницах нашлись подозрительные слова
  let engWorker: Promise<Worker> | null = null;
  const eng = () => (engWorker ??= createWorker("eng", OEM.LSTM_ONLY, options()).then(async (w) => { await w.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_WORD }); return w; }));
  let stop = () => {};
  const stopped = new Promise<never>((_, no) => { stop = () => no(new DOMException("Распознавание отменено", "AbortError")); });
  stopped.catch(() => {}); // отмену ждём ниже
  const abort = () => { for (const w of workers) w.terminate(); engWorker?.then((w) => w.terminate()); stop(); };
  signal.addEventListener("abort", abort);
  const out: OcrPage[] = [];
  const run = async () => {
    let mine = 0;
    const worker = await createWorker(["rus", "kaz", "eng"], OEM.LSTM_ONLY, options((m) => {
      if (m.status !== "recognizing text" || !mine) return;
      parts.set(mine, Math.max(parts.get(mine) ?? 0, m.progress));
      report(mine);
    }));
    workers.push(worker);
    if (signal.aborted) { worker.terminate(); return; }
    while (next < pages.length && !signal.aborted) {
      mine = pages[next++];
      parts.set(mine, 0);
      report(mine);
      out.push(await readPage(doc, mine, worker, eng));
      parts.delete(mine);
      done++;
    }
  };
  try {
    if (signal.aborted) abort();
    await Promise.race([Promise.all(Array.from({ length: pool }, run)), stopped]);
    return out.sort((a, b) => pages.indexOf(a.n) - pages.indexOf(b.n));
  } finally {
    signal.removeEventListener("abort", abort);
    if (!signal.aborted) await Promise.all([...workers.map((w) => w.terminate()), (engWorker as Promise<Worker> | null)?.then((w) => w.terminate())]);
  }
}

async function readPage(doc: PDFDocumentProxy, n: number, worker: Worker, eng: () => Promise<Worker>): Promise<OcrPage> {
  const { canvas: photo, viewport } = await render(doc, n);
  // скан лёг криво: читаем выровненный снимок, а слова потом ставим на их настоящие места
  const angle = skewOf(photo), canvas = angle ? rotated(photo, angle) : photo;
  if (angle) photo.width = photo.height = 0;
  const tables = gridOf(canvas);
  eraseGrid(tables, canvas);
  whiten(canvas);
  const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
  const lines = (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines));
  await missedCells(tables, lines, canvas, worker);
  for (const l of lines) bullet(l);
  tidy(lines);
  await fixLatin(lines, canvas, eng);
  if (angle) unskew(lines, angle, canvas.width, canvas.height);
  canvas.width = canvas.height = 0;
  return { n, viewport, lines };
}

// буквы, у которых прописная и строчная отличаются только высотой
const SAME = /^[ШТСКВЗОХРУИНПГДЛМЦЧЖЭЮЯЕЫЬЪЩ]{2,}\.?,?$/;
/** Частые ошибки чтения: похожие знаки, которые видны по соседям. */
function tidy(lines: Line[]) {
  // цифры той же строки (и соседних ячеек) показывают высоту прописных букв
  const digits = lines.flatMap((l) => l.words).filter((w) => /^\d[\d.,]*$/.test(w.text.trim())).map((w) => w.bbox);
  for (const l of lines) l.words.forEach((w, i) => {
    const t = w.text.trim();
    // «№» модель часто читает как «Ме» или «Ne» — таких слов нет
    if (/^(Ме|Мe|Nе|Ne|Ng)$/.test(t)) w.text = "№";
    // «ООО «Пример»» — три буквы, а не три нуля
    else if (t === "000" && /^[«"“]/.test(l.words[i + 1]?.text ?? "")) w.text = "ООО";
    // «г/м²»: маленькая двойка читается как «?», «*» или «°»
    else if (/^[гr]\/[мm][?*°²]/.test(t)) w.text = t.replace(/^[гr]\/[мm][?*°²]/, "г/м²");
    else if (/^(\d*)[мm][?*²](?=[,.;:)]?$)/.test(t) && (/^\d/.test(t) || /\d$/.test(l.words[i - 1]?.text.trim() ?? ""))) w.text = t.replace(/[мm][?*²]/, "м²");
    // «шт.» прописными: у этих букв форма одна, отличается высота
    else if (SAME.test(t)) {
      const h = w.bbox.y1 - w.bbox.y0, mid = (w.bbox.y0 + w.bbox.y1) / 2;
      const near = digits.filter((b) => Math.abs((b.y0 + b.y1) / 2 - mid) < h).map((b) => b.y1 - b.y0);
      if (near.length && h < median(near) * 0.86) w.text = t.toLowerCase();
    }
  });
}

/**
 * Вшивает распознанный текст невидимым слоем в bytes. Если страницы с тех пор изменились (удалены, повёрнуты,
 * другого размера) — AbortError: координаты слов уже не совпали бы с картинкой.
 */
// ---------- Прежний распознанный слой ----------
// writeText кладёт текст отдельным потоком содержимого, где только невидимый текст (3 Tr). По этому признаку
// его можно найти и заменить при повторном распознавании — иначе на странице оказалось бы два слоя текста.
function ocrStreams(pdf: PDFDocument, page: PDFPage): PDFRef[] {
  const c = page.node.get(PDFName.of("Contents"));
  const refs = c instanceof PDFArray ? c.asArray() : c ? [c] : [];
  return refs.filter((r): r is PDFRef => {
    const s = r instanceof PDFRef ? pdf.context.lookup(r) : null;
    if (!(s instanceof PDFStream)) return false;
    try {
      const data = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents();
      const t = new TextDecoder("latin1").decode(data);
      return /\b3\s+Tr\b/.test(t) && !/\b[0-27]\s+Tr\b/.test(t) && /^\s*(BT\b[\s\S]*?\bET\s*)+$/.test(t);
    } catch {
      return false;
    }
  });
}

/** Страницы (с 1), где уже есть распознанный программой текст — для «Распознать заново». */
export async function ocrLayerPages(bytes: Uint8Array) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  return pdf.getPages().flatMap((p, i) => (ocrStreams(pdf, p).length ? [i + 1] : []));
}

function dropOcrLayer(pdf: PDFDocument, page: PDFPage) {
  const old = ocrStreams(pdf, page);
  const c = page.node.get(PDFName.of("Contents"));
  if (!old.length || !(c instanceof PDFArray)) return;
  for (let i = c.size() - 1; i >= 0; i--) if (old.some((r) => r === c.get(i))) c.remove(i);
}

/** replace — сначала убрать прежний распознанный слой этих страниц (повторное распознавание). */
export async function writeOcr(bytes: Uint8Array, pages: OcrPage[], replace = false) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const changed = () => new DOMException("Документ изменился во время распознавания — запустите распознавание снова", "AbortError");
  for (const r of pages) {
    if (r.n > pdf.getPageCount()) throw changed();
    const page = pdf.getPage(r.n - 1);
    const box = page.getCropBox();
    const [x1, y1, x2, y2] = r.viewport.viewBox;
    const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
    if ((((page.getRotation().angle % 360) + 360) % 360) !== r.viewport.rotation || !near(box.width, x2 - x1) || !near(box.height, y2 - y1)) throw changed();
  }
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(await (await fetch(FONT)).arrayBuffer(), { subset: true });
  for (const r of pages) {
    if (replace) dropOcrLayer(pdf, pdf.getPage(r.n - 1));
    writeText(pdf, r.n - 1, r.viewport, r.lines, font);
  }
  return await cleanSave(pdf);
}

/** Распознать и сразу вшить (замазывание, пакетная обработка). */
export async function ocr(doc: PDFDocumentProxy, bytes: Uint8Array, pages: number[], onProgress: OcrProgress, signal: AbortSignal) {
  return writeOcr(bytes, await recognize(doc, pages, onProgress, signal));
}

type Font = Awaited<ReturnType<PDFDocument["embedFont"]>>;

function writeText(pdf: PDFDocument, index: number, viewport: PageViewport, lines: Line[], font: Font) {
  const page = pdf.getPage(index);
  const key = page.node.newFontDictionary(font.name, font.ref);
  const scale = DPI / 72;
  const ops = [];
  // слова пишем в порядке чтения по колонкам: тогда выделение и копирование не цепляют соседнюю колонку
  const list = [...words(lines)].map((w) => ({ ...w, y0: Math.min(w.y0, w.y1) - w.h * 0.8, y1: Math.max(w.y0, w.y1), base0: w.y0, base1: w.y1 }));
  const ordered = columnOrder(list)?.flat() ?? list;
  for (const o of ordered) {
    const w = { ...o, y0: o.base0, y1: o.base1 };
    // пиксели снимка → координаты PDF (учитывает поворот страницы и смещение CropBox)
    const [ax, ay] = viewport.convertToPdfPoint(w.x0, w.y0);
    const [bx, by] = viewport.convertToPdfPoint(w.x1, w.y1);
    const len = Math.hypot(bx - ax, by - ay);
    const size = Math.max(2, (w.h / scale) * 0.82);
    const natural = font.widthOfTextAtSize(w.text, size);
    if (!len || !natural) continue;
    ops.push(
      beginText(),
      setFontAndSize(key, size),
      setTextRenderingMode(TextRenderingMode.Invisible),
      setCharacterSqueeze((100 * len) / natural), // растягиваем слово ровно по ширине на скане
      rotateAndSkewTextRadiansAndTranslate(Math.atan2(by - ay, bx - ax), 0, 0, ax, ay),
      showText(font.encodeText(w.text)),
      endText(),
    );
  }
  if (ops.length) page.pushOperators(...ops);
}
