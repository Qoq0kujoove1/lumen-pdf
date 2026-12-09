// Самопроверка в настоящей программе: собранная (запечатанная) — проходит и открывает файл; та же программа
// с одним дописанным в конец байтом — окно закрыто плашкой, файлы не читаются.
// Запуск: node tests/app-integrity.mjs ["путь к Lumen PDF.exe"] (по умолчанию — сборка src-tauri/target/release)
import puppeteer from "puppeteer-core";
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const exe = process.argv[2] || fileURLToPath(new URL("../src-tauri/target/release/Lumen PDF.exe", import.meta.url));
const pdf = fileURLToPath(new URL("./fixtures/ru-text.pdf", import.meta.url));
const shots = fileURLToPath(new URL("./shots/", import.meta.url));

async function run(path, port, check) {
  const app = spawn(path, [pdf], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  let browser;
  try {
    for (let i = 0; i < 60 && !browser; i++) {
      await new Promise((r) => setTimeout(r, 500));
      browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }).catch(() => null);
    }
    assert.ok(browser, "окно программы не появилось");
    const [page] = await browser.pages();
    await page.waitForFunction(() => window.__TAURI_INTERNALS__ && document.getElementById("lockDlg"), { timeout: 20000 });
    await check(page);
  } finally {
    browser?.disconnect();
    app.kill();
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const status = (page) => page.evaluate(() => window.__TAURI_INTERNALS__.invoke("integrity_status"));
const settled = async (page) => {
  for (let i = 0; i < 40; i++) {
    const s = await status(page);
    if (s.state !== "pending") return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("самопроверка не закончилась за 10 с");
};

let failed = false;
const step = async (name, fn) => {
  process.stdout.write(`• ${name} … `);
  try { await fn(); console.log("ok"); } catch (e) { failed = true; console.log("FAIL\n", e); }
};

await step("собранная программа проходит самопроверку", () => run(exe, 9341, async (page) => {
  await page.waitForFunction(() => document.getElementById("docTitle")?.textContent === "ru-text.pdf", { timeout: 20000 });
  const s = await settled(page);
  assert.equal(s.state, "ok", JSON.stringify(s));
  assert.equal(await page.$eval("#lockDlg", (d) => d.open), false, "плашка блокировки открыта у целой программы");
}));

const dir = mkdtempSync(join(tmpdir(), "lumen-integrity-"));
const copy = join(dir, "Lumen PDF.exe");
copyFileSync(exe, copy);
appendFileSync(copy, Buffer.from([0x42])); // программа работает, но файл уже не тот

await step("изменённая программа блокируется", () => run(copy, 9342, async (page) => {
  const s = await settled(page);
  assert.equal(s.state, "bad", JSON.stringify(s));
  await page.waitForSelector("#lockDlg[open]", { timeout: 5000 });
  // документ из командной строки не успел открыться: первое чтение файла ждёт результата проверки
  assert.notEqual(await page.$eval("#docTitle", (e) => e.textContent), "ru-text.pdf", "документ открылся в изменённой программе");
  assert.match(await page.$eval("#lockInfo", (e) => e.textContent), /Отпечаток сборки: [0-9A-F]{64}\nОтпечаток сейчас: [0-9A-F]{64}/);
  await page.screenshot({ path: join(shots, "app-integrity-lock.png") });
  // Escape не закрывает, файлы не читаются
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await page.$eval("#lockDlg", (d) => d.open), true, "плашку закрыли клавишей Escape");
  const err = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("read_file", { id: 0 }).then(() => "", (e) => String(e)));
  assert.match(err, /заблокирована/);
}));
rmSync(dir, { recursive: true, force: true });
console.log(failed ? "\nЕсть ошибки" : "\nВсё прошло");
process.exitCode = failed ? 1 : 0;
