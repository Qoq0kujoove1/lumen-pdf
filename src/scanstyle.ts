// Скан → Word: каким шрифтом набраны распознанные слова и какие рисунки (печати, подписи, фото) есть на снимке.
// Шрифт узнаём сравнением: рисуем то же слово шрифтом с засечками и без, обычным, жирным и курсивом —
// и смотрим, на что снимок похож больше.

type Word = { x: number; end: number; y: number; size: number; str: string; font: string; bold: boolean; italic: boolean; color: string; hidden: boolean; u?: boolean };
type Box = { x0: number; y0: number; x1: number; y1: number };
type Seg = { x0: number; y0: number; x1: number; y1: number; w: number };
export const SCAN_SCALE = 3; // 216 dpi: толщина штриха видна, а снимок A4 занимает 18 МБ

const H = 26;
const canvas = (w: number, h: number) => { const c = document.createElement("canvas"); [c.width, c.height] = [w, h]; return c; };

/** Рамка тёмного в кусочке картинки: доля чернил 0…1 на точку в ink. */
function tight(ink: Float32Array, w: number, h: number) {
  let [x0, x1, y0, y1] = [w, -1, h, -1];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink[y * w + x] > 0.45) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return x1 < x0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/** Кусочек к общему размеру W×H (среднее по клетке). */
function fit(ink: Float32Array, w: number, b: Box, W: number) {
  const out = new Float32Array(W * H), sx = (b.x1 - b.x0) / W, sy = (b.y1 - b.y0) / H;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [ax, bx] = [Math.floor(b.x0 + x * sx), Math.max(Math.floor(b.x0 + x * sx) + 1, Math.ceil(b.x0 + (x + 1) * sx))];
    const [ay, by] = [Math.floor(b.y0 + y * sy), Math.max(Math.floor(b.y0 + y * sy) + 1, Math.ceil(b.y0 + (y + 1) * sy))];
    let s = 0, n = 0;
    for (let yy = ay; yy < Math.min(by, b.y1); yy++) for (let xx = ax; xx < Math.min(bx, b.x1); xx++) { s += ink[yy * w + xx]; n++; }
    out[y * W + x] = n ? s / n : 0;
  }
  return out;
}
const mean = (v: Float32Array) => v.reduce((a, b) => a + b, 0) / v.length;
function alike(a: Float32Array, b: Float32Array) {
  const [ma, mb] = [mean(a), mean(b)];
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { const [p, q] = [a[i] - ma, b[i] - mb]; ab += p * q; aa += p * p; bb += q * q; }
  return ab / (Math.sqrt(aa * bb) || 1);
}

/** Средняя толщина штриха в долях высоты: площадь краски к длине её края. Размытие скана на неё почти не влияет. */
function stroke(ink: Float32Array, w: number, b: Box) {
  const at = (x: number, y: number) => (x < b.x0 || y < b.y0 || x >= b.x1 || y >= b.y1 ? 0 : Math.max(0, Math.min(1, (ink[y * w + x] - 0.2) / 0.6)));
  let area = 0, rim = 0;
  for (let y = b.y0 - 1; y < b.y1; y++) for (let x = b.x0 - 1; x < b.x1; x++) { const v = at(x, y); area += v; rim += Math.hypot(at(x + 1, y) - v, at(x, y + 1) - v); }
  return rim ? (2 * area) / rim / (b.y1 - b.y0) : 0;
}

/** Наклон штрихов: при каком сдвиге строк точек столбцы резче — прямом (меньше 0) или курсивном (больше 0). */
function slantOf(ink: Float32Array, w: number, b: Box) {
  const sharp = (k: number) => {
    const col = new Float64Array(b.x1 - b.x0 + Math.ceil((b.y1 - b.y0) * 0.3) + 4);
    for (let y = b.y0; y < b.y1; y++) { const d = Math.round((y - b.y0) * k); for (let x = b.x0; x < b.x1; x++) col[x - b.x0 + d + 1] += ink[y * w + x]; }
    let s = 0;
    for (let i = 1; i < col.length; i++) s += (col[i] - col[i - 1]) ** 2;
    return s;
  };
  return Math.log((Math.max(sharp(0.2), sharp(0.27)) + 1) / (sharp(0) + 1));
}

