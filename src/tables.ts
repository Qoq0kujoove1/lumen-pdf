// Таблицы на странице: по линиям сетки. Линии берём из команд страницы (отрезки и тонкие прямоугольники,
// которыми программы рисуют рамки ячеек) или, у скана, со снимка — длинные тёмные полосы. Пересекающиеся
// горизонтали и вертикали — одна таблица; ячейки — между соседними линиями; где внутренней линии нет,
// ячейки объединены (по строке — gridSpan, по столбцу — vMerge). Всё в пунктах от левого верхнего угла.
import { OPS, Util } from "pdfjs-dist";

/** Отрезок линии: горизонтальный (y0 = y1) или вертикальный (x0 = x1); w — толщина; op — команда страницы. */
export type Seg = { x0: number; y0: number; x1: number; y1: number; w: number; op?: number };
export type Cell = { r: number; c: number; span: number; vmerge: "restart" | "continue" | null; top: number; left: number; bottom: number; right: number; fill?: string };
/** Таблица: границы столбцов xs и строк ys, ячейки построчно (закрытые объединением слева не входят). */
export type Table = { xs: number[]; ys: number[]; rows: Cell[][]; segs: Seg[]; ops: Set<number> };

type M = number[];
type OpList = { fnArray: number[]; argsArray: (unknown[] | null)[] };

