// Автосохранение в настоящей программе: правка уходит в файл на диске сама, исходник — в «Резервные копии».
// Запуск: node tests/app-autosave.mjs ["путь к Lumen PDF.exe"] (по умолчанию — сборка src-tauri/target/release)
import puppeteer from "puppeteer-core";
import { PDFDocument } from "pdf-lib";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";

const exe = process.argv[2] || fileURLToPath(new URL("../src-tauri/target/release/Lumen PDF.exe", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "lumen-autosave-"));
const stem = `autosave-${Date.now()}`;
const pdf = join(dir, `${stem}.pdf`);
copyFileSync(fileURLToPath(new URL("./fixtures/ru-text.pdf", import.meta.url)), pdf);
const backups = join(process.env.APPDATA, "app.lumen.pdf", "Резервные копии");
const port = 9334;
const app = spawn(exe, [pdf], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
const rotation = async () => (await PDFDocument.load(readFileSync(pdf))).getPage(0).getRotation().angle;
let browser, failed = false;
try {
  for (let i = 0; i < 60 && !browser; i++) {
    await new Promise((r) => setTimeout(r, 500));
    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }).catch(() => null);
  }
  assert.ok(browser, "окно программы не появилось");
  const [page] = await browser.pages();
  await page.waitForFunction((n) => document.getElementById("docTitle")?.textContent === n, { timeout: 20000 }, `${stem}.pdf`);
  await page.waitForSelector(".thumb[data-i='0']", { timeout: 20000 });
  assert.equal(await rotation(), 0);
  await page.click(".thumb[data-i='0']");
  await page.click("#pgRotR");
  // без нажатия «Сохранить»: через несколько секунд файл на диске уже повёрнут
  for (let i = 0; i < 60 && (await rotation().catch(() => 0)) !== 90; i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal(await rotation(), 90, "файл на диске не сохранился сам");
  await page.waitForFunction(() => /сохранено в \d\d:\d\d/.test(document.getElementById("docInfo").textContent), { timeout: 5000 });
  assert.ok(!(await page.$("#tabList .tab.on .dot")), "после автосохранения осталась отметка «не сохранено»");
  const copies = existsSync(backups) ? readdirSync(backups).filter((f) => f.startsWith(stem)) : [];
  assert.equal(copies.length, 1, "исходник не попал в «Резервные копии»");
  assert.equal((await PDFDocument.load(readFileSync(join(backups, copies[0])))).getPage(0).getRotation().angle, 0, "в копии должна быть исходная версия");
  // вторая правка — копия не плодится (исходник откладывается один раз за запуск)
  await page.click(".thumb[data-i='0']");
  await page.click("#pgRotR");
  for (let i = 0; i < 60 && (await rotation().catch(() => 0)) !== 180; i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal(await rotation(), 180);
  assert.equal(readdirSync(backups).filter((f) => f.startsWith(stem)).length, 1);
  await page.screenshot({ path: fileURLToPath(new URL("./shots/app-autosave.png", import.meta.url)) });
  for (const f of readdirSync(backups).filter((f) => f.startsWith(stem))) rmSync(join(backups, f));
  console.log("Автосохранение в программе работает");
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  browser?.disconnect();
  app.kill();
  await new Promise((r) => setTimeout(r, 500));
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
