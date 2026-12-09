// Скриншоты для README: чистые окна программы на тестовых документах.
// Запуск: npm run dev (в другом окне), затем node tests/screenshots.mjs → docs/screenshots/*.png
import puppeteer from "puppeteer-core";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const URL_ = process.argv[2] || "http://localhost:5180/";
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const fx = (n) => fileURLToPath(new URL(`./fixtures/${n}`, import.meta.url));
const OUT = fileURLToPath(new URL("../docs/screenshots/", import.meta.url));
mkdirSync(OUT, { recursive: true });

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1280,800"] });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 });
page.on("dialog", (d) => d.accept());
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fresh = async (theme) => {
  await page.goto(URL_, { waitUntil: "networkidle0", timeout: 120000 });
  await page.evaluate((theme) => { localStorage.clear(); localStorage.setItem("as-pdf.settings", JSON.stringify({ theme, accent: "lumen" })); indexedDB.deleteDatabase("as-pdf.drafts"); }, theme);
  await page.goto(URL_, { waitUntil: "networkidle0", timeout: 120000 });
};
const open = async (f, text = true) => {
  await (await page.$("#fileInput")).uploadFile(fx(f));
  await page.waitForFunction((f) => document.getElementById("docTitle").textContent === f && document.getElementById("busy").hidden, { timeout: 30000 }, f);
  if (text) await page.waitForSelector(".page[data-page-number='1'] .textLayer span", { timeout: 30000 });
  await wait(600);
};
const quiet = () => page.evaluate(() => { document.getElementById("toast").classList.remove("on"); });
const shot = async (name) => { await quiet(); await wait(300); await page.screenshot({ path: `${OUT}${name}.png` }); console.log("•", name); };

try {
  // 1. Скан двуязычной этикетки: распознан, левая колонка выделена
  await fresh("light");
  await open("scan-kz.pdf", false);
  await page.click("#ocrBtn");
  await page.waitForFunction(() => document.getElementById("ocrPill").hidden && document.querySelector(".page[data-page-number='1'] .textLayer")?.dataset.columns, { timeout: 240000 });
  await page.evaluate(() => {
    const spans = [...document.querySelectorAll(".page[data-page-number='1'] .textLayer span")].filter((s) => s.textContent.trim());
    const r = document.createRange();
    r.setStartBefore(spans.find((s) => /Область/.test(s.textContent)));
    r.setEndAfter(spans.find((s) => /магазина/.test(s.textContent)));
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await shot("ocr-columns");

  // 2. Сравнение двух версий договора — тёмная тема
  await fresh("dark");
  await open("ru-text-v2.pdf");
  await page.click("#exportBtn");
  await page.click('[data-export="compare"]');
  await (await page.$("#compareInput")).uploadFile(fx("ru-text.pdf"));
  await page.waitForSelector("#comparePanel:not([hidden])", { timeout: 30000 });
  await wait(800);
  await shot("compare");

  // 3. Окно экспорта
  await fresh("light");
  await open("book.pdf");
  await page.keyboard.down("Control"); await page.keyboard.press("e"); await page.keyboard.up("Control");
  await page.waitForSelector("#exportDlg[open]");
  await page.click('.fmt[data-v="xlsx"]');
  await shot("export");
} finally {
  await browser.close();
}
