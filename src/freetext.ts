// Шрифт надписей (пометка FreeText). pdf.js пишет надпись шрифтом Helvetica, а кириллицу им не закодировать —
// тогда вид надписи (/AP) он не пишет вовсе, и другие программы рисуют её сами, кто как умеет. После записи
// pdf.js перестраиваем вид надписей выбранным шрифтом, встроенным в файл, по той же раскладке, что у pdf.js:
// строка — 1,35 размера, первая линия букв — на размер ниже верха. Выбор шрифта храним в самой пометке
// (/LumenStyle): pdf.js при новой правке надписи сохраняет её словарь, и шрифт не теряется.
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString, type PDFFont } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { fontBytes, type FontLoader, type TextStyle } from "./fonts";

/** Надпись из редактора pdf.js: страница (с 0), текст, прямоугольник в пунктах PDF и выбранный шрифт. */
export type StyledText = { page: number; text: string; rect: number[]; style: TextStyle };

const KEY = PDFName.of("LumenStyle");
const FONT_KEY = "LumenF";
const LINE = 1.35;

const encodeStyle = (s: TextStyle) => `${s.family};${s.bold ? "b" : ""}${s.italic ? "i" : ""}`;
function decodeStyle(v: string): TextStyle | null {
  const [family, flags = ""] = v.split(";");
  return family ? { family, bold: flags.includes("b"), italic: flags.includes("i") } : null;
}
const str = (o: unknown) => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : "");
const num = (o: unknown) => (o instanceof PDFNumber ? o.asNumber() : 0);
const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString();

/** Размер и цвет из /DA («/Helv 14 Tf 0.1 0.2 0.3 rg»). */
function parseDA(da: string) {
  const size = Number(da.match(/([\d.]+)\s+Tf/)?.[1]) || 10;
  const rg = da.match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/);
  const g = da.match(/([\d.]+)\s+g(\s|$)/);
  const color = rg ? [rg[1], rg[2], rg[3]].map(Number) : g ? [+g[1], +g[1], +g[1]] : [0, 0, 0];
  return { size, color };
}

/**
 * Перестраивает вид надписей: новых и изменённых (items) и тех, что уже были оформлены нами, но pdf.js
 * записал их заново своим шрифтом. Возвращает null, если ничего не поменялось.
 */
export async function restyleFreeTexts(bytes: Uint8Array, items: StyledText[], load: FontLoader): Promise<Uint8Array | null> {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  pdf.registerFontkit(fontkit);
  const fonts = new Map<string, PDFFont>();
  const font = async (s: TextStyle, text: string) => {
    const key = encodeStyle(s) + (/[Ѐ-ӿ]/.test(text.replace(/[А-яЁё]/g, "")) ? ";kz" : "");
    if (!fonts.has(key)) fonts.set(key, await pdf.embedFont(await fontBytes(s, load, text), { subset: true }));
    return fonts.get(key)!;
  };
  let changed = false;
  for (const [pi, page] of pdf.getPages().entries()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const a = annots.lookup(i);
      if (!(a instanceof PDFDict) || String(a.get(PDFName.of("Subtype"))) !== "/FreeText") continue;
      const text = str(a.lookup(PDFName.of("Contents"))).replace(/\r\n?/g, "\n");
      const r = a.lookup(PDFName.of("Rect"));
      if (!(r instanceof PDFArray) || !text.trim()) continue;
      const rect = r.asArray().map(num);
      // та же страница и тот же текст; если таких несколько — ближайшая по месту
      const dist = (t: StyledText) => t.rect.reduce((d, v, k) => d + Math.abs(v - rect[k]), 0);
      const item = items.filter((t) => t.page === pi && t.text.replace(/\r\n?/g, "\n") === text).sort((p, q) => dist(p) - dist(q))[0];
      let style = item?.style ?? null;
      if (!style) {
        // уже оформлена нами раньше: перестраиваем, только если pdf.js записал её заново своим шрифтом
        const stored = decodeStyle(str(a.lookup(KEY)));
        if (!stored || ownAppearance(a)) continue;
        style = stored;
      }
      const f = await font(style, text);
      const missing = [...new Set(text)].filter((ch) => ch.trim() && !f.getCharacterSet().includes(ch.codePointAt(0)!));
      if (missing.length) continue; // знаков нет в шрифте — оставляем вид, который нарисовал pdf.js
      const { size, color } = parseDA(str(a.lookup(PDFName.of("DA"))) || "/Helv 10 Tf 0 g");
      const rotation = num(a.lookup(PDFName.of("Rotate")));
      a.set(PDFName.of("AP"), pdf.context.obj({ N: appearance(pdf, f, text, rect, size, color, rotation) }));
      a.set(KEY, PDFString.of(encodeStyle(style)));
      changed = true;
    }
  }
  return changed ? pdf.save({ useObjectStreams: true }) : null;
}

