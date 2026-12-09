// Порядок чтения на страницах с колонками. В PDF (и в тексте, который вшивает распознавание) строки часто идут
// через всю страницу: «строка слева, строка справа, следующая слева…». Тогда выделение мышью в левой колонке
// цепляет и правую, а копирование склеивает их. Находим промежутки между колонками и переставляем куски
// текста: сначала вся левая колонка сверху вниз, потом правая. Заголовки во всю ширину делят страницу на части.
// Таблицы (короткие ячейки) колонками не считаем — там нужен порядок по строкам.

/** Прямоугольник куска текста; y растёт вниз. text — если известен: по нему отсеиваем мусор. */
export type Box = { x0: number; x1: number; y0: number; y1: number; text?: string };

const median = (a: number[]) => {
  if (!a.length) return 0;
  const s = [...a].sort((p, q) => p - q);
  return s[s.length >> 1];
};

/** Строки: куски, у которых середины по высоте близки. */
function rows<T extends Box>(items: T[], h: number) {
  const sorted = [...items].sort((a, b) => (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2);
  const out: { yc: number; items: T[] }[] = [];
  for (const it of sorted) {
    const yc = (it.y0 + it.y1) / 2;
    const last = out.at(-1);
    if (last && Math.abs(yc - last.yc) < h * 0.5) last.items.push(it);
    else out.push({ yc, items: [it] });
  }
  return out;
}

/** Длинная строка: 75-я перцентиль ширины текста строк в полосе [a, b]. */
function longLine(lines: { items: Box[] }[], a: number, b: number) {
  const w = lines.map((l) => {
    const s = l.items.filter((t) => t.x0 >= a - 1 && t.x1 <= b + 1);
    return s.length ? Math.max(...s.map((t) => t.x1)) - Math.min(...s.map((t) => t.x0)) : 0;
  }).filter(Boolean).sort((p, q) => p - q);
  return { long: w[Math.floor(w.length * 0.75)] ?? 0, count: w.length };
}

/** x-координаты промежутков между колонками текста; [] — колонок нет. */
export function gutters(all: Box[]): number[] {
  // мусор от распознавания картинок, значков и штрихкодов («|», «=», «4») и крупные надписи на картинках
  // колонки не определяют — смотрим только на обычный текст
  const h0 = median(all.map((b) => b.y1 - b.y0)) || 10;
  const items = all.filter((b) => b.y1 - b.y0 <= h0 * 2.5 && (b.text === undefined || (b.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2));
  const h = median(items.map((b) => b.y1 - b.y0)) || 10;
  if (items.length < 8) return [];
  const minX = Math.min(...items.map((b) => b.x0)), maxX = Math.max(...items.map((b) => b.x1));
  const width = maxX - minX;
  if (width <= 0) return [];
  const step = Math.max(width / 2000, 0.25); // не больше 2000 ячеек на страницу
  const n = Math.ceil(width / step) + 1;
  const lines = rows(items, h);
  // сколько строк закрывают каждую точку по горизонтали; через промежуток между колонками могут идти
  // только редкие заголовки во всю ширину (одна-две строки) — они потом станут отдельными частями страницы
  const cross = new Uint16Array(n);
  for (const l of lines) {
    const hit = new Uint8Array(n);
    for (const b of l.items) for (let i = Math.max(0, Math.floor((b.x0 - minX) / step)); i <= Math.ceil((b.x1 - minX) / step) && i < n; i++) hit[i] = 1;
    for (let i = 0; i < n; i++) cross[i] += hit[i];
  }
  const allowed = Math.max(2, Math.floor(lines.length * 0.05));
  const runs: { a: number; b: number }[] = [];
  for (let i = 0; i < n; ) {
    if (cross[i] > allowed) { i++; continue; }
    const start = i;
    while (i < n && cross[i] <= allowed) i++;
    const a = minX + start * step, b = minX + i * step;
    if (b - a >= Math.max(h * 0.8, width * 0.015) && a > minX && b < maxX) runs.push({ a, b });
  }
  // самые широкие промежутки — первыми; каждый берём, только если колонки по обе стороны от него
  // (до соседних уже принятых промежутков) — настоящие: текст в заметной части строк с обеих сторон
  // и хотя бы четверть строк длинные (в таблице с одной стороны обычно короткие ячейки — там порядок по строкам)
  const out: { a: number; b: number }[] = [];
  for (const r of runs.sort((p, q) => (q.b - q.a) - (p.b - p.a))) {
    const left = Math.max(minX, ...out.filter((o) => o.b <= r.a).map((o) => o.b));
    const right = Math.min(maxX, ...out.filter((o) => o.a >= r.b).map((o) => o.a));
    const both = lines.filter((l) => l.items.some((t) => t.x1 <= r.a && t.x0 >= left - 1) && l.items.some((t) => t.x0 >= r.b && t.x1 <= right + 1)).length;
    if (both < 3 || both < lines.length * 0.25) continue;
    const L = longLine(lines, left, r.a), R = longLine(lines, r.b, right);
    if (L.long < width * 0.2 || R.long < width * 0.2) continue;
    out.push(r);
  }
  return out.map((r) => (r.a + r.b) / 2).sort((p, q) => p - q);
}

/**
 * Куски текста в порядке чтения по колонкам, разбитые на строки (после каждой — перевод строки).
 * Если колонок нет — null: порядок трогать не надо.
 */
export function columnOrder<T extends Box>(items: T[]): T[][] | null {
  const g = gutters(items);
  if (!g.length) return null;
  const h = median(items.map((b) => b.y1 - b.y0)) || 10;
  const tol = h * 0.2;
  const col = (b: Box) => g.filter((x) => x < (b.x0 + b.x1) / 2).length;
  const crosses = (b: Box) => g.some((x) => b.x0 < x - tol && b.x1 > x + tol);
  const out: T[][] = [];
  let section: { col: number; yc: number; items: T[] }[] = [];
  const flush = () => {
    for (let c = 0; c <= g.length; c++)
      for (const u of section.filter((s) => s.col === c).sort((a, b) => a.yc - b.yc)) out.push(u.items.sort((a, b) => a.x0 - b.x0));
    section = [];
  };
  for (const r of rows(items, h)) {
    if (r.items.some(crosses)) { flush(); out.push(r.items.sort((a, b) => a.x0 - b.x0)); continue; } // во всю ширину
    for (let c = 0; c <= g.length; c++) {
      const part = r.items.filter((t) => col(t) === c);
      if (part.length) section.push({ col: c, yc: r.yc, items: part });
    }
  }
  flush();
  return out;
}
