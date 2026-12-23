// Точность экспорта в Word числом: PDF → наш .docx → настоящий Word → PDF, затем сверяем каждое слово.
// Запуск (дев-сервер включён): node tests/layout-accuracy.mjs <файл.pdf | папка> … [--mode edit] [--format odt] [--out папка]
// Печатает: сколько слов на месте (сдвиг до 2 пт), середину и 95-й процент сдвига, совпало ли число страниц и
// долю отличающихся точек картинки. С --out сохраняет «исходник | Word» картинками. Документы не покидают компьютер.
import puppeteer from "puppeteer-core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i < 0 ? null : args.splice(i, 2)[1]; };
const out = opt("--out"), mode = opt("--mode") ?? "exact", via = opt("--format") ?? "docx";
const files = args.flatMap((a) => (statSync(a).isDirectory() ? readdirSync(a).filter((f) => /\.pdf$/i.test(f)).map((f) => join(a, f)) : [a])).map((f) => resolve(f));
const tmp = mkdtempSync(join(tmpdir(), "lumen-acc-"));
const url = process.env.URL || "http://localhost:5180/";
const browser = await puppeteer.launch({ executablePath: process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
const b64 = (f) => readFileSync(f).toString("base64");
try {
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.log("ошибка:", String(e)));
  await page.goto(url, { waitUntil: "networkidle0", timeout: 60000 });
  await page.evaluate(() => { window.raw = (t) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0)); });
  // 1. наш экспорт всех файлов
  const made = [];
  for (const [i, f] of files.entries()) {
    const r = await page.evaluate(async (b, m, v) => {
      const kit = await import("/tests/kit.ts");
      const t0 = performance.now();
      const blob = await kit.exportLayout(window.raw(b), v, m);
      const u = new Uint8Array(await blob.arrayBuffer());
      let s = ""; for (let k = 0; k < u.length; k += 0x8000) s += String.fromCharCode(...u.subarray(k, k + 0x8000));
      return { d: btoa(s), ms: performance.now() - t0 };
    }, b64(f), mode, via).catch((e) => ({ err: String(e).split("\n")[0] }));
    if (r.err) { console.log(`${basename(f)}: экспорт не удался — ${r.err}`); continue; }
    const docx = join(tmp, `${i}.${via}`);
    writeFileSync(docx, Buffer.from(r.d, "base64"));
    made.push({ f, docx, ms: r.ms, pdf: join(tmp, `${i}.pdf`) });
  }
  // 2. Word открывает все разом (запуск Word — самое долгое)
  if (via === "odt") execFileSync("C:/Program Files/LibreOffice/program/soffice.exe", [`-env:UserInstallation=${pathToFileURL(join(tmp, "profile")).href}`, "--headless", "--convert-to", "pdf", "--outdir", tmp, ...made.map((m) => m.docx)], { stdio: "ignore", timeout: 180000 });
  else execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fileURLToPath(new URL("./layout-word.ps1", import.meta.url)), ...made.map((m) => m.docx)], { stdio: "ignore", timeout: 300000 });
  // 3. сверка
  let sum = 0;
  for (const m of made) {
    const wordPdf = via === "odt" ? m.pdf : m.docx.replace(/\.docx$/, ".word.pdf");
    const r = await page.evaluate(async (A, B, pics) => {
      const kit = await import("/tests/kit.ts");
      return kit.compareDocs(window.raw(A), window.raw(B), pics);
    }, b64(m.f), b64(wordPdf), !!out);
    sum += r.placed;
    console.log(`${basename(m.f).padEnd(24)} слов ${String(r.words).padStart(5)} | найдено ${r.found.toFixed(1)}% | на месте ${r.placed.toFixed(1)}% | сдвиг ${r.mid.toFixed(1)} / 95%: ${r.p95.toFixed(1)} пт | x ${r.dx.map((v) => v.toFixed(1)).join("/")} y ${r.dy.map((v) => v.toFixed(1)).join("/")} | страниц ${r.pagesA}→${r.pagesB} | картинка ±${r.diff.toFixed(1)}% | ${(m.ms / 1000).toFixed(1)} с${r.lost.length ? ` | нет: ${r.lost.slice(0, 8).join(" ")}` : ""}`);
    if (out) { mkdirSync(out, { recursive: true }); r.pics.forEach((p, k) => writeFileSync(join(out, `${basename(m.f, ".pdf")}-${k + 1}.png`), Buffer.from(p.split(",")[1], "base64"))); }
  }
  if (made.length) console.log(`В среднем на месте: ${(sum / made.length).toFixed(1)}%`);
} finally { await browser.close(); rmSync(tmp, { recursive: true, force: true }); }
