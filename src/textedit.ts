// Правка текста PDF. В PDF текст — не абзацы, а команды «нарисуй эти знаки этим шрифтом в этой точке».
// Чтобы заменить строку, разбираем команды страницы (и вложенных форм), считаем, где ложится каждый знак,
// и убираем знаки внутри строки: на их место ставим пустой сдвиг той же ширины, так что соседний текст
// не съезжает. Новый текст рисуем настоящим текстом похожим шрифтом (исходный шрифт в PDF обычно урезан
// до нужных знаков — новых букв в нём нет). Белым прямоугольником старое не закрываем: тогда прежний
// текст остался бы в файле и копировался.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, degrees, rgb, type PDFObject } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { cleanSave } from "./clean";
import type { Rect } from "./textgeom";
export type { Line } from "./lines";

// ---------- Разбор потока команд ----------

type Val = number | string /* имя без «/» */ | Uint8Array /* строка */ | Val[] | null /* словарь — нам не нужен */;
type Op = { op: string; args: Val[]; s: number; e: number };

const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]); // ( ) < > [ ] { } / %

/** Разбирает поток команд на операции с их местом в байтах (чтобы точечно заменить только нужные). */
function parseOps(d: Uint8Array): Op[] {
  let i = 0;
  const ops: Op[] = [];
  let args: Val[] = [];
  let argStart = -1;
  const skipWs = () => {
    for (;;) {
      while (i < d.length && WS.has(d[i])) i++;
      if (d[i] === 37) { while (i < d.length && d[i] !== 10 && d[i] !== 13) i++; continue; } // комментарий
      break;
    }
  };
  const value = (): Val => {
    const c = d[i];
    if (c === 40) { // (строка)
      i++;
      const out: number[] = [];
      let depth = 1;
      while (i < d.length) {
        const ch = d[i++];
        if (ch === 92) { // \\
          const n = d[i++];
          const map: Record<number, number> = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12, 40: 40, 41: 41, 92: 92 };
          if (n in map) out.push(map[n]);
          else if (n >= 48 && n <= 55) {
            let v = n - 48;
            for (let k = 0; k < 2 && d[i] >= 48 && d[i] <= 55; k++) v = v * 8 + (d[i++] - 48);
            out.push(v & 255);
          } else if (n === 13) { if (d[i] === 10) i++; } // перенос строки внутри строки — пропускаем
          else if (n !== 10) out.push(n);
        } else if (ch === 40) { depth++; out.push(ch); }
        else if (ch === 41) { if (--depth === 0) break; out.push(ch); }
        else out.push(ch);
      }
      return new Uint8Array(out);
    }
    if (c === 60 && d[i + 1] === 60) { // << словарь >>
      let depth = 0;
      while (i < d.length) {
        if (d[i] === 60 && d[i + 1] === 60) { depth++; i += 2; }
        else if (d[i] === 62 && d[i + 1] === 62) { depth--; i += 2; if (!depth) break; }
        else if (d[i] === 40) value(); // строки внутри словаря могут содержать «>>»
        else i++;
      }
      return null;
    }
    if (c === 60) { // <hex>
      i++;
      let hex = "";
      while (i < d.length && d[i] !== 62) { if (!WS.has(d[i])) hex += String.fromCharCode(d[i]); i++; }
      i++;
      if (hex.length % 2) hex += "0";
      return Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));
    }
    if (c === 91) { // [массив]
      i++;
      const arr: Val[] = [];
      for (;;) {
        skipWs();
        if (i >= d.length || d[i] === 93) { i++; break; }
        arr.push(value());
      }
      return arr;
    }
    if (c === 47) { // /имя
      const s = ++i;
      while (i < d.length && !WS.has(d[i]) && !DELIM.has(d[i])) i++;
      return new TextDecoder("latin1").decode(d.subarray(s, i)).replace(/#([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    }
    // число или слово-команда
    const s = i;
    while (i < d.length && !WS.has(d[i]) && !DELIM.has(d[i])) i++;
    if (i === s) { i++; return null; } // одиночный ограничитель (мусор) — пропускаем
    const w = new TextDecoder("latin1").decode(d.subarray(s, i));
    return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(w) ? parseFloat(w) : ({ op: w } as unknown as Val);
  };
  while (i < d.length) {
    skipWs();
    if (i >= d.length) break;
    const start = i;
    const v = value();
    if (v && typeof v === "object" && !(v instanceof Uint8Array) && !Array.isArray(v) && "op" in (v as object)) {
      const op = (v as unknown as { op: string }).op;
      if (op === "ID") { // встроенная картинка: данные до «EI»
        while (i < d.length && !(WS.has(d[i - 1]) && d[i] === 69 && d[i + 1] === 73 && (i + 2 >= d.length || WS.has(d[i + 2])))) i++;
        i += 2;
      }
      ops.push({ op, args, s: argStart < 0 ? start : argStart, e: i });
      args = [];
      argStart = -1;
    } else {
      if (argStart < 0) argStart = start;
      args.push(v);
    }
  }
  return ops;
}

