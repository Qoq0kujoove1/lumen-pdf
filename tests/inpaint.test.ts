// Умная заливка (src/inpaint.ts) без браузера: node tests/inpaint.test.ts
// Цветной фон с градиентом и зерном, поверх — «текст» тёмными штрихами; после заливки на месте текста
// должен быть фон того же цвета, что вокруг, а пиксели снаружи прямоугольника — нетронуты.
import assert from "node:assert/strict";
import { inpaint } from "../src/inpaint.ts";

const W = 240, H = 120;
const img = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) } as ImageData;
const bg = (x: number, y: number) => [200 + (x / W) * 40, 225 - (y / H) * 30, 170 + (x / W) * 20]; // жёлтая бумага, свет слева направо
let seed = 7;
const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5) * 6;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, c = bg(x, y), n = noise();
    // строка «текста»: штрихи через каждые 6 точек, захватывает и полосу вокруг прямоугольника слева и справа
    const ink = y >= 50 && y < 66 && x % 6 < 3 && x > 40 && x < 200;
    img.data.set(ink ? [30, 30, 40, 255] : [c[0] + n, c[1] + n, c[2] + n, 255], i);
  }
}
const before = img.data.slice();
const [x0, y0, x1, y1] = [80, 46, 160, 70];
inpaint(img, x0, y0, x1, y1);

let worst = 0;
for (let y = y0; y < y1; y++) {
  for (let x = x0; x < x1; x++) {
    const i = (y * W + x) * 4, c = bg(x, y);
    for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(img.data[i + k] - c[k]));
  }
}
assert.ok(worst < 26, `заливка отличается от фона на ${worst.toFixed(0)} (из 255)`);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
    const i = (y * W + x) * 4;
    assert.equal(img.data[i], before[i], `изменён пиксель снаружи (${x}, ${y})`);
  }
}
// прямоугольник во всю картинку — белый, без ошибок
inpaint(img, 0, 0, W, H);
assert.equal(img.data[0], 255);
console.log(`inpaint: ok (наибольшее отличие от фона ${worst.toFixed(1)})`);
