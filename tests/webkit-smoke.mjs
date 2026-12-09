// Проверка Lumen PDF в движке Safari (WebKit) — им же рисует окно программы на Mac (WKWebView). Ловит то,
// чего нет в Chrome-тестах: новые функции JavaScript, которых нет в Safari (так нашлись Map.getOrInsertComputed
// в pdf.js и Blob в IndexedDB). Запуск: npm run build && npx vite preview --port 5181, затем
// node tests/webkit-smoke.mjs [адрес] (первый раз: npx playwright install webkit).
import { webkit } from "playwright";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
const FX = fileURLToPath(new URL("./fixtures/", import.meta.url));
const SHOTS = fileURLToPath(new URL("./shots/", import.meta.url));
const browser = await webkit.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, bypassCSP: true });
const errors = [];
page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
page.on("console", (m) => m.type() === "error" && errors.push("console: " + m.text()));
page.on("dialog", (d) => d.accept());
// waitForFunction в WebKit вычисляет строку через eval — CSP программы это запрещает; опрашиваем сами
const until = async (fn, arg = null, opts = {}) => {
  const t = Date.now() + (opts.timeout ?? 30000);
  while (Date.now() < t) { if (await page.evaluate(fn, arg).catch(() => false)) return; await new Promise((r) => setTimeout(r, 200)); }
  throw new Error("не дождались: " + fn.toString().slice(0, 120));
};
const step = async (name, fn) => { process.stdout.write(`• ${name} … `); await fn(); console.log("ok"); };
const open = async (f, waitText = true) => {
  await page.setInputFiles("#fileInput", FX + f);
  await until((f) => document.getElementById("docTitle").textContent === f && document.getElementById("busy").hidden, f, { timeout: 30000 });
  if (waitText) await page.waitForSelector(".page[data-page-number='1'] .textLayer span", { timeout: 30000 });
};
const exportAs = async (id) => {
  await page.keyboard.press("Control+e");
  await page.waitForSelector("#exportDlg[open]");
  await page.click(`.fmt[data-v="${id}"]`);
  await page.click('#exportPages [data-v="all"]');
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 60000 }), page.click("#exportGo")]);
  return dl;
};
try {
  await page.goto(process.argv[2] || "http://localhost:5181/", { waitUntil: "networkidle", timeout: 120000 });
  await step("открыть PDF и скопировать русский текст", async () => {
    await open("ru-text.pdf");
    const text = await page.evaluate(() => {
      const r = document.createRange();
      r.selectNodeContents(document.querySelector(".page[data-page-number='1'] .textLayer"));
      getSelection().removeAllRanges(); getSelection().addRange(r);
      const t = getSelection().toString(); getSelection().removeAllRanges(); return t;
    });
    assert.match(text, /Съешь же ещё этих мягких французских булок/);
  });
  await step("две колонки копируются раздельно", async () => {
    await open("columns.pdf");
    await until(() => document.querySelector(".page[data-page-number='1'] .textLayer")?.dataset.columns === "yes", null, { timeout: 15000 });
    const left = await page.evaluate(() => {
      const spans = [...document.querySelectorAll(".page[data-page-number='1'] .textLayer span")].filter((s) => s.textContent.trim());
      const r = document.createRange();
      r.setStartBefore(spans.find((s) => /Область/.test(s.textContent))); r.setEndAfter(spans.find((s) => /магазина/.test(s.textContent)));
      getSelection().removeAllRanges(); getSelection().addRange(r);
      return getSelection().toString();
    });
    assert.ok(!/Қолдану/.test(left) && /Сделано в Китае/.test(left), left);
  });
  await step("экспорт: Word и многостраничный TIFF", async () => {
    await open("ru-text.pdf");
    const docx = await exportAs("docx");
    assert.equal(docx.suggestedFilename(), "ru-text.docx");
    const tiff = await exportAs("tiff"); // CompressionStream — есть в Safari с 16.4
    assert.equal(tiff.suggestedFilename(), "ru-text.tiff");
    const fs = await import("node:fs");
    const p = await tiff.path();
    assert.equal(fs.readFileSync(p).subarray(0, 4).toString("latin1"), "II*\0");
  });
  await step("распознать скан на казахском и русском", async () => {
    await open("scan-kz.pdf", false);
    await page.click("#ocrBtn");
    await page.waitForSelector("#ocrPill:not([hidden])", { timeout: 15000 });
    await until(() => document.getElementById("ocrPill").hidden && document.querySelector(".page[data-page-number='1'] .textLayer span"), null, { timeout: 300000 });
    const t = await page.$eval(".page[data-page-number='1'] .textLayer", (l) => l.textContent);
    for (const w of ["Қолдану", "Кепілдік", "Гарантийный"]) assert.ok(t.includes(w), `нет «${w}»: ${t.slice(0, 300)}`);
  });
  await step("рисунок, подпись-штамп и окно печати", async () => {
    await open("ru-text.pdf");
    await page.click("#insertBtn");
    await page.click("#stampItems button >> nth=0");
    await until(() => document.querySelector(".stampEditor"), null, { timeout: 10000 });
    await page.keyboard.press("Control+p");
    await page.waitForSelector("#printDlg[open]");
    await until(() => document.getElementById("printPreview").width > 0, null, { timeout: 15000 });
    await page.screenshot({ path: SHOTS + "webkit-print.png" });
    await page.keyboard.press("Escape");
  });
  await page.screenshot({ path: SHOTS + "webkit.png" });
  assert.deepEqual(errors, [], "ошибки в консоли WebKit");
  console.log("\nВ WebKit всё прошло");
} catch (e) {
  console.log("FAIL");
  console.error(e);
  console.error("errors:", errors);
  await page.screenshot({ path: SHOTS + "webkit-fail.png" }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