// ---------- Матрицы и шрифты ----------

type M = [number, number, number, number, number, number];
const I: M = [1, 0, 0, 1, 0, 0];
const mul = (a: M, b: M): M => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const pt = (m: M, x: number, y: number): [number, number] => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];

type FontInfo = { bytes: 1 | 2; width: (code: number) => number; base: string; serif: boolean; bold: boolean; italic: boolean };

class EditError extends Error {
  name = "EditError"; // по имени её узнаёт main.ts, не загружая этот модуль
}

function fontInfo(pdf: PDFDocument, res: PDFDict | undefined, name: string): FontInfo {
  const ctx = pdf.context;
  const fonts = res?.lookup(PDFName.of("Font"));
  const f = fonts instanceof PDFDict ? fonts.lookup(PDFName.of(name)) : undefined;
  if (!(f instanceof PDFDict)) throw new EditError("не найден шрифт строки");
  const sub = String(f.get(PDFName.of("Subtype")));
  const base = String(f.get(PDFName.of("BaseFont")) ?? "").replace(/^\//, "").replace(/^[A-Z]{6}\+/, "");
  let desc = f.lookup(PDFName.of("FontDescriptor"));
  const num = (o: PDFObject | undefined) => (o instanceof PDFNumber ? o.asNumber() : 0);
  if (sub === "/Type3") throw new EditError("строка набрана нестандартным шрифтом (Type3)");
  let info: Pick<FontInfo, "bytes" | "width">;
  if (sub === "/Type0") {
    const enc = String(f.get(PDFName.of("Encoding")));
    if (enc !== "/Identity-H" && enc !== "/Identity-V") throw new EditError("строка в необычной кодировке шрифта");
    const kid = ctx.lookup((f.lookup(PDFName.of("DescendantFonts")) as PDFArray).get(0)) as PDFDict;
    desc = kid.lookup(PDFName.of("FontDescriptor"));
    const dw = kid.has(PDFName.of("DW")) ? num(kid.lookup(PDFName.of("DW"))) : 1000;
    const widths = new Map<number, number>();
    const W = kid.lookup(PDFName.of("W"));
    if (W instanceof PDFArray) {
      const a = W.asArray().map((x) => ctx.lookup(x) ?? x);
      for (let k = 0; k < a.length; ) {
        const c0 = num(a[k]);
        if (a[k + 1] instanceof PDFArray) {
          (a[k + 1] as PDFArray).asArray().forEach((w, j) => widths.set(c0 + j, num(ctx.lookup(w) ?? w)));
          k += 2;
        } else {
          for (let c = c0; c <= num(a[k + 1]); c++) widths.set(c, num(a[k + 2]));
          k += 3;
        }
      }
    }
    info = { bytes: 2, width: (c) => widths.get(c) ?? dw };
  } else {
    const first = num(f.lookup(PDFName.of("FirstChar")));
    const W = f.lookup(PDFName.of("Widths"));
    const ws = W instanceof PDFArray ? W.asArray().map((w) => num(ctx.lookup(w) ?? w)) : null;
    const missing = desc instanceof PDFDict ? num(desc.lookup(PDFName.of("MissingWidth"))) : 0;
    info = { bytes: 1, width: (c) => (ws ? ws[c - first] ?? missing : 500) }; // у 14 стандартных шрифтов ширин может не быть
  }
  const flags = desc instanceof PDFDict ? num(desc.lookup(PDFName.of("Flags"))) : 0;
  return {
    ...info,
    base,
    serif: /times|serif|georgia|cambria|garamond|book/i.test(base) || (!!(flags & 2) && !/sans|arial|helvet|calibri|verdana|tahoma|segoe/i.test(base)),
    bold: /bold|black|heavy|semibold/i.test(base) || !!(flags & 262144),
    italic: /italic|oblique/i.test(base) || !!(flags & 64),
  };
}

// ---------- Проход по командам ----------

type Hit = { origin: [number, number]; size: number; angle: number; color: [number, number, number]; font: FontInfo };
type Patch = { s: number; e: number; text: string };

const hex = (b: number[]) => "<" + b.map((x) => x.toString(16).padStart(2, "0")).join("") + ">";
const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString();

/**
 * Проходит поток команд, убирает знаки, центр которых попадает в rect (в координатах страницы).
 * Возвращает новые байты потока (или null — ничего не задето) и сведения о первом убранном знаке.
 */
function processStream(pdf: PDFDocument, data: Uint8Array, res: PDFDict | undefined, ctm0: M, rect: Rect, hits: Hit[], depth: number): Uint8Array | null {
  const ops = parseOps(data);
  const patches: Patch[] = [];
  type GS = { ctm: M; fill: [number, number, number]; font?: FontInfo; fontName?: string; size: number; tc: number; tw: number; th: number; tl: number; rise: number; tr: number };
  let gs: GS = { ctm: ctm0, fill: [0, 0, 0], size: 0, tc: 0, tw: 0, th: 1, tl: 0, rise: 0, tr: 0 };
  const stack: GS[] = [];
  let tm: M = I, tlm: M = I;
  const n = (v: Val) => (typeof v === "number" ? v : 0);
  // запас по высоте строки: знак считаем «внутри», если его середина попала в прямоугольник
  const [x0, y0, x1, y1] = rect;
  const padY = (y1 - y0) * 0.25, padX = (y1 - y0) * 0.1;
  const inside = (x: number, y: number) => x >= x0 - padX && x <= x1 + padX && y >= y0 - padY && y <= y1 + padY;

  /** Показ строки: по знакам — оставить или заменить сдвигом. Возвращает элементы нового массива TJ. */
  const show = (bytes: Uint8Array, out: (string | number)[]): boolean => {
    const f = gs.font;
    if (!f) throw new EditError("строка без шрифта");
    let touched = false;
    let keep: number[] = [];
    for (let k = 0; k + f.bytes <= bytes.length; k += f.bytes) {
      const code = f.bytes === 2 ? (bytes[k] << 8) | bytes[k + 1] : bytes[k];
      const w0 = f.width(code);
      const tw = f.bytes === 1 && code === 32 ? gs.tw : 0;
      const adv = ((w0 * gs.size) / 1000 + gs.tc + tw) * gs.th;
      const trm = mul(tm, gs.ctm);
      const [mx, my] = pt(trm, adv / 2, gs.rise + gs.size * 0.3); // середина знака
      if (adv > 0 && inside(mx, my) && gs.tr !== 7) {
        if (gs.tr === 3) throw new EditError("это распознанный текст скана — под ним картинка, правка текста здесь не поможет. Используйте «Замазать» и «Надпись»");
        touched = true;
        if (keep.length) { out.push(hex(keep)); keep = []; }
        // пустой сдвиг на ширину знака; в TJ число не включает межбуквенный интервал — добавляем его сами
        out.push(-(w0 + ((gs.tc + tw) * 1000) / (gs.size || 1)));
        const [ox, oy] = pt(trm, 0, gs.rise);
        hits.push({ origin: [ox, oy], size: gs.size * Math.hypot(trm[2], trm[3]), angle: (Math.atan2(trm[1], trm[0]) * 180) / Math.PI, color: gs.fill, font: f });
      } else {
        for (let j = 0; j < f.bytes; j++) keep.push(bytes[k + j]);
      }
      tm = mul([1, 0, 0, 1, adv, 0], tm);
    }
    if (keep.length) out.push(hex(keep));
    return touched;
  };

  for (const o of ops) {
    const a = o.args;
    switch (o.op) {
      case "q": stack.push({ ...gs }); break;
      case "Q": gs = stack.pop() ?? gs; break;
      case "cm": gs.ctm = mul(a.map(n) as M, gs.ctm); break;
      case "rg": gs.fill = [n(a[0]), n(a[1]), n(a[2])]; break;
      case "g": gs.fill = [n(a[0]), n(a[0]), n(a[0])]; break;
      case "k": { const [c, m, y, kk] = a.map(n); gs.fill = [(1 - c) * (1 - kk), (1 - m) * (1 - kk), (1 - y) * (1 - kk)]; break; }
      case "sc": case "scn": if (a.length === 3) gs.fill = [n(a[0]), n(a[1]), n(a[2])]; else if (a.length === 1 && typeof a[0] === "number") gs.fill = [n(a[0]), n(a[0]), n(a[0])]; break;
      case "BT": tm = tlm = I; break;
      case "Tf": gs.fontName = String(a[0]); gs.size = n(a[1]); gs.font = undefined; try { gs.font = fontInfo(pdf, res, gs.fontName); } catch (e) { gs.font = undefined; (gs as GS & { fontErr?: unknown }).fontErr = e; } break;
      case "Tc": gs.tc = n(a[0]); break;
      case "Tw": gs.tw = n(a[0]); break;
      case "Tz": gs.th = n(a[0]) / 100; break;
      case "TL": gs.tl = n(a[0]); break;
      case "Ts": gs.rise = n(a[0]); break;
      case "Tr": gs.tr = n(a[0]); break;
      case "Td": tlm = mul([1, 0, 0, 1, n(a[0]), n(a[1])], tlm); tm = tlm; break;
      case "TD": gs.tl = -n(a[1]); tlm = mul([1, 0, 0, 1, n(a[0]), n(a[1])], tlm); tm = tlm; break;
      case "Tm": tlm = tm = a.map(n) as M; break;
      case "T*": tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm); tm = tlm; break;
      case "Tj": case "'": case '"': case "TJ": {
        let prefix = "";
        if (o.op === "'" || o.op === '"') {
          if (o.op === '"') { gs.tw = n(a[0]); gs.tc = n(a[1]); prefix = `${fmt(gs.tw)} Tw ${fmt(gs.tc)} Tc `; }
          tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm); tm = tlm;
          prefix += "T* ";
        }
        if (!gs.font) {
          // шрифт не разобрали — если строка задела выбранную, честно сообщаем причину
          const err = (gs as GS & { fontErr?: unknown }).fontErr;
          const [ox, oy] = pt(mul(tm, gs.ctm), 0, gs.size * 0.3);
          if (err && inside(ox, oy)) throw err;
          continue;
        }
        const items = o.op === "TJ" ? ((a[0] as Val[]) ?? []) : [a[a.length - 1]];
        const out: (string | number)[] = [];
        let touched = false;
        for (const it of items) {
          if (typeof it === "number") { out.push(it); tm = mul([1, 0, 0, 1, (-it / 1000) * gs.size * gs.th, 0], tm); }
          else if (it instanceof Uint8Array) touched = show(it, out) || touched;
        }
        if (touched) patches.push({ s: o.s, e: o.e, text: `${prefix}[${out.map((x) => (typeof x === "number" ? fmt(x) : x)).join(" ")}] TJ` });
        break;
      }
      case "Do": {
        if (depth > 3) break;
        const xo = res?.lookup(PDFName.of("XObject"));
        const ref = xo instanceof PDFDict ? xo.get(PDFName.of(String(a[0]))) : undefined;
        const s = ref ? pdf.context.lookup(ref) : undefined;
        if (!(s instanceof PDFRawStream) || String(s.dict.get(PDFName.of("Subtype"))) !== "/Form") break;
        const mtx = s.dict.lookup(PDFName.of("Matrix"));
        const fm = mtx instanceof PDFArray ? (mtx.asArray().map((x) => (x as PDFNumber).asNumber()) as M) : I;
        const fres = s.dict.lookup(PDFName.of("Resources"));
        const saveTm = tm, saveTlm = tlm;
        const changed = processStream(pdf, decodePDFRawStream(s).decode(), fres instanceof PDFDict ? fres : res, mul(fm, gs.ctm), rect, hits, depth + 1);
        tm = saveTm; tlm = saveTlm;
        if (changed && ref instanceof PDFRef) {
          const dict = s.dict.clone(pdf.context);
          dict.delete(PDFName.of("Filter"));
          dict.delete(PDFName.of("DecodeParms"));
          pdf.context.assign(ref, pdf.context.flateStream(changed, Object.fromEntries(dict.entries().map(([k, v]) => [k.asString().slice(1), v]))));
        }
        break;
      }
    }
  }
  if (!patches.length) return null;
  // собираем поток заново: заменяем только задетые команды, остальное — байт в байт
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  let pos = 0;
  for (const p of patches) {
    parts.push(data.subarray(pos, p.s), enc.encode(p.text));
    pos = p.e;
  }
  parts.push(data.subarray(pos));
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------- Замена строки ----------