const SERIF = "Times New Roman", SANS = "Arial";
type Look = { w: Word; line: number; letters: number; serif: number; italic: number; heavy: { [f: string]: number } };

/** Определяет шрифт, жирность, курсив, цвет и подчёркивание распознанных слов; возвращает рамки их букв (пт). */
export function styleWords(words: Word[], sc: HTMLCanvasElement): Map<Word, Box> {
  const g = sc.getContext("2d", { willReadFrequently: true })!, boxes = new Map<Word, Box>(), looks: Look[] = [];
  const pc = canvas(1800, 90), pg = pc.getContext("2d", { willReadFrequently: true })!;
  const drawn = (text: string, font: string, style: string) => {
    pg.fillStyle = "#fff"; pg.fillRect(0, 0, pc.width, pc.height);
    pg.fillStyle = "#000"; pg.font = `${style} 44px "${font}"`; pg.textBaseline = "alphabetic";
    const w = Math.min(pc.width, Math.ceil(pg.measureText(text).width) + 24);
    pg.fillText(text, 12, 60);
    const d = pg.getImageData(0, 0, w, pc.height).data, ink = new Float32Array(w * pc.height);
    for (let i = 0; i < ink.length; i++) ink[i] = 1 - d[i * 4 + 1] / 255;
    return { ink, w, box: tight(ink, w, pc.height) };
  };
  let line = -1, last = -1e9;
  for (const w of [...words].sort((a, b) => a.y - b.y || a.x - b.x)) {
    if (w.y - last > w.size * 0.5) { line++; last = w.y; }
    const text = w.str.trim();
    const X0 = Math.max(0, Math.round((w.x - 1) * SCAN_SCALE)), Y0 = Math.max(0, Math.round((w.y - w.size * 0.95) * SCAN_SCALE));
    const W0 = Math.min(sc.width - X0, Math.round((w.end - w.x + 2) * SCAN_SCALE)), H0 = Math.min(sc.height - Y0, Math.round(w.size * 1.3 * SCAN_SCALE));
    if (!text || W0 < 4 || H0 < 6) continue;
    const d = g.getImageData(X0, Y0, W0, H0).data, n = W0 * H0;
    const lum = new Uint8Array(n);
    for (let i = 0; i < n; i++) lum[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
    const sorted = [...lum].sort((a, b) => a - b), paper = sorted[Math.floor(n * 0.8)], dark = sorted[Math.floor(n * 0.03)];
    if (paper - dark < 40) continue;
    const ink = Float32Array.from(lum, (v) => Math.max(0, Math.min(1, (paper - v) / (paper - dark))));
    // подчёркивание: сплошная полоса ниже линии букв — убираем её из сравнения
    const base = Math.round(w.y * SCAN_SCALE) - Y0;
    let line0 = -1;
    for (let y = base + 1; y < H0; y++) {
      let c = 0;
      for (let x = 0; x < W0; x++) if (ink[y * W0 + x] > 0.4) c++;
      if (c > W0 * 0.88) { if (line0 < 0) line0 = y; for (let x = 0; x < W0; x++) ink[y * W0 + x] = 0; }
    }
    if (line0 >= 0) w.u = true;
    const b = tight(ink, W0, H0);
    if (!b) continue;
    boxes.set(w, { x0: (X0 + b.x0) / SCAN_SCALE, x1: (X0 + b.x1) / SCAN_SCALE, y0: (Y0 + b.y0) / SCAN_SCALE, y1: (Y0 + Math.max(b.y1, line0 >= 0 ? line0 + 6 : 0)) / SCAN_SCALE });
    // цвет — только явный (синий, красный): серый на скане бывает и от бледной печати
    let [r, gr, bl, k] = [0, 0, 0, 0];
    for (let i = 0; i < n; i++) if (ink[i] > 0.75) { r += d[i * 4]; gr += d[i * 4 + 1]; bl += d[i * 4 + 2]; k++; }
    if (k && Math.max(r, gr, bl) - Math.min(r, gr, bl) > 60 * k) w.color = [r, gr, bl].map((v) => Math.round(v / k).toString(16).padStart(2, "0")).join("");
    const letters = (text.match(/\p{L}/gu) ?? []).length;
    if (letters < 3 || text.length > 60 || looks.length > 600) continue;
    const W = Math.max(8, Math.min(1000, Math.round((H * (b.x1 - b.x0)) / (b.y1 - b.y0))));
    const mine = fit(ink, W0, b, W), thick = stroke(ink, W0, b);
    const like = (font: string, style: string) => { const c = drawn(text, font, style); if (!c.box) return { s: 0, t: 0 }; const f = fit(c.ink, c.w, c.box, W); return { s: alike(mine, f), t: stroke(c.ink, c.w, c.box) }; };
    const heavy: Look["heavy"] = {}, best: number[] = [];
    for (const f of [SERIF, SANS]) {
      const [n0, b0] = [like(f, "normal"), like(f, "bold")];
      heavy[f] = (thick - n0.t) / Math.max(0.005, b0.t - n0.t) + (b0.s - n0.s) * 3;
      best.push(Math.max(n0.s, b0.s));
    }
    looks.push({ w, line, letters, serif: best[0] - best[1], italic: slantOf(ink, W0, b), heavy });
  }
  pc.width = pc.height = 0;
  if (!looks.length) return boxes;
  const sum = (l: Look[], f: (x: Look) => number) => l.reduce((s, x) => s + f(x) * x.letters, 0) / l.reduce((s, x) => s + x.letters, 0);
  const pageSerif = sum(looks, (x) => x.serif) > 0;
  const byLine = looks.reduce((m, x) => m.set(x.line, [...(m.get(x.line) ?? []), x]), new Map<number, Look[]>());
  const faceOf = new Map<number, string>();
  for (const [n, l] of byLine) {
    // строка целиком другим шрифтом — только если это ясно видно
    const d = sum(l, (x) => x.serif), sure = l.reduce((s, x) => s + x.letters, 0) >= 12 && Math.abs(d) > 0.18;
    faceOf.set(n, (sure ? d > 0 : pageSerif) ? SERIF : SANS);
  }
  // толщина — относительно обычного текста страницы: скан делает толще (или бледнее) всё сразу
  const main = pageSerif ? SERIF : SANS;
  const level = looks.map((x): [number, number] => [x.heavy[main], x.letters]).sort((a, b) => a[0] - b[0]);
  let half = level.reduce((s, x) => s + x[1], 0) / 2, usual = 0;
  for (const [v, k] of level) if ((half -= k) <= 0) { usual = v; break; }
  if (usual > 1.1) usual = 0.2; // вся страница жирная
  // слово среди обычных — жирное, только если это видно ясно; для целой строки хватает среднего
  const lineHeavy = new Map([...byLine].map(([n, l]) => [n, sum(l, (x) => x.heavy[faceOf.get(n)!]) - usual]));
  const known = new Map(looks.map((x) => [x.w, { bold: x.heavy[faceOf.get(x.line)!] > usual + 1.15 || lineHeavy.get(x.line)! > 0.95, italic: x.italic > 0.1 }]));
  // строка почти вся жирная — жирная целиком; короткое слово — как соседи
  const lines: Word[][] = [];
  for (const w of [...words].filter((q) => q.str.trim()).sort((a, b) => a.y - b.y || a.x - b.x)) { const l = lines.at(-1); if (l && w.y - l[0].y < w.size * 0.5) l.push(w); else lines.push([w]); }
  for (const l of lines) {
    l.sort((a, b) => a.x - b.x);
    const seen = l.flatMap((w) => (known.has(w) ? [{ ...known.get(w)!, n: w.str.length }] : [])), all = seen.reduce((s, x) => s + x.n, 0);
    const share = (k: "bold" | "italic") => (all ? seen.reduce((s, x) => s + (x[k] ? x.n : 0), 0) / all : 0);
    const n = looks.find((x) => l.includes(x.w))?.line, face = (n !== undefined && faceOf.get(n)) || main;
    l.forEach((w, i) => {
      w.font = face;
      for (const k of ["bold", "italic"] as const) {
        const s = share(k), near = [l[i - 1], l[i + 1]].map((q) => q && known.get(q)?.[k]);
        w[k] = s > 0.8 ? true : s < 0.12 && seen.length > 4 ? false : known.has(w) ? known.get(w)![k] : near.filter((v) => v !== undefined).length > 0 && near.every((v) => v !== false);
      }
    });
  }
  return boxes;
}

// ---------- Печати, подписи, фотографии ----------

const CELL = 4; // пт: клетка, по которой собираем соседние пятна в один рисунок

/** Группы соседних клеток: рамка (в клетках) и сами клетки. */
function groups(on: Uint8Array, w: number, h: number, reach: number) {
  const seen = new Uint8Array(on.length), out: { x0: number; y0: number; x1: number; y1: number; cells: number[] }[] = [];
  for (let s = 0; s < on.length; s++) {
    if (!on[s] || seen[s]) continue;
    const g = { x0: w, y0: h, x1: 0, y1: 0, cells: [] as number[] }, stack = [s];
    seen[s] = 1;
    while (stack.length) {
      const c = stack.pop()!, x = c % w, y = (c - x) / w;
      g.cells.push(c);
      g.x0 = Math.min(g.x0, x); g.x1 = Math.max(g.x1, x + 1); g.y0 = Math.min(g.y0, y); g.y1 = Math.max(g.y1, y + 1);
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
        const [nx, ny] = [x + dx, y + dy], q = ny * w + nx;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h && on[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
      }
    }
    out.push(g);
  }
  return out;
}

/**
 * Рисунки на снимке страницы: фото — прямоугольником, печать и подпись — только краска, без бумаги.
 * drop — слова, прочитанные внутри рисунка (текст по кругу печати): их в документ не переносим.
 */
export function scanPictures(sc: HTMLCanvasElement, words: Word[], boxes: Map<Word, Box>, tables: { xs: number[]; ys: number[]; segs: Seg[] }[]) {
  const S = SCAN_SCALE, W = sc.width, HH = sc.height, px = sc.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, W, HH).data;
  const cs = CELL * S, cw = Math.ceil(W / cs), ch = Math.ceil(HH / cs);
  // тон бумаги — по всей странице
  const hist = new Uint32Array(256);
  for (let i = 1; i < px.length; i += 4 * 97) hist[px[i]]++;
  let paper = 255;
  const all = hist.reduce((a, b) => a + b, 0);
  let sumUp = 0;
  while (paper > 0 && (sumUp += hist[paper]) < all * 0.4) paper--;
  // 1 — чёрная краска, 2 — цветная
  const mask = new Uint8Array(W * HH);
  for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
    const [r, g, b] = [px[p], px[p + 1], px[p + 2]], hi = Math.max(r, g, b), lo = Math.min(r, g, b);
    mask[i] = hi - lo > 55 && lo < paper - 45 ? 2 : r * 0.3 + g * 0.59 + b * 0.11 < paper - 55 ? 1 : 0;
  }
  // бледный край цветного штриха — тоже цветной
  for (let y = 2; y < HH - 2; y++) for (let x = 2; x < W - 2; x++) {
    const i = y * W + x, p = i * 4;
    if (mask[i] !== 1 || Math.max(px[p], px[p + 1], px[p + 2]) - Math.min(px[p], px[p + 1], px[p + 2]) < 20) continue;
    if ([1, -1, 2, -2, W, -W, 2 * W, -2 * W].some((d) => mask[i + d] === 2)) mask[i] = 2;
  }
  const fill = (b: Box, only = 3) => {
    for (let y = Math.max(0, Math.floor(b.y0 * S)); y < Math.min(HH, b.y1 * S); y++) for (let x = Math.max(0, Math.floor(b.x0 * S)); x < Math.min(W, b.x1 * S); x++) if (mask[y * W + x] & only) mask[y * W + x] = 0;
  };
  const inTable = (x: number, y: number) => tables.some((t) => x > t.xs[0] - 3 && x < t.xs.at(-1)! + 3 && y > t.ys[0] - 3 && y < t.ys.at(-1)! + 3);
  const cells = (kind: number, least: number) => {
    const n = new Uint16Array(cw * ch);
    for (let y = 0; y < HH; y++) for (let x = 0; x < W; x++) if (mask[y * W + x] & kind) n[Math.floor(y / cs) * cw + Math.floor(x / cs)]++;
    return Uint8Array.from(n, (v) => (v >= least ? 1 : 0));
  };
  const drop = new Set<Word>(), out: { canvas: HTMLCanvasElement; box: Box; photo?: boolean }[] = [];
  const mid = (w: Word) => [(w.x + w.end) / 2, w.y - w.size * 0.3];
  // линии таблиц — рамки ячеек, а не рисунок
  for (const t of tables) for (const s of t.segs) fill({ x0: s.x0 - 1.6, x1: s.x1 + 1.6, y0: s.y0 - 1.6, y1: s.y1 + 1.6 });

  // фото: сплошная заливка разными тонами
  for (const g of groups(cells(3, cs * cs * 0.6), cw, ch, 1)) {
    const b = { x0: g.x0 * CELL, x1: Math.min(W / S, g.x1 * CELL), y0: g.y0 * CELL, y1: Math.min(HH / S, g.y1 * CELL) }, [w, h] = [b.x1 - b.x0, b.y1 - b.y0];
    if (w < 40 || h < 40 || g.cells.length < (g.x1 - g.x0) * (g.y1 - g.y0) * 0.55 || inTable((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2)) continue;
    if (w * h > (W / S) * (HH / S) * 0.7) continue; // тёмный фон всей страницы
    const c = canvas(Math.round(w * S), Math.round(h * S));
    c.getContext("2d")!.drawImage(sc, -Math.round(b.x0 * S), -Math.round(b.y0 * S));
    out.push({ canvas: c, box: b, photo: true });
    for (const q of words) { const [x, y] = mid(q); if (x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1) drop.add(q); }
    fill({ x0: b.x0 - CELL, x1: b.x1 + CELL, y0: b.y0 - CELL, y1: b.y1 + CELL });
  }

  /** Только краска вида kind внутри группы: прозрачный фон. */
  const cut = (g: ReturnType<typeof groups>[number], kind: number) => {
    const inside = new Uint8Array(cw * ch);
    for (const c of g.cells) for (const d of [0, 1, -1, cw, -cw, cw + 1, cw - 1, -cw + 1, -cw - 1]) if (c + d >= 0 && c + d < inside.length) inside[c + d] = 1;
    let [x0, x1, y0, y1] = [W, -1, HH, -1];
    const pick = (x: number, y: number) => mask[y * W + x] & kind && inside[Math.floor(y / cs) * cw + Math.floor(x / cs)];
    const [ax, bx, ay, by] = [Math.max(0, (g.x0 - 1) * cs), Math.min(W, (g.x1 + 1) * cs), Math.max(0, (g.y0 - 1) * cs), Math.min(HH, (g.y1 + 1) * cs)];
    for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) if (pick(x, y)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); }
    if (x1 < x0) return null;
    const c = canvas(x1 - x0, y1 - y0), cg = c.getContext("2d")!, img = cg.createImageData(c.width, c.height);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      if (!pick(x, y)) continue;
      const s = (y * W + x) * 4, d = ((y - y0) * c.width + x - x0) * 4;
      for (let k = 0; k < 3; k++) img.data[d + k] = px[s + k];
      img.data[d + 3] = 255;
    }
    cg.putImageData(img, 0, 0);
    return { canvas: c, box: { x0: x0 / S, x1: x1 / S, y0: y0 / S, y1: y1 / S } };
  };

  // цветные печати и подписи: краска отделяется от чёрного текста под ней
  const colored = (w: Word) => {
    const b = boxes.get(w);
    if (!b) return false;
    let [c, k] = [0, 0];
    for (let y = Math.floor(b.y0 * S); y < b.y1 * S; y++) for (let x = Math.floor(b.x0 * S); x < b.x1 * S; x++) { const m = mask[y * W + x]; if (m) { k++; if (m === 2) c++; } }
    return c > k * 0.6;
  };
  const tinted = new Set(words.filter(colored));
  const blots = groups(cells(2, 5), cw, ch, 2).filter((g) => (g.x1 - g.x0) * CELL >= 28 && (g.y1 - g.y0) * CELL >= 26);
  for (const w of tinted) { // цветной текст сам по себе — текст, а внутри печати — часть рисунка
    const [x, y] = mid(w), g = blots.find((q) => x > q.x0 * CELL && x < q.x1 * CELL && y > q.y0 * CELL && y < q.y1 * CELL);
    if (g && (g.y1 - g.y0) * CELL > w.size * 2.6) drop.add(w);
  }
  for (const w of words) if (!drop.has(w)) { const b = boxes.get(w); if (b) fill({ x0: b.x0 - 1.2, x1: b.x1 + 1.2, y0: b.y0 - 1.2, y1: b.y1 + 1.2 }, tinted.has(w) ? 3 : 1); }
  for (const kind of [2, 1]) for (const g of groups(cells(kind, 5), cw, ch, kind === 2 ? 2 : 1)) {
    const p = cut(g, kind);
    if (!p) continue;
    const [w, h] = [p.box.x1 - p.box.x0, p.box.y1 - p.box.y0], edge = p.box.x0 < 6 || p.box.y0 < 6 || p.box.x1 > W / S - 6 || p.box.y1 > HH / S - 6;
    let rule = w > 36 && h < 3.5; // линейка для подписи
    if (rule) { // сплошная, а не хвостики букв
      const d = p.canvas.getContext("2d")!.getImageData(0, 0, p.canvas.width, p.canvas.height).data;
      let cols = 0;
      for (let x = 0; x < p.canvas.width; x++) for (let y = 0; y < p.canvas.height; y++) if (d[(y * p.canvas.width + x) * 4 + 3]) { cols++; break; }
      rule = cols > p.canvas.width * 0.85;
    }
    if (!rule && (w < 16 || h < 12 || g.cells.length < 8)) continue; // соринки и непрочитанные знаки
    if (edge && (w < 20 || h < 20 || kind === 1)) continue; // тень по краю скана
    if (kind === 1 && out.some((q) => p.box.x0 > q.box.x0 - 2 && p.box.x1 < q.box.x1 + 2 && p.box.y0 > q.box.y0 - 2 && p.box.y1 < q.box.y1 + 2)) continue; // тёмные крапинки печати
    if (rule && inTable((p.box.x0 + p.box.x1) / 2, p.box.y0)) continue;
    out.push(p);
    // мелочь внутри рамки этого рисунка второй раз не берём
    if (kind === 2) for (const q of words) { const [x, y] = mid(q); if (tinted.has(q) && x > p.box.x0 && x < p.box.x1 && y > p.box.y0 && y < p.box.y1 && h > q.size * 2.6) drop.add(q); }
  }
  return { pictures: out, drop };
}