const STROKE = new Set<number>([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
const FILL = new Set<number>([OPS.fill, OPS.eoFill]);
const THIN = 3; // тоньше — линия, а не заливка
const MIN_LEN = 6;
const MAX_BITS = 8000; // чертёж из тысяч штрихов: мелкие кусочки не собираем

/** Отрезки линий из команд страницы. vt — преобразование страницы в пункты экрана (viewport с масштабом 1). */
export function vectorSegs(ol: OpList, vt: M): Seg[] {
  const out: Seg[] = [];
  let ctm: M = [1, 0, 0, 1, 0, 0], lw = 1, bits = 0;
  const stack: [M, number][] = [];
  for (let i = 0; i < ol.fnArray.length; i++) {
    const fn = ol.fnArray[i], a = ol.argsArray[i] as unknown[] | null;
    if (fn === OPS.save) stack.push([ctm, lw]);
    else if (fn === OPS.restore) [ctm, lw] = stack.pop() ?? [ctm, lw];
    else if (fn === OPS.transform) ctm = Util.transform(ctm, a as M);
    else if (fn === OPS.setLineWidth) lw = a![0] as number;
    else if (fn === OPS.paintFormXObjectBegin) { stack.push([ctm, lw]); if (a?.[0]) ctm = Util.transform(ctm, a[0] as M); }
    else if (fn === OPS.paintFormXObjectEnd) [ctm, lw] = stack.pop() ?? [ctm, lw];
    else if (fn === OPS.constructPath) {
      const op = a![0] as number;
      const stroke = STROKE.has(op), fill = FILL.has(op) || stroke && op !== OPS.stroke && op !== OPS.closeStroke;
      if (!stroke && !fill) continue;
      const data = (a![1] as ArrayLike<number>[] | null)?.[0];
      if (!data) continue;
      const full = Util.transform(vt, ctm);
      const k = Math.hypot(full[0], full[1]) || 1;
      for (const sub of subpaths(data)) {
        const pts = sub.map((p) => { const q = [p[0], p[1]]; Util.applyTransform(q, full); return q as [number, number]; });
        if (stroke) {
          const width = Math.max(0.3, lw * k);
          for (let j = 1; j < pts.length; j++) {
            const s = axisSeg(pts[j - 1], pts[j], width, i);
            if (s) out.push(s);
          }
        } else if (fill) {
          const r = rectOf(pts);
          if (!r) continue;
          const [x0, y0, x1, y1] = r;
          // Word собирает рамку из кусочков (уголок 0,7 пт, отрезок 3 пт…): берём и их, склеит merge, а
          // оставшиеся короткими отбросит long
          const bit = Math.max(x1 - x0, y1 - y0) < MIN_LEN;
          if (bit && (Math.min(x1 - x0, y1 - y0) > 1.5 || ++bits > MAX_BITS)) continue;
          if (y1 - y0 <= THIN && x1 - x0 >= (bit ? y1 - y0 : MIN_LEN)) out.push({ x0, x1, y0: (y0 + y1) / 2, y1: (y0 + y1) / 2, w: Math.max(0.3, y1 - y0), op: i });
          else if (x1 - x0 <= THIN && y1 - y0 >= (bit ? x1 - x0 : MIN_LEN)) out.push({ y0, y1, x0: (x0 + x1) / 2, x1: (x0 + x1) / 2, w: Math.max(0.3, x1 - x0), op: i });
        }
      }
    }
  }
  return out;
}

/** Части пути из отрезков; часть с кривой пропускаем (это не линия таблицы). Замкнутая — с отрезком к началу. */
function subpaths(d: ArrayLike<number>): [number, number][][] {
  const out: [number, number][][] = [];
  let cur: [number, number][] = [], curve = false;
  const end = () => { if (cur.length > 1 && !curve) out.push(cur); cur = []; curve = false; };
  for (let i = 0; i < d.length; ) {
    switch (d[i++]) {
      case 0: end(); cur.push([d[i++], d[i++]]); break; // moveTo
      case 1: cur.push([d[i++], d[i++]]); break; // lineTo
      case 2: curve = true; i += 6; break;
      case 3: curve = true; i += 4; break;
      case 4: if (cur.length) cur.push(cur[0]); end(); break; // closePath
      default: return out;
    }
  }
  end();
  return out;
}

function axisSeg(p: [number, number], q: [number, number], w: number, op: number): Seg | null {
  const dx = Math.abs(q[0] - p[0]), dy = Math.abs(q[1] - p[1]);
  if (dy < 0.5 && dx >= MIN_LEN) return { x0: Math.min(p[0], q[0]), x1: Math.max(p[0], q[0]), y0: (p[1] + q[1]) / 2, y1: (p[1] + q[1]) / 2, w, op };
  if (dx < 0.5 && dy >= MIN_LEN) return { y0: Math.min(p[1], q[1]), y1: Math.max(p[1], q[1]), x0: (p[0] + q[0]) / 2, x1: (p[0] + q[0]) / 2, w, op };
  return null;
}

/** Прямоугольник со сторонами по осям (4 угла, может повторяться первая точка). */
function rectOf(pts: [number, number][]): [number, number, number, number] | null {
  const ps = pts.length > 4 && Math.hypot(pts[0][0] - pts.at(-1)![0], pts[0][1] - pts.at(-1)![1]) < 0.5 ? pts.slice(0, -1) : pts;
  if (ps.length !== 4) return null;
  for (let j = 0; j < 4; j++) {
    const p = ps[j], q = ps[(j + 1) % 4];
    if (Math.abs(p[0] - q[0]) > 0.5 && Math.abs(p[1] - q[1]) > 0.5) return null;
  }
  const xs = ps.map((p) => p[0]), ys = ps.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/**
 * Линии со снимка (скан): строки и столбцы точек, где тёмная полоса тянется дольше minLen точек
 * (с разрывами до 2 точек). px — RGBA, scale — точек на пункт.
 */
export function rasterSegs(px: Uint8ClampedArray, w: number, h: number, scale: number): Seg[] {
  const lum = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) lum[i] = px[i * 4] * 0.3 + px[i * 4 + 1] * 0.59 + px[i * 4 + 2] * 0.11;
  // линия — точка заметно темнее точек в 4 строках (столбцах) от неё: так видны и бледные волосяные линии,
  // а залитые ячейки линиями не считаются
  const L = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 255 : lum[y * w + x]);
  const hDark = (x: number, y: number) => L(x, y) < 235 && Math.max(L(x, y - 4), L(x, y + 4)) - L(x, y) > 20;
  const vDark = (x: number, y: number) => L(x, y) < 235 && Math.max(L(x - 4, y), L(x + 4, y)) - L(x, y) > 20;
  const minLen = 14 * scale; // короче 14 пт — штрих буквы, а не линия
  const runs = (len: number, count: number, at: (line: number, k: number) => boolean) => {
    const found: { line: number; a: number; b: number }[] = [];
    for (let line = 0; line < count; line++) {
      let start = -1, last = -1;
      for (let k = 0; k <= len; k++) {
        const on = k < len && at(line, k);
        if (on) { if (start < 0) start = k; last = k; }
        else if (start >= 0 && k - last > 2) { if (last - start + 1 >= minLen) found.push({ line, a: start, b: last + 1 }); start = -1; }
      }
    }
    return found;
  };
  const out: Seg[] = [];
  // соседние строки точек с той же полосой — одна линия (толщина)
  const join = (found: { line: number; a: number; b: number }[], horiz: boolean) => {
    const groups: { l0: number; l1: number; a: number; b: number }[] = [];
    for (const f of found) {
      const g = groups.find((x) => f.line - x.l1 <= 1 && f.a < x.b && f.b > x.a);
      if (g) { g.l1 = f.line; g.a = Math.min(g.a, f.a); g.b = Math.max(g.b, f.b); }
      else groups.push({ l0: f.line, l1: f.line, a: f.a, b: f.b });
    }
    for (const g of groups) {
      if (g.l1 - g.l0 > 6) continue; // толще 6 точек — не линия, а заливка или картинка
      // края линии на снимке размыты: толщина — без крайних точек
      const mid = (g.l0 + g.l1 + 1) / 2 / scale, wd = Math.max(0.5, (g.l1 - g.l0 - 1) / scale);
      out.push(horiz ? { x0: g.a / scale, x1: g.b / scale, y0: mid, y1: mid, w: wd } : { y0: g.a / scale, y1: g.b / scale, x0: mid, x1: mid, w: wd });
    }
  };
  join(runs(w, h, (y, x) => hDark(x, y)), true);
  join(runs(h, w, (x, y) => vDark(x, y)), false);
  return out;
}

const TOL = 2;

/** Отрезки одной линии (на одной высоте или вертикали) с перекрытием или стыком — один отрезок. */
function merge(segs: Seg[], horiz: boolean): Seg[] {
  const key = (s: Seg) => (horiz ? s.y0 : s.x0), lo = (s: Seg) => (horiz ? s.x0 : s.y0), hi = (s: Seg) => (horiz ? s.x1 : s.y1);
  const sorted = [...segs].sort((a, b) => key(a) - key(b) || lo(a) - lo(b));
  const out: (Seg & { ops: number[] })[] = [];
  for (const s of sorted) {
    const m = out.find((o) => Math.abs(key(o) - key(s)) <= TOL * 0.75 && lo(s) <= hi(o) + TOL && hi(s) >= lo(o) - TOL);
    if (m) {
      if (horiz) { m.x0 = Math.min(m.x0, s.x0); m.x1 = Math.max(m.x1, s.x1); } else { m.y0 = Math.min(m.y0, s.y0); m.y1 = Math.max(m.y1, s.y1); }
      m.w = Math.max(m.w, s.w);
      if (s.op !== undefined) m.ops.push(s.op);
    } else out.push({ ...s, ops: s.op === undefined ? [] : [s.op] });
  }
  return out;
}

const long = (s: Seg) => s.x1 - s.x0 >= MIN_LEN || s.y1 - s.y0 >= MIN_LEN;

/** Горизонтали страницы, собранные из кусочков; ops — команды, которыми они нарисованы. */
export const horizontals = (segs: Seg[]) => merge(segs.filter((s) => s.y0 === s.y1), true).filter(long) as (Seg & { ops: number[] })[];

/** Значения ближе TOL — одно (среднее). */
function levels(v: number[]) {
  const s = [...v].sort((a, b) => a - b);
  const out: number[][] = [];
  for (const x of s) {
    const last = out.at(-1);
    if (last && x - last.at(-1)! <= TOL) last.push(x);
    else out.push([x]);
  }
  return out.map((g) => g.reduce((p, q) => p + q, 0) / g.length);
}

/** Таблицы по отрезкам линий: связные сетки хотя бы из двух ячеек. */
export function findTables(all: Seg[]): Table[] {
  const H = merge(all.filter((s) => s.y0 === s.y1), true).filter(long);
  const V = merge(all.filter((s) => s.x0 === s.x1), false).filter(long);
  // горизонталь и вертикаль пересекаются (или касаются концами) — одна таблица
  const parent = [...H, ...V].map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  H.forEach((h, i) => V.forEach((v, j) => {
    if (v.x0 >= h.x0 - TOL && v.x0 <= h.x1 + TOL && h.y0 >= v.y0 - TOL && h.y0 <= v.y1 + TOL) parent[find(i)] = find(H.length + j);
  }));
  const groups = new Map<number, { h: typeof H; v: typeof V }>();
  H.forEach((h, i) => { const g = groups.get(find(i)) ?? { h: [], v: [] }; g.h.push(h); groups.set(find(i), g); });
  V.forEach((v, j) => { const g = groups.get(find(H.length + j)) ?? { h: [], v: [] }; g.v.push(v); groups.set(find(H.length + j), g); });

  const out: Table[] = [];
  for (const g of groups.values()) {
    if (g.h.length < 2 || g.v.length < 2) continue;
    // отрезок короче ячейки (черта внутри неё, стык рамки из кусков) — не граница строк и столбцов
    const spans = (a: number, b: number, at: number[]) => at.some((x, i) => i > 0 && a <= at[i - 1] + TOL * 2 && b >= x - TOL * 2);
    const h = g.h.filter((s) => spans(s.x0, s.x1, levels(g.v.map((t) => t.x0))));
    const v = g.v.filter((s) => spans(s.y0, s.y1, levels(h.map((t) => t.y0))));
    if (h.length < 2 || v.length < 2) continue;
    const xs = levels(v.map((s) => s.x0)), ys = levels(h.map((s) => s.y0));
    if (xs.length < 2 || ys.length < 2 || (xs.length - 1) * (ys.length - 1) < 2) continue;
    if (xs.at(-1)! - xs[0] < 20 || ys.at(-1)! - ys[0] < 8) continue;
    const hAt = (y: number, x: number) => h.find((s) => Math.abs(s.y0 - y) <= TOL && x >= s.x0 - TOL && x <= s.x1 + TOL);
    const vAt = (x: number, y: number) => v.find((s) => Math.abs(s.x0 - x) <= TOL && y >= s.y0 - TOL && y <= s.y1 + TOL);
    const width = (s: Seg | undefined) => (s ? s.w : 0);
    const rows: Cell[][] = [];
    for (let r = 0; r < ys.length - 1; r++) {
      const ym = (ys[r] + ys[r + 1]) / 2;
      const row: Cell[] = [];
      for (let c = 0; c < xs.length - 1; ) {
        let span = 1;
        while (c + span < xs.length - 1 && !vAt(xs[c + span], ym)) span++; // внутренней вертикали нет — ячейка шире
        const xm = (xs[c] + xs[c + span]) / 2;
        const above = r > 0 && !hAt(ys[r], xm), below = r < ys.length - 2 && !hAt(ys[r + 1], xm);
        row.push({
          r, c, span,
          vmerge: above ? "continue" : below ? "restart" : null,
          top: width(hAt(ys[r], xm)), bottom: width(hAt(ys[r + 1], xm)),
          left: width(vAt(xs[c], ym)), right: width(vAt(xs[c + span], ym)),
        });
        c += span;
      }
      rows.push(row);
    }
    out.push({ xs, ys, rows, segs: [...h, ...v], ops: new Set([...h, ...v].flatMap((s) => (s as Seg & { ops: number[] }).ops)) });
  }
  return out;
}

type Txt = { x: number; end: number; y: number; size: number; str: string };

/**
 * Таблицы, где есть только горизонтальные линии: три и больше линии одной ширины друг под другом. Столбцы —
 * по промежуткам, которые пусты почти во всех строках (заголовок над двумя столбцами допускаем — он станет
 * объединённой ячейкой). Строки — по линиям, а между ними — по строкам текста, где заполнен первый столбец.
 * Обычный текст между линиями таблицей не считаем: нужны короткие ячейки и хотя бы две строки со столбцами.
 */
export function ruledTables(segs: Seg[], text: Txt[]): Table[] {
  const H = merge(segs.filter((s) => s.y0 === s.y1), true).filter(long).sort((a, b) => a.y0 - b.y0) as (Seg & { ops: number[] })[];
  const out: Table[] = [];
  const used = new Set<Seg>();
  for (const first of H) {
    if (used.has(first)) continue;
    const group = [first];
    for (const h of H) if (h.y0 > group.at(-1)!.y0 + 6 && Math.abs(h.x0 - first.x0) < 4 && Math.abs(h.x1 - first.x1) < 4) group.push(h);
    if (group.length < 3 || first.x1 - first.x0 < 100) continue;
    const y0 = first.y0, y1 = group.at(-1)!.y0;
    const inside = text.filter((t) => t.y > y0 && t.y < y1 + 1 && t.end > first.x0 - 3 && t.x < first.x1 + 3);
    // строки текста
    const lines: { y: number; size: number; items: Txt[] }[] = [];
    for (const t of [...inside].sort((a, b) => a.y - b.y)) {
      const l = lines.at(-1);
      if (l && t.y - l.y < t.size * 0.5) l.items.push(t); else lines.push({ y: t.y, size: t.size, items: [t] });
    }
    if (lines.length < 2) continue;
    const size = lines.map((l) => l.size).sort((a, b) => a - b)[lines.length >> 1];
    // промежутки: точки, которые закрывает не больше одной строки (или пятой части)
    const X0 = Math.min(first.x0, ...inside.map((t) => t.x)), X1 = Math.max(first.x1, ...inside.map((t) => t.end));
    const n = Math.ceil(X1 - X0) + 1;
    const cover = new Uint16Array(n);
    for (const l of lines) {
      const hit = new Uint8Array(n);
      for (const t of l.items) for (let i = Math.max(0, Math.floor(t.x - X0)); i < Math.min(n, Math.ceil(t.end - X0)); i++) hit[i] = 1;
      for (let i = 0; i < n; i++) cover[i] += hit[i];
    }
    const allowed = lines.length >= 4 ? Math.max(1, Math.floor(lines.length * 0.2)) : 0;
    const walls: number[] = [];
    for (let i = 0; i < n; ) {
      if (cover[i] > allowed) { i++; continue; }
      const a = i;
      while (i < n && cover[i] <= allowed) i++;
      if (a > 0 && i < n && i - a >= size * 0.9) walls.push(X0 + (a + i) / 2);
    }
    if (!walls.length) continue;
    const xs = [X0, ...walls, X1];
    const col = (x: number) => walls.filter((w) => w < x).length;
    const filled = lines.filter((l) => new Set(l.items.map((t) => col(t.x + 0.5))).size >= 2);
    const cellText = lines.flatMap((l) => xs.slice(1).map((_, c) => l.items.filter((t) => col(t.x + 0.5) === c).reduce((s, t) => s + t.str.length, 0))).filter(Boolean);
    const avg = cellText.reduce((s, v) => s + v, 0) / cellText.length;
    if (filled.length < 2 || filled.length < lines.length * 0.5 || avg > 45) continue; // колонки прозы — не таблица

    // границы строк: линии и середины между строками текста, где новая строка начинается с первого столбца
    const real = levels(group.map((h) => h.y0));
    const ys = [...real];
    lines.forEach((l, i) => {
      const prev = lines[i - 1];
      if (!prev || !l.items.some((t) => col(t.x + 0.5) === 0)) return;
      if (real.some((y) => y > prev.y && y < l.y)) return; // между ними уже есть линия
      ys.push((prev.y + l.y - l.size * 0.7) / 2);
    });
    ys.sort((a, b) => a - b);
    const ruleAt = (y: number) => group.find((h) => Math.abs(h.y0 - y) <= TOL)?.w ?? 0;
    const virt: Seg[] = [];
    const rows: Cell[][] = [];
    for (let r = 0; r < ys.length - 1; r++) {
      const items = inside.filter((t) => t.y > ys[r] && t.y <= ys[r + 1] + 0.5);
      const row: Cell[] = [];
      for (let c = 0; c < xs.length - 1; ) {
        let span = 1;
        // текст переходит через границу столбцов — ячейка объединена
        while (c + span < xs.length - 1 && items.some((t) => t.x < xs[c + span] - 1 && t.end > xs[c + span] + 1)) span++;
        if (c + span < xs.length - 1) virt.push({ x0: xs[c + span], x1: xs[c + span], y0: ys[r], y1: ys[r + 1], w: 0 });
        row.push({ r, c, span, vmerge: null, top: ruleAt(ys[r]), bottom: ruleAt(ys[r + 1]), left: 0, right: 0 });
        c += span;
      }
      rows.push(row);
    }
    for (const h of group) used.add(h);
    out.push({ xs, ys, rows, segs: [...group, ...virt], ops: new Set(group.flatMap((h) => h.ops)) });
  }
  return out;
}

/** С какого промежутка между словами строка распадается на части: обычный пробел, растянутый по ширине, — ещё нет. */
export function splitGap(items: Txt[], size: number) {
  const s = [...items].sort((a, b) => a.x - b.x);
  const gaps = s.flatMap((t, i) => {
    const inner = Array.from({ length: Math.min(20, t.str.trim().match(/ +/g)?.length ?? 0) }, () => size * 0.25);
    return i && t.x - s[i - 1].end > size * 0.1 ? [t.x - s[i - 1].end, ...inner] : inner;
  }).sort((a, b) => a - b);
  return Math.min(size * 2, Math.max(size * 0.9, (gaps[gaps.length >> 2] ?? size) * 2.2));
}

/**
 * Таблицы совсем без линий: строки подряд, части которых стоят друг под другом, а промежутки между столбцами
 * пусты во всех строках. Три столбца и больше — от трёх строк, два — от четырёх и только с короткими ячейками.
 * isProse — граница колонок обычного текста (там таблицы нет); isMark — маркер списка.
 */
export function freeTables(text: Txt[], isProse: (x: number) => boolean, isMark: (s: string) => boolean): Table[] {
  type Line = { y: number; size: number; items: Txt[]; chunks: { x: number; end: number; str: string }[] };
  const lines: Line[] = [];
  for (const t of [...text].filter((t) => t.str.trim()).sort((a, b) => a.y - b.y)) {
    const l = lines.at(-1);
    if (l && t.y - l.y < Math.max(t.size, l.size) * 0.45) { l.items.push(t); l.size = Math.max(l.size, t.size); }
    else lines.push({ y: t.y, size: t.size, items: [t], chunks: [] });
  }
  for (const l of lines) {
    const cut = l.size * 0.9; // растянутые по ширине строки отсеет проверка столбцов
    for (const t of l.items.sort((a, b) => a.x - b.x)) {
      const c = l.chunks.at(-1);
      if (c && t.x - c.end < cut) { c.end = Math.max(c.end, t.end); c.str += ` ${t.str}`; } else l.chunks.push({ x: t.x, end: t.end, str: t.str });
    }
  }
  /** Пустые во всех строках полосы между крайними частями; min — самая узкая полоса. */
  const free = (part: Line[], min: number) => {
    const all = part.flatMap((l) => l.chunks).sort((a, b) => a.x - b.x);
    const out: [number, number][] = [];
    let end = all[0].end;
    for (const c of all) { if (c.x - end >= min) out.push([end, c.x]); end = Math.max(end, c.end); }
    return out;
  };
  const out: Table[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].chunks.length < 2) continue;
    let j = i + 1, size = lines[i].size;
    let gaps = free([lines[i]], size * 0.6);
    for (; j < lines.length; j++) {
      const l = lines[j], prev = lines[j - 1];
      if (l.y - prev.y > Math.max(size, l.size) * 3.2 || Math.abs(l.size - size) > size * 0.35) break;
      const next = free(lines.slice(i, j + 1), size * 0.6);
      if (next.length < gaps.length || !next.length) break;
      // одинокая часть левее или правее всей таблицы — уже не она
      if (l.chunks.length === 1 && !lines.slice(i, j).some((p) => p.chunks.some((c) => c.x < l.chunks[0].end && c.end > l.chunks[0].x))) break;
      gaps = next;
      size = Math.max(size, l.size);
    }
    let part = lines.slice(i, j);
    while (part.length && part.at(-1)!.chunks.length < 2) part = part.slice(0, -1); // хвост из одиночных строк — текст после таблицы
    if (part.length < 3) continue;
    gaps = free(part, size * 0.6);
    const walls = gaps.map(([a, b]) => (a + b) / 2);
    const cols = walls.length + 1;
    const col = (x: number) => walls.filter((w) => w < x).length;
    const full = part.filter((l) => l.chunks.length >= 2).length;
    const cells = part.flatMap((l) => l.chunks.map((c) => c.str.length));
    const avg = cells.reduce((a, b) => a + b, 0) / cells.length;
    const firsts = part.flatMap((l) => l.chunks.filter((c) => col(c.x + 0.5) === 0).map((c) => c.str.trim()));
    const ok = cols >= 3 ? full >= 3 && avg <= 45 : cols === 2 && full >= 4 && avg <= 30 && !walls.some(isProse) && !firsts.every(isMark);
    if (!ok || full < part.length * 0.5) continue;
    // строки: продолжение ячейки — тесная строка без первого столбца, если остальные строки стоят заметно реже
    const steps = part.slice(1).map((l, k) => l.y - part[k].y);
    const [lo, hi] = [Math.min(...steps), Math.max(...steps)];
    const ys = [part[0].y - part[0].size];
    part.forEach((l, k) => {
      if (!k) return;
      const cont = hi > lo * 1.3 && steps[k - 1] <= lo * 1.15 && l.chunks.length < cols && !l.chunks.some((c) => col(c.x + 0.5) === 0);
      if (!cont) ys.push((part[k - 1].y + l.y - l.size * 0.7) / 2);
    });
    ys.push(part.at(-1)!.y + part.at(-1)!.size * 0.3);
    const X0 = Math.min(...part.flatMap((l) => l.chunks.map((c) => c.x))), X1 = Math.max(...part.flatMap((l) => l.chunks.map((c) => c.end))) + size * 0.5;
    const xs = [X0, ...walls, X1];
    const rows = ys.slice(1).map((_, r) => xs.slice(1).map((_x, c): Cell => ({ r, c, span: 1, vmerge: null, top: 0, left: 0, bottom: 0, right: 0 })));
    out.push({ xs, ys, rows, segs: walls.map((x) => ({ x0: x, x1: x, y0: ys[0], y1: ys.at(-1)!, w: 0 })), ops: new Set() });
    i += part.length - 1;
  }
  return out;
}

/** Ячейка таблицы, куда попадает точка (по левому краю ячейки с учётом объединения); null — вне таблицы. */
export function cellAt(t: Table, x: number, y: number): Cell | null {
  if (x < t.xs[0] || x > t.xs.at(-1)! || y < t.ys[0] || y > t.ys.at(-1)!) return null;
  const r = Math.max(0, t.ys.findIndex((v, i) => i > 0 && y <= v) - 1);
  let row = t.rows[r];
  let cell = row.find((cl) => x >= t.xs[cl.c] && x <= t.xs[cl.c + cl.span]) ?? null;
  // объединённая по столбцу: текст стоит посередине объединения — относим к первой (restart) ячейке
  for (let rr = r; cell?.vmerge === "continue" && rr > 0; rr--) {
    row = t.rows[rr - 1];
    cell = row.find((cl) => cl.c === cell!.c) ?? cell;
  }
  return cell;
}
