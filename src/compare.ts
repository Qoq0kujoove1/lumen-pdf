// Сравнение двух версий документа: пословно, алгоритмом Майерса (тем же, что у git diff).
// Сравниваем текст, не вёрстку: перенос строки или другой шрифт изменением не считаются.
import type { PDFDocumentProxy } from "pdfjs-dist";
import { measure, type Rect } from "./textgeom";

export type Word = { t: string; page: number; rect?: Rect };
export type Hunk = { del: Word[]; ins: Word[]; before: Word[]; after: Word[]; page: number; anchor?: Rect };

/** Слова документа по порядку. withRects — ещё и где каждое слово на странице (для подсветки). */
export async function docWords(doc: PDFDocumentProxy, withRects: boolean): Promise<Word[]> {
  const out: Word[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const tc = await page.getTextContent();
    if (withRects) {
      // Слово может быть разрезано на соседние куски текста — склеиваем, если между ними нет пробела.
      let cur: Word | null = null;
      for (const m of measure(tc)) {
        const str = m.item.str;
        for (const w of str.matchAll(/\S+/g)) {
          const rect: Rect = [m.x(w.index!), m.y0, m.x(w.index! + w[0].length), m.y1];
          if (cur && w.index === 0 && cur.rect && Math.abs(cur.rect[2] - rect[0]) < 1.5 && Math.abs(cur.rect[1] - rect[1]) < 2) {
            cur.t += w[0];
            cur.rect = [cur.rect[0], Math.min(cur.rect[1], rect[1]), rect[2], Math.max(cur.rect[3], rect[3])];
          } else {
            cur = { t: w[0], page: n, rect };
            out.push(cur);
          }
          if (w.index! + w[0].length < str.length) cur = null; // после слова есть пробел
        }
        if (m.item.hasEOL || /\s$/.test(str)) cur = null;
      }
    } else {
      let text = "";
      for (const it of tc.items) if ("str" in it) text += it.str + (it.hasEOL ? " " : "");
      for (const w of text.matchAll(/\S+/g)) out.push({ t: w[0], page: n });
    }
    page.cleanup();
  }
  return out;
}

// Кавычки, тире и «ё» пишут по-разному — это не изменение по смыслу.
const norm = (s: string) => s.replace(/[«»„“”"]/g, '"').replace(/[–—−]/g, "-").replace(/ё/g, "е").replace(/Ё/g, "Е");

/** Алгоритм Майерса O((N+M)·D): возвращает «=», «-» (было) и «+» (стало) по порядку. */
export function myers(a: string[], b: string[]): ("=" | "-" | "+")[] {
  // одинаковые начало и конец отрезаем сразу — обычно меняется малая часть договора
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf), B = b.slice(pre, b.length - suf);
  const n = A.length, m = B.length, max = n + m, off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // На каждом шаге d храним только полосу k ∈ [-d-1, d+1]: память O(D²), а не O(D·(N+M)).
  const trace: Int32Array[] = [];
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) break outer;
    }
  }
  const ops: ("=" | "-" | "+")[] = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vv = trace[d], at = (k: number) => vv[k + d + 1], k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const px = d === 0 ? 0 : at(prevK), py = px - prevK;
    while (x > px && y > py) { ops.push("="); x--; y--; }
    if (d > 0) ops.push(x === px ? "+" : "-");
    x = px; y = py;
  }
  return [...Array<"=">(pre).fill("="), ...ops.reverse(), ...Array<"=">(suf).fill("=")];
}

/** Изменения: что удалено из прежней версии a и что добавлено в новую b, с соседними словами для контекста. */
export function diffWords(a: Word[], b: Word[]): Hunk[] {
  const ops = myers(a.map((w) => norm(w.t)), b.map((w) => norm(w.t)));
  const hunks: Hunk[] = [];
  let i = 0, j = 0, cur: Hunk | null = null;
  const CTX = 5;
  for (const op of ops) {
    if (op === "=") {
      if (cur) { cur.after = b.slice(j, j + CTX); hunks.push(cur); cur = null; }
      i++; j++;
      continue;
    }
    cur ??= { del: [], ins: [], before: b.slice(Math.max(0, j - CTX), j), after: [], page: (b[j] ?? b[j - 1] ?? a[i])?.page ?? 1, anchor: (b[j] ?? b[j - 1])?.rect };
    if (op === "-") cur.del.push(a[i++]);
    else cur.ins.push(b[j++]);
  }
  if (cur) hunks.push(cur);
  return hunks;
}
