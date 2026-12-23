// Строки страницы для инструмента «Изменить текст». Отдельно от textedit.ts (там fontkit и разбор команд),
// чтобы наведение мыши не тянуло тяжёлый модуль.
import type { TextContent } from "pdfjs-dist/types/src/display/api";
import { measure, type Rect } from "./textgeom";

export type Line = { page: number; text: string; rect: Rect; size: number; serif: boolean; bold: boolean; words: Word[] };
/** Слово и где оно стоит (начало, точек PDF); parts — куски слова разного оформления (знак сноски, «слово,» с нежирной запятой). */
export type Word = { text: string; x: number; parts: { text: string; x: number }[] };
/** Абзац: строки подряд с одним шагом. rest — левый край строк, first — первой строки, floor — ниже опускаться нельзя. */
export type Para = Line & { lines: Line[]; align: "left" | "justify" | "center" | "right"; first: number; rest: number; leading: number; floor: number };

/**
 * Куски текста одной строки (одна линия шрифта, без больших разрывов) склеиваем в строку.
 * raised — знак сноски и степень над строкой считать частью строки (для абзацев).
 */
export function pageLines(tc: TextContent, page: number, raised = false): Line[] {
  const all = measure(tc)
    .map((m) => ({ m, x0: m.x(0), x1: m.x(m.item.str.length), base: m.item.transform[5], h: m.y1 - m.y0 }))
    .filter((r) => r.m.item.str.trim());
  if (raised) for (const r of all) {
    const host = r.m.item.str.trim().length <= 3 && all.find((q) => r.h < q.h * 0.8 && Math.abs(r.x0 - q.x1) < q.h * 0.25 && r.base > q.base - q.h * 0.3 && r.base < q.base + q.h * 0.6);
    if (host) Object.assign(r, { base: host.base, h: host.h, m: { ...r.m, y0: host.m.y0, y1: host.m.y1 } });
  }
  const runs = all.sort((a, b) => b.base - a.base || a.x0 - b.x0);
  const lines: (Line & { last: number; at: number[]; run: number[] })[] = [];
  runs.forEach((r, id) => {
    const font = (tc.styles[r.m.item.fontName]?.fontFamily || "") + " " + r.m.item.fontName;
    const cur = lines.at(-1), at = Array.from(r.m.item.str, (_, i) => r.m.x(i));
    if (cur && Math.abs(cur.rect[1] - r.m.y0) < r.h * 0.3 && r.x0 - cur.last < r.h * 1.2 && r.x0 >= cur.last - r.h * 0.5) {
      const gap = r.x0 - cur.last > r.h * 0.15 && !/\s$/.test(cur.text);
      cur.text += (gap ? " " : "") + r.m.item.str;
      if (gap) { cur.at.push(cur.last); cur.run.push(id); }
      cur.at.push(...at);
      cur.run.push(...at.map(() => id));
      cur.rect = [cur.rect[0], Math.min(cur.rect[1], r.m.y0), Math.max(cur.rect[2], r.x1), Math.max(cur.rect[3], r.m.y1)];
      cur.last = r.x1;
    } else {
      lines.push({ page, text: r.m.item.str, rect: [r.x0, r.m.y0, r.x1, r.m.y1], size: r.h / 1.15, serif: /serif/i.test(font) && !/sans/i.test(font), bold: /bold/i.test(font), last: r.x1, words: [], at, run: at.map(() => id) });
    }
  });
  return lines.map(({ last: _, at, run, ...l }) => ({
    ...l,
    text: l.text.replace(/\s+/g, " ").trim(),
    words: [...l.text.matchAll(/\S+/g)].map((m) => {
      const parts: Word["parts"] = [];
      for (let i = m.index; i < m.index + m[0].length; i++) if (i > m.index && run[i] === run[i - 1]) parts[parts.length - 1].text += l.text[i]; else parts.push({ text: l.text[i], x: at[i] });
      return { text: m[0], x: at[m.index], parts };
    }),
  }));
}

export const MARKER = /^(?:\d+(?:\.\d+)*[.)]|[a-zа-яё]\)|[•▪●○■»·*–—-])$/i;
/** Слово перенесено по слогам: «приня-» + «тие» (но не «кто-» + «то»). */
export const hyphenated = (a: string, b: string) => /[a-zа-яёәіңғүұқөһ][-\u00ad]$/i.test(a) && /^[a-zа-яёәіңғүұқөһ]/.test(b) && !/^(?:то|либо|нибудь|таки|ка)(?![а-яё])/.test(b) && !/(?:^|[^а-яё])(?:кое|по|во|из)-$/i.test(a);

