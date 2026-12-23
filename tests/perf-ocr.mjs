// Сколько памяти и времени берёт распознавание: договор на 3 страницы как скан с наклоном 1,5°.
// Запуск (дев-сервер включён): node tests/perf-ocr.mjs [адрес] — LOW=1: как на компьютере с 4 ГБ.
import puppeteer from "puppeteer-core";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
const url = process.argv[2] || "http://localhost:5180/";
const file = join(tmpdir(), "lumen-perf-scan.pdf");
const launch = () => puppeteer.launch({ executablePath: process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
if (!existsSync(file)) {
  const b = await launch(), p = await b.newPage();
  await p.goto("http://localhost:5180/", { waitUntil: "networkidle0" });
  const s = await p.evaluate(async (t) => {
    const src = Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
    const { scanOf } = await import("/tests/kit.ts");
    const { joinAll } = await import("/src/fill.ts");
    const out = await joinAll([await scanOf(src, 1.5, 1), await scanOf(src, 1.5, 2), await scanOf(src, 1.5, 3)]);
    let q = ""; for (const x of out) q += String.fromCharCode(x);
    return btoa(q);
  }, readFileSync(new URL("./fixtures/office-contract.pdf", import.meta.url)).toString("base64"));
  writeFileSync(file, Buffer.from(s, "base64"));
  await b.close();
}
const b = await launch(), p = await b.newPage();
if (process.env.LOW) await p.evaluateOnNewDocument(() => Object.defineProperty(navigator, "deviceMemory", { get: () => 4 }));
await p.goto(url, { waitUntil: "networkidle0", timeout: 60000 });
// память всех процессов браузера — отдельным процессом PowerShell каждые полсекунды
const ps = spawn("powershell", ["-NoProfile", "-Command", `$root=${b.process().pid}; while($true){ $all=Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Select ProcessId,ParentProcessId,WorkingSetSize; $sum=($all | ? { $_.ProcessId -eq $root -or $_.ParentProcessId -eq $root } | Measure WorkingSetSize -Sum).Sum; [Console]::WriteLine([math]::Round($sum/1MB)); Start-Sleep -Milliseconds 400 }`]);
const samples = [];
ps.stdout.on("data", (d) => samples.push(...String(d).trim().split(/\s+/).map(Number)));
await new Promise((r) => setTimeout(r, 2500));
const idle = samples.at(-1);
try {
  const ms = await p.evaluate(async (t) => {
    const bytes = Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
    const pdfjs = await import("/src/ocr.ts"), k = await import("/src/pdfjs.ts").catch(() => null);
    void k;
    const lib = window.__pdfjs ?? (await import("/tests/kit.ts"));
    const doc = await lib.open(bytes.slice());
    const t0 = performance.now();
    await pdfjs.ocr(doc, bytes, [1, 2, 3], () => {}, new AbortController().signal);
    return performance.now() - t0;
  }, readFileSync(file).toString("base64"));
  console.log(`${url} ${process.env.LOW ? "4 ГБ" : "обычный"}: до ${idle} МБ, пик ${Math.max(...samples)} МБ (+${Math.max(...samples) - idle}), ${(ms / 3000).toFixed(1)} с на страницу`);
} finally { ps.kill(); await b.close(); }
