// Разбор страницы для конвертации с вёрсткой (Word, веб-страница). Страница делится на слои:
// - текст: строки и куски строк на своих местах, со шрифтом, размером, жирностью, курсивом и цветом;
// - картинки: каждая отдельно, на своём месте и своего размера — в Word их можно двигать и заменять;
// - графика: линии таблиц, рамки, заливки — одной прозрачной картинкой под текстом.
// pdf.js умеет рисовать страницу не целиком, а только выбранные команды (operationsFilter): так получаем
// каждый слой отдельно. Цвет текста берём с отрисовки одного текста — по точкам под буквами.
import { AnnotationMode, OPS, Util, type PDFDocumentProxy, type PDFPageProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { toBlob } from "./export";
import { gutters } from "./columns";
import { rotated } from "./deskew";
import { SCAN_SCALE, scanPictures, styleWords } from "./scanstyle";
import { cellAt, findTables, freeTables, horizontals, rasterSegs, ruledTables, splitGap, vectorSegs, type Table } from "./tables";

export type Progress = (done: number, total: number) => void;
/** Кусок строки одним оформлением. x0, x1 — в пунктах от левого края страницы; y — его линия букв (у индексов своя);
 *  sub — исходного шрифта на компьютере нет, взят похожий;
 *  u, strike — подчёркнут, зачёркнут (в PDF это отдельные линии), link — адрес ссылки. */
export type Run = { text: string; font: string; bold: boolean; italic: boolean; size: number; color: string; x0: number; x1: number; y: number; sub?: boolean; u?: boolean; strike?: boolean; link?: string };
/** Строка: y — линия букв в пунктах от верха страницы; segs — части строки, разнесённые далеко (колонки, ячейки);
 *  mark — маркер или номер пункта списка перед текстом. */
export type Row = { y: number; size: number; segs: Run[][]; mark?: Run };
/** Картинка на странице: место и размер в пунктах от левого верхнего угла. graphics — слой линий и заливок. */
export type Picture = { x: number; y: number; w: number; h: number; data: Uint8Array; type: "png" | "jpeg"; graphics?: boolean; free?: boolean };
/** Таблица с цветом рамок (RRGGBB). */
export type PageTable = Table & { color: string };
/** Повёрнутая строка: x, y — начало линии букв; angle — градусы по часовой стрелке; width — длина строки. */
export type Turned = { x: number; y: number; angle: number; width: number; run: Run };
/** Отдельная горизонтальная линейка на странице (не таблица и не подчёркивание) — только для режима «удобно править». */
export type Rule = { x0: number; x1: number; y: number; w: number };
export type PageLayout = { width: number; height: number; rows: Row[]; pictures: Picture[]; tables: PageTable[]; turned: Turned[]; rules: Rule[] };

const TEXT = new Set<number>([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText]);
const IMAGE = new Set<number>([OPS.paintImageXObject, OPS.paintInlineImageXObject]);
const PAINT = new Set<number>([
  OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke,
  OPS.shadingFill, OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup, OPS.paintImageMaskXObjectRepeat, OPS.paintSolidColorImageMask,
  OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup, OPS.paintImageXObjectRepeat, OPS.rawFillPath,
]);
/** Команда рисует (а не меняет состояние). Путь с endPath — это обрезка, её оставляем всем слоям. */
const paints = (fn: number, args: unknown[] | null) => (fn === OPS.constructPath ? args?.[0] !== OPS.endPath : PAINT.has(fn));

const MAX_IMAGES = 40; // больше — значки и узоры: они идут в слой графики
const IMG_SCALE = 200 / 72;
const TEXT_SCALE = 2;
const RASTER_SCALE = 150 / 72; // поиск линий таблиц на снимке скана

type OpList = { fnArray: number[]; argsArray: (unknown[] | null)[] };

/** Шрифт PDF → имя шрифта для Word: «ABCDEF+TimesNewRomanPS-BoldMT» → «Times New Roman», жирный. */
export function fontFace(pdfName: string, flags: { bold?: boolean; italic?: boolean; serif?: boolean; mono?: boolean } = {}) {
  const name = pdfName.replace(/^[A-Z]{6}\+/, "");
  const style = /bold|black|heavy|semibold|demi/i.test(name), slant = /italic|oblique|kursiv/i.test(name);
  let base = name.split(/[,-]/)[0]
    .replace(/(PSMT|PS|MT)$/, "")
    .replace(/(Bold|Italic|Oblique|Regular|Semibold|SemiBold|Light|Medium|Black|Book|Normal)+$/, "")
    .replace(/(PSMT|PS|MT)$/, "");
  base = base.replace(/([a-zа-яё])([A-ZА-ЯЁ])/g, "$1 $2").replace(/_/g, " ").trim();
  const MAP: [RegExp, string][] = [
    [/^helvetica|^liberation sans$|^nimbus sans|^arimo$/i, "Arial"],
    [/^times( roman)?$|^times-?roman$|^liberation serif$|^nimbus rom|^tinos$/i, "Times New Roman"],
    [/^courier$|^liberation mono$|^nimbus mono|^cousine$/i, "Courier New"],
  ];
  const known = MAP.find(([re]) => re.test(base))?.[1];
  // «F1», «T3», «CIDFont» — имя ничего не говорит: берём по признакам шрифта
  const junk = !base || base.length < 3 || /^(F|T|C|TT|R)\d+$|^CIDFont|^Font\d*$|^Type3$/i.test(base);
  const generic = flags.mono ? "Courier New" : flags.serif ? "Times New Roman" : "Arial";
  // шрифта нет на этом компьютере (встроенный в PDF, как Golos) — Word подставил бы случайный, берём похожий стандартный
  const face = known ?? (junk || !installed(base) ? generic : base);
  return { face, sub: !known && face !== base, bold: !!flags.bold || style, italic: !!flags.italic || slant };
}

const installedCache = new Map<string, boolean>();
/** Шрифт установлен в системе: строка им шире или уже, чем запасным шрифтом (проверка по двум запасным). */
function installed(face: string) {
  let ok = installedCache.get(face);
  if (ok === undefined) {
    const sample = "мМwWiIlЁё1234567890";
    const w = (font: string) => { measureCtx.font = `40px ${font}`; return measureCtx.measureText(sample).width; };
    ok = ["monospace", "serif"].some((g) => w(`"${face.replace(/"/g, "")}", ${g}`) !== w(g));
    installedCache.set(face, ok);
  }
  return ok;
}

async function layer(page: PDFPageProxy, scale: number, filter: (i: number, ol: OpList) => boolean) {
  const vp = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  await page.render({
    canvas, canvasContext: ctx, viewport: vp, background: "rgba(0,0,0,0)", annotationMode: AnnotationMode.ENABLE_STORAGE,
    operationsFilter: (i: number, ol: OpList) => filter(i, ol),
  } as Parameters<PDFPageProxy["render"]>[0]).promise;
  return canvas;
}

/** Где на холсте есть что-то видимое (не прозрачное и не белое). null — пусто. */
function inkBox(px: Uint8ClampedArray, w: number, h: number, ignoreWhite: boolean) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      const p = row + x * 4;
      if (px[p + 3] < 8) continue;
      if (ignoreWhite && px[p] > 245 && px[p + 1] > 245 && px[p + 2] > 245) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      y1 = y;
    }
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/** Кусок холста картинкой; без прозрачности — JPEG (фото в разы меньше), иначе PNG. */
async function crop(src: HTMLCanvasElement, b: { x0: number; y0: number; x1: number; y1: number }, scale: number, graphics = false): Promise<Picture> {
  const c = document.createElement("canvas");
  c.width = b.x1 - b.x0;
  c.height = b.y1 - b.y0;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(src, b.x0, b.y0, c.width, c.height, 0, 0, c.width, c.height);
  let opaque = !graphics && c.width * c.height > 40000;
  if (opaque) {
    const px = ctx.getImageData(0, 0, c.width, c.height).data;
    for (let i = 3; i < px.length; i += 4) if (px[i] < 255) { opaque = false; break; }
  }
  const type = opaque ? "jpeg" : "png";
  const data = new Uint8Array(await (await toBlob(c, `image/${type}`, 0.9)).arrayBuffer());
  c.width = c.height = 0;
  return { x: b.x0 / scale, y: b.y0 / scale, w: (b.x1 - b.x0) / scale, h: (b.y1 - b.y0) / scale, data, type, graphics };
}

