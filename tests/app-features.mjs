// Функции версии 0.2 в настоящей программе: одно окно при повторном запуске, «Версии файла» → «Вернуть»,
// перестановка миниатюр мышью в WebView2 (при включённом приёме файлов через Tauri HTML5-перетаскивание не работает).
// Запуск: node tests/app-features.mjs ["путь к Lumen PDF.exe"] (по умолчанию — сборка src-tauri/target/release)
import puppeteer from "puppeteer-core";
import { PDFDocument } from "pdf-lib";
import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";

const exe = process.argv[2] || fileURLToPath(new URL("../src-tauri/target/release/Lumen PDF.exe", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "lumen-features-"));
const stem = `features-${Date.now()}`;
const a = join(dir, `${stem}.pdf`);
const b = join(dir, `${stem}-book.pdf`);
copyFileSync(fileURLToPath(new URL("./fixtures/ru-text.pdf", import.meta.url)), a);
copyFileSync(fileURLToPath(new URL("./fixtures/book.pdf", import.meta.url)), b);
const backups = join(process.env.APPDATA, "app.lumen.pdf", "Резервные копии");
const port = 9335;
const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` };
const app = spawn(exe, [a], { env });
const rotation = async () => (await PDFDocument.load(readFileSync(a))).getPage(0).getRotation().angle;
const until = async (fn, what, ms = 15000) => {
  for (const t = Date.now(); Date.now() - t < ms; ) {
    if (await fn().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`не дождались: ${what}`);
};
let browser, failed = false;
try {
  for (let i = 0; i < 60 && !browser; i++) {
    await new Promise((r) => setTimeout(r, 500));
    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }).catch(() => null);
  }
  assert.ok(browser, "окно программы не появилось");
  const [page] = await browser.pages();
  page.on("dialog", (d) => d.accept());
  await page.waitForFunction((n) => document.getElementById("docTitle")?.textContent === n, { timeout: 20000 }, `${stem}.pdf`);
  await page.waitForSelector(".thumb[data-i='1'] img", { timeout: 20000 });

  // 1. миниатюры: перетащить первую страницу за вторую — указателем, в WebView2
  const first = await page.$eval(".page[data-page-number='1'] .textLayer", (t) => t.textContent.slice(0, 30));
  const box = async (i) => (await page.$(`.thumb[data-i='${i}']`)).boundingBox();
  const t0 = await box(0), t1 = await box(1);
  await page.mouse.move(t0.x + t0.width / 2, t0.y + t0.height / 2);
  await page.mouse.down();
  for (let k = 1; k <= 10; k++) await page.mouse.move(t0.x + t0.width / 2, t0.y + t0.height / 2 + ((t1.y + t1.height * 0.8 - t0.y - t0.height / 2) * k) / 10);
  await page.mouse.up();
  await page.waitForFunction((f) => document.querySelector(".page[data-page-number='2'] .textLayer")?.textContent.startsWith(f), { timeout: 15000 }, first);
  console.log("• миниатюры переставляются мышью");

  // 2. поворот → автосохранение → в «Версиях файла» есть исходник → «Вернуть» → на диске снова исходный порядок и без поворота
  await page.click(".thumb[data-i='0']");
  await page.click("#pgRotR");
  await until(async () => (await rotation()) === 90, "автосохранение поворота");
  await page.click("#exportBtn");
  await page.click('[data-export="versions"]');
  await page.waitForSelector("#versionsDlg[open] #versionsList li[data-i]", { timeout: 10000 });
  await page.screenshot({ path: fileURLToPath(new URL("./shots/app-versions.png", import.meta.url)) });
  await page.click('#versionsList li[data-i="0"] [data-act="restore"]');
  await until(async () => (await rotation()) === 0 && (await PDFDocument.load(readFileSync(a))).getPageCount() === 4, "возврат версии на диск");
  const back = await page.$eval(".page[data-page-number='1'] .textLayer", (t) => t.textContent.slice(0, 30)).catch(() => "");
  assert.equal(back, first, "после возврата версии первая страница не та");
  console.log("• версии файла: «Вернуть» восстанавливает исходник");

  // 3. второй запуск с другим файлом — открывается вкладкой в этом же окне, вторая копия сразу выходит
  const second = spawn(exe, [b], { env });
  const code = await new Promise((r) => { second.on("exit", r); setTimeout(() => r("не вышла"), 15000); });
  assert.equal(code, 0, "вторая копия программы не завершилась");
  await page.waitForFunction((n) => document.getElementById("docTitle")?.textContent === n, { timeout: 15000 }, `${stem}-book.pdf`);
  assert.equal(await page.$$eval("#tabList .tab", (t) => t.length), 2);
  await page.waitForSelector("#outlineTab:not([hidden])", { timeout: 10000 });
  await page.screenshot({ path: fileURLToPath(new URL("./shots/app-second-launch.png", import.meta.url)) });
  console.log("• повторный запуск открывает файл вкладкой в том же окне");
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  browser?.disconnect();
  app.kill();
  await new Promise((r) => setTimeout(r, 800));
  for (const f of readdirSync(backups).filter((f) => f.startsWith(stem))) rmSync(join(backups, f), { force: true });
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? "Есть ошибки" : "Всё прошло");
process.exit(failed ? 1 : 0);
