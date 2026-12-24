// Настольные функции 0.4.0 в настоящей программе (Windows):
// имя из учётной записи по умолчанию, шифрование подписи и черновиков (DPAPI), отчёт об ошибке в папку и в файл,
// замазанный документ после записи на диск не остаётся в «Резервных копиях».
// Запуск: node tests/app-extras.mjs ["путь к Lumen PDF.exe"] (по умолчанию — сборка src-tauri/target/release)
import puppeteer from "puppeteer-core";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.argv[2] || join(root, "src-tauri", "target", "release", "Lumen PDF.exe");
const port = 9361;
const dir = mkdtempSync(join(tmpdir(), "lumen-extras-"));
const pdf = join(dir, "Договор для замазывания.pdf");
copyFileSync(join(root, "tests", "fixtures", "ru-text.pdf"), pdf);
const reports = join(dir, "Отчёты");
execFileSync("cmd", ["/c", "mkdir", reports]);
const reg = (args) => { try { execFileSync("reg", args, { stdio: "ignore" }); } catch { /* нет значения */ } };
const kill = () => { try { execFileSync("taskkill", ["/F", "/IM", "Lumen PDF.exe"], { stdio: "ignore" }); } catch { /* не запущена */ } };

async function run(args, fn) {
  kill();
  spawn(exe, args, { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }, detached: true, stdio: "ignore" }).unref();
  let b;
  for (let i = 0; i < 60 && !b; i++) {
    await new Promise((r) => setTimeout(r, 500));
    b = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }).catch(() => null);
  }
  assert.ok(b, "окно программы не появилось");
  const [page] = await b.pages();
  await page.waitForFunction(() => window.__TAURI_INTERNALS__ && document.getElementById("bugSend"), { timeout: 20000 });
  page.on("dialog", (d) => d.accept());
  try { await fn(page); } finally { b.disconnect(); kill(); await new Promise((r) => setTimeout(r, 1000)); }
}
const invoke = (page, cmd, args) => page.evaluate((c, a) => window.__TAURI_INTERNALS__.invoke(c, a), cmd, args);

let failed = false;
const step = async (name, fn) => {
  process.stdout.write(`• ${name} … `);
  try { await fn(); console.log("ok"); } catch (e) { failed = true; console.log("FAIL\n", e); }
};

let saved = null;
await step("имя из учётной записи — по умолчанию в штампах и комментариях", () => run([], async (page) => {
  saved = await page.evaluate(() => ({ s: localStorage.getItem("as-pdf.settings"), sign: localStorage.getItem("as-pdf.signature") }));
  const name = await invoke(page, "user_name");
  assert.ok(name.length > 1, `пустое имя: ${name}`);
  await page.evaluate(() => { const s = JSON.parse(localStorage.getItem("as-pdf.settings") || "{}"); s.author = ""; localStorage.setItem("as-pdf.settings", JSON.stringify(s)); });
  await page.reload();
  await page.waitForFunction((n) => JSON.parse(localStorage.getItem("as-pdf.settings") || "{}").author === n, { timeout: 10000 }, name);
  console.log(`(${name})`);
}));

await step("подписание: список сертификатов Windows, окно, неизвестный сертификат — отказ", () => run([pdf], async (page) => {
  const certs = await invoke(page, "sign_certs");
  assert.ok(Array.isArray(certs), "список сертификатов не получен");
  await page.waitForFunction(() => document.querySelector(".page .textLayer span"), { timeout: 20000 });
  assert.equal(await page.evaluate(() => document.getElementById("esignItem").hidden), false, "пункт меню скрыт");
  await page.evaluate(() => document.getElementById("esignItem").click());
  await page.waitForFunction(() => document.getElementById("esignDlg").open, { timeout: 15000 });
  const [options, off] = await page.evaluate(() => [document.getElementById("esCert").options.length, document.getElementById("esGo").disabled]);
  assert.ok(certs.length ? options === certs.length : off, "без сертификатов кнопка «Подписать» должна быть недоступна");
  const err = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("sign_data", new Uint8Array([1, 2, 3]), { headers: { "x-cert": "00" } }).then(() => null, String));
  assert.ok(err, "подпись несуществующим сертификатом не отклонена");
  console.log(`(сертификатов: ${certs.length}; ${err})`);
}));

await step("подпись и черновики зашифрованы ключом учётной записи", () => run([], async (page) => {
  // подпись, запомненная прежней версией открытым текстом, — при запуске шифруется на месте
  await page.evaluate(() => localStorage.setItem("as-pdf.signature", "data:image/png;base64,iVBORw0KGgo="));
  await page.reload();
  await page.waitForFunction(() => localStorage.getItem("as-pdf.signature")?.startsWith("dpapi:"), { timeout: 10000 });
  // черновик: автосохранение выключено — правка уходит в черновик IndexedDB
  await page.evaluate(() => { const s = JSON.parse(localStorage.getItem("as-pdf.settings") || "{}"); s.autosave = false; localStorage.setItem("as-pdf.settings", JSON.stringify(s)); });
  await page.reload();
  await page.waitForFunction(() => window.__TAURI_INTERNALS__ && document.getElementById("pgRotR"), { timeout: 20000 });
  const input = await page.$("#fileInput");
  await input.uploadFile(join(root, "tests", "fixtures", "form.pdf"));
  await page.waitForSelector(".thumb[data-i='0']", { timeout: 20000 });
  await page.click(".thumb[data-i='0']");
  await page.click("#pgRotR");
  const draft = await page.waitForFunction(() => new Promise((ok) => {
    const r = indexedDB.open("as-pdf.drafts");
    r.onsuccess = () => {
      const q = r.result.transaction("drafts").objectStore("drafts").getAll();
      q.onsuccess = () => { const d = q.result.find((x) => x.name === "form.pdf"); ok(d ? { enc: d.enc, head: String.fromCharCode(...new Uint8Array(d.bytes).slice(0, 4)) } : null); };
    };
  }), { timeout: 20000, polling: 1000 });
  const d = await draft.jsonValue();
  assert.equal(d.enc, true, "черновик не зашифрован");
  assert.notEqual(d.head, "%PDF", "в черновике открытый PDF");
}));

