// PDF/A-2b по валидатору veraPDF: node tests/pdfa.mjs [файлы…]. Нужны дев-сервер и Docker (образ verapdf/cli).
import puppeteer from "puppeteer-core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
const FX = fileURLToPath(new URL("./fixtures/", import.meta.url));
const files = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(FX).filter((f) => f.endsWith(".pdf") && !/^(signed|heavy)/.test(f)).map((f) => join(FX, f));
const dir = mkdtempSync(join(tmpdir(), "lumen-pdfa-"));
const b = await puppeteer.launch({ executablePath: process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
let bad = 0;
const look = (t, u) => p.evaluate(async (t, u) => { const k = await import("/tests/kit.ts"), dec = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); return (await k.compareDocs(dec(t), dec(u), false)).diff; }, t, u);
let p;
try {
  p = await b.newPage();
  await p.exposeFunction("sysfont", (f) => (existsSync(`C:/Windows/Fonts/${f}`) ? readFileSync(`C:/Windows/Fonts/${f}`).toString("base64") : null));
  await p.goto("http://localhost:5180/", { waitUntil: "networkidle0" });
  for (const f of files) {
    const r = await p.evaluate(async (t) => {
      const { toPdfA, pagesToRaster, readMeta } = await import("/src/pdfa.ts"), dec = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      try {
        const src = dec(t), raster = await pagesToRaster(src);
        const out = await toPdfA(src, async (n) => { const s = await window.sysfont(n); return s && dec(s); }, await readMeta(src), async () => new Uint8Array(await (await fetch("/pdfjs/iccs/CGATS001Compat-v2-micro.icc")).arrayBuffer()));
        let q = ""; for (let i = 0; i < out.length; i += 8192) q += String.fromCharCode(...out.subarray(i, i + 8192));
        return { raster, out: btoa(q) };
      } catch (e) { return { err: String(e.stack ?? e) }; }
    }, readFileSync(f).toString("base64"));
    if (r.err) { console.log(`${basename(f)}: ${r.err}`); bad++; continue; }
    if (r.raster.length) console.log(`${basename(f)}: картинкой станут страницы ${r.raster}`);
    else {
      writeFileSync(join(dir, basename(f)), Buffer.from(r.out, "base64"));
      const d = await look(readFileSync(f).toString("base64"), r.out);
      if (d > 0.3) { console.log(`${basename(f)}: вид изменился на ${d.toFixed(2)} % площади`); bad++; }
    }
  }
} finally { await b.close(); }
let out = "";
try { out = execFileSync("docker", ["run", "--rm", "--network", "none", "-v", `${dir}:/data`, "verapdf/cli", "-f", "2b", "--format", "json", "/data"], { encoding: "utf8", maxBuffer: 1e8, env: { ...process.env, MSYS_NO_PATHCONV: "1" }, stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { out = e.stdout ?? ""; if (!out) throw e; }
for (const j of JSON.parse(out).report.jobs) {
  const v = [j.validationResult].flat()[0], ok = v?.compliant;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "ПЛОХО"} ${basename(j.itemDetails.name)}`);
  for (const s of v?.details?.ruleSummaries ?? []) if (s.failedChecks) console.log(`      ${s.clause}-${s.testNumber} ×${s.failedChecks}: ${s.description.slice(0, 170)}\n        ${(s.checks?.[0]?.context ?? "").slice(-140)}`);
  if (!v) console.log("      ", JSON.stringify(j.taskException ?? j).slice(0, 300));
}
rmSync(dir, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
