// Умная заливка для замазывания «цветом фона»: прямоугольник закрашивается тем, что вокруг него.
// Пиксели внутри прямоугольника не читаются вовсе — сквозь заливку не может проступить замазанное.
// Берётся полоса снаружи; фон — самый частый тон этой полосы, а всё, что от него далеко (буквы, линии,
// задетые краем), отбрасывается. По каждой стороне получается сглаженная полоска цвета, внутри —
// плавный переход между четырьмя сторонами (лоскут Кунса: градиенты и тени на сканах продолжаются)
// и зерно той же силы, что у фона вокруг, чтобы на сканах заливка не выглядела гладким пятном.

type RGB = [number, number, number];

const lum = (d: Uint8ClampedArray, i: number) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

/** Детерминированный шум: одна и та же страница замазывается одинаково. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/** Заполняет пропуски (null) соседними значениями и сглаживает скользящим средним. */
function smooth(side: (RGB | null)[], fallback: RGB, win: number): RGB[] {
  const n = side.length;
  const filled: RGB[] = new Array(n);
  let last: RGB | null = null;
  for (let i = 0; i < n; i++) if (side[i]) { last = side[i]; break; }
  for (let i = 0; i < n; i++) { if (side[i]) last = side[i]; filled[i] = last ?? fallback; }
  // пропуски в начале заполнились первым найденным; в середине — предыдущим, это ступенька — её сгладит окно
  const out: RGB[] = new Array(n);
  const h = Math.max(1, win >> 1);
  for (let i = 0; i < n; i++) {
    let r = 0, g = 0, b = 0, k = 0;
    for (let j = Math.max(0, i - h); j <= Math.min(n - 1, i + h); j++) { r += filled[j][0]; g += filled[j][1]; b += filled[j][2]; k++; }
    out[i] = [r / k, g / k, b / k];
  }
  return out;
}

/**
 * Закрашивает прямоугольник [x0, x1) × [y0, y1) картинки img фоном вокруг него. Координаты — в пикселях img.
 */