/** Шрифт для нового текста: в программе — похожий системный шрифт Windows, в браузере — Liberation Sans. */
export type FontLoader = (file: string) => Promise<Uint8Array | null>;

const SYSTEM: [RegExp, string[]][] = [
  // [имя исходного шрифта, файлы: обычный, жирный, курсив, жирный курсив]
  [/calibri/i, ["calibri.ttf", "calibrib.ttf", "calibrii.ttf", "calibriz.ttf"]],
  [/arial|helvet|liberationsans|sans/i, ["arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf"]],
  [/cour|mono/i, ["cour.ttf", "courbd.ttf", "couri.ttf", "courbi.ttf"]],
  [/verdana/i, ["verdana.ttf", "verdanab.ttf", "verdanai.ttf", "verdanaz.ttf"]],
  [/tahoma/i, ["tahoma.ttf", "tahomabd.ttf", "tahoma.ttf", "tahomabd.ttf"]],
  [/segoe/i, ["segoeui.ttf", "segoeuib.ttf", "segoeuii.ttf", "segoeuiz.ttf"]],
  [/georgia/i, ["georgia.ttf", "georgiab.ttf", "georgiai.ttf", "georgiaz.ttf"]],
  [/times|serif|cambria|garamond|book/i, ["times.ttf", "timesbd.ttf", "timesi.ttf", "timesbi.ttf"]],
];
const LIBERATION = ["LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf", "LiberationSans-Italic.ttf", "LiberationSans-BoldItalic.ttf"];

