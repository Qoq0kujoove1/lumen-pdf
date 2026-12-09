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

const OCR = new URL("ocr/", document.baseURI).href;
// невидимый текст — шрифтом интерфейса Golos: в нём есть и казахские буквы (в Liberation Sans из pdf.js их нет)
const FONT = new URL("fonts/golos.ttf", document.baseURI).href;
import { ocrDpi } from "./perf";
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

/** Слова строки с линией шрифта: по ней ставим невидимый текст, чтобы выделение совпало с буквами. */
function* words(lines: Line[]) {
  for (const line of lines) {
    const b = line.baseline;
    const baseAt = (x: number) =>
      b && b.x1 !== b.x0 ? b.y0 + ((b.y1 - b.y0) * (x - b.x0)) / (b.x1 - b.x0) : line.bbox.y1;
    for (const w of line.words) {
      const text = w.text.trim();
      if (!text || w.confidence < 20) continue;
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
  if (!/[A-Za-z]/.test(e) || CYR.test(e) || !/^[A-Za-z0-9.,:;\-\/&%@()'"]+$/.test(e) || e === asLatin(core(w.text))) return false;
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
      const rectangle = { left: Math.max(0, w.bbox.x0 - pad), top: Math.max(0, w.bbox.y0 - pad), width: w.bbox.x1 - w.bbox.x0 + 2 * pad, height: w.bbox.y1 - w.bbox.y0 + 2 * pad };
      const { data } = await (await eng()).recognize(canvas, { rectangle });
      const text = data.text.trim();
      if (preferLatin(w, text, data.confidence, latinNearby)) w.text = text;
    }
  }
}

/** Распознанная страница: номер (с 1), снимок области страницы (для перевода координат) и строки со словами. */
export type OcrPage = { n: number; viewport: PageViewport; lines: Line[] };

/**
 * Распознаёт страницы pages (номера с 1) документа doc. Файл не меняет — это делает writeOcr, поэтому
 * распознавание может идти в фоне по копии документа, пока человек работает с ним дальше.
 */
export async function recognize(doc: PDFDocumentProxy, pages: number[], onProgress: OcrProgress, signal: AbortSignal): Promise<OcrPage[]> {
  let current = 0;
  const worker = await createWorker(["rus", "kaz", "eng"], OEM.LSTM_ONLY, options((m) => { if (m.status === "recognizing text") onProgress(pages[current], current, pages.length, m.progress); }));
  // английская модель для перепроверки — только если на страницах нашлись подозрительные слова
  let engWorker: Promise<Worker> | null = null;
  const eng = () => (engWorker ??= createWorker("eng", OEM.LSTM_ONLY, options()).then(async (w) => { await w.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_WORD }); return w; }));
  const abort = () => { worker.terminate(); engWorker?.then((w) => w.terminate()); };
  signal.addEventListener("abort", abort);
  const out: OcrPage[] = [];
  try {
    for (; current < pages.length; current++) {
      if (signal.aborted) break;
      const n = pages[current];
      onProgress(n, current, pages.length, 0);
      const { canvas, viewport } = await render(doc, n);
      const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
      const lines = (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines));
      await fixLatin(lines, canvas, eng);
      canvas.width = canvas.height = 0;
      out.push({ n, viewport, lines });
    }
    if (signal.aborted) throw new DOMException("Распознавание отменено", "AbortError");
    return out;
  } finally {
    signal.removeEventListener("abort", abort);
    if (!signal.aborted) await Promise.all([worker.terminate(), (engWorker as Promise<Worker> | null)?.then((w) => w.terminate())]);
  }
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
