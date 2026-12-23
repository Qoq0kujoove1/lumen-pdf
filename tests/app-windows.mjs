// Функции 0.5.0 и 0.6.0 в настоящей программе (Windows): вкладка в отдельное окно (правка не теряется и пишется в файл),
// файл извне открывается только в одном окне, политики IT закрывают настройки,
// подпись проверяет Windows.
// Запуск: node tests/app-windows.mjs ["путь к Lumen PDF.exe"]. Открытую программу тест закрывает — сохраните документы.
import puppeteer from "puppeteer-core";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.argv[2] || join(root, "src-tauri", "target", "release", "Lumen PDF.exe");
const port = 9363;
const dir = mkdtempSync(join(tmpdir(), "lumen-windows-"));
const first = join(dir, "Договор.pdf"), second = join(dir, "Книга.pdf");
copyFileSync(join(root, "tests/fixtures/ru-text.pdf"), first);
copyFileSync(join(root, "tests/fixtures/book.pdf"), second);
const kill = () => { try { execFileSync("taskkill", ["/F", "/IM", "Lumen PDF.exe"], { stdio: "ignore" }); } catch { /* не запущена */ } };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` };
const start = (args) => spawn(exe, args, { env, detached: true, stdio: "ignore" }).unref();

async function connect() {
  for (let i = 0; i < 60; i++) {
    await pause(500);
    const b = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }).catch(() => null);
    if (b && (await b.pages()).length) return b;
  }
  throw new Error("окно программы не появилось");
}
const title = (page, t) => page.waitForFunction((x) => document.getElementById("docTitle")?.textContent === x && document.getElementById("busy").hidden, { timeout: 20000 }, t);

let failed = false, b, main, own = null;
const step = async (name, fn) => {
  process.stdout.write(`• ${name} … `);
  try { await fn(); console.log("ok"); } catch (e) { failed = true; console.log("FAIL\n", e); }
};
kill();
try {
  start([first]);
  b = await connect();
  [main] = await b.pages();
  await title(main, "Договор.pdf");
  own = await main.evaluate(() => localStorage.getItem("as-pdf.settings"));
  let win;

  await step("вкладка с правкой переезжает в отдельное окно", async () => {
    await main.waitForSelector(".thumb[data-i='0']");
    await main.click(".thumb[data-i='0']");
    await main.click("#pgRotR");
    await main.waitForFunction(() => document.getElementById("busy").hidden && !document.getElementById("undo").disabled, { timeout: 15000 });
    await main.click("#exportBtn");
    await main.click('[data-export="window"]');
    for (let i = 0; i < 40 && !win; i++) { await pause(500); win = (await b.pages()).find((p) => p.url().includes("handoff=")); }
    assert.ok(win, "новое окно не появилось");
    await title(win, "Договор.pdf");
    await main.waitForFunction(() => !document.getElementById("empty").hidden, { timeout: 10000 });
  });

  await step("правка из переехавшей вкладки сохраняется в файл", async () => {
    let angle = 0;
    for (let i = 0; i < 40 && angle !== 90; i++) { await pause(500); angle = (await PDFDocument.load(readFileSync(first)).catch(() => null))?.getPage(0).getRotation().angle ?? 0; }
    assert.equal(angle, 90, "поворот страницы не попал в файл на диске");
  });

  await step("файл извне открывается только в главном окне", async () => {
    start([second]);
    await title(main, "Книга.pdf");
    await pause(1500);
    assert.equal(await win.$eval("#docTitle", (e) => e.textContent), "Договор.pdf");
    assert.equal(await win.$$eval("#tabList .tab", (t) => t.length), 1);
  });

  await step("обновление не закрывает другие окна", async () => {
    const err = await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("update_install").then(() => "", String));
    assert.match(err, /закройте остальные окна/);
  });

  await step("электронную подпись проверяет Windows", async () => {
    const pdf = readFileSync(join(root, "tests/fixtures/signed.pdf"));
    const [a, b2, c, d] = pdf.toString("latin1").match(/ByteRange \[ ?(\d+) (\d+) (\d+) (\d+)/).slice(1).map(Number);
    let sig = Buffer.from(pdf.subarray(b2 + 1, c - 1).toString("latin1"), "hex");
    sig = sig.subarray(0, 4 + sig.readUInt16BE(2));
    const ask = (data) => main.evaluate(async (s, x) => {
      const raw = (t) => Uint8Array.from(atob(t), (ch) => ch.charCodeAt(0));
      const [sg, dt] = [raw(s), raw(x)], body = new Uint8Array(4 + sg.length + dt.length);
      new DataView(body.buffer).setUint32(0, sg.length, true);
      body.set(sg, 4); body.set(dt, 4 + sg.length);
      return window.__TAURI_INTERNALS__.invoke("verify_signature", body, { headers: { "x-time": "" } });
    }, sig.toString("base64"), data.toString("base64"));
    const data = Buffer.concat([pdf.subarray(a, a + b2), pdf.subarray(c, c + d)]);
    const good = await ask(data);
    assert.deepEqual([good.signature, good.trust], ["ok", "untrusted_root"]);
    data[300] ^= 1;
    assert.equal((await ask(data)).signature, "bad");
  });

  await step("политики: заданное администратором закрыто от правки", async () => {
    const key = "HKCU\\Software\\Policies\\Lumen PDF";
    try { execFileSync("reg", ["query", key], { stdio: "ignore" }); console.log("(на компьютере уже есть политики — не трогаю)"); return; } catch { /* нет — создаём свои */ }
    try {
      execFileSync("reg", ["add", key, "/v", "AutoSave", "/t", "REG_DWORD", "/d", "0", "/f"], { stdio: "ignore" });
    } catch { console.log("(нет прав на раздел политик — чтение проверяет cargo test)"); return; }
    try {
      execFileSync("reg", ["add", key, "/v", "RememberSignature", "/t", "REG_DWORD", "/d", "0", "/f"], { stdio: "ignore" });
      const p = await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("policies"));
      assert.equal(p.autosave, false);
      assert.equal(p.remember_signature, false);
    } finally { execFileSync("reg", ["delete", key, "/f"], { stdio: "ignore" }); }
  });
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  // настройки пользователя этого компьютера — как были
  if (main && own) await main.evaluate((v) => localStorage.setItem("as-pdf.settings", v), own).catch(() => {});
  b?.disconnect();
  await pause(500);
  kill();
  await pause(1000);
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? "\nЕсть ошибки" : "\nВсё прошло");
process.exitCode = failed ? 1 : 0;
