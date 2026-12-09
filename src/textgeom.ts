// Где на странице лежит часть строки текстового слоя. pdf.js даёт только начало и общую ширину куска текста,
// поэтому положение букв внутри меряем шрифтом того же семейства: буквы разной ширины, доля по числу букв
// промахивается на букву-другую.
import type { TextContent, TextItem } from "pdfjs-dist/types/src/display/api";
import { ctx2d, makeCanvas } from "./canvas";

export type Rect = [number, number, number, number]; // x0, y0, x1, y1 в пунктах PDF

const ctx = ctx2d(makeCanvas(1, 1));

export type Measured = { item: TextItem; x: (offset: number) => number; y0: number; y1: number };

/** Горизонтальные куски текста страницы с функцией «x по номеру буквы»; повёрнутый текст пропускаем. */
export function measure(tc: TextContent): Measured[] {
  const out: Measured[] = [];
  for (const it of tc.items) {
    if (!("str" in it) || !it.str) continue;
    const [a, b, , , e, f] = it.transform;
    if (Math.abs(b) > 0.01 * Math.abs(a)) continue;
    const style = tc.styles[it.fontName];
    const font = `100px ${style?.fontFamily || "sans-serif"}`;
    ctx.font = font;
    const k = it.width / (ctx.measureText(it.str).width || 1);
    const h = it.height || Math.abs(a);
    const asc = style?.ascent || 0.9, desc = style?.descent || -0.25;
    out.push({
      item: it,
      x: (offset) => { ctx.font = font; return e + ctx.measureText(it.str.slice(0, offset)).width * k; },
      y0: f + desc * h,
      y1: f + asc * h,
    });
  }
  return out;
}