await step("отчёт об ошибке: в папку отчётов IT и текстом", () => run([], async (page) => {
  reg(["add", "HKCU\\Software\\Lumen PDF", "/v", "ReportDir", "/d", reports, "/f"]);
  const how = await invoke(page, "report_error", { message: "Проверка отчёта", errors: ["12:00 ошибка"] });
  assert.equal(how, "folder");
  const files = readdirSync(reports);
  assert.equal(files.length, 1, "отчёт не появился в папке");
  const text = readFileSync(join(reports, files[0]), "utf8");
  assert.match(text, /Lumen PDF — отчёт об ошибке/);
  assert.match(text, /Проверка отчёта/);
  assert.match(text, /- 12:00 ошибка/);
  const preview = await invoke(page, "report_preview", { message: "x", errors: [] });
  assert.match(preview, /Пользователь: .+/);
}));
reg(["delete", "HKCU\\Software\\Lumen PDF", "/v", "ReportDir", "/f"]);

await step("замазанный файл не остаётся в «Резервных копиях»", () => run([pdf], async (page) => {
  await page.evaluate(() => { const s = JSON.parse(localStorage.getItem("as-pdf.settings") || "{}"); s.autosave = true; localStorage.setItem("as-pdf.settings", JSON.stringify(s)); });
  await page.reload();
  await page.waitForFunction(() => document.getElementById("docTitle")?.textContent?.startsWith("Договор"), { timeout: 20000 });
  await page.waitForSelector(".page .textLayer span", { timeout: 20000 });
  // правка → автосохранение: перед первой записью Rust кладёт исходник в «Резервные копии»
  await page.click(".thumb[data-i='0']");
  await page.click("#pgRotR");
  const versions = () => invoke(page, "file_versions", { id: 0 }).then((v) => v.length);
  await page.waitForFunction(() => document.getElementById("docInfo").textContent.includes("сохранено"), { timeout: 20000 });
  assert.ok((await versions()) >= 1, "нет прежней версии до замазывания");
  // отменённое замазывание прежние версии не трогает
  await page.click('[data-tool="redact"]');
  await page.type("#redactQuery", "французских");
  await page.click("#redactFind");
  await page.waitForFunction(() => /на \d+ стр/.test(document.getElementById("redactCount").textContent));
  await page.click("#redactApply");
  await page.waitForSelector("#busyCancel:not([hidden])", { timeout: 20000 });
  await page.click("#busyCancel");
  await page.waitForFunction(() => document.getElementById("busy").hidden, { timeout: 60000 });
  assert.match(await page.$eval("#redactCount", (e) => e.textContent), /на \d+ стр/, "после отмены пропали отметки");
  await page.click(".thumb[data-i='0']");
  await page.click("#pgRotR");
  await page.waitForFunction(() => document.getElementById("docInfo").textContent.includes("несохранённые"), { timeout: 20000 });
  await page.waitForFunction(() => document.getElementById("docInfo").textContent.includes("сохранено в"), { timeout: 20000 });
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok((await versions()) >= 1, "отменённое замазывание удалило прежние версии");
  await page.$eval("#redactQuery", (e) => (e.value = ""));
  // замазать слово
  await page.evaluate(() => document.querySelector('[data-tool="redact"]').classList.contains("on") || document.querySelector('[data-tool="redact"]').click());
  await page.type("#redactQuery", "французских");
  await page.click("#redactFind");
  await page.waitForFunction(() => /на \d+ стр/.test(document.getElementById("redactCount").textContent));
  await page.click("#redactApply");
  // программа сперва узнаёт о закладках и вложениях: ждём начала работы, иначе увидим «сохранено» от прошлой правки
  await page.waitForFunction(() => !document.getElementById("busy").hidden, { timeout: 20000 });
  await page.waitForFunction(() => document.getElementById("busy").hidden && document.getElementById("docInfo").textContent.includes("сохранено"), { timeout: 240000, polling: 500 });
  await page.waitForFunction(() => new Promise((ok) => window.__TAURI_INTERNALS__.invoke("file_versions", { id: 0 }).then((v) => ok(v.length === 0))), { timeout: 20000, polling: 500 });
  assert.ok(!/французских/.test(readFileSync(pdf, "latin1")), "в файле на диске осталось слово");
}));

// вернуть настройки и подпись пользователя этого компьютера
if (saved) await run([], async (page) => {
  await page.evaluate((v) => {
    if (v.s) localStorage.setItem("as-pdf.settings", v.s); else localStorage.removeItem("as-pdf.settings");
    if (v.sign) localStorage.setItem("as-pdf.signature", v.sign); else localStorage.removeItem("as-pdf.signature");
  }, saved);
});
rmSync(dir, { recursive: true, force: true });
console.log(failed ? "\nЕсть ошибки" : "\nВсё прошло");
process.exitCode = failed ? 1 : 0;