const measureCtx = document.createElement("canvas").getContext("2d")!;
/** Ширина текста шрифтом, которым его покажет Word (шрифты Windows есть и у окна программы). */
export function natural(text: string, font: string, bold: boolean, italic: boolean, size: number) {
  measureCtx.font = `${italic ? "italic " : ""}${bold ? "bold " : ""}${size}px "${font}", sans-serif`;
  return measureCtx.measureText(text).width;
}

const hex2 = (n: number) => Math.round(n).toString(16).padStart(2, "0");

type Part = { x: number; end: number; y: number; size: number; str: string; font: string; bold: boolean; italic: boolean; color: string; hidden: boolean; k?: number; sub?: boolean; u?: boolean; strike?: boolean; link?: string };

/** Где на самом деле кончаются буквы куска (пт): pdf.js включает в ширину хвостовые сдвиги строки. */
function inkRight(px: Uint8ClampedArray, w: number, h: number, x0: number, y0: number, x1: number, y1: number) {
  const X0 = Math.max(0, Math.floor(x0 * TEXT_SCALE)), X1 = Math.min(w - 1, Math.ceil(x1 * TEXT_SCALE));
  const Y0 = Math.max(0, Math.floor(y0 * TEXT_SCALE)), Y1 = Math.min(h, Math.ceil(y1 * TEXT_SCALE));
  for (let x = X1; x >= X0; x--) for (let y = Y0; y < Y1; y++) if (px[(y * w + x) * 4 + 3] > 100) return (x + 1) / TEXT_SCALE;
  return null;
}

