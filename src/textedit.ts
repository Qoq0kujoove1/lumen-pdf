// Правка текста PDF. В PDF текст — не абзацы, а команды «нарисуй эти знаки этим шрифтом в этой точке».
// Чтобы заменить строку, разбираем команды страницы (и вложенных форм), считаем, где ложится каждый знак,
// и убираем знаки внутри строки: на их место ставим пустой сдвиг той же ширины, так что соседний текст
// не съезжает. Новый текст рисуем настоящим текстом похожим шрифтом (исходный шрифт в PDF обычно урезан
// до нужных знаков — новых букв в нём нет). Белым прямоугольником старое не закрываем: тогда прежний
// текст остался бы в файле и копировался.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, degrees, rgb, beginText, endText, popGraphicsState, pushGraphicsState, setFillingRgbColor, setFontAndSize, setTextMatrix, showText, type PDFFont, type PDFObject, type PDFOperator, type PDFPage } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { cleanSave } from "./clean";
import type { Rect } from "./textgeom";
import { familyFor, fontBytes, type FontLoader, type TextStyle } from "./fonts";
import { hyphenated, MARKER, type Para } from "./lines";
export type { Line } from "./lines";

// ---------- Разбор потока команд ----------

type Val = number | string /* имя без «/» */ | Uint8Array /* строка */ | Val[] | null /* словарь — нам не нужен */;
type Op = { op: string; args: Val[]; s: number; e: number };

const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]); // ( ) < > [ ] { } / %

/** Разбирает поток команд на операции с их местом в байтах (чтобы точечно заменить только нужные). */
export function parseOps(d: Uint8Array): Op[] {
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

export type M = [number, number, number, number, number, number];
export const I: M = [1, 0, 0, 1, 0, 0];
export const mul = (a: M, b: M): M => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
export const pt = (m: M, x: number, y: number): [number, number] => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];

type FontInfo = { bytes: 1 | 2; width: (code: number) => number; base: string; serif: boolean; bold: boolean; italic: boolean };