export function inpaint(img: ImageData, x0: number, y0: number, x1: number, y1: number) {
  const W = img.width, H = img.height, d = img.data;
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  x1 = Math.min(W, Math.ceil(x1)); y1 = Math.min(H, Math.ceil(y1));
  const w = x1 - x0, h = y1 - y0;
  if (w <= 0 || h <= 0) return;
  const t = Math.max(3, Math.min(12, Math.round(Math.min(w, h) * 0.25))); // толщина полосы снаружи
  const gap = 1; // край прямоугольника часто задевает полупрозрачный край буквы — пропускаем пиксель

  // 1. Фон — самый частый тон полосы вокруг (гистограмма яркости по 8 уровней)
  const hist = new Uint32Array(32);
  const ring = (fn: (i: number) => void) => {
    for (let y = Math.max(0, y0 - gap - t); y < Math.min(H, y1 + gap + t); y++) {
      for (let x = Math.max(0, x0 - gap - t); x < Math.min(W, x1 + gap + t); x++) {
        if (x >= x0 - gap && x < x1 + gap && y >= y0 - gap && y < y1 + gap) continue;
        fn((y * W + x) * 4);
      }
    }
  };
  ring((i) => hist[Math.min(31, lum(d, i) >> 3)]++);
  let mode = 0;
  for (let k = 1; k < 32; k++) if (hist[k] > hist[mode]) mode = k;
  if (!hist[mode]) { // прямоугольник во всю страницу — вокруг ничего нет
    fill(img, x0, y0, x1, y1, () => [255, 255, 255]);
    return;
  }
  const bgLum = mode * 8 + 4;
  const near = (i: number) => Math.abs(lum(d, i) - bgLum) <= 28;

  // общий цвет фона и сила зерна
  let R = 0, G = 0, B = 0, n = 0, s2 = 0;
  ring((i) => { if (near(i)) { R += d[i]; G += d[i + 1]; B += d[i + 2]; n++; s2 += (lum(d, i) - bgLum) ** 2; } });
  const base: RGB = [R / n, G / n, B / n];
  const grain = Math.min(10, Math.sqrt(s2 / n) * 0.8);

  // 2. По сторонам: среднее «фоновых» пикселей поперёк полосы
  const across = (cells: number[]): RGB | null => {
    let r = 0, g = 0, b = 0, k = 0;
    for (const i of cells) if (near(i)) { r += d[i]; g += d[i + 1]; b += d[i + 2]; k++; }
    return k ? [r / k, g / k, b / k] : null;
  };
  const band = (from: number, to: number, lim: number) => {
    const out: number[] = [];
    for (let v = from; v !== to; v += Math.sign(to - from)) if (v >= 0 && v < lim) out.push(v);
    return out;
  };
  const above = band(y0 - gap - 1, y0 - gap - 1 - t, H), below = band(y1 + gap, y1 + gap + t, H);
  const leftB = band(x0 - gap - 1, x0 - gap - 1 - t, W), rightB = band(x1 + gap, x1 + gap + t, W);
  const side = (len: number, cells: (k: number) => number[]) => Array.from({ length: len }, (_, k) => across(cells(k)));
  const rawT = side(w, (k) => above.map((y) => (y * W + x0 + k) * 4));
  const rawB = side(w, (k) => below.map((y) => (y * W + x0 + k) * 4));
  const rawL = side(h, (k) => leftB.map((x) => ((y0 + k) * W + x) * 4));
  const rawR = side(h, (k) => rightB.map((x) => ((y0 + k) * W + x) * 4));

  // сторона, где фона не нашлось (край страницы, сплошная линия), берётся с противоположной
  const has = (s: (RGB | null)[]) => s.some(Boolean);
  const pick = (a: (RGB | null)[], b: (RGB | null)[]) => (has(a) ? a : b);
  const win = (len: number) => Math.max(3, Math.round(len * 0.08)) | 1;
  const top = smooth(pick(rawT, rawB), base, win(w)), bottom = smooth(pick(rawB, rawT), base, win(w));
  const left = smooth(pick(rawL, rawR), base, win(h)), right = smooth(pick(rawR, rawL), base, win(h));

  // 3. Лоскут Кунса между сторонами + зерно
  const avg = (a: RGB, b: RGB): RGB => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
  const c00 = avg(top[0], left[0]), c10 = avg(top[w - 1], right[0]);
  const c01 = avg(bottom[0], left[h - 1]), c11 = avg(bottom[w - 1], right[h - 1]);
  const rand = rng(x0 * 73856093 ^ y0 * 19349663 ^ w * 83492791);
  fill(img, x0, y0, x1, y1, (x, y) => {
    const i = x - x0, j = y - y0;
    const u = w > 1 ? i / (w - 1) : 0.5, v = h > 1 ? j / (h - 1) : 0.5;
    const noise = grain ? (rand() + rand() + rand() - 1.5) * grain * 1.4 : 0;
    const out: RGB = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      out[c] = (1 - v) * top[i][c] + v * bottom[i][c] + (1 - u) * left[j][c] + u * right[j][c]
        - ((1 - u) * (1 - v) * c00[c] + u * (1 - v) * c10[c] + (1 - u) * v * c01[c] + u * v * c11[c]) + noise;
    }
    return out;
  });
}

function fill(img: ImageData, x0: number, y0: number, x1: number, y1: number, color: (x: number, y: number) => RGB) {
  const d = img.data;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * img.width + x) * 4, c = color(x, y);
      d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = 255;
    }
  }
}

/** Закрашивает прямоугольник на холсте фоном вокруг; читает только сам прямоугольник с полосой вокруг. */
export function inpaintCanvas(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number) {
  const pad = 16;
  const W = ctx.canvas.width, H = ctx.canvas.height;
  const ax = Math.max(0, Math.floor(x0) - pad), ay = Math.max(0, Math.floor(y0) - pad);
  const bx = Math.min(W, Math.ceil(x1) + pad), by = Math.min(H, Math.ceil(y1) + pad);
  if (bx <= ax || by <= ay) return;
  const img = ctx.getImageData(ax, ay, bx - ax, by - ay);
  inpaint(img, x0 - ax, y0 - ay, x1 - ax, y1 - ay);
  ctx.putImageData(img, ax, ay);
}
