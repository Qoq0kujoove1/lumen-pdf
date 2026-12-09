// Разделение документа на части: план диапазонов страниц и имена файлов. Сами страницы вырезает pages.extract.

/** Диапазон страниц с 1, включительно. */
export type Range = { label: string; from: number; to: number };

/** По n страниц: «стр. 1-3», «стр. 4-6», …; при n = 1 — по одной. */
export function planEvery(total: number, n: number): Range[] {
  const k = Math.max(1, Math.floor(n) || 1);
  const out: Range[] = [];
  for (let from = 1; from <= total; from += k) {
    const to = Math.min(total, from + k - 1);
    out.push({ label: from === to ? `стр. ${from}` : `стр. ${from}-${to}`, from, to });
  }
  return out;
}

/** По главам оглавления: от страницы главы до начала следующей; страницы до первой главы — «Начало». */
export function planChapters(chapters: { title: string; page: number }[], total: number): Range[] {
  const out: Range[] = [];
  if (chapters.length && chapters[0].page > 1) out.push({ label: "Начало", from: 1, to: chapters[0].page - 1 });
  chapters.forEach((c, i) => out.push({ label: c.title || `Часть ${i + 1}`, from: c.page, to: (chapters[i + 1]?.page ?? total + 1) - 1 }));
  return out.filter((r) => r.to >= r.from);
}

/** Без знаков, запрещённых в именах файлов Windows. */
export const safeName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "часть";

/** «Договор (стр. 1-3).pdf» или, по оглавлению, «Договор — 01 Глава 1.pdf». */
export function partNames(base: string, ranges: Range[], byChapters: boolean) {
  const w = String(ranges.length).length;
  return ranges.map((r, i) => (byChapters ? `${base} — ${String(i + 1).padStart(Math.max(2, w), "0")} ${safeName(r.label)}.pdf` : `${base} (${r.label}).pdf`));
}

/** Одинаковые имена в zip: «a.pdf», «a (2).pdf». */
export function uniqueNames(names: string[]) {
  const seen = new Map<string, number>();
  return names.map((n) => {
    const k = (seen.get(n.toLowerCase()) ?? 0) + 1;
    seen.set(n.toLowerCase(), k);
    return k === 1 ? n : n.replace(/(\.[^.]+)?$/, ` (${k})$1`);
  });
}