/** Вид надписи нарисован нами (в ресурсах наш шрифт), а не pdf.js. */
function ownAppearance(a: PDFDict) {
  const n = a.lookup(PDFName.of("AP"), PDFDict)?.lookup(PDFName.of("N"));
  const res = n && "dict" in n ? (n as { dict: PDFDict }).dict.lookup(PDFName.of("Resources")) : undefined;
  const fonts = res instanceof PDFDict ? res.lookup(PDFName.of("Font")) : undefined;
  return fonts instanceof PDFDict && fonts.has(PDFName.of(FONT_KEY));
}

/** Поток вида надписи: как у pdf.js (createNewAppearanceStream), только своим шрифтом. */
function appearance(pdf: PDFDocument, f: PDFFont, text: string, rect: number[], size: number, color: number[], rotation: number) {
  const [x1, y1, x2, y2] = rect;
  let w = x2 - x1, h = y2 - y1;
  if (rotation % 180) [w, h] = [h, w];
  const lines = text.split("\n");
  // не влезает — уменьшаем, как pdf.js (рамку он мерил шрифтом на экране, тем же самым)
  const widest = Math.max(...lines.map((l) => f.widthOfTextAtSize(l, size)));
  const k = Math.min(1, widest > w ? w / widest : 1, LINE * size * lines.length > h ? h / (LINE * size * lines.length) : 1);
  const fs = size * k;
  const M: Record<number, [number[], number[], number[]]> = {
    0: [[1, 0, 0, 1], [x1, y1, w, h], [x1, y2 - size]],
    90: [[0, 1, -1, 0], [y1, -x2, w, h], [y1, -x1 - size]],
    180: [[-1, 0, 0, -1], [-x2, -y2, w, h], [-x2, -y1 - size]],
    270: [[0, -1, 1, 0], [-y2, x1, w, h], [-y2, x2 - size]],
  };
  const [matrix, clip, first] = M[((rotation % 360) + 360) % 360] ?? M[0];
  const ops = [
    "q", `${matrix.map(fmt).join(" ")} 0 0 cm`, `${clip.map(fmt).join(" ")} re W n`, "BT",
    `${color.map(fmt).join(" ")} rg`, `/${FONT_KEY} ${fmt(fs)} Tf`,
    `${first.map(fmt).join(" ")} Td ${f.encodeText(lines[0]).toString()} Tj`,
    ...lines.slice(1).map((l) => `0 -${fmt(LINE * size)} Td ${f.encodeText(l).toString()} Tj`),
    "ET", "Q",
  ];
  const stream = pdf.context.flateStream(ops.join("\n"), {
    Type: "XObject", Subtype: "Form", FormType: 1, BBox: rect,
    Resources: { Font: { [FONT_KEY]: f.ref } },
    Matrix: [1, 0, 0, 1, -x1, -y1],
  });
  return pdf.context.register(stream);
}