class EditError extends Error {
  name = "EditError"; // по имени её узнаёт app/text.ts, не загружая этот модуль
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
/** Черта под текстом: в PDF подчёркивание — отдельный рисунок. */
type Rule = { x0: number; x1: number; y: number; w: number; color: [number, number, number] };
type Patch = { s: number; e: number; text: string };

const hex = (b: number[]) => "<" + b.map((x) => x.toString(16).padStart(2, "0")).join("") + ">";
const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString();

/**
 * Проходит поток команд, убирает знаки, центр которых попадает в rect (в координатах страницы).
 * Возвращает новые байты потока (или null — ничего не задето) и сведения о первом убранном знаке.
 */
function processStream(pdf: PDFDocument, data: Uint8Array, res: PDFDict | undefined, ctm0: M, rects: Rect[], hits: Hit[], depth: number, rules?: { found: Rule[]; is: (r: Rule) => boolean }): Uint8Array | null {
  const ops = parseOps(data);
  const patches: Patch[] = [];
  type GS = { ctm: M; lw: number; stroke: [number, number, number]; fill: [number, number, number]; font?: FontInfo; fontName?: string; size: number; tc: number; tw: number; th: number; tl: number; rise: number; tr: number };
  let gs: GS = { ctm: ctm0, lw: 1, stroke: [0, 0, 0], fill: [0, 0, 0], size: 0, tc: 0, tw: 0, th: 1, tl: 0, rise: 0, tr: 0 };
  const stack: GS[] = [];
  let tm: M = I, tlm: M = I;
  const n = (v: Val) => (typeof v === "number" ? v : 0);
  // запас по высоте строки: знак считаем «внутри», если его середина попала в прямоугольник
  const inside = (x: number, y: number) => rects.some(([x0, y0, x1, y1]) => {
    const padY = (y1 - y0) * 0.25, padX = (y1 - y0) * 0.1;
    return x >= x0 - padX && x <= x1 + padX && y >= y0 - padY && y <= y1 + padY;
  });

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

  const underline = (o: Op, r: Rule) => {
    if (!rules?.is(r)) return false;
    rules.found.push(r);
    patches.push({ s: o.s, e: o.e, text: o.op === "re" ? "0 0 0 0 re" : "0 0 m" });
    return true;
  };
  for (const [at, o] of ops.entries()) {
    const a = o.args;
    switch (o.op) {
      case "w": gs.lw = n(a[0]); break;
      case "RG": gs.stroke = [n(a[0]), n(a[1]), n(a[2])]; break;
      case "G": gs.stroke = [n(a[0]), n(a[0]), n(a[0])]; break;
      case "re": {
        const [px, py] = pt(gs.ctm, n(a[0]), n(a[1])), [qx, qy] = pt(gs.ctm, n(a[0]) + n(a[2]), n(a[1]) + n(a[3]));
        const paint = ops.slice(at + 1).find((x) => x.op !== "re")?.op ?? "";
        if (/^(f|F|f\*)$/.test(paint)) underline(o, { x0: Math.min(px, qx), x1: Math.max(px, qx), y: (py + qy) / 2, w: Math.abs(qy - py), color: gs.fill });
        break;
      }
      case "m": {
        const l = ops[at + 1], end = ops[at + 2]?.op;
        if (l?.op !== "l" || end !== "S") break;
        const [px, py] = pt(gs.ctm, n(a[0]), n(a[1])), [qx, qy] = pt(gs.ctm, n(l.args[0]), n(l.args[1]));
        if (Math.abs(py - qy) < 0.1 && underline(o, { x0: Math.min(px, qx), x1: Math.max(px, qx), y: py, w: gs.lw * Math.hypot(gs.ctm[2], gs.ctm[3]), color: gs.stroke })) patches.push({ s: l.s, e: l.e, text: "" });
        break;
      }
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
        const changed = processStream(pdf, decodePDFRawStream(s).decode(), fres instanceof PDFDict ? fres : res, mul(fm, gs.ctm), rects, hits, depth + 1, rules);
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

/** Оформление нового текста; не задано — как у исходной строки. */
export type EditStyle = Partial<TextStyle> & { size?: number };

/** Убирает со страницы знаки внутри rects; возвращает сведения о них. */
function erase(pdf: PDFDocument, page: PDFPage, rects: Rect[], rules?: { found: Rule[]; is: (r: Rule) => boolean }): Hit[] {
  const ctx = pdf.context;
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => ctx.lookup(r)) : contents ? [contents] : [];
  const parts = streams.map((s) => (s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s instanceof PDFStream ? s.getContents() : new Uint8Array()));
  // несколько потоков страницы — одна последовательность команд (разрываются только между командами)
  const joined = new Uint8Array(parts.reduce((s, p) => s + p.length + 1, 0));
  let o = 0;
  for (const p of parts) { joined.set(p, o); o += p.length; joined[o++] = 10; }
  const hits: Hit[] = [];
  const changed = processStream(pdf, joined, page.node.Resources(), I, rects, hits, 0, rules);
  if (!hits.length) throw new EditError("не нашёл знаки этой строки в командах страницы");
  if (changed) page.node.set(PDFName.of("Contents"), ctx.register(ctx.flateStream(changed)));
  return hits;
}

/**
 * Заменяет строку на странице index (с 0) в прямоугольнике rect на newText.
 * Пустой newText — просто убрать строку.
 */
export async function replaceText(bytes: Uint8Array, index: number, rect: Rect, newText: string, load: FontLoader, style: EditStyle = {}) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  pdf.registerFontkit(fontkit);
  const page = pdf.getPage(index);
  const hits = erase(pdf, page, [rect]);

  const text = newText.replace(/\s+/g, " ").trim();
  if (text) {
    const first = hits[0];
    // шрифт: выбранный в панели или похожий на исходный (у PDF он обычно урезан до нужных знаков)
    const look: TextStyle = {
      family: style.family ?? familyFor(first.font.base, first.font.serif),
      bold: style.bold ?? first.font.bold,
      italic: style.italic ?? first.font.italic,
    };
    const font = await pdf.embedFont(await fontBytes(look, load, newText), { subset: true });
    // знаков, которых нет в шрифте, fontkit не нарисует — лучше сказать сразу
    const missing = [...new Set(text)].filter((ch) => ch.trim() && !font.getCharacterSet().includes(ch.codePointAt(0)!));
    if (missing.length) throw new EditError(`в шрифте нет знаков: ${missing.join(" ")}`);
    page.drawText(text, {
      x: first.origin[0], y: first.origin[1], size: style.size ?? first.size, font,
      color: rgb(...first.color.map((c) => Math.min(1, Math.max(0, c))) as [number, number, number]),
      rotate: degrees(first.angle),
    });
  }
  return cleanSave(pdf);
}

// ---------- Правка абзаца ----------

type Look = TextStyle & { size: number; color: [number, number, number]; dy: number; under?: Rule };
type Part = { text: string; look: Look };
type Piece = { parts: Part[]; w: number; j: number };

/** Общая подпоследовательность слов: для каждого нового слова — номер старого или -1. */
function matchWords(a: string[], b: string[]): number[] {
  const n = a.length, m = b.length, t = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const out: number[] = new Array(m).fill(-1);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[i] === b[j]) out[j++] = i++; else if (t[i + 1][j] >= t[i][j + 1]) i++; else j++;
  }
  return out;
}