/** Цвет текста под прямоугольником: среднее по плотным точкам слоя текста. hidden — букв не видно (невидимый текст скана). */
function sampleColor(px: Uint8ClampedArray, w: number, h: number, x0: number, y0: number, x1: number, y1: number) {
  let r = 0, g = 0, b = 0, n = 0, top = 0;
  const X0 = Math.max(0, Math.floor(x0 * TEXT_SCALE)), X1 = Math.min(w, Math.ceil(x1 * TEXT_SCALE));
  const Y0 = Math.max(0, Math.floor(y0 * TEXT_SCALE)), Y1 = Math.min(h, Math.ceil(y1 * TEXT_SCALE));
  for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) top = Math.max(top, px[(y * w + x) * 4 + 3]);
  if (top < 10) return { color: "000000", hidden: true };
  const min = top >= 160 ? 160 : top * 0.85;
  for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) {
    const p = (y * w + x) * 4;
    if (px[p + 3] < min) continue;
    // полупрозрачный текст (водяной знак) — цвет, каким он виден на белой бумаге
    const a = top >= 160 ? 1 : px[p + 3] / 255;
    r += px[p] * a + 255 * (1 - a); g += px[p + 1] * a + 255 * (1 - a); b += px[p + 2] * a + 255 * (1 - a); n++;
  }
  return { color: hex2(r / n) + hex2(g / n) + hex2(b / n), hidden: false };
}

