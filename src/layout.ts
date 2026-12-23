// Разбор страницы для конвертации с вёрсткой (Word, веб-страница). Страница делится на слои:
// - текст: строки и куски строк на своих местах, со шрифтом, размером, жирностью, курсивом и цветом;
// - картинки: каждая отдельно, на своём месте и своего размера — в Word их можно двигать и заменять;
// - графика: линии таблиц, рамки, заливки — одной прозрачной картинкой под текстом.
// pdf.js умеет рисовать страницу не целиком, а только выбранные команды (operationsFilter): так получаем
// каждый слой отдельно. Цвет текста берём с отрисовки одного текста — по точкам под буквами.
import { AnnotationMode, OPS, Util, type PDFDocumentProxy, type PDFPageProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { toBlob } from "./export";
import { findTables, rasterSegs, ruledTables, vectorSegs, type Table } from "./tables";

export type Progress = (done: number, total: number) => void;
/** Кусок строки одним оформлением. x0, x1 — в пунктах от левого края страницы. */
export type Run = { text: string; font: string; bold: boolean; italic: boolean; size: number; color: string; x0: number; x1: number };
/** Строка: y — линия букв в пунктах от верха страницы; segs — части строки, разнесённые далеко (колонки, ячейки). */
export type Row = { y: number; size: number; segs: Run[][] };
/** Картинка на странице: место и размер в пунктах от левого верхнего угла. graphics — слой линий и заливок. */
export type Picture = { x: number; y: number; w: number; h: number; data: Uint8Array; type: "png" | "jpeg"; graphics?: boolean };
/** Таблица с цветом рамок (RRGGBB). */
export type PageTable = Table & { color: string };
/** Повёрнутая строка: x, y — начало линии букв; angle — градусы по часовой стрелке; width — длина строки. */
export type Turned = { x: number; y: number; angle: number; width: number; run: Run };
export type PageLayout = { width: number; height: number; rows: Row[]; pictures: Picture[]; tables: PageTable[]; turned: Turned[] };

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
  return { face, bold: !!flags.bold || style, italic: !!flags.italic || slant };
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

type Part = { x: number; end: number; y: number; size: number; str: string; font: string; bold: boolean; italic: boolean; color: string; hidden: boolean; k?: number };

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
async function pageLayout(page: PDFPageProxy, pictures = true): Promise<PageLayout> {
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
  for (const it of tc.items as TextItem[]) {
    if (!("str" in it) || !it.str) continue;
    const m = Util.transform(vp.transform, it.transform);
    const size = Math.hypot(m[2], m[3]) || it.height || 10;
    const x = m[4], y = m[5];
    // по направлению строки: в пунктах вьюпорта ширина та же, что в PDF (масштаб 1)
    const upright = Math.abs(m[1]) <= 0.05 * Math.abs(m[0]) && m[0] > 0;
    let end = x + it.width * (m[0] / Math.hypot(it.transform[0], it.transform[1]) || 1);
    const ink = upright && it.str.trim() ? inkRight(tpx, textCanvas.width, textCanvas.height, x, y - size * 0.75, end, y + size * 0.15) : null;
    if (ink !== null && ink > x) end = Math.min(end, ink + size * 0.05);
    let font = it.fontName, bold = false, italic = false;
    try {
      const f = page.commonObjs.get(it.fontName) as { name?: string; bold?: boolean; italic?: boolean; black?: boolean; isSerifFont?: boolean; isMonospace?: boolean; fallbackName?: string };
      const face = fontFace(f.name || f.fallbackName || "", { bold: f.bold || f.black, italic: f.italic, serif: f.isSerifFont || f.fallbackName === "serif", mono: f.isMonospace || f.fallbackName === "monospace" });
      ({ face: font, bold, italic } = face);
    } catch {
      font = tc.styles[it.fontName]?.fontFamily === "serif" ? "Times New Roman" : "Arial";
    }
    if (!upright) {
      if (it.str.trim()) {
        const angle = Math.atan2(m[1], m[0]);
        const [c, s] = [Math.cos(angle), Math.sin(angle)];
        // точки под буквами: прямоугольник вокруг повёрнутой строки
        const xs = [0, it.width].flatMap((t) => [0, size * 0.75].map((h) => x + c * t + s * h)), ys = [0, it.width].flatMap((t) => [0, size * 0.75].map((h) => y + s * t - c * h));
        const { color, hidden } = sampleColor(tpx, textCanvas.width, textCanvas.height, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
        if (!hidden) addTurned(turned, { x, y, angle: (angle * 180) / Math.PI, width: it.width, run: { text: it.str, font, bold, italic, size, color, x0: 0, x1: it.width } });
      }
      continue;
    }
    const { color, hidden } = it.str.trim() ? sampleColor(tpx, textCanvas.width, textCanvas.height, x, y - size * 0.75, end, y + size * 0.15) : { color: "000000", hidden: false };
    const part = { y, size, font, bold, italic, color, hidden };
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
    } else if (extra > size * 0.35) {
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
  if (scan) {
    const hs: number[] = [];
    let h = 100;
    ol.fnArray.forEach((f, i) => { if (f === OPS.setHScale) h = ol.argsArray[i]![0] as number; else if (TEXT.has(f)) hs.push(h); });
    scanSizes(parts, hs.length === parts.filter((p) => p.str).length ? hs : null);
  }

  // ---------- таблицы ----------
  // по линиям из команд страницы; у скана линии — на снимке
  let found: Table[];
  const scanColor = new Map<Table, string>();
  let lineSegs: ReturnType<typeof rasterSegs> | null = null, linePx: Uint8ClampedArray | null = null, lineW = 0; // линии со снимка
  if (scan) {
    const sc = await layer(page, RASTER_SCALE, () => true);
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
  const tableOps = new Set(found.flatMap((t) => [...t.ops]));

  // ---------- картинки ----------
  const pics: Picture[] = [];
  const pageArea = vp.width * vp.height;
  // линии таблиц станут рамками ячеек в Word — в слой графики их не рисуем
  const tables: PageTable[] = [];
  for (const t of found) tables.push({ ...t, color: scanColor.get(t) ?? (pictures ? await lineColor(page, t) : "000000") });
  if (pictures) {
    const g = await layer(page, IMG_SCALE, (i, l) => !(separate.has(i) || tableOps.has(i) || (TEXT.has(l.fnArray[i]) && !inAnnot[i])));
    const gpx = g.getContext("2d")!.getImageData(0, 0, g.width, g.height).data;
    const gb = inkBox(gpx, g.width, g.height, true);
    if (gb) pics.push(await crop(g, gb, IMG_SCALE, true));
    g.width = g.height = 0;
    for (const k of separate) {
      const c = await layer(page, IMG_SCALE, (i, l) => i === k || !(paints(l.fnArray[i], l.argsArray[i]) || TEXT.has(l.fnArray[i])));
      const b = inkBox(c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data, c.width, c.height, false);
      if (b && !(scan && ((b.x1 - b.x0) * (b.y1 - b.y0)) / IMG_SCALE ** 2 > pageArea * 0.4)) pics.push(await crop(c, b, IMG_SCALE));
      c.width = c.height = 0;
    }
  }
  page.cleanup();
  // вертикаль таблицы между кусками — это разные ячейки: куски не склеиваем
  const wall = (x0: number, x1: number, y: number) => wallIn(found, x0, x1, y);
  return { width: vp.width, height: vp.height, rows: rows(parts, wall), pictures: pics, tables, turned };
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

const median = (a: number[]) => [...a].sort((p, q) => p - q)[a.length >> 1];

/**
 * Распознанный текст скана: размер шрифта у него условный, а слово растянуто по ширине на снимке
 * (pdf.js эту растяжку в ширину не включает). Настоящий размер — по шагу от слова до следующего слова
 * строки (слово + пробел), один на строку; текст — чёрным.
 */
function scanSizes(parts: Part[], hscale: number[] | null) {
  // точная растяжка слова — из команд страницы (Tz перед каждым словом, так вшивает распознавание программа)
  if (hscale) parts.filter((p) => p.str).forEach((p, i) => { p.k = hscale[i] / 100; });
  const words = parts.filter((p) => p.str.trim()).sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: Part[][] = [];
  for (const p of words) {
    const last = lines.at(-1);
    if (last && Math.abs(p.y - last[0].y) < last[0].size * 0.5) last.push(p);
    else lines.push([p]);
  }
  const k = lines.map((l) => {
    const ks = (l.every((p) => p.k) ? l.map((p) => p.k!) : l.slice(0, -1).map((p, i) => (l[i + 1].x - p.x) / natural(p.str + " ", p.font, p.bold, p.italic, p.size))).filter((v) => v > 0.5 && v < 3);
    return ks.length ? median(ks) : null;
  });
  const all = k.filter((v): v is number => v !== null);
  const fallback = all.length ? median(all) : 1;
  lines.forEach((l, i) => {
    for (const p of l) p.size *= k[i] ?? fallback;
    // конец слова — до пробела перед следующим словом, у последнего — по ширине букв
    l.forEach((p, j) => {
      const w = natural(p.str, p.font, p.bold, p.italic, p.size);
      // следующее слово может стоять далеко (в соседней ячейке) — тогда не дальше ширины самого слова
      p.end = j < l.length - 1 ? Math.min(p.x + w * 1.15, Math.max(p.x + w * 0.8, l[j + 1].x - natural(" ", p.font, p.bold, p.italic, p.size))) : p.x + w;
    });
  });
  for (const p of parts) if (p.hidden) p.color = "000000";
}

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
    for (const p of ps) {
      const gap = p.x - prevEnd;
      // линию таблицы ищем от начала прежнего куска: у скана конец слова продлён до следующего
      if (seg.length && (gap > l.size * 2 || wall(prevX + 0.5, p.x, l.y - l.size * 0.3))) { segs.push(seg); seg = []; }
      const last = seg.at(-1);
      const space = last && gap > p.size * 0.15 && !/\s$/.test(last.text) && !/^\s/.test(p.str) ? " " : "";
      if (!seg.length && !p.str.trim()) { continue; } // часть строки не начинается с пробелов
      if (last && last.font === p.font && last.bold === p.bold && last.italic === p.italic && Math.abs(last.size - p.size) < 0.25 && last.color === p.color) {
        last.text += space + p.str;
        last.x1 = Math.max(last.x1, p.end);
      } else {
        if (space) last!.text += space;
        seg.push({ text: p.str, font: p.font, bold: p.bold, italic: p.italic, size: p.size, color: p.color, x0: p.x, x1: p.end });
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
    if (kept.length) out.push({ y: l.y, size: l.size, segs: kept });
  }
  return out;
}

/** Вёрстка выбранных страниц (номера с 1). */
export async function readLayout(doc: PDFDocumentProxy, pages: number[], onProgress: Progress, pictures = true): Promise<PageLayout[]> {
  const out: PageLayout[] = [];
  for (const [i, n] of pages.entries()) {
    out.push(await pageLayout(await doc.getPage(n), pictures));
    onProgress(i + 1, pages.length);
  }
  return out;
}

export const layoutHasContent = (pages: PageLayout[]) => pages.some((p) => p.rows.length || p.pictures.length || p.turned.length);
