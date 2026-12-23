// История отмены (src/undo.ts) без браузера: node tests/undo.test.ts
// Тяжёлый документ (tests/fixtures/heavy.pdf, создаёт make-fixtures.mjs), пять правок одной страницы
// подряд, как в программе: каждая версия — заново записанный файл. История должна занимать около одной копии, а не пять, и отмена —
// возвращать версии байт в байт.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PDFDocument, degrees, rgb } from "pdf-lib";
import { UndoHistory, cut, store } from "../src/undo.ts";

// куски не зависят от сдвига: вставка в начало меняет только первые куски
const rnd = new Uint8Array(400_000).map((_, i) => (Math.imul(i, 2654435761) >>> 24) ^ (i & 0xff));
const shifted = new Uint8Array([...new Uint8Array(777).fill(9), ...rnd]);
const a = new Set(cut(rnd).map((e, i, all) => e - (all[i - 1] ?? 0)).slice(2));
const b = cut(shifted).map((e, i, all) => e - (all[i - 1] ?? 0)).slice(2);
assert.ok(b.filter((n) => a.has(n)).length > b.length * 0.9, "после вставки в начало куски режутся иначе");

const heavy = new URL("./fixtures/heavy.pdf", import.meta.url);
if (!existsSync(heavy)) execFileSync(process.execPath, [fileURLToPath(new URL("./make-fixtures.mjs", import.meta.url))], { stdio: "inherit" });
const big = readFileSync(heavy);
let bytes = new Uint8Array(await (await PDFDocument.load(big)).save({ useObjectStreams: true }));
const versions: Uint8Array[] = [];
const h = new UndoHistory();
const t0 = performance.now();
for (let step = 0; step < 5; step++) {
  versions.push(bytes);
  h.push(bytes, 1, `шаг ${step}`);
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const page = pdf.getPage(step % pdf.getPageCount());
  if (step % 2) page.setRotation(degrees(90 * step));
  else page.drawRectangle({ x: 20, y: 20, width: 40, height: 40, color: rgb(1, 0, 0) });
  bytes = new Uint8Array(await pdf.save({ useObjectStreams: true }));
}
const ms = performance.now() - t0;
const total = versions.reduce((s, v) => s + v.length, 0);
console.log(`документ ${(versions[0].length / 1048576).toFixed(1)} МБ, пять копий ${(total / 1048576).toFixed(1)} МБ, в истории ${(store.bytes / 1048576).toFixed(1)} МБ, ${ms.toFixed(0)} мс`);
assert.ok(store.bytes < versions[0].length * 1.6, `история занимает ${store.bytes} байт — почти как полные копии`);

for (let step = 4; step >= 0; step--) {
  const s = h.pop()!;
  assert.equal(s.label, `шаг ${step}`);
  assert.deepEqual(s.bytes, versions[step], `шаг ${step} вернулся не тем`);
}
assert.equal(h.length, 0);
assert.equal(store.bytes, 0, "после отмены всех шагов куски должны освободиться");

// ограничение: не больше 3 шагов
for (const v of versions) h.push(v, 1, "x");
h.trim(3, Infinity);
assert.equal(h.length, 3);
h.clear();
assert.equal(store.bytes, 0);
console.log("OK");
