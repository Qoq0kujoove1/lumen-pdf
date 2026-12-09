// Проверка установленной программы (не дев-сервера): запуск с PDF в аргументах, как при двойном щелчке,
// и проверка, что интерфейс ожил, документ открылся, текст копируется, ошибок нет.
// Запуск: node tests/app-smoke.mjs ["путь к Lumen PDF.exe"]
import puppeteer from "puppeteer-core";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";

const exe = process.argv[2] || join(process.env.LOCALAPPDATA, "Programs", "Lumen PDF", "Lumen PDF.exe");
const pdf = fileURLToPath(new URL("./fixtures/ru-text.pdf", import.meta.url));
const port = 9333;
const app = spawn(exe, [pdf], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }, detached: false });
const errors = [];
let browser;
try {
  for (let i = 0; i < 60 && !browser; i++) {
    await new Promise((r) => setTimeout(r, 500));
    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }).catch(() => null);
  }
  assert.ok(browser, "окно программы не появилось");
  const [page] = await browser.pages();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.reload({ waitUntil: "load" }); // ловим ошибки с самого старта
  await page.waitForFunction(() => document.getElementById("docTitle")?.textContent === "ru-text.pdf", { timeout: 20000 });
  await page.waitForSelector(".page .textLayer span", { timeout: 20000 });
  const text = await page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.querySelector(".page[data-page-number='1'] .textLayer"));
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    return getSelection().toString();
  });
  assert.match(text, /Съешь же ещё этих мягких французских булок/);
  await page.screenshot({ path: fileURLToPath(new URL("./shots/app-smoke.png", import.meta.url)) });
  // своё окно печати: в программе — принтеры Windows (печатать не отправляем)
  await page.keyboard.down("Control"); await page.keyboard.press("p"); await page.keyboard.up("Control");
  await page.waitForSelector("#printDlg[open]");
  await page.waitForFunction(() => document.getElementById("printPreview").width > 0);
  const printers = await page.$$eval("#printer option", (o) => o.map((x) => x.value).filter(Boolean));
  assert.ok(!(await page.$eval("#printerRow", (e) => e.hidden)), "в программе должен быть выбор принтера");
  console.log("Принтеры:", printers.join(", ") || "нет");
  await new Promise((r) => setTimeout(r, 300));
  await page.screenshot({ path: fileURLToPath(new URL("./shots/app-print.png", import.meta.url)) });
  await page.keyboard.press("Escape");
  assert.deepEqual(errors, [], "ошибки в окне программы");
  console.log("Установленная программа работает: документ открылся, текст копируется, ошибок нет");
} catch (e) {
  console.error("FAIL", e.message, errors);
  process.exitCode = 1;
} finally {
  browser?.disconnect();
  app.kill();
}
