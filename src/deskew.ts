// Перекошенный скан: насколько наклонены строки и как повернуть снимок, чтобы они легли ровно.

/**
 * Наклон строк на снимке в радианах (по часовой стрелке — плюс). Строки ровные, когда тёмные точки собираются
 * в узкие полосы: перебираем углы до ±7° и берём тот, где соседние полосы отличаются сильнее всего.
 */
export function skewOf(canvas: HTMLCanvasElement): number {
  const scale = Math.min(1, 1000 / Math.max(canvas.width, canvas.height));
  const s = document.createElement("canvas");
  [s.width, s.height] = [Math.max(1, Math.round(canvas.width * scale)), Math.max(1, Math.round(canvas.height * scale))];
  const g = s.getContext("2d", { willReadFrequently: true })!;
  g.imageSmoothingQuality = "high";
  g.drawImage(canvas, 0, 0, s.width, s.height);
  const { data, width: w, height: h } = g.getImageData(0, 0, s.width, s.height);
  s.width = s.height = 0;
  const lum = (i: number) => data[i * 4] * 0.3 + data[i * 4 + 1] * 0.59 + data[i * 4 + 2] * 0.11;
  // точка краски — заметно темнее бумаги рядом (на 6 точек выше): серый фон и тени по краям скана не мешают
  const xs: number[] = [], ys: number[] = [];
  const m = Math.round(Math.min(w, h) * 0.03);
  for (let y = m + 6; y < h - m; y++) for (let x = m; x < w - m; x++) if (lum(y * w + x) < lum((y - 6) * w + x) - 45) { xs.push(x - w / 2); ys.push(y); }
  if (xs.length < 300) return 0; // почти пустая страница — судить не по чему
  const step = Math.max(1, Math.floor(xs.length / 40000));
  const bins = new Float64Array(h * 2);
  const score = (a: number) => {
    bins.fill(0);
    const t = Math.tan(a);
    for (let i = 0; i < xs.length; i += step) bins[Math.round(ys[i] - xs[i] * t + h / 2)]++;
    let sum = 0;
    for (let i = 1; i < bins.length; i++) sum += (bins[i] - bins[i - 1]) ** 2;
    return sum;
  };
  const deg = Math.PI / 180;
  let best = 0, top = score(0);
  const flat = top;
  for (const [range, inc] of [[7, 0.5], [0.4, 0.1], [0.08, 0.02]]) {
    const mid = best;
    for (let d = -range; d <= range + 1e-9; d += inc) { const v = score(mid + d * deg); if (v > top) { top = v; best = mid + d * deg; } }
  }
  // ровная страница или картинка без строк: выигрыш от поворота мал — не трогаем
  return Math.abs(best) < 0.15 * deg || top < flat * 1.08 ? 0 : best;
}

/** Снимок, повёрнутый на angle против часовой стрелки вокруг середины (строки ложатся ровно), того же размера. */
export function rotated(canvas: HTMLCanvasElement, angle: number): HTMLCanvasElement {
  const out = document.createElement("canvas");
  [out.width, out.height] = [canvas.width, canvas.height];
  const g = out.getContext("2d", { willReadFrequently: true })!;
  g.fillStyle = "#fff";
  g.fillRect(0, 0, out.width, out.height);
  g.imageSmoothingQuality = "high";
  g.translate(out.width / 2, out.height / 2);
  g.rotate(-angle);
  g.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return out;
}

/** Точка выровненного снимка (w×h) → точка исходного, наклонённого на angle. */
export const back = (x: number, y: number, angle: number, w: number, h: number): [number, number] => {
  const [c, s, dx, dy] = [Math.cos(angle), Math.sin(angle), x - w / 2, y - h / 2];
  return [w / 2 + dx * c - dy * s, h / 2 + dx * s + dy * c];
};