/** Строки страницы → абзацы (для правки целиком). */
export function paragraphs(lines: Line[]): Para[] {
  const left = (l: Line) => l.rect[0], right = (l: Line) => l.rect[2], mid = (l: Line) => (left(l) + right(l)) / 2;
  const groups: Line[][] = [];
  for (const l of lines) {
    const fits = (g: Line[]) => {
      const p = g[g.length - 1], a = g[0], gap = p.rect[1] - l.rect[1], tol = l.size * 0.25;
      if (Math.abs(p.size - l.size) > l.size * 0.08 || gap < l.size * 0.85 || gap > l.size * 2) return false;
      if (g.length > 1 && Math.abs(gap - (a.rect[1] - p.rect[1]) / (g.length - 1)) > l.size * 0.12) return false;
      if (MARKER.test(l.words[0]?.text ?? "") && !(/^[–—-]$/.test(l.words[0].text) && Math.abs(left(l) - left(p)) < tol && right(p) - left(p) > l.size * 18)) return false;
      const centered = Math.abs(mid(l) - mid(p)) < tol && Math.abs(left(l) - left(p)) > tol;
      const flush = Math.abs(right(l) - right(p)) < tol && Math.abs(left(l) - left(p)) > l.size * 6;
      if (g.length === 1) {
        const d = left(l) - left(a); // красная строка — правее, у пункта списка — левее остальных
        if (!centered && !flush && (d > tol ? !MARKER.test(a.words[0]?.text ?? "") || d > l.size * 4 : d < -l.size * 5)) return false;
      } else if (!centered && !flush && Math.abs(left(l) - left(p)) > tol) return false;
      // прошлая строка кончилась раньше, хотя первое слово этой туда помещалось, — там конец абзаца
      const max = Math.max(...g.map(right), right(l)), w = l.words[0], next = l.words[1]?.x ?? right(l);
      if (!flush && right(p) + (next - w.x) * (centered ? 0.5 : 1) < max - l.size * 0.3) return false;
      // короткие строки («Генеральному директору» / «АО …») — отдельные, если новая не продолжает фразу
      return right(p) - left(p) > l.size * 18 || /^[a-zа-яёәіңғүұқөһ(]/.test(l.text) || hyphenated(p.text, l.text);
    };
    const g = groups.findLast((x) => l.rect[0] < x[x.length - 1].rect[2] && l.rect[2] > x[x.length - 1].rect[0]);
    if (g && fits(g)) g.push(l); else groups.push([l]);
  }
  return groups.map((g) => {
    const a = g[0], rest = g.length > 1 ? Math.min(...g.slice(1).map(left)) : left(a), x1 = Math.max(...g.map(right));
    const tol = a.size * 0.3, body = g.slice(0, -1);
    const spread = g.some((l) => Math.abs(left(l) - left(a)) > tol);
    const align = g.length > 1 && spread && g.every((l) => Math.abs(mid(l) - mid(a)) < tol) ? "center"
      : g.length > 1 && spread && g.every((l) => right(l) > x1 - tol) && g.slice(2).some((l) => Math.abs(left(l) - rest) > tol) ? "right"
        : body.length > 0 && body.every((l) => right(l) > x1 - tol) && (body.length > 1 || right(a) - left(a) > a.size * 25) ? "justify" : "left";
    const rect: Rect = [Math.min(...g.map(left)), Math.min(...g.map((l) => l.rect[1])), x1, Math.max(...g.map((l) => l.rect[3]))];
    const below = lines.filter((l) => !g.includes(l) && l.rect[3] < rect[1] + a.size * 0.5 && l.rect[0] < x1 && l.rect[2] > rect[0]);
    return {
      ...a, rect, lines: g, align, rest, first: left(a),
      text: g.reduce((s, l) => (s && hyphenated(s, l.text) ? s.replace(/.$/, "") + l.text : s ? `${s} ${l.text}` : l.text), ""),
      leading: g.length > 1 ? (a.rect[1] - g[g.length - 1].rect[1]) / (g.length - 1) : a.size * 1.2,
      floor: Math.max(14, ...below.map((l) => l.rect[3])),
    };
  });
}

