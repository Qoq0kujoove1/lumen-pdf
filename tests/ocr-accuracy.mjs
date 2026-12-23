// Точность распознавания числом: документ с текстом → «скан» с наклоном → наше распознавание → сверка слов.
// Запуск (дев-сервер включён): node tests/ocr-accuracy.mjs <файл.pdf>… [--angles 0,1.5,3.5]
import puppeteer from "puppeteer-core";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const args = process.argv.slice(2), i = args.indexOf("--angles");
const angles = (i < 0 ? "0,1.5,3.5" : args.splice(i, 2)[1]).split(",").map(Number);
const extras = args.includes("--extras") && !!args.splice(args.indexOf("--extras"), 1);
const keep = args.includes("--keep") && args.splice(args.indexOf("--keep"), 2)[1]; // сохранить распознанный PDF сюда
const browser = await puppeteer.launch({ executablePath: process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
try {
  // по очереди: вкладку в фоне Chrome притормаживает (несколько файлов сразу — отдельными запусками)
  for (const f of args) {
    const page = await browser.newPage();
    await page.goto(process.env.URL || "http://localhost:5180/", { waitUntil: "networkidle0", timeout: 60000 });
    for (const a of angles) {
      const r = await page.evaluate(async (t, a, e, k) => { globalThis.KEEP = k; return (await import("/tests/kit.ts")).ocrScore(Uint8Array.from(atob(t), (c) => c.charCodeAt(0)), a, e); }, readFileSync(f).toString("base64"), a, extras, !!keep);
      if (keep) writeFileSync(`${keep}/${basename(f, ".pdf")}-${a}.pdf`, Buffer.from(r.file, "base64"));
      console.log(`${basename(f)} ${a}°: слов ${r.total}, найдено ${((1 - r.lost.length / r.total) * 100).toFixed(1)}% | таблицы ${JSON.stringify(r.tables)} | строк ${r.rows}, повёрнутых ${r.turned} | ${(r.ms / 1000).toFixed(1)} с | нет: ${r.lost.slice(0, 14).join(" ")} | вместо: ${r.extra.slice(0, 14).join(" ")}\n   жирных ${r.style.bold}, лишние: ${r.style.wrong.join(" ")} | ${r.style.fonts} | ${r.style.colors} | рисунки ${JSON.stringify(r.style.pictures)}`);
    }
  }
} finally { await browser.close(); }
