// Распознавание тестового скана: печатает текст и проверяет латиницу среди русского.
// Запуск: npm run dev, затем node tests/ocr-probe.mjs
import puppeteer from "puppeteer-core";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
const page = await browser.newPage();
await page.goto(process.argv[2] || "http://localhost:5180/", { waitUntil: "networkidle0" });
const bytes = Array.from(readFileSync(new URL("./fixtures/scan.pdf", import.meta.url)));
const text = await page.evaluate(async (b) => {
  const kit = await import("/tests/kit.ts");
  const data = Uint8Array.from(b);
  const out = await kit.ocr(await kit.open(data), data, [1], () => {}, new AbortController().signal);
  const doc = await kit.open(out);
  const tc = await (await doc.getPage(1)).getTextContent();
  return tc.items.map((i) => i.str).join(" ");
}, bytes);
await browser.close();
console.log(text);
assert.match(text, /\bRUB\b/, "RUB прочитан не латиницей");
assert.match(text, /Invoice/);
assert.match(text, /ООО/, "ООО должно остаться кириллицей");
assert.ok(!/OOO/.test(text), "ООО стало латиницей");
console.log("OCR: латиница и кириллица на месте");
