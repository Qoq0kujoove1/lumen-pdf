// Задание печати: сколько листов получает принтер. Берёт настоящие стили печати из src/styles.css и разметку
// как в export.ts (#printBox > .sheet > img), печатает в PDF тем же движком Chromium и считает страницы.
// Было: после каждой страницы — пустой лист (на двусторонней печати обороты оставались чистыми).
// Запуск: node tests/print-pages.mjs
import puppeteer from "puppeteer-core";
import { PDFDocument } from "pdf-lib";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const start = css.indexOf("@media print {");
let depth = 0, end = start;
for (let i = css.indexOf("{", start); i < css.length; i++) {
  if (css[i] === "{") depth++;
  if (css[i] === "}" && --depth === 0) { end = i + 1; break; }
}
const printCss = css.slice(start, end);
assert.ok(printCss.includes("#printBox"), "не найдены стили печати");

const chrome = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const b = await puppeteer.launch({ executablePath: chrome, headless: true });
const p = await b.newPage();
let failed = false;
// страницы документа: A4 книжная (как printDpi 150), A4 альбомная, чуть выше A4 (округление при рендере)
for (const [name, w, h] of [["A4", 1241, 1754], ["A4 альбомная", 1754, 1241], ["чуть выше A4", 1241, 1760]]) {
  await p.setContent(`<style>body{margin:0}#printBox{display:none}${printCss}</style><div class="app">окно программы</div>`);
  await p.evaluate((w, h) => {
    const box = document.createElement("div");
    box.id = "printBox";
    for (let i = 0; i < 3; i++) {
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const x = c.getContext("2d");
      x.fillStyle = "#fff"; x.fillRect(0, 0, w, h);
      x.fillStyle = "#000"; x.font = "160px sans-serif"; x.fillText(`стр ${i + 1}`, 150, 300);
      const img = new Image();
      img.src = c.toDataURL("image/jpeg");
      const sheet = document.createElement("div");
      sheet.className = "sheet";
      sheet.append(img);
      box.append(sheet);
    }
    document.body.append(box);
    document.body.classList.add("printing");
  }, w, h);
  await p.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  for (const format of ["A4", "Letter"]) {
    for (const landscape of [false, true]) {
      // поля 4 мм — как непечатаемая кромка у принтера: печатная область меньше листа
      for (const margin of [undefined, "4mm"]) {
        const n = (await PDFDocument.load(await p.pdf({ format, landscape, printBackground: true, margin: margin && { top: margin, bottom: margin, left: margin, right: margin } }))).getPageCount();
        const ok = n === 3;
        if (!ok) failed = true;
        console.log(`${ok ? "ok  " : "FAIL"} ${name} на ${format}${landscape ? " альбомном" : ""}${margin ? ", поля принтера 4 мм" : ""}: листов ${n} из 3`);
      }
    }
  }
}
await b.close();
console.log(failed ? "\nЕсть ошибки" : "\nВсё прошло");
process.exitCode = failed ? 1 : 0;
