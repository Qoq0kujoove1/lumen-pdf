// Строки страницы для инструмента «Изменить текст». Отдельно от textedit.ts (там fontkit и разбор команд),
// чтобы наведение мыши не тянуло тяжёлый модуль.
import type { TextContent } from "pdfjs-dist/types/src/display/api";
import { measure, type Rect } from "./textgeom";

export type Line = { page: number; text: string; rect: Rect; size: number; serif: boolean; bold: boolean };

/** Куски текста одной строки (одна линия шрифта, без больших разрывов) склеиваем в строку. */
export function pageLines(tc: TextContent, page: number): Line[] {
  const runs = measure(tc)
    .map((m) => ({ m, x0: m.x(0), x1: m.x(m.item.str.length), base: m.item.transform[5], h: m.y1 - m.y0 }))
    .filter((r) => r.m.item.str.trim())
    .sort((a, b) => b.base - a.base || a.x0 - b.x0);
  const lines: (Line & { last: number })[] = [];
  for (const r of runs) {
    const font = (tc.styles[r.m.item.fontName]?.fontFamily || "") + " " + r.m.item.fontName;
    const cur = lines.at(-1);
    if (cur && Math.abs(cur.rect[1] - r.m.y0) < r.h * 0.3 && r.x0 - cur.last < r.h * 1.2 && r.x0 >= cur.last - r.h * 0.5) {
      cur.text += (r.x0 - cur.last > r.h * 0.15 && !/\s$/.test(cur.text) ? " " : "") + r.m.item.str;
      cur.rect = [cur.rect[0], Math.min(cur.rect[1], r.m.y0), Math.max(cur.rect[2], r.x1), Math.max(cur.rect[3], r.m.y1)];
      cur.last = r.x1;
    } else {
      lines.push({ page, text: r.m.item.str, rect: [r.x0, r.m.y0, r.x1, r.m.y1], size: r.h / 1.15, serif: /serif/i.test(font) && !/sans/i.test(font), bold: /bold/i.test(font), last: r.x1 });
    }
  }
  return lines.map(({ last: _, ...l }) => ({ ...l, text: l.text.replace(/\s+/g, " ").trim() }));
}

