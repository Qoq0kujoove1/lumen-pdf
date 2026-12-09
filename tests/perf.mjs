// Замер памяти на большом документе: открыть, пролистать до конца и обратно, открыть все миниатюры,
// сделать операцию со страницами (история отмены). Память — сумма рабочих наборов всех процессов Chrome
// (страница, GPU, worker'ы), как у WebView2 в программе.
// Запуск: дев-сервер на 5180, затем node tests/perf.mjs [метка]
import puppeteer from "puppeteer-core";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const big = fileURLToPath(new URL("./fixtures/big.pdf", import.meta.url));
if (!existsSync(big)) {
  // 200 страниц: 150 текстовых (страницы договора по кругу) и 50 сканов-картинок
  const out = await PDFDocument.create();
  const text = await PDFDocument.load(readFileSync(new URL("./fixtures/ru-text.pdf", import.meta.url)));
  const scan = await PDFDocument.load(readFileSync(new URL("./fixtures/scan.pdf", import.meta.url)));
  for (let i = 0; i < 200; i++) {
    const src = i % 4 === 3 ? scan : text;
    const [p] = await out.copyPages(src, [i % 4 === 3 ? 0 : i % src.getPageCount()]);
    out.addPage(p);
  }
  const font = await out.embedFont(StandardFonts.Helvetica);
  out.getPages().forEach((p, i) => p.drawText(`page ${i + 1}`, { x: 20, y: 20, size: 9, font }));
  writeFileSync(big, await out.save());
}

const tree = (root) => {
  // все потомки процесса браузера
  const ps = JSON.parse(execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,PrivatePageCount,CommandLine | ConvertTo-Json -Compress"], { maxBuffer: 1 << 26 }).toString());
  const kids = new Map();
  for (const p of ps) (kids.get(p.ParentProcessId) ?? kids.set(p.ParentProcessId, []).get(p.ParentProcessId)).push(p);
  let sum = 0;
  const byType = {};
  const walk = (pid) => { for (const k of kids.get(pid) ?? []) { sum += Number(k.WorkingSetSize); const t = /--type=([\w-]+)/.exec(k.CommandLine ?? "")?.[1] ?? "browser"; const sub = /--utility-sub-type=([\w.]+)/.exec(k.CommandLine ?? "")?.[1]; const key = sub ? t + ":" + sub.split(".").pop() : t; byType[key] = (byType[key] ?? 0) + Math.round(Number(k.WorkingSetSize) / 1048576); walk(k.ProcessId); } };
  const self = ps.find((p) => p.ProcessId === root);
  sum += Number(self?.WorkingSetSize ?? 0);
  walk(root);
  if (process.env.DETAIL) console.log("   ", JSON.stringify(byType));
  return Math.round(sum / 1048576);
};

// APP=путь к Lumen PDF.exe — мерить настоящую программу (WebView2 с видеокартой), иначе — Chrome с дев-сервером
const APP = process.env.APP;
let b, pid, p, app;
const mark = {};
let t0;
if (APP) {
  const { spawn } = await import("node:child_process");
  app = spawn(APP, [big], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9340 " + (process.env.FLAGS ?? "") } });
  pid = app.pid;
  t0 = Date.now();
  for (let i = 0; i < 60 && !b; i++) { await new Promise((r) => setTimeout(r, 500)); b = await puppeteer.connect({ browserURL: "http://127.0.0.1:9340", defaultViewport: null }).catch(() => null); }
  [p] = await b.pages();
  await p.waitForSelector(".page .textLayer span", { timeout: 60000 });
} else {
  b = await puppeteer.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true, args: ["--window-size=1366,768"] });
  pid = b.process().pid;
  p = await b.newPage();
  await p.setViewport({ width: 1366, height: 768 });
  await p.goto("http://localhost:5180/", { waitUntil: "networkidle0", timeout: 120000 });
  mark.start = tree(pid);
  t0 = Date.now();
  await (await p.$("#fileInput")).uploadFile(big);
  await p.waitForSelector(".page .textLayer span", { timeout: 60000 });
}
mark.openMs = Date.now() - t0;
mark.opened = tree(pid);
// листаем весь документ
for (let i = 0; i < 40; i++) {
  await p.evaluate(() => (document.getElementById("viewerContainer").scrollTop += 4000));
  await new Promise((r) => setTimeout(r, 150));
}
await p.evaluate(() => { const t = document.getElementById("thumbs"); t.scrollTop = t.scrollHeight; });
await new Promise((r) => setTimeout(r, 2000));
mark.scrolled = tree(pid);
mark.canvases = await p.evaluate(() => { const c = [...document.querySelectorAll("canvas")]; return { n: c.length, mpx: Math.round(c.reduce((s, x) => s + x.width * x.height, 0) / 1e6), pages: document.querySelectorAll(".pdfViewer .page canvas").length, imgs: document.images.length, spans: document.querySelectorAll(".textLayer span").length }; });
// простой: через 8 с программа отпускает запасы pdf.js
await new Promise((r) => setTimeout(r, 11000));
mark.idle = tree(pid);
// три операции со страницами — растёт история отмены
for (let i = 0; i < 3; i++) {
  await p.click(".thumb[data-i='0']").catch(() => {});
  await p.click("#pgRotR");
  await p.waitForFunction(() => document.getElementById("busy").hidden, { timeout: 60000 });
}
await new Promise((r) => setTimeout(r, 1500));
mark.afterOps = tree(pid);
mark.peakJsMB = Math.round((await p.metrics()).JSHeapUsedSize / 1048576);
mark.thumbImgs = await p.$$eval(".thumb img", (c) => c.length);
console.log(process.argv[2] ?? "", JSON.stringify(mark));
if (APP) { b.disconnect(); app.kill(); } else await b.close();