async function pickFont(f: FontInfo, load: FontLoader, text: string) {
  const style = (f.bold ? 1 : 0) + (f.italic ? 2 : 0);
  const files = SYSTEM.find(([re]) => re.test(f.base))?.[1] ?? (f.serif ? SYSTEM.at(-1)![1] : SYSTEM[1][1]);
  const sys = await load(files[style]).catch(() => null);
  if (sys) return sys;
  // в Liberation Sans из pdf.js нет казахских (и других не русских) кириллических букв — тогда шрифт интерфейса Golos
  const url = /[Ѐ-ӿ]/.test(text.replace(/[А-яЁё]/g, ""))
    ? new URL("fonts/golos.ttf", document.baseURI).href
    : new URL(`pdfjs/standard_fonts/${LIBERATION[style]}`, document.baseURI).href;
  return new Uint8Array(await (await fetch(url)).arrayBuffer());
}

/**
 * Заменяет строку на странице index (с 0) в прямоугольнике rect на newText.
 * Пустой newText — просто убрать строку.
 */
export async function replaceText(bytes: Uint8Array, index: number, rect: Rect, newText: string, load: FontLoader) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  pdf.registerFontkit(fontkit);
  const page = pdf.getPage(index);
  const ctx = pdf.context;
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => ctx.lookup(r)) : contents ? [contents] : [];
  const parts = streams.map((s) => (s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s instanceof PDFStream ? s.getContents() : new Uint8Array()));
  // несколько потоков страницы — одна последовательность команд (разрываются только между командами)
  const joined = new Uint8Array(parts.reduce((s, p) => s + p.length + 1, 0));
  let o = 0;
  for (const p of parts) { joined.set(p, o); o += p.length; joined[o++] = 10; }

  const hits: Hit[] = [];
  const res = page.node.Resources();
  const changed = processStream(pdf, joined, res, I, rect, hits, 0);
  if (!hits.length) throw new EditError("не нашёл знаки этой строки в командах страницы");
  if (changed) page.node.set(PDFName.of("Contents"), ctx.register(ctx.flateStream(changed)));

  const text = newText.replace(/\s+/g, " ").trim();
  if (text) {
    const first = hits[0];
    const font = await pdf.embedFont(await pickFont(first.font, load, newText), { subset: true });
    // знаков, которых нет в шрифте, fontkit не нарисует — лучше сказать сразу
    const missing = [...new Set(text)].filter((ch) => ch.trim() && !font.getCharacterSet().includes(ch.codePointAt(0)!));
    if (missing.length) throw new EditError(`в шрифте нет знаков: ${missing.join(" ")}`);
    page.drawText(text, {
      x: first.origin[0], y: first.origin[1], size: first.size, font,
      color: rgb(...first.color.map((c) => Math.min(1, Math.max(0, c))) as [number, number, number]),
      rotate: degrees(first.angle),
    });
  }
  return cleanSave(pdf);
}

export const isEditError = (e: unknown): e is Error => e instanceof EditError;
