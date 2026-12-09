// Обновление по кнопке в настоящей программе (Windows). Ставит программу установщиком, затем:
// 1) папка с подписью чужим ключом — «Проверить сейчас» пишет, что подпись не совпала, обновления нет;
// 2) папка с подписанным latest.json «версии 9.9.9» (внутри тот же установщик) — плашка и «Обновить»:
//    программа закрывается, установщик ставит и снова открывает её, ярлык на рабочем столе — как был.
// Нужен ключ подписи scripts/update-key.txt — тот, из которого собрана программа.
// Запуск: node tests/app-update.mjs ["путь к Lumen PDF Setup <версия>.exe"]
import puppeteer from "puppeteer-core";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { writeManifest } from "../scripts/update-manifest.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const version = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8")).version;
const setup = process.argv[2] || join(root, "dist-setup", `Lumen PDF Setup ${version}.exe`);
const installed = join(process.env.LOCALAPPDATA, "Programs", "Lumen PDF", "Lumen PDF.exe");
const desktopLink = join(execFileSync("powershell", ["-NoProfile", "-Command", "[Environment]::GetFolderPath('Desktop')"]).toString().trim(), "Lumen PDF.lnk");
const shots = join(root, "tests", "shots");
const port = 9351;
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const kill = () => { try { execFileSync("taskkill", ["/F", "/IM", "Lumen PDF.exe"], { stdio: "ignore" }); } catch { /* не запущена */ } };

function folder(key, ver) {
  const dir = mkdtempSync(join(tmpdir(), "lumen-upd-"));
  copyFileSync(setup, join(dir, basename(setup)));
  writeManifest(dir, { windows: basename(setup) }, key, { version: ver, date: "2026-12-09", notes: "Проверка обновления\n- строка 2" });
  return dir;
}

async function connect(timeout = 30000) {
  for (let t = 0; t < timeout; t += 500) {
    const b = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }).catch(() => null);
    if (b) {
      const [page] = await b.pages();
      await page.waitForFunction(() => window.__TAURI_INTERNALS__ && document.getElementById("updCheck"), { timeout: 20000 });
      return { b, page };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("окно программы не появилось");
}
const start = (source) => spawn(installed, [], { env: { ...process.env, LUMEN_UPDATE_SOURCE: source, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }, detached: true, stdio: "ignore" }).unref();
async function manualCheck(page) {
  await page.click("#settingsBtn");
  await page.waitForSelector("#settingsMenu:not([hidden])");
  await page.click('#settingsMenu [data-sec="update"]');
  await page.waitForSelector('#settingsDlg[open] section[data-sec="update"]:not([hidden])');
  await page.click("#updCheck");
  await page.waitForFunction(() => !document.getElementById("updVerdict").hidden, { timeout: 20000 });
  return page.$eval("#updVerdict", (v) => ({ cls: v.className, text: v.textContent }));
}

let failed = false;
const step = async (name, fn) => {
  process.stdout.write(`• ${name} … `);
  try { await fn(); console.log("ok"); } catch (e) { failed = true; console.log("FAIL\n", e); }
};
assert.ok(existsSync(setup), `нет установщика ${setup}`);
const key = createPrivateKey(readFileSync(join(root, "scripts", "update-key.txt"), "utf8"));
kill();
execFileSync(setup, ["--quiet"]);
const hadDesktop = existsSync(desktopLink);
const bad = folder(generateKeyPairSync("ed25519").privateKey, "9.9.9");
const good = folder(key, "9.9.9");

await step("подпись чужим ключом — обновление не предлагается", async () => {
  start(bad);
  const { b, page } = await connect();
  const v = await manualCheck(page);
  assert.match(v.cls, /bad/);
  assert.match(v.text, /Подпись обновления не совпала/);
  assert.equal(await page.$eval("#updatePill", (e) => e.hidden), true, "плашка обновления показана для чужой подписи");
  b.disconnect();
  kill();
  await new Promise((r) => setTimeout(r, 1500));
});

await step("своя подпись — «Обновить» ставит и перезапускает программу", async () => {
  start(good);
  const { b, page } = await connect();
  page.on("dialog", (d) => d.accept());
  const v = await manualCheck(page);
  assert.match(v.text, /Доступна версия 9\.9\.9/);
  assert.equal(await page.$eval("#updatePill", (e) => e.hidden), false, "нет плашки «Доступна версия»");
  await page.keyboard.press("Escape");
  await page.click("#updateNotes");
  await page.waitForSelector("#updateDlg[open]");
  assert.match(await page.$eval("#updDlgNotes", (e) => e.textContent), /Проверка обновления\n- строка 2/);
  await page.screenshot({ path: join(shots, "app-update-notes.png") });
  const closed = new Promise((r) => b.once("disconnected", r));
  await page.click("#updDlgGo");
  await Promise.race([closed, new Promise((_, no) => setTimeout(() => no(new Error("программа не закрылась для обновления")), 60000))]);
  // установщик ждёт закрытия, ставит и запускает программу снова (с теми же переменными среды)
  await new Promise((r) => setTimeout(r, 2000));
  const again = await connect(90000);
  assert.equal(await again.page.$eval("#appVersion", (e) => e.textContent), version);
  await again.page.screenshot({ path: join(shots, "app-update-after.png") });
  again.b.disconnect();
  assert.equal(sha(installed), sha(join(root, "src-tauri", "target", "release", "Lumen PDF.exe")), "установлена не та программа");
  assert.equal(existsSync(desktopLink), hadDesktop, "ярлык на рабочем столе изменился");
});

kill();
for (const d of [bad, good]) rmSync(d, { recursive: true, force: true });
console.log(failed ? "\nЕсть ошибки" : "\nВсё прошло");
process.exitCode = failed ? 1 : 0;