/** pictures: false — без картинок и слоя графики (для таблиц Excel они не нужны, а это самое долгое). */
async function pageLayout(page: PDFPageProxy, pictures: boolean, flow: boolean): Promise<PageLayout> {
  const vp = page.getViewport({ scale: 1 });
  const ol = (await page.getOperatorList({ annotationMode: AnnotationMode.ENABLE_STORAGE })) as unknown as OpList;
  const tc = await page.getTextContent();

  // команды внутри пометок (штампы, надписи): их текст в текстовый слой не попадает — пусть остаётся картинкой
  const inAnnot = new Uint8Array(ol.fnArray.length);
  for (let i = 0, depth = 0; i < ol.fnArray.length; i++) {
    if (ol.fnArray[i] === OPS.beginAnnotation) depth++;
    inAnnot[i] = depth ? 1 : 0;
    if (ol.fnArray[i] === OPS.endAnnotation) depth = Math.max(0, depth - 1);
  }
  const images = ol.fnArray.flatMap((f, i) => (IMAGE.has(f) ? [i] : []));
  const separate = new Set(images.length <= MAX_IMAGES ? images : []);

  // таблицы по линиям из команд страницы (у скана линии на снимке — их ищем ниже)
  const vectorTables = findTables(vectorSegs(ol, vp.transform));
  const wallIn = (tables: Table[], x0: number, x1: number, y: number) =>
    tables.some((t) => t.segs.some((s) => s.x0 === s.x1 && s.x0 > x0 - 0.5 && s.x0 < x1 + 0.5 && y > s.y0 && y < s.y1));

  // ---------- текст ----------
  const textCanvas = await layer(page, TEXT_SCALE, (i, l) => !paints(l.fnArray[i], l.argsArray[i]) || (TEXT.has(l.fnArray[i]) && !inAnnot[i]));
  const tpx = textCanvas.getContext("2d")!.getImageData(0, 0, textCanvas.width, textCanvas.height).data;
  const parts: Part[] = [];
  const turned: Turned[] = [];
  // криво лежащий скан: все строки наклонены одинаково и чуть-чуть — выравниваем страницу целиком
  const tilt = tiltOf(tc.items as TextItem[], vp.transform);
  const [tc_, ts] = [Math.cos(-tilt), Math.sin(-tilt)], [mx, my] = [vp.width / 2, vp.height / 2];
  const level = [tc_, ts, -ts, tc_, mx - mx * tc_ + my * ts, my - mx * ts - my * tc_];
  for (const it of tc.items as TextItem[]) {
    if (!("str" in it) || !it.str) continue;
    const m = tilt ? Util.transform(level, Util.transform(vp.transform, it.transform)) : Util.transform(vp.transform, it.transform);
    const size = Math.hypot(m[2], m[3]) || it.height || 10;
    const x = m[4], y = m[5];
    // по направлению строки: в пунктах вьюпорта ширина та же, что в PDF (масштаб 1)
    const upright = Math.abs(m[1]) <= 0.05 * Math.abs(m[0]) && m[0] > 0;
    let end = x + it.width * (m[0] / Math.hypot(it.transform[0], it.transform[1]) || 1);
    const ink = upright && it.str.trim() ? inkRight(tpx, textCanvas.width, textCanvas.height, x, y - size * 0.75, end, y + size * 0.15) : null;
    if (ink !== null && ink > x) end = Math.min(end, ink + size * 0.05);
    let font = it.fontName, bold = false, italic = false, sub = false;
    const symbols = plainSymbols(it.str);
    try {
      const f = page.commonObjs.get(it.fontName) as { name?: string; bold?: boolean; italic?: boolean; black?: boolean; isSerifFont?: boolean; isMonospace?: boolean; fallbackName?: string };
      const face = fontFace(f.name || f.fallbackName || "", { bold: f.bold || f.black, italic: f.italic, serif: f.isSerifFont || f.fallbackName === "serif", mono: f.isMonospace || f.fallbackName === "monospace" });
      ({ face: font, bold, italic, sub } = face);
      if (/^(symbol|wingdings|webdings|zapf)/i.test(font)) font = "Arial"; // текст у них уже обычными знаками Юникода
    } catch {
      font = tc.styles[it.fontName]?.fontFamily === "serif" ? "Times New Roman" : "Arial";
    }
    if (symbols !== it.str) { it.str = symbols; font = "Arial"; } // знаки шрифтов Symbol и Wingdings — обычными
    if (!upright) {
      if (it.str.trim()) {
        const angle = Math.atan2(m[1], m[0]);
        const [c, s] = [Math.cos(angle), Math.sin(angle)];
        // точки под буквами: прямоугольник вокруг повёрнутой строки
        const xs = [0, it.width].flatMap((t) => [0, size * 0.75].map((h) => x + c * t + s * h)), ys = [0, it.width].flatMap((t) => [0, size * 0.75].map((h) => y + s * t - c * h));
        const { color, hidden } = sampleColor(tpx, textCanvas.width, textCanvas.height, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
        if (!hidden) addTurned(turned, { x, y, angle: (angle * 180) / Math.PI, width: it.width, run: { text: it.str, font, bold, italic, size, color, x0: 0, x1: it.width, y } });
      }
      continue;
    }
    const { color, hidden } = it.str.trim() ? sampleColor(tpx, textCanvas.width, textCanvas.height, x, y - size * 0.75, end, y + size * 0.15) : { color: "000000", hidden: false };
    const part: Omit<Part, "x" | "end" | "str"> = { y, size, font, bold, italic, color, hidden, ...(sub && { sub }) };
    if (hidden) part.k = (end - x) / (natural(it.str, font, bold, italic, size) || 1); // распознанное слово: настоящая ширина к обычной
    // пробелы растянуты (слова разнесены по ширине строки): каждое слово — на своё место, иначе в Word
    // кусок пришлось бы растягивать межбуквенным интервалом
    const spaces = it.str.match(/ /g)?.length ?? 0;
    const w = (s: string) => natural(s, font, bold, italic, size);
    const extra = spaces ? (end - x - w(it.str)) / spaces : 0;
    // кусок пересекает вертикаль таблицы (две ячейки одним куском) — тоже по словам, по их местам
    const crosses = spaces > 0 && wallIn(vectorTables, x + 1, end - 1, y - size * 0.3);
    if (crosses) {
      const k = (end - x) / (w(it.str) || 1);
      for (const m of it.str.matchAll(/\S+/g)) {
        const wx = x + w(it.str.slice(0, m.index)) * k;
        parts.push({ ...part, x: wx, end: wx + w(m[0]) * k, str: m[0] });
      }
    } else if (!hidden && extra > size * (sub ? 1 : 0.35)) // у заменённого шрифта ширина своя: небольшая разница — ещё не растянутая строка
     {
      for (const m of it.str.matchAll(/\S+/g)) {
        const wx = x + w(it.str.slice(0, m.index)) + extra * (it.str.slice(0, m.index).match(/ /g)?.length ?? 0);
        parts.push({ ...part, x: wx, end: wx + w(m[0]), str: m[0] });
      }
    } else parts.push({ ...part, x, end, str: it.str });
  }
  textCanvas.width = textCanvas.height = 0;
  const visible = parts.filter((p) => p.str.trim());
  // скан с распознанным (невидимым) текстом: показываем текст чёрным, а снимок страницы не переносим
  const scan = visible.length > 0 && visible.filter((p) => p.hidden).length > visible.length / 2;
  let photo: HTMLCanvasElement | null = null; // снимок страницы: по нему узнаём шрифт и вырезаем печати, подписи, фото
  let boxes: ReturnType<typeof styleWords> = new Map();
  if (scan) {
    photo = await layer(page, SCAN_SCALE, () => true);
    if (tilt) { const p = rotated(photo, tilt); photo.width = photo.height = 0; photo = p; }
    const hidden = parts.filter((p) => p.hidden && p.str.trim());
    for (const p of hidden) p.color = "000000";
    const before = hidden.map((p) => natural(p.str, p.font, p.bold, p.italic, p.size));
    boxes = styleWords(hidden, photo);
    hidden.forEach((p, i) => { p.k = (p.k ?? 1) * (before[i] / (natural(p.str, p.font, p.bold, p.italic, p.size) || 1)); });
    scanSizes(parts);
  }

  // ---------- таблицы ----------
  // по линиям из команд страницы; у скана линии — на снимке
  let found: Table[];
  const scanColor = new Map<Table, string>();
  let lineSegs: ReturnType<typeof rasterSegs> | null = null, linePx: Uint8ClampedArray | null = null, lineW = 0; // линии со снимка
  if (scan) {
    let sc = await layer(page, RASTER_SCALE, () => true);
    if (tilt) sc = rotated(sc, tilt);
    const spx = sc.getContext("2d")!.getImageData(0, 0, sc.width, sc.height).data;
    lineSegs = rasterSegs(spx, sc.width, sc.height, RASTER_SCALE);
    [linePx, lineW] = [spx, sc.width];
    found = findTables(lineSegs);
    for (const t of found) scanColor.set(t, segColor(spx, sc.width, t, RASTER_SCALE));
    sc.width = sc.height = 0;
  } else found = vectorTables;
  // таблицы без вертикалей: только горизонтальные линии, столбцы — по пустым промежуткам в тексте
  const inFound = (s: { x0: number; y0: number }) => found.some((t) => s.x0 >= t.xs[0] - 3 && s.x0 <= t.xs.at(-1)! + 3 && s.y0 >= t.ys[0] - 3 && s.y0 <= t.ys.at(-1)! + 3);
  const ruled = ruledTables((lineSegs ?? vectorSegs(ol, vp.transform)).filter((s) => !inFound(s)), parts.filter((p) => p.str.trim()));
  for (const t of ruled) if (lineSegs) scanColor.set(t, segColor(linePx!, lineW, t, RASTER_SCALE));
  found = [...found, ...ruled];
  // таблицы совсем без линий — по тексту, который ещё не попал в найденные
  const loose = parts.filter((p) => p.str.trim() && !found.some((t) => cellAt(t, p.x + 1, p.y - p.size * 0.3)));
  const prose = gutters(loose.map((p) => ({ x0: p.x, x1: p.end, y0: p.y - p.size * 0.8, y1: p.y + p.size * 0.2, text: p.str })));
  found = [...found, ...freeTables(loose, (x) => prose.some((g) => Math.abs(g - x) < 30), (s) => LIST_MARK.test(s))];
  const tableOps = new Set(found.flatMap((t) => [...t.ops]));
  // линия под словами — подчёркивание, поперёк — зачёркивание: становятся оформлением текста, а не рисунком
  const rules: Rule[] = [];
  if (!scan) {
    const usage = new Map<number, boolean>(); // команда → все её линии стали оформлением текста (или линейками)
    for (const h of horizontals(vectorSegs(ol, vp.transform))) {
      if (h.w > 2.5 || h.ops.some((o) => tableOps.has(o))) continue;
      let covered = 0;
      const near = parts.filter((p) => p.str.trim() && p.end > h.x0 + 1 && p.x < h.x1 - 1 && (h.y0 - p.y) / p.size > -0.42 && (h.y0 - p.y) / p.size < 0.3 && Math.abs((h.y0 - p.y) / p.size + 0.08) > 0.06);
      for (const p of near) covered += Math.min(p.end, h.x1) - Math.max(p.x, h.x0);
      const text = covered > (h.x1 - h.x0) * 0.75; // почти вся линия — под буквами
      if (text) for (const p of near) mark(parts, p, h.x0, h.x1, h.y0 > p.y ? { u: true } : { strike: true });
      else if (flow && h.x1 - h.x0 > 40) rules.push({ x0: h.x0, x1: h.x1, y: h.y0, w: h.w });
      for (const o of h.ops) usage.set(o, (usage.get(o) ?? true) && (text || (flow && h.x1 - h.x0 > 40)));
    }
    for (const [o, all] of usage) if (all) tableOps.add(o);
  }
  // рисунки на скане: прочитанное внутри печати — не текст документа
  const cuts = scan && pictures ? scanPictures(photo!, parts.filter((p) => p.hidden && p.str.trim()), boxes, found) : null;
  if (cuts?.drop.size) for (let i = parts.length - 1; i >= 0; i--) if (cuts.drop.has(parts[i])) parts.splice(i, 1);
  if (photo) photo.width = photo.height = 0;
  // ссылки: только обычные адреса (как и при щелчке в программе)
  for (const a of await page.getAnnotations().catch(() => [])) {
    if (a.subtype !== "Link" || typeof a.url !== "string" || !/^(https?|mailto):/i.test(a.url)) continue;
    const [ax, ay] = vp.convertToViewportPoint(a.rect[0], a.rect[1]), [bx, by] = vp.convertToViewportPoint(a.rect[2], a.rect[3]);
    const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
    for (const p of parts.filter((q) => /[\p{L}\p{N}]/u.test(q.str) && q.end > x0 && q.x < x1 && q.y - q.size * 0.3 > y0 && q.y - q.size * 0.3 < y1)) mark(parts, p, x0, x1, { link: a.url });
  }

  // ---------- картинки ----------
  const pics: Picture[] = [];
  const pageArea = vp.width * vp.height;
  // линии таблиц станут рамками ячеек в Word — в слой графики их не рисуем
  const tables: PageTable[] = [];
  for (const t of found) tables.push({ ...t, color: scanColor.get(t) ?? await lineColor(page, t) });
  if (pictures || tables.length) {
    const g = await layer(page, IMG_SCALE, (i, l) => !(separate.has(i) || tableOps.has(i) || (TEXT.has(l.fnArray[i]) && !inAnnot[i])));
    const gctx = g.getContext("2d", { willReadFrequently: true })!;
    // закрашенная ячейка таблицы — заливка ячейки, а не рисунок под таблицей
    for (const t of tables) for (const row of t.rows) for (const c of row) {
      const [x0, x1, y0, y1] = [t.xs[c.c], t.xs[c.c + c.span], t.ys[c.r], t.ys[c.r + 1]];
      const at = [[x0 + 2, y0 + 2], [x1 - 2, y0 + 2], [x0 + 2, y1 - 2], [x1 - 2, y1 - 2]].map(([x, y]) => gctx.getImageData(Math.round(x * IMG_SCALE), Math.round(y * IMG_SCALE), 1, 1).data);
      const [r, gr, b, a] = at[0];
      if (a < 250 || at.some((d) => Math.abs(d[0] - r) + Math.abs(d[1] - gr) + Math.abs(d[2] - b) + Math.abs(d[3] - a) > 12)) continue;
      if (Math.min(r, gr, b) < 253) c.fill = [r, gr, b].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();
      gctx.clearRect((x0 - 1) * IMG_SCALE, (y0 - 1) * IMG_SCALE, (x1 - x0 + 2) * IMG_SCALE, (y1 - y0 + 2) * IMG_SCALE);
    }
    if (pictures) {
      const gb = inkBox(gctx.getImageData(0, 0, g.width, g.height).data, g.width, g.height, true);
      if (gb) pics.push(await crop(g, gb, IMG_SCALE, true));
    }
    g.width = g.height = 0;
    if (pictures) for (const k of separate) {
      const c = await layer(page, IMG_SCALE, (i, l) => i === k || !(paints(l.fnArray[i], l.argsArray[i]) || TEXT.has(l.fnArray[i])));
      const b = inkBox(c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data, c.width, c.height, false);
      if (b && !(scan && ((b.x1 - b.x0) * (b.y1 - b.y0)) / IMG_SCALE ** 2 > pageArea * 0.4)) pics.push(await crop(c, b, IMG_SCALE));
      c.width = c.height = 0;
    }
  }
  for (const { canvas: c, box, photo: solid } of cuts?.pictures ?? []) {
    // печать и подпись стоят на своём месте листа, поверх или рядом с текстом
    pics.push({ ...(!solid && { free: true }), ...(await crop(c, { x0: 0, y0: 0, x1: c.width, y1: c.height }, SCAN_SCALE)), x: box.x0, y: box.y0 });
    c.width = c.height = 0;
  }
  page.cleanup();
  // вертикаль таблицы между кусками — это разные ячейки: куски не склеиваем
  const wall = (x0: number, x1: number, y: number) => wallIn(found, x0, x1, y);
  return { width: vp.width, height: vp.height, rows: rows(parts, wall), pictures: pics, tables, turned, rules };
}

/** Цвет рамок таблицы: средний по середине её линий на отрисовке только этих линий. */
async function lineColor(page: PDFPageProxy, t: Table) {
  const c = await layer(page, IMG_SCALE, (i, l) => t.ops.has(i) || !(paints(l.fnArray[i], l.argsArray[i]) || TEXT.has(l.fnArray[i])));
  const color = segColor(c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data, c.width, t, IMG_SCALE);
  c.width = c.height = 0;
  return color;
}

/** Средний цвет по середине линий таблицы (самые тёмные точки поперёк линии). */
function segColor(px: Uint8ClampedArray, w: number, t: Table, scale: number) {
  let r = 0, gg = 0, b = 0, n = 0;
  for (const s of t.segs.filter((v) => v.w > 0)) {
    const x = Math.round(((s.x0 + s.x1) / 2) * scale), y = Math.round(((s.y0 + s.y1) / 2) * scale);
    let best = -1;
    for (let d = -2; d <= 2; d++) {
      const p = s.y0 === s.y1 ? ((y + d) * w + x) * 4 : (y * w + x + d) * 4;
      if (p < 0 || p >= px.length || px[p + 3] < 200) continue;
      if (best < 0 || px[p] + px[p + 1] + px[p + 2] < px[best] + px[best + 1] + px[best + 2]) best = p;
    }
    if (best >= 0) { r += px[best]; gg += px[best + 1]; b += px[best + 2]; n++; }
  }
  return n ? hex2(r / n) + hex2(gg / n) + hex2(b / n) : "000000";
}


/**
 * Распознанный текст скана: размер шрифта у него условный, а слово растянуто по ширине на снимке
 * (pdf.js эту растяжку в ширину не включает). Настоящий размер — по шагу от слова до следующего слова
 * строки (слово + пробел), один на строку; текст — чёрным.
 */
function scanSizes(parts: Part[]) {
  const words = parts.filter((p) => p.str.trim()).sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: Part[][] = [];
  for (const p of words) {
    const last = lines.at(-1);
    if (last && Math.abs(p.y - last[0].y) < last[0].size * 0.5) last.push(p);
    else lines.push([p]);
  }
  for (const l of lines) l.sort((a, b) => a.x - b.x); // у выровненного скана слова строки чуть разной высоты
  // размер шрифта — по ширине слов: высота рамки распознавания гуляет от строки к строке. Короткие слова
  // («1», «в») меряются грубо, поэтому слово весит столько, сколько в нём букв
  const middle = (v: [number, number][]) => {
    v.sort((a, b) => a[0] - b[0]);
    let left = v.reduce((s, x) => s + x[1], 0) / 2;
    for (const [size, w] of v) if ((left -= w) <= 0) return size;
    return 0;
  };
  const sized = (l: Part[]) => l.filter((p) => p.k! > 0.4 && p.k! < 4).map((p): [number, number] => [p.size * p.k!, p.str.trim().length ** 2]);
  const main = middle(lines.flatMap(sized));
  lines.forEach((l) => {
    const own = middle(sized(l)), letters = l.reduce((s, p) => s + p.str.trim().length, 0);
    // почти основной размер — это он и есть; у пары знаков судить не по чему
    const size = !main ? 0 : !own || Math.abs(own / main - 1) < (letters < 5 ? 0.35 : 0.14) ? main : own;
    if (size) for (const p of l) p.size = size;
    // конец слова — до пробела перед следующим словом, у последнего — по ширине букв
    l.forEach((p, j) => {
      const w = natural(p.str, p.font, p.bold, p.italic, p.size);
      // следующее слово может стоять далеко (в соседней ячейке) — тогда не дальше ширины самого слова
      p.end = j < l.length - 1 ? Math.min(p.x + w * 1.15, Math.max(p.x + w * 0.8, l[j + 1].x - natural(" ", p.font, p.bold, p.italic, p.size))) : p.x + w;
    });
  });
}

// знаки шрифтов Symbol и Wingdings лежат в «частной» области Юникода: другим шрифтом они — пустые квадраты
const SYMBOLS: Record<number, string> = {
  0xf0b7: "•", 0xf0a7: "▪", 0xf0a8: "◻", 0xf0fc: "✓", 0xf0fb: "✗", 0xf0d8: "➢", 0xf0e0: "→", 0xf0de: "⇒", 0xf076: "❖", 0xf06e: "■", 0xf06f: "□", 0xf071: "❑", 0xf0fe: "☑", 0xf0a3: "☐",
  0xf02d: "–", 0xf0b0: "°", 0xf0b1: "±", 0xf0b4: "×", 0xf0b3: "≥", 0xf0b9: "≠", 0xf0ae: "→", 0xf020: " ",
};
const plainSymbols = (s: string) => s.replace(/[\uF000-\uF0FF]/g, (c) => SYMBOLS[c.charCodeAt(0)] ?? String.fromCharCode(c.charCodeAt(0) - 0xf000));

/** Маркер или номер пункта списка: «•», «–», «1.», «2)», «а)», «1.2.». */
export const LIST_MARK = /^([•◦▪■□◻❖❑➢✓✗→⇒☑☐·‣*–—-]|o|\(?(\d{1,3}|[a-zа-яё]|[ivx]{1,4})[.)]|\d{1,2}(\.\d{1,2}){1,3}\.?)$/i;

/** Повёрнутый кусок — к строке, которую он продолжает (тот же угол, та же линия), или новой строкой. */
function addTurned(list: Turned[], t: Turned) {
  const a = (t.angle * Math.PI) / 180, size = t.run.size;
  const prev = list.find((p) => {
    if (Math.abs(p.angle - t.angle) > 1 || Math.abs(p.run.size - size) > size * 0.1 || p.run.font !== t.run.font || p.run.bold !== t.run.bold || p.run.italic !== t.run.italic) return false;
    const dx = t.x - p.x, dy = t.y - p.y;
    const gap = dx * Math.cos(a) + dy * Math.sin(a) - p.width;
    return Math.abs(dy * Math.cos(a) - dx * Math.sin(a)) < size * 0.3 && gap > -size * 0.3 && gap < size;
  });
  if (!prev) { list.push(t); return; }
  const along = (t.x - prev.x) * Math.cos(a) + (t.y - prev.y) * Math.sin(a);
  prev.run.text += (along - prev.width > size * 0.15 && !/\s$/.test(prev.run.text) ? " " : "") + t.run.text;
  prev.width = prev.run.x1 = along + t.width;
}

/** Общий наклон строк страницы в радианах; 0 — ровная (или наклонён только отдельный текст). */
function tiltOf(items: TextItem[], vt: number[]) {
  const a = items.flatMap((it) => {
    if (!("str" in it) || it.str.trim().length < 3) return [];
    const m = Util.transform(vt, it.transform);
    return [Math.atan2(m[1], m[0])];
  }).sort((p, q) => p - q);
  if (a.length < 5) return 0;
  const mid = a[a.length >> 1], deg = Math.PI / 180;
  const same = a.filter((v) => Math.abs(v - mid) < 1.2 * deg).length;
  return Math.abs(mid) > 0.12 * deg && Math.abs(mid) < 8 * deg && same > a.length * 0.7 ? mid : 0;
}

/** Слова куска p между x0 и x1 получают оформление how; если это не весь кусок — он делится. */
function mark(parts: Part[], p: Part, x0: number, x1: number, how: Partial<Part>) {
  const w = (s: string) => natural(s, p.font, p.bold, p.italic, p.size);
  const k = (p.end - p.x) / (w(p.str) || 1);
  const out: (Part & { on: boolean })[] = [];
  for (const m of p.str.matchAll(/\s*\S+\s*$|\s*\S+/g)) {
    const a = p.x + w(p.str.slice(0, m.index)) * k, b = p.x + w(p.str.slice(0, m.index + m[0].length)) * k;
    const lead = w(m[0].match(/^\s*/)![0]) * k, mid = (a + lead + b) / 2, on = mid > x0 && mid < x1;
    const last = out.at(-1);
    if (last && last.on === on) { last.str += m[0]; last.end = b; }
    else {
      // пробел на стыке остаётся у прежнего куска, а не подчёркивается
      if (last && lead) last.str += m[0].match(/^\s*/)![0];
      out.push({ ...p, ...(on && how), on, str: last ? m[0].trimStart() : m[0], x: last ? a + lead : a, end: b });
    }
  }
  if (out.length) { out.at(-1)!.end = p.end; parts.splice(parts.indexOf(p), 1, ...out.map(({ on: _, ...q }) => q)); }
}

/** Куски текста → строки (по линии букв) → части строки (по большим промежуткам) → куски одного оформления. */
function rows(parts: Part[], wall: (x0: number, x1: number, y: number) => boolean = () => false): Row[] {
  const sorted = parts.filter((p) => p.str).sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: { y: number; size: number; parts: Part[] }[] = [];
  for (const p of sorted) {
    const last = lines.at(-1);
    if (last && Math.abs(p.y - last.y) < Math.max(p.size, last.size) * 0.45) {
      last.parts.push(p);
      // линия строки — у основного (самого крупного) текста, а не у индексов
      if (p.size > last.size && p.str.trim()) { last.y = p.y; last.size = p.size; }
    } else lines.push({ y: p.y, size: p.size, parts: [p] });
  }
  const out: Row[] = [];
  for (const l of lines) {
    const ps = l.parts.sort((a, b) => a.x - b.x);
    if (!ps.some((p) => p.str.trim())) continue;
    const segs: Run[][] = [];
    let seg: Run[] = [], prevEnd = -Infinity, prevX = -Infinity;
    const cut = splitGap(ps.filter((p) => p.str.trim()), l.size);
    for (const p of ps) {
      // отдельный кусок из пробелов — просто пробел: его ширина закрывала бы промежуток между столбцами
      if (!p.str.trim()) { const t = seg.at(-1); if (t && !/\s$/.test(t.text)) t.text += " "; continue; }
      const gap = p.x - prevEnd;
      // линию таблицы ищем от начала прежнего куска: у скана конец слова продлён до следующего
      // после маркера списка отступ маленький, но это табуляция, а не пробел
      const afterMark = !segs.length && seg.length === 1 && gap > l.size * 0.45 && LIST_MARK.test(seg[0].text.trim());
      if (seg.length && (gap > cut || afterMark || wall(prevX + 0.5, p.x, l.y - l.size * 0.3))) { segs.push(seg); seg = []; }
      const last = seg.at(-1);
      const space = last && gap > p.size * 0.15 && !/\s$/.test(last.text) && !/^\s/.test(p.str) ? " " : "";
      if (last && last.font === p.font && last.bold === p.bold && last.italic === p.italic && Math.abs(last.size - p.size) < 0.25 && last.color === p.color && last.u === p.u && last.strike === p.strike && last.link === p.link && Math.abs(last.y - p.y) < 0.5) {
        last.text += space + p.str;
        last.x1 = Math.max(last.x1, p.end);
      } else {
        if (space) last!.text += space;
        seg.push({ text: p.str, font: p.font, bold: p.bold, italic: p.italic, size: p.size, color: p.color, x0: p.x, x1: p.end, y: p.y, ...(p.sub && { sub: true }), ...(p.u && { u: true }), ...(p.strike && { strike: true }), ...(p.link && { link: p.link }) });
      }
      prevEnd = Math.max(prevEnd, p.end);
      prevX = p.x;
    }
    if (seg.length) segs.push(seg);
    for (const s of segs) {
      while (s.length && !s.at(-1)!.text.trimEnd()) s.pop();
      if (s.length) s[s.length - 1].text = s[s.length - 1].text.trimEnd();
    }
    const kept = segs.filter((s) => s.length);
    if (!kept.length) continue;
    const [m, t] = kept;
    // «•» или «1.» и текст рядом — пункт списка (а не две колонки)
    const mark = kept.length === 2 && m.length === 1 && LIST_MARK.test(m[0].text.trim()) && t[0].x0 - m[0].x1 < l.size * 4 && !wall(m[0].x0 + 0.5, t[0].x0, l.y - l.size * 0.3) ? m[0] : undefined;
    out.push({ y: l.y, size: l.size, segs: mark ? [t] : kept, ...(mark && { mark }) });
  }
  // «1.2.  Наименование…» с красной строкой: следующая строка левее номера — это обычный абзац, растянутый по ширине
  out.forEach((r, i) => {
    const m = r.mark, next = out[i + 1];
    if (!m || !next || next.mark || next.y - r.y > r.size * 1.9 || next.segs[0][0].x0 > m.x0 - r.size * 0.5) return;
    const t = r.segs[0][0];
    if (t.font === m.font && t.bold === m.bold && t.italic === m.italic && t.color === m.color && Math.abs(t.size - m.size) < 0.25) { t.text = `${m.text.trim()} ${t.text}`; t.x0 = m.x0; }
    else r.segs[0].unshift({ ...m, text: `${m.text.trim()} ` });
    delete r.mark;
  });
  return out;
}

/** Вёрстка выбранных страниц (номера с 1). */
export async function readLayout(doc: PDFDocumentProxy, pages: number[], onProgress: Progress, pictures = true, flow = false): Promise<PageLayout[]> {
  const out: PageLayout[] = [];
  for (const [i, n] of pages.entries()) {
    out.push(await pageLayout(await doc.getPage(n), pictures, flow));
    onProgress(i + 1, pages.length);
  }
  return out;
}

export const layoutHasContent = (pages: PageLayout[]) => pages.some((p) => p.rows.length || p.pictures.length || p.turned.length);
