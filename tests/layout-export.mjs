// Экспорт с вёрсткой: открывает PDF в программе (дев-сервер) и выгружает Word и веб-страницу в папку.
// Запуск: npm run dev (в другом окне), затем node tests/layout-export.mjs <файл.pdf> <папка> [форматы через запятую]
// Дальше tests/layout-word.ps1 открывает .docx настоящим Word и сохраняет в PDF — его сравнивают с исходником.
import puppeteer from "puppeteer-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const [file, outDir, formats = "docx,html"] = process.argv.slice(2);
const url = process.env.URL || "http://localhost:5180/";
if (!file || !outDir) throw new Error("node tests/layout-export.mjs <файл.pdf> <папка> [форматы через запятую]");
mkdirSync(outDir, { recursive: true });
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1440,900"] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.evaluateOnNewDocument(() => {
  window.showSaveFilePicker = async ({ suggestedName }) => ({
    createWritable: async () => ({
      write: async (blob) => { window.__saved = { name: suggestedName, bytes: Array.from(new Uint8Array(await blob.arrayBuffer())) }; },
      close: async () => {},
    }),
  });
});
try {
  await page.goto(url, { waitUntil: "networkidle0", timeout: 120000 });
  const input = await page.$("#fileInput");
  await input.uploadFile(resolve(file));
  await page.waitForFunction((f) => document.getElementById("docTitle").textContent === f && document.getElementById("busy").hidden, { timeout: 30000 }, basename(file));
  await page.waitForSelector(".page canvas", { timeout: 30000 });
  for (const id of formats.split(",")) {
    await page.keyboard.down("Control"); await page.keyboard.press("e"); await page.keyboard.up("Control");
    await page.waitForSelector("#exportDlg[open]");
    await page.click(`.fmt[data-v="${id}"]`);
    await page.click('#exportPages [data-v="all"]');
    await page.click("#exportGo");
    await page.waitForFunction(() => window.__saved, { timeout: 120000 });
    const s = await page.evaluate(() => { const s = window.__saved; window.__saved = null; return s; });
    writeFileSync(`${outDir}/${s.name}`, Uint8Array.from(s.bytes));
    console.log(`${s.name}: ${s.bytes.length} байт`);
  }
  if (errors.length) console.log("ошибки на странице:\n" + errors.join("\n"));
} finally {
  await browser.close();
}