/**
 * Заменяет абзац: слова переносятся по строкам заново. Слова, которые не меняли, сохраняют своё оформление,
 * строки до первой правки остаются как были. «\n» в тексте — принудительный перенос. Если внизу не хватает места,
 * абзац немного уменьшается, а если и так не помещается — честная ошибка.
 */
export async function replaceParagraph(bytes: Uint8Array, index: number, para: Para, newText: string, load: FontLoader, style: EditStyle = {}) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  pdf.registerFontkit(fontkit);
  const page = pdf.getPage(index);
  const next = newText.trim().split(/([ \t\u00a0]*\r?\n\s*)|\s+/).filter((x) => x).map((x) => (/\n/.test(x) ? "\n" : x));
  if (!next.length) { erase(pdf, page, para.lines.map((l) => l.rect)); return cleanSave(pdf); }

  // старые слова; перенесённое по слогам — одно слово
  const old: { text: string; x: number; line: number; parts: { text: string; x: number; line: number }[] }[] = [];
  para.lines.forEach((l, line) => l.words.forEach((w, k) => {
    const p = old[old.length - 1];
    if (!k && p && hyphenated(p.text, w.text)) {
      p.text = p.text.slice(0, -1) + w.text;
      const q = p.parts[p.parts.length - 1];
      q.text = q.text.slice(0, -1);
      p.parts.push(...w.parts.map((x) => ({ ...x, line })));
    }
    else old.push({ ...w, line, parts: w.parts.map((x) => ({ ...x, line })) });
  }));
  const kept = matchWords(old.map((w) => w.text), next);
  const same = kept.findIndex((k, i) => k !== i), firstEdit = same < 0 ? Math.min(next.length, old.length) : same;
  const restyled = Object.keys(style).length > 0;

  // подчёркивание: тонкая черта чуть ниже линии букв, начинается у начала слова
  const rules = {
    found: [] as Rule[],
    is: (r: Rule) => r.w < para.size * 0.15 && para.lines.some((l) => {
      const y = l.rect[1] + (l.rect[3] - l.rect[1]) * 0.2; // примерно линия букв
      return r.y < y + l.size * 0.05 && r.y > y - l.size * 0.3 && r.x1 < l.rect[2] + 2 && r.x1 - r.x0 > l.size * 0.4 && l.words.some((w) => w.parts.some((p) => Math.abs(p.x - r.x0) < l.size * 0.35));
    }),
  };
  const base = await (async () => {
    // пробный проход по копии: какие шрифты, цвета и линии букв у слов
    const probe = await PDFDocument.load(bytes, { updateMetadata: false });
    return erase(probe, probe.getPage(index), para.lines.map((l) => l.rect), rules);
  })();
  const lineHits = para.lines.map((l) => base.filter((h) => h.origin[1] > l.rect[1] - l.size * 0.2 && h.origin[1] < l.rect[3] - l.size * 0.3));
  const common = <T,>(xs: T[], key: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]); return [...m.values()].sort((a, b) => b.length - a.length)[0]?.[0]; };
  const lineY = para.lines.map((l, i) => common(lineHits[i], (h) => h.origin[1].toFixed(1))?.origin[1] ?? l.rect[1] + l.size * 0.25);
  const lookOf = (h: Hit, y: number): Look => ({
    family: style.family ?? familyFor(h.font.base, h.font.serif), bold: style.bold ?? h.font.bold, italic: style.italic ?? h.font.italic,
    size: h.size, color: h.color.map((c) => Math.min(1, Math.max(0, c))) as Look["color"], dy: Math.abs(h.origin[1] - y) < 0.3 ? 0 : h.origin[1] - y,
  });
  const key = (l: Look) => JSON.stringify([l.family, l.bold, l.italic, l.size.toFixed(1), l.color.map((c) => c.toFixed(2)), l.dy.toFixed(1), !!l.under]);
  const oldParts = old.map((w) => w.parts.filter((p) => p.text).map((p): Part => {
    const near = [...lineHits[p.line]].sort((a, b) => Math.abs(a.origin[0] - p.x) - Math.abs(b.origin[0] - p.x))[0] ?? base[0];
    const under = rules.found.find((r) => p.x > r.x0 - para.size * 0.35 && p.x < r.x1 - para.size * 0.1 && Math.abs(r.y - lineY[p.line]) < para.size * 0.35);
    return { text: p.text, look: { ...lookOf(near, lineY[p.line]), under } };
  }));
  const oldLook = oldParts.map((p) => p[0].look);
  const usual = common(oldLook, key)!;
  const scale = style.size ? style.size / usual.size : 1;
  const looks = next.map((_, j): Look => {
    if (kept[j] >= 0) return oldLook[kept[j]];
    // слово вписали вместо старого — оформление старого; вставили новое — как у соседей, если они одинаковы
    let a = j, b = j;
    while (a > 0 && kept[a - 1] < 0) a--;
    while (b < next.length - 1 && kept[b + 1] < 0) b++;
    const i0 = a ? kept[a - 1] + 1 : 0, i1 = b < next.length - 1 ? kept[b + 1] : old.length;
    if (i1 > i0) return oldLook[Math.min(i1 - 1, i0 + j - a)];
    const p = oldLook[i0 - 1], q = oldLook[i1];
    return p && q && key(p) === key(q) ? p : { ...usual, dy: 0 };
  });

  const fonts = new Map<string, { font: PDFFont; name: PDFName }>();
  const every = next.flatMap((_, j) => (kept[j] >= 0 ? oldParts[kept[j]] : [{ text: next[j], look: looks[j] }]));
  for (const { look: l } of every) {
    const id = `${l.family}|${l.bold}|${l.italic}`;
    if (fonts.has(id)) continue;
    const text = every.filter((p) => `${p.look.family}|${p.look.bold}|${p.look.italic}` === id).map((p) => p.text).join(" ");
    const font = await pdf.embedFont(await fontBytes(l, load, text), { subset: true });
    const missing = [...new Set(text.replace(/\s/g, ""))].filter((ch) => !font.getCharacterSet().includes(ch.codePointAt(0)!));
    if (missing.length) throw new EditError(`в шрифте нет знаков: ${missing.join(" ")}`);
    fonts.set(id, { font, name: PDFName.of("") });
  }
  const partsOf = (j: number): Part[] => (kept[j] >= 0 ? oldParts[kept[j]] : [{ text: next[j], look: looks[j] }]);
  const fontOf = (l: Look) => fonts.get(`${l.family}|${l.bold}|${l.italic}`)!;

  /** Раскладка со строки from при масштабе k. */
  const wrap = (from: number, k: number) => {
    const start = old.findIndex((w) => w.line === from);
    const rows: { pieces: Piece[]; hard: boolean }[] = [{ pieces: [], hard: false }];
    const x1 = para.rect[2] + (para.align === "justify" ? 0.5 : usual.size * 0.15);
    const x0 = (i: number) => (from + i === 0 && para.align !== "center" && para.align !== "right" ? para.first : para.align === "center" ? para.rect[0] : para.rest);
    const hang = from === 0 && para.rest > para.first + 1 && MARKER.test(next[0]);
    let x = x0(0);
    for (let j = start; j < next.length; j++) {
      if (next[j] === "\n") { rows[rows.length - 1].hard = true; rows.push({ pieces: [], hard: false }); x = x0(rows.length - 1); continue; }
      const parts = partsOf(j), look = parts[0].look;
      const w = parts.reduce((s, p) => s + fontOf(p.look).font.widthOfTextAtSize(p.text, p.look.size * scale * k), 0), space = fontOf(look).font.widthOfTextAtSize(" ", look.size * scale * k);
      if (rows[rows.length - 1].pieces.length && x + w > x1) { rows.push({ pieces: [], hard: false }); x = x0(rows.length - 1); }
      rows[rows.length - 1].pieces.push({ parts, w, j });
      x += w + space;
      if (hang && j === 0) x = Math.max(x, old[1]?.x ?? 0);
    }
    return { rows, x0, x1, hang };
  };
  // строка перед первой правкой тоже участвует: исправленное слово могло стать короче и уместиться на ней
  let from = restyled || next.includes("\n") && next.indexOf("\n") <= firstEdit ? 0 : Math.max(0, (old[Math.min(firstEdit, old.length - 1)]?.line ?? 0) - (firstEdit < old.length && old[firstEdit].line !== old[Math.max(0, firstEdit - 1)].line ? 1 : 0));
  let k = 1, laid = wrap(from, k);
  const lineAt = (i: number) => (k === 1 && scale === 1 ? lineY[i] ?? lineY[lineY.length - 1] - (i - lineY.length + 1) * para.leading : lineY[0] - i * para.leading * scale * k);
  while (from + laid.rows.length > para.lines.length && lineAt(from + laid.rows.length - 1) - usual.size * scale * k * 0.25 < para.floor) {
    k -= 0.03;
    if (k < 0.75) throw new EditError("новый текст не помещается: под абзацем нет места. Сократите текст или уменьшите размер");
    from = 0;
    laid = wrap(0, k);
  }

  const top = para.lines[from].rect[3];
  erase(pdf, page, para.lines.slice(from).map((l) => l.rect), { found: [], is: (r) => r.y < top && rules.is(r) });
  const placedAt = new Map<number, Rect>(); // старое слово → новое место (для ссылок)
  const ops: PDFOperator[] = [pushGraphicsState(), beginText()], lines: Rule[] = [];
  laid.rows.forEach((row, i) => {
    if (!row.pieces.length) return;
    const space = (p: Piece) => fontOf(p.parts[0].look).font.widthOfTextAtSize(" ", p.parts[0].look.size * scale * k);
    const gaps = row.pieces.slice(0, -1).map(space);
    const hang = laid.hang && i === 0;
    let x = laid.x0(i);
    const width = row.pieces.reduce((s, p) => s + p.w, 0) + gaps.reduce((s, g) => s + g, 0);
    if (hang && gaps.length) gaps[0] = Math.max(gaps[0], (old[1]?.x ?? 0) - x - row.pieces[0].w);
    if (para.align === "center") x = (para.rect[0] + para.rect[2] - width) / 2;
    if (para.align === "right") x = para.rect[2] - width;
    const last = i === laid.rows.length - 1 || row.hard;
    if (para.align === "justify" && !last && gaps.length) {
      const extra = (para.rect[2] - x - row.pieces.reduce((s, p) => s + p.w, 0) - gaps.reduce((s, g) => s + g, 0)) / (gaps.length - (hang ? 1 : 0) || 1);
      gaps.forEach((_, g) => { if (!hang || g) gaps[g] += extra; });
    }
    row.pieces.forEach((p, n) => {
      const y = lineAt(from + i), was = kept[p.j];
      if (was >= 0) placedAt.set(was, [x, y - usual.size * 0.22, x + p.w, y + usual.size * 0.9]);
      let px = x;
      p.parts.forEach((q, m) => {
        const f = fontOf(q.look), size = q.look.size * scale * k;
        if (!f.name.asString().slice(1)) f.name = page.node.newFontDictionary(f.font.name, f.font.ref);
        const text = n < gaps.length && m === p.parts.length - 1 ? `${q.text} ` : q.text;
        ops.push(setFontAndSize(f.name, size), setFillingRgbColor(...q.look.color), setTextMatrix(1, 0, 0, 1, px, y + q.look.dy * k), showText(f.font.encodeText(text)));
        const w = f.font.widthOfTextAtSize(q.text, size);
        const more = m === p.parts.length - 1 && row.pieces[n + 1]?.parts[0].look.under && row.pieces[n + 1].parts[0].look.under === q.look.under;
        if (q.look.under) lines.push({ ...q.look.under, x0: px, x1: px + w + (more ? gaps[n] : 0), y: y - usual.size * 0.11 });
        px += w;
      });
      x += p.w + (gaps[n] ?? 0);
    });
  });
  page.pushOperators(...ops, endText(), popGraphicsState());
  for (const l of lines) page.drawRectangle({ x: l.x0, y: l.y - l.w / 2, width: l.x1 - l.x0, height: l.w, color: rgb(...l.color) });
  // ссылки переезжают вместе со словами
  const annots = page.node.Annots();
  for (const ref of annots?.asArray() ?? []) {
    const a = pdf.context.lookup(ref);
    if (!(a instanceof PDFDict) || String(a.get(PDFName.of("Subtype"))) !== "/Link") continue;
    const r = a.lookup(PDFName.of("Rect"));
    if (!(r instanceof PDFArray)) continue;
    const [ax, ay, bx, by] = r.asArray().map((v) => (v as PDFNumber).asNumber());
    const mine = old.flatMap((w, i) => (w.line >= from && w.parts.some((p) => p.x >= Math.min(ax, bx) - 1.5 && p.x < Math.max(ax, bx) - 1) && lineY[w.line] > Math.min(ay, by) - 1 && lineY[w.line] < Math.max(ay, by) ? i : []));
    const now = mine.flatMap((i) => (placedAt.has(i) ? [placedAt.get(i)!] : []));
    if (!now.length) continue;
    const row = now.filter((q) => Math.abs(q[1] - now[0][1]) < 1);
    a.set(PDFName.of("Rect"), pdf.context.obj([Math.min(...row.map((q) => q[0])), row[0][1], Math.max(...row.map((q) => q[2])), row[0][3]]));
    a.delete(PDFName.of("QuadPoints"));
  }
  return cleanSave(pdf);
}

export const isEditError = (e: unknown): e is Error => e instanceof EditError;
