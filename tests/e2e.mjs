// Сквозная проверка в настоящем Chrome: открыть, копировать текст, страницы, пометки, подпись, формы, экспорт.
// Запуск: npm run dev (в другом окне), затем node tests/e2e.mjs [адрес]. Скриншоты — в SHOTS (по умолчанию tests/shots).
import puppeteer from "puppeteer-core";
import { PDFDocument, PDFHexString, PDFName, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";

const URL_ = process.argv[2] || "http://localhost:5180/";
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const fx = (n) => fileURLToPath(new URL(`./fixtures/${n}`, import.meta.url));
const SHOTS = process.env.SHOTS || fileURLToPath(new URL("./shots/", import.meta.url));
mkdirSync(SHOTS, { recursive: true });

// тяжёлый файл для проверки сжатия в git не лежит — создаём тестовые файлы, если его нет
if (!existsSync(fileURLToPath(new URL("./fixtures/heavy.pdf", import.meta.url)))) execFileSync(process.execPath, [fileURLToPath(new URL("./make-fixtures.mjs", import.meta.url))], { stdio: "inherit" });

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1440,900"] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("dialog", (d) => d.accept()); // «уйти со страницы с несохранёнными изменениями?» при перезагрузке
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
// Вместо системного диалога «Сохранить как» складываем файл в window.__saved.
await page.evaluateOnNewDocument(() => {
  window.showSaveFilePicker = async ({ suggestedName }) => ({
    createWritable: async () => ({
      write: async (blob) => { const b = new Uint8Array(await blob.arrayBuffer()); window.__saved = { name: suggestedName, bytes: Array.from(b) }; },
      close: async () => {},
    }),
  });
  window.confirm = () => true;
  const show = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () { (window.__dlg ||= []).push(this.id + " " + new Error().stack); return show.call(this); };
});

// ONLY=часть_названия node tests/e2e.mjs — только подходящие шаги (каждый шаг сам открывает свой файл)
// PART=2/3 — вторая треть шагов: три запуска рядом заканчивают втрое быстрее
const [part, parts] = (process.env.PART || "1/1").split("/").map(Number);
const STEPS = readFileSync(fileURLToPath(import.meta.url), "utf8").match(/^ {2}await step\(/gm).length;
let stepNo = 0;
const step = async (name, fn) => {
  if (Math.floor((stepNo++ * parts) / STEPS) !== part - 1) return;
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  process.stdout.write(`• ${name} … `);
  await fn();
  console.log("ok");
};
const shot = (n) => page.screenshot({ path: `${SHOTS}/${n}.png` });
const saved = async () => {
  await page.waitForFunction(() => window.__saved, { timeout: 20000 });
  const s = await page.evaluate(() => { const s = window.__saved; window.__saved = null; return s; });
  return { name: s.name, bytes: Uint8Array.from(s.bytes) };
};
/** Экспорт всех страниц в .txt через окно «Экспорт». */
const exportTxt = async () => {
  await page.click("#exportBtn");
  await page.click('[data-export="export"]');
  await page.waitForSelector("#exportDlg[open]");
  await page.click('.fmt[data-v="txt"]');
  await page.click('#exportPages [data-v="all"]');
  await page.click("#exportGo");
};
/** Шестерёнка → раздел настроек (look, view, sign, auth, bug). */
const openSet = async (sec) => {
  await page.click("#settingsBtn");
  await page.waitForSelector("#settingsMenu:not([hidden])");
  await page.click(`#settingsMenu [data-sec="${sec}"]`);
  await page.waitForSelector(`#settingsDlg[open] section[data-sec="${sec}"]:not([hidden])`);
};
const closeSet = async () => {
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector("#settingsDlg[open]"));
};
const open = async (file) => {
  const input = await page.$("#fileInput");
  await input.evaluate((e) => (e.value = "")); // тот же файл второй раз — иначе браузер не пришлёт change
  await input.uploadFile(fx(file));
  // ждём именно новый документ: страницы прежнего ещё на экране, пока новый грузится
  await page.waitForFunction((f) => document.getElementById("docTitle").textContent === f && document.getElementById("busy").hidden, { timeout: 20000 }, file);
  await page.waitForSelector(".page .textLayer span", { timeout: 20000 });
  await new Promise((r) => setTimeout(r, 300));
};
const pagesCount = () => page.$$eval(".pdfViewer .page", (p) => p.length);

let failed = false;
try {
  await page.goto(URL_, { waitUntil: "networkidle0", timeout: 120000 }); // первый заход: дев-сервер ещё собирает зависимости
  await step("пустой экран", async () => {
    assert.ok(await page.$eval("#empty", (e) => !e.hidden));
    // карточка по центру рабочей области, а не прижата к панели (было: область 141 px из-за скрытых вкладок)
    const lay = await page.evaluate(() => {
      const st = document.querySelector(".stage").getBoundingClientRect(), c = document.querySelector(".empty-card").getBoundingClientRect();
      return { stageH: st.height, winH: innerHeight, top: c.top - st.top, bottom: st.bottom - c.bottom };
    });
    assert.ok(lay.stageH > lay.winH - 120, `рабочая область ${lay.stageH} из ${lay.winH}`);
    assert.ok(lay.top > 40 && Math.abs(lay.top - lay.bottom) < 200, JSON.stringify(lay));
    // без документа инструменты не молчат
    await page.click('[data-tool="ink"]');
    await page.waitForFunction(() => document.getElementById("toast").textContent.startsWith("Сначала откройте PDF"));
    await shot("01-empty");
  });

  await step("открыть PDF с русским текстом", async () => {
    await open("ru-text.pdf");
    assert.equal(await page.$eval("#docTitle", (e) => e.textContent), "ru-text.pdf");
    assert.ok((await pagesCount()) >= 3);
    await page.waitForSelector(".thumb img");
    await shot("02-open");
  });

  await step("копирование текста без «стрелочек»", async () => {
    const text = await page.evaluate(() => {
      const layer = document.querySelector(".page[data-page-number='1'] .textLayer");
      const r = document.createRange();
      r.selectNodeContents(layer);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      return getSelection().toString();
    });
    assert.match(text, /Договор поставки № 42/);
    assert.match(text, /Съешь же ещё этих мягких французских булок/);
    assert.ok(!/[\uFFFD\u2190-\u21FF]/.test(text), "в тексте есть символы-заглушки или стрелки");
  });

  await step("поиск", async () => {
    await page.keyboard.down("Control"); await page.keyboard.press("f"); await page.keyboard.up("Control");
    await page.type("#findInput", "приложение");
    await page.waitForFunction(() => /из\s+\d+/.test(document.getElementById("findCount").textContent), { timeout: 10000 });
    await shot("03-find");
    await page.keyboard.press("Escape");
  });

  const n0 = await pagesCount();
  await step("повернуть, удалить страницу и отменить", async () => {
    await page.click(".thumb[data-i='0']");
    const w0 = await page.$eval(".page[data-page-number='1']", (p) => p.offsetWidth / p.offsetHeight);
    await page.click("#pgRotR");
    await page.waitForFunction((w) => { const p = document.querySelector(".page[data-page-number='1']"); return p && p.offsetWidth / p.offsetHeight > 1 && w < 1; }, { timeout: 15000 }, w0);
    await page.click(".thumb[data-i='1']");
    await page.click("#pgDelete");
    await page.waitForFunction((n) => document.querySelectorAll(".pdfViewer .page").length === n - 1, { timeout: 15000 }, n0);
    await page.click("#undo");
    await page.waitForFunction((n) => document.querySelectorAll(".pdfViewer .page").length === n, { timeout: 15000 }, n0);
    await page.click("#undo");
    await page.waitForFunction(() => { const p = document.querySelector(".page[data-page-number='1']"); return p && p.offsetWidth / p.offsetHeight < 1; }, { timeout: 15000 });
  });

  await step("рисунок от руки и надпись", async () => {
    await page.click(".thumb[data-i='0']");
    await page.waitForFunction(() => { const r = document.querySelector(".page[data-page-number='1']").getBoundingClientRect(); return r.top > 0 && r.top < 200; });
    await page.evaluate(() => getSelection().removeAllRanges());
    await page.click('[data-tool="ink"]');
    await new Promise((r) => setTimeout(r, 300)); // pdf.js включает режим рисования не мгновенно — человек и не успеет быстрее
    const box = await page.$eval(".page[data-page-number='1']", (p) => { const r = p.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width }; });
    await page.mouse.move(box.x + 120, box.y + 300);
    await page.mouse.down();
    for (let i = 1; i <= 20; i++) await page.mouse.move(box.x + 120 + i * 12, box.y + 300 + Math.sin(i / 2) * 25);
    await page.mouse.up();
    const diag = await page.evaluate(() => ({
      tool: document.querySelector("#tools button.on")?.dataset.tool,
      layer: document.querySelector(".page[data-page-number='1'] .annotationEditorLayer")?.className,
      top: Math.round(document.querySelector(".page[data-page-number='1']").getBoundingClientRect().top),
      ink: document.querySelectorAll(".inkEditor").length,
    }));
    await page.keyboard.press("Escape");
    await page.waitForSelector(".inkEditor", { timeout: 5000 }).catch((e) => { throw new Error(`${e.message} ${JSON.stringify({ box, ...diag })}`); });
    await page.click('[data-tool="freetext"]');
    await page.mouse.click(box.x + 300, box.y + 200);
    await page.waitForSelector(".freeTextEditor .internal", { timeout: 5000 });
    await page.keyboard.type("Согласовано");
    await page.keyboard.press("Escape");
    await page.click('[data-tool="none"]');
    await shot("04-annotations");
  });

  await step("подпись", async () => {
    await page.click("#insertBtn");
    await page.click('[data-insert="sign"]');
    await page.waitForSelector("#signDlg[open]");
    const c = await page.$eval("#signPad", (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
    await page.mouse.move(c.x + 40, c.y + c.h * 0.6);
    await page.mouse.down();
    for (let i = 1; i <= 30; i++) await page.mouse.move(c.x + 40 + i * 14, c.y + c.h * 0.6 + Math.sin(i / 1.5) * 30);
    await page.mouse.up();
    await shot("05-sign-dialog");
    await page.click("#signOk");
    await page.waitForSelector(".stampEditor canvas, .stampEditor img", { timeout: 10000 });
    await shot("06-signed");
  });

  await step("штампы и круглая печать", async () => {
    await openSet("sign");
    await page.type('[data-set="author"]', "Петров П. П.");
    await page.type('[data-set="dept"]', "Бухгалтерия");
    await page.keyboard.press("Escape");
    const before = await page.$$eval(".stampEditor", (e) => e.length);
    for (const id of ["approve", "seal"]) {
      await page.click("#insertBtn");
      await page.click(`[data-insert="stamp:${id}"]`);
      await new Promise((r) => setTimeout(r, 600));
    }
    await page.waitForFunction((n) => document.querySelectorAll(".stampEditor canvas, .stampEditor img").length >= n + 2, { timeout: 10000 }, before);
    await page.keyboard.press("Escape");
    await shot("07-stamps");
  });

  await step("комментарий с автором и список пометок", async () => {
    await page.click('[data-tool="comment"]');
    const pg = await page.$eval(".page[data-page-number='1']", (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width }; });
    await page.mouse.click(pg.x + pg.w * 0.85, pg.y + 120);
    await page.waitForSelector("#commentPop:not([hidden])");
    await page.type("#commentText", "Проверить сумму в п. 3");
    await page.click('#commentPop button.primary');
    await page.waitForSelector(".annotationLayer .textAnnotation", { timeout: 15000 });
    await page.click('#sideTabs [data-pane="notes"]');
    await page.waitForFunction(() => [...document.querySelectorAll(".note")].some((n) => n.textContent.includes("Проверить сумму") && n.textContent.includes("Петров П. П.")), { timeout: 15000 });
    const kinds = await page.$$eval(".note header b", (b) => b.map((x) => x.textContent));
    assert.ok(kinds.includes("Комментарий") && kinds.includes("Рисунок") && kinds.includes("Картинка или штамп"), kinds.join(", "));
    await shot("08-notes");
    const before = kinds.length;
    await page.evaluate(() => [...document.querySelectorAll(".note")].find((n) => n.textContent.includes("Проверить сумму")).querySelector(".del").click());
    await page.waitForFunction((n) => document.querySelectorAll(".note").length === n - 1, { timeout: 15000 }, before);
    await page.click('#sideTabs [data-pane="pages"]');
  });

  await step("сохранить — пометки попадают в файл", async () => {
    await page.click("#saveBtn");
    const s = await saved();
    assert.equal(s.name, "ru-text.pdf");
    const doc = await PDFDocument.load(s.bytes);
    const annots = doc.getPage(0).node.Annots();
    assert.ok(annots && annots.size() >= 5, `пометок на 1-й странице: ${annots?.size() ?? 0}`);
  });

  await step("вкладки: несохранённое не теряется при переключении", async () => {
    assert.equal(await page.$$eval("#tabList .tab", (t) => t.length), 1);
    // рисунок в первой вкладке — изменение не сохранено
    await page.click(".thumb[data-i='0']");
    await page.click('[data-tool="ink"]');
    await new Promise((r) => setTimeout(r, 300));
    const pg = await page.$eval(".page[data-page-number='1']", (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y }; });
    await page.mouse.move(pg.x + 150, pg.y + 600);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(pg.x + 150 + i * 15, pg.y + 600 + (i % 2) * 18);
    await page.mouse.up();
    await page.keyboard.press("Escape");
    const inks = await page.$$eval(".inkEditor, .inkAnnotation", (e) => e.length);
    await open("form.pdf");
    assert.equal(await page.$$eval("#tabList .tab", (t) => t.length), 2);
    assert.ok(await page.$('#tabList .tab:not(.on) .dot'), "у первой вкладки нет отметки «не сохранено»");
    await page.click("#tabList .tab:not(.on)");
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "ru-text.pdf" && document.getElementById("busy").hidden, { timeout: 15000 });
    await page.waitForFunction((n) => document.querySelectorAll(".inkEditor, .inkAnnotation").length >= n, { timeout: 15000 }, inks);
    assert.ok(await page.$("#tabList .tab.on .dot"), "после переключения пропала отметка «не сохранено»");
    await shot("09-tabs");
    await page.click("#tabList .tab:not(.on) .x"); // форма без изменений — закрывается без вопроса
    await page.waitForFunction(() => document.querySelectorAll("#tabList .tab").length === 1);
  });

  await step("экспорт: 12 форматов", async () => {
    await open("ru-text.pdf");
    const dir = `${SHOTS}/export`;
    mkdirSync(dir, { recursive: true });
    const exportAs = async (id, pages = "all") => {
      await page.keyboard.down("Control"); await page.keyboard.press("e"); await page.keyboard.up("Control");
      await page.waitForSelector("#exportDlg[open]");
      await page.click(`.fmt[data-v="${id}"]`);
      await page.click(`#exportPages [data-v="${pages}"]`);
      if (id === "docx") await shot("26-export");
      await page.click("#exportGo");
      const f = await saved();
      writeFileSync(`${dir}/${f.name}`, f.bytes);
      return { ...f, text: new TextDecoder().decode(f.bytes) };
    };
    const has = (f, re) => assert.match(f.text, re, `${f.name}: нет ${re}`);
    const docx = await exportAs("docx");
    assert.equal(docx.name, "ru-text.docx");
    assert.equal(String.fromCharCode(docx.bytes[0], docx.bytes[1]), "PK");
    has(docx, /<w:rFonts w:ascii="Times New Roman"/); // Word с вёрсткой: шрифты как в PDF
    has(await exportAs("odt"), /application\/vnd\.oasis\.opendocument\.text/);
    has(await exportAs("rtf"), /^\{\\rtf1/);
    const html = await exportAs("html");
    has(html, /<span style="[^"]*font:bold [^"]*">Договор поставки № 42<\/span>/); // страницы как в PDF
    has(html, /Абзац 1\. Съешь же ещё этих мягких французских булок/);
    has(await exportAs("md"), /^# Договор поставки № 42/m);
    has(await exportAs("txt"), /Спецификация товара/);
    const csv = await exportAs("csv");
    has(csv, /Цена: 1 250 000 руб\./);
    assert.equal(csv.bytes[0], 0xef, "CSV без BOM — Excel покажет кракозябры");
    const xlsx = await exportAs("xlsx");
    assert.equal(xlsx.name, "ru-text.xlsx");
    const png = await exportAs("png", "current");
    assert.equal(png.name, "ru-text-1.png");
    assert.equal(png.bytes[1], 0x50);
    await exportAs("jpg", "current");
    const webp = await exportAs("webp", "current");
    assert.equal(String.fromCharCode(...webp.bytes.slice(8, 12)), "WEBP");
    const tiff = await exportAs("tiff");
    assert.equal(tiff.name, "ru-text.tiff");
    // открываем Python (Pillow, openpyxl/zipfile): 4 страницы TIFF, лист Excel с числом 1250000, docx/odt читаются
    const out = execFileSync(process.env.PYTHON || "py", [fileURLToPath(new URL("./check-export.py", import.meta.url)), dir], { encoding: "utf8" });
    assert.match(out, /OK/, out);
  });

  await step("форма: заполнить и сохранить", async () => {
    await open("form.pdf");
    await page.waitForSelector(".annotationLayer input[type=text]");
    await page.type(".annotationLayer input[type=text]", "Ivan Petrov");
    await page.click(".annotationLayer input[type=checkbox]");
    await page.click("#saveBtn");
    const s = await saved();
    const form = (await PDFDocument.load(s.bytes)).getForm();
    assert.equal(form.getTextField("name").getText(), "Ivan Petrov");
    assert.equal(form.getCheckBox("agree").isChecked(), true);
  });

  await step("замазывание: текст удаляется из файла", async () => {
    await open("ru-text.pdf");
    await page.click('[data-tool="redact"]');
    await page.type("#redactQuery", "французских");
    await page.click("#redactFind");
    await page.waitForFunction(() => /на \d+ стр/.test(document.getElementById("redactCount").textContent));
    // ещё один прямоугольник мышью — поверх заголовка
    const pg = await page.$eval(".page[data-page-number='1']", (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
    await page.mouse.move(pg.x + pg.w * 0.08, pg.y + pg.h * 0.06);
    await page.mouse.down();
    await page.mouse.move(pg.x + pg.w * 0.66, pg.y + pg.h * 0.115, { steps: 8 });
    await page.mouse.up();
    const boxes = await page.$$eval(".redactBox", (b) => b.length);
    assert.ok(boxes >= 3, `прямоугольников: ${boxes}`);
    await shot("12-redact-marks");
    await page.click("#redactApply");
    await page.waitForSelector("#busyCancel:not([hidden])", { timeout: 10000 });
    await page.waitForFunction(() => document.getElementById("busy").hidden, { timeout: 240000 });
    await page.waitForSelector(".page[data-page-number='1'] .textLayer span", { timeout: 20000 });
    await shot("13-redacted");
    await exportTxt();
    const text = new TextDecoder().decode((await saved()).bytes);
    assert.ok(!/французск/i.test(text), "замазанное слово осталось в тексте файла");
    assert.ok(!/Договор поставки/.test(text), "замазанный заголовок остался в тексте файла");
    assert.match(text, /мягких/, "текст вне замазанного не распознан заново");
    assert.match(text, /Спецификация товара/, "текст на незамазанных страницах пропал");
    // сам файл: исходные страницы не остались внутри «сиротами», структура с текстом удалена
    await page.click("#saveBtn");
    const pdf = await PDFDocument.load((await saved()).bytes);
    const pageObjects = pdf.context.enumerateIndirectObjects().filter(([, o]) => o.get?.(PDFName.of("Type")) === PDFName.of("Page")).length;
    assert.equal(pageObjects, pdf.getPageCount(), "в файле остались старые страницы");
    assert.ok(!pdf.catalog.has(PDFName.of("StructTreeRoot")), "осталась структура документа с текстом");
  });

  await step("замазывание: закладки, вложения и имена меток не выдают замазанное, ссылки работают", async () => {
    const d = await PDFDocument.load(readFileSync(fx("ru-text.pdf"))), c = d.context, N = PDFName.of, T = (s) => PDFHexString.fromText(s);
    const p1 = d.getPage(0), last = d.getPage(d.getPageCount() - 1), secret = "Иванов Секретный";
    const item = c.nextRef(), root = c.register(c.obj({ Type: "Outlines", First: item, Last: item, Count: 1 }));
    c.assign(item, c.obj({ Title: T(secret), Parent: root, Dest: [p1.ref, "Fit"] }));
    d.catalog.set(N("Outlines"), root);
    await d.attach(new TextEncoder().encode(secret), "secret.txt", { description: secret });
    await d.flush(); // вложение появляется в каталоге только при записи
    d.catalog.lookup(N("Names")).set(N("Dests"), c.obj({ Names: [T(secret), [p1.ref, "Fit"]] }));
    const file = c.register(c.obj({ Type: "Filespec", F: "x.txt", UF: T(secret), EF: { F: c.register(c.stream(secret)) } }));
    const link = (extra) => c.register(c.obj({ Type: "Annot", Subtype: "Link", Rect: [50, 50, 90, 70], Border: [0, 0, 0], ...extra }));
    const add = [c.register(c.obj({ Type: "Annot", Subtype: "FileAttachment", Rect: [10, 10, 30, 30], FS: file, Contents: T(secret) })), link({ Dest: T(secret) }), link({ A: { S: "GoTo", D: T(secret) } })];
    last.node.set(N("Annots"), c.obj(add));
    const path = join(SHOTS, "hidden.pdf");
    writeFileSync(path, await d.save());
    await (await page.$("#fileInput")).uploadFile(path);
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "hidden.pdf" && document.getElementById("busy").hidden);
    await page.waitForSelector(".page .textLayer span");
    await page.click('[data-tool="redact"]');
    await page.$eval("#redactQuery", (e) => (e.value = "")); // от прошлого шага
    await page.type("#redactQuery", "французских");
    await page.click("#redactFind");
    await page.waitForFunction(() => /на \d+ стр/.test(document.getElementById("redactCount").textContent));
    await page.evaluate(() => { window.__asked = ""; window.confirm = (m) => { window.__asked = m; return true; }; });
    await page.click("#redactApply");
    await page.waitForSelector("#busyCancel:not([hidden])", { timeout: 10000 });
    await page.waitForFunction(() => document.getElementById("busy").hidden, { timeout: 240000 });
    assert.match(await page.evaluate(() => window.__asked), /закладки и вложенные файлы/, "о закладках и вложениях не предупредили");
    await page.click("#saveBtn");
    const out = await PDFDocument.load((await saved()).bytes);
    for (const k of ["Outlines", "Names", "Dests"]) assert.ok(!out.catalog.has(N(k)), `осталось: ${k}`);
    const dump = out.context.enumerateIndirectObjects().map(([, o]) => (o instanceof PDFRawStream ? o.dict.toString() + Buffer.from(/DCTDecode/.test(o.dict.toString()) ? o.contents : decodePDFRawStream(o).decode()).toString("utf8") : o.toString())).join("\n");
    const hex = T(secret).toString().slice(5, -1);
    assert.ok(!dump.includes(secret) && !dump.toUpperCase().includes(hex.toUpperCase()), "замазанное слово осталось вне страниц");
    const links = out.getPage(out.getPageCount() - 1).node.Annots().asArray().map((r) => out.context.lookup(r));
    assert.equal(links.length, 2, "вложение-пометка осталась или ссылка пропала");
    const target = (a) => a.lookup(N("Dest")) ?? a.lookup(N("A")).lookup(N("D"));
    for (const a of links) assert.equal(target(a).get(0).toString(), out.getPage(0).ref.toString(), "ссылка ведёт не туда");
  });

  await step("замазывание цветом фона: на месте слова — фон, текста в файле нет", async () => {
    await open("ru-text-v2.pdf"); // другой файл: у того же имени ожидание «открылся новый» прошло бы сразу
    await page.click('[data-tool="redact"]');
    await page.click('#redactFill [data-fill="bg"]');
    await page.$eval("#redactQuery", (e) => (e.value = "")); // в поле осталось слово из прошлого шага
    await page.type("#redactQuery", "мягких");
    await page.click("#redactFind");
    await page.waitForFunction(() => /на \d+ стр/.test(document.getElementById("redactCount").textContent));
    // предпросмотр заливки появляется прямо на странице
    await page.waitForFunction(() => [...document.querySelectorAll(".redactBox.bg")].some((b) => b.style.backgroundImage.startsWith("url(")), { timeout: 10000 });
    const box = await page.$eval(".page[data-page-number='1'] .redactBox.bg", (b) => ({ l: parseFloat(b.style.left), t: parseFloat(b.style.top), w: parseFloat(b.style.width), h: parseFloat(b.style.height) }));
    await shot("13a-redact-bg-marks");
    await page.click("#redactApply");
    await page.waitForSelector("#busyCancel:not([hidden])", { timeout: 10000 });
    await page.waitForFunction(() => document.getElementById("busy").hidden, { timeout: 240000 });
    await page.waitForSelector(".page[data-page-number='1'] .textLayer span", { timeout: 20000 });
    await shot("13b-redacted-bg");
    // пиксели на месте слова — светлый фон страницы, а не чёрный прямоугольник
    const px = await page.$eval(".page[data-page-number='1'] .canvasWrapper canvas", (c, b) => {
      const x = Math.round((b.l / 100) * c.width), y = Math.round((b.t / 100) * c.height);
      const w = Math.max(1, Math.round((b.w / 100) * c.width)), h = Math.max(1, Math.round((b.h / 100) * c.height));
      const d = c.getContext("2d").getImageData(x + 2, y + 2, w - 4, h - 4).data;
      let sum = 0, min = 255;
      for (let i = 0; i < d.length; i += 4) { const l = (d[i] + d[i + 1] + d[i + 2]) / 3; sum += l; min = Math.min(min, l); }
      return { mean: sum / (d.length / 4), min };
    }, box);
    assert.ok(px.mean > 235 && px.min > 170, `на месте слова не фон: средняя яркость ${px.mean.toFixed(0)}, мин. ${px.min}`);
    await exportTxt();
    const text = new TextDecoder().decode((await saved()).bytes);
    assert.ok(!/мягких/i.test(text), "закрашенное слово осталось в тексте файла");
    assert.match(text, /французских/, "текст вне закрашенного не распознан заново");
    await page.click('#redactFill [data-fill="black"]').catch(() => {});
    await page.evaluate(() => localStorage.removeItem("as-pdf.redactFill"));
  });

  await step("скан: распознать текст (OCR) и скопировать", async () => {
    const input = await page.$("#fileInput");
    await input.uploadFile(fx("scan.pdf"));
    await page.waitForSelector("#scanBanner:not([hidden])", { timeout: 20000 });
    await shot("09-scan-banner");
    await page.click("#scanOcr");
    // распознавание в фоне: плашка с ходом, а программа не заблокирована — масштаб меняется
    await page.waitForSelector("#ocrPill:not([hidden])", { timeout: 10000 });
    assert.ok(await page.$eval("#busy", (b) => b.hidden), "во время распознавания программа заблокирована");
    const z0 = await page.$eval("#zoomVal", (z) => z.textContent);
    await page.click("#zoomIn");
    await page.waitForFunction((z) => document.getElementById("zoomVal").textContent !== z, { timeout: 5000 }, z0);
    await shot("10-ocr-progress");
    await page.waitForFunction(() => document.getElementById("ocrPill").hidden && document.getElementById("busy").hidden && document.querySelector(".page[data-page-number='1'] .textLayer span"), { timeout: 180000 });
    const text = await page.evaluate(() => {
      const r = document.createRange();
      r.selectNodeContents(document.querySelector(".page[data-page-number='1'] .textLayer"));
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      return getSelection().toString();
    });
    for (const w of ["Акт", "сверки", "Ромашка", "Покупатель", "оплатить", "рублей", "Invoice", "RUB", "ООО"]) assert.ok(text.includes(w), `после OCR нет слова «${w}»: ${text}`);
    assert.ok(!text.includes("OOO") && !text.includes("КОВ"), `латиница и кириллица перепутаны: ${text}`);
    await page.evaluate(() => getSelection().removeAllRanges());
    await shot("11-ocr-done");
    // распознанный слой сохраняется в файл
    await page.click("#saveBtn");
    const s = await saved();
    assert.ok(s.bytes.length > 3000);
  });

  await step("распознавание в фоне: результат попадает в свою вкладку", async () => {
    await open("ru-text.pdf"); // вторая вкладка, на которую уйдём
    const input = await page.$("#fileInput");
    await input.evaluate((e) => (e.value = ""));
    await input.uploadFile(fx("scan.pdf")); // open() ждёт текстовый слой, а у скана его нет
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "scan.pdf" && document.getElementById("busy").hidden);
    const tabsBefore = await page.$$eval("#tabList .tab", (t) => t.length);
    await page.click("#ocrBtn");
    await page.waitForSelector("#ocrPill:not([hidden])", { timeout: 10000 });
    // уходим на другую вкладку, пока идёт распознавание
    await page.click(`#tabList .tab:nth-child(${tabsBefore - 1})`);
    await page.waitForFunction(() => document.getElementById("docTitle").textContent !== "scan.pdf" && document.getElementById("busy").hidden, { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById("ocrPill").hidden, { timeout: 180000 });
    await page.waitForFunction(() => /Текст распознан в «scan\.pdf»/.test(document.getElementById("toast").textContent), { timeout: 5000 });
    assert.ok(await page.$(`#tabList .tab:nth-child(${tabsBefore}) .dot`), "вкладка со сканом не отмечена как изменённая");
    await page.click(`#tabList .tab:nth-child(${tabsBefore})`);
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "scan.pdf" && document.querySelector(".page[data-page-number='1'] .textLayer span"), { timeout: 20000 });
    const text = await page.$eval(".page[data-page-number='1'] .textLayer", (t) => t.textContent);
    assert.match(text, /Ромашка/);
    await page.click("#tabList .tab.on .x");
    await page.waitForFunction((n) => document.querySelectorAll("#tabList .tab").length === n - 1, { timeout: 15000 }, tabsBefore);
  });

  await step("две колонки: выделение и копирование по колонкам, казахский текст", async () => {
    // выделение от начала до конца левой колонки — правая не попадает
    const leftColumn = () => page.evaluate(() => {
      const layer = document.querySelector(".page[data-page-number='1'] .textLayer");
      const spans = [...layer.querySelectorAll("span")].filter((s) => s.textContent.trim() && !s.classList.contains("markedContent"));
      const r = document.createRange();
      r.setStartBefore(spans.find((s) => /Область/.test(s.textContent)));
      r.setEndAfter(spans.find((s) => /магазина/.test(s.textContent)));
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      const text = getSelection().toString();
      getSelection().removeAllRanges();
      return text.replace(/\s+/g, " ");
    });
    // этикетка пользователя (расположение кусков текста после распознавания): кроме двух колонок там мусор
    // от пиктограмм и штрихкода — граница между колонками должна найтись одна, между 325 и 379
    const g = await page.evaluate(async (boxes) => (await import("/src/columns.ts")).gutters(boxes), JSON.parse(readFileSync(fx("sticker-boxes.json"), "utf8")));
    assert.ok(g.length === 1 && g[0] > 325 && g[0] < 379, `границы колонок на этикетке: ${g}`);
    const RU = "Область применения: садовая мебель для бытового использования. Материал: пластик, сталь. Цвет: белый, чёрный. Гарантийный срок: 2 года. Сделано в Китае. Для товаров, требующих обязательного подтверждения соответствия, копию сертификата можно получить на стойке информации магазина.";
    // текстовый PDF, где строки колонок записаны вперемешку
    await open("columns.pdf");
    await page.waitForFunction(() => document.querySelector(".page[data-page-number='1'] .textLayer")?.dataset.columns === "yes", { timeout: 10000 });
    assert.equal(await leftColumn(), RU);
    // экспорт в текст — тоже по колонкам: абзац левой колонки целиком, без казахских слов внутри
    await exportTxt();
    const txt = new TextDecoder().decode((await saved()).bytes);
    assert.ok(txt.includes("Область применения: садовая мебель для бытового использования."), txt);
    // скан той же этикетки: распознать, казахские буквы на месте, копируется только левая колонка
    const input = await page.$("#fileInput");
    await input.evaluate((e) => (e.value = ""));
    await input.uploadFile(fx("scan-kz.pdf"));
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "scan-kz.pdf" && document.getElementById("busy").hidden);
    await page.click("#ocrBtn");
    await page.waitForSelector("#ocrPill:not([hidden])", { timeout: 10000 });
    await page.waitForFunction(() => document.getElementById("ocrPill").hidden && document.querySelector(".page[data-page-number='1'] .textLayer")?.dataset.columns, { timeout: 240000 });
    const layerText = await page.$eval(".page[data-page-number='1'] .textLayer", (l) => l.textContent);
    for (const w of ["Қолдану", "тұрмыстық", "Түсі", "Кепілдік мерзімі", "Қытайда жасалған", "үстелінен"]) assert.ok(layerText.includes(w), `нет казахского «${w}»: ${layerText}`);
    assert.ok(!/Keningik|Tyci|!/.test(layerText), `казахский прочитан латиницей или «!»: ${layerText}`);
    assert.equal(await leftColumn(), RU);
    await shot("27-columns");
    // и в самом файле текст записан по колонкам — так он копируется и в других программах
    await page.click("#saveBtn");
    const kit = await page.evaluate(async (b) => {
      const k = await import("/tests/kit.ts");
      const d = await k.open(Uint8Array.from(b));
      return (await (await d.getPage(1)).getTextContent()).items.map((i) => i.str).join(" ");
    }, Array.from((await saved()).bytes));
    assert.ok(kit.indexOf("магазина") < kit.indexOf("Қолдану"), `в файле колонки вперемешку: ${kit}`);
    // «Распознать заново» заменяет прежний слой, а не добавляет второй
    await page.click("#ocrBtn");
    await page.waitForSelector("#ocrPill:not([hidden])", { timeout: 10000 });
    await page.waitForFunction(() => document.getElementById("ocrPill").hidden && document.querySelector(".page[data-page-number='1'] .textLayer")?.dataset.columns, { timeout: 240000 });
    const again = await page.$eval(".page[data-page-number='1'] .textLayer", (l) => l.textContent);
    assert.equal(again.split("Қолдану").length - 1, 1, `после повторного распознавания текст задвоился: ${again}`);
  });

  await step("сравнение двух версий договора", async () => {
    await open("ru-text-v2.pdf");
    await page.click("#exportBtn");
    await page.click('[data-export="compare"]');
    await (await page.$("#compareInput")).uploadFile(fx("ru-text.pdf"));
    await page.waitForSelector("#comparePanel:not([hidden]) .hunk", { timeout: 30000 });
    const list = await page.$$eval(".hunk", (h) => h.map((x) => x.textContent.replace(/\s+/g, " ")));
    const all = list.join(" | ");
    assert.equal(list.length, 4, all);
    assert.match(all, /42.*43/, "номер договора");
    assert.match(all, /мягких.*свежих/, "замена слова");
    assert.match(all, /Абзац 12\./, "удалённый абзац");
    assert.match(all, /Срок поставки: 10 рабочих дней\./, "новое предложение");
    // панель сдвигает документ, страницы перерисовываются — подсветка появляется вместе с ними
    await page.waitForFunction(() => document.querySelectorAll(".diffIns").length >= 2, { timeout: 10000 });
    await page.click('.hunk[data-i="3"]');
    await new Promise((r) => setTimeout(r, 600));
    await shot("15-compare");
    await page.click("#cmpClose");
    assert.equal((await page.$$(".diffMark")).length, 0);
  });

  await step("правка текста: заменить строку и удалить строку", async () => {
    await open("ru-text.pdf");
    await page.click('[data-tool="edittext"]');
    await page.click('#etWhole [data-v="line"]');
    // как человек: ведём мышь по странице сверху вниз, пока подсказка не покажет нужную строку, и щёлкаем
    const clickLine = async (prefix) => {
      const pg = await page.$eval(".page[data-page-number='1']", (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
      for (let dy = 0.03; dy < 0.3; dy += 0.004) {
        const x = pg.x + pg.w * 0.25, y = pg.y + pg.h * dy;
        await page.mouse.move(x, y);
        if (await page.$eval(".textEditHover", (h, p) => h.isConnected && h.title.startsWith(p), prefix).catch(() => false)) {
          await page.mouse.click(x, y);
          return;
        }
      }
      throw new Error(`не нашёл строку «${prefix}»`);
    };
    await clickLine("Договор поставки");
    await page.waitForSelector(".textEditBox input");
    assert.equal(await page.$eval(".textEditBox input", (i) => i.value), "Договор поставки № 42");
    await shot("16-textedit");
    await page.keyboard.down("Control"); await page.keyboard.press("a"); await page.keyboard.up("Control");
    await page.keyboard.type("Договор поставки № 77");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("toast").textContent === "Текст изменён", { timeout: 20000 });
    await page.waitForSelector(".page[data-page-number='1'] .textLayer span");
    assert.equal(await page.$eval('#tools button.on', (b) => b.dataset.tool), "edittext", "после правки инструмент должен остаться");
    // вторую строку абзаца 1 удаляем: пустое поле
    await clickLine("щука");
    await page.waitForSelector(".textEditBox input");
    const removed = await page.$eval(".textEditBox input", (i) => i.value);
    await page.keyboard.down("Control"); await page.keyboard.press("a"); await page.keyboard.up("Control");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("toast").textContent === "Строка удалена", { timeout: 20000 });
    await page.waitForSelector(".page[data-page-number='1'] .textLayer span");
    await new Promise((r) => setTimeout(r, 800));
    // подсказка инструмента не закрывает вкладки
    const overlap = await page.evaluate(() => { const a = document.getElementById("params").getBoundingClientRect(), b = document.getElementById("tabbar").getBoundingClientRect(); return a.top < b.bottom; });
    assert.ok(!overlap, "подсказка инструмента закрывает вкладки");
    await shot("17-textedited");
    await exportTxt();
    const text = new TextDecoder().decode((await saved()).bytes);
    const firstPage = text.split("\f")[0];
    assert.match(firstPage, /Договор поставки № 77/);
    assert.ok(!/№ 42/.test(firstPage), "старый номер остался в файле");
    // удалённая строка — вторая строка абзаца 1 (такая же есть в каждом абзаце, поэтому смотрим на соседей)
    assert.match(removed, /^щука, объявление/);
    assert.match(firstPage, /Абзац 1\. Съешь[^\n]*\r?\n\s*Абзац 2\./, "удалённая строка осталась после абзаца 1");
    assert.match(firstPage, /Абзац 2\. Съешь же ещё этих мягких французских булок/, "соседний текст пострадал");
    await page.click('[data-tool="none"]');
  });

  await step("сжатие тяжёлого скана", async () => {
    await (await page.$("#fileInput")).uploadFile(fx("heavy.pdf")); // текстового слоя нет — open() его не дождётся
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "heavy.pdf" && document.getElementById("busy").hidden, { timeout: 30000 });
    await page.click("#exportBtn");
    await page.click('[data-export="compress"]');
    await page.waitForSelector("#compressDlg[open]");
    await page.click('#compressLevel [data-v="strong"]');
    await page.click('#compressDlg button.primary');
    await page.waitForFunction(() => document.getElementById("toast").textContent.startsWith("Файл сжат"), { timeout: 60000 });
    const msg = await page.$eval("#toast", (t) => t.textContent);
    await page.click("#saveBtn");
    const s = await saved();
    const before = (await import("node:fs")).statSync(fx("heavy.pdf")).size;
    assert.ok(s.bytes.length < before / 3, `${msg}; было ${before}, стало ${s.bytes.length}`);
    await shot("14-compressed");
  });

  await step("меню не открываются одновременно, панель «Замазать» не висит под меню", async () => {
    await open("ru-text.pdf");
    const shown = () => page.$$eval(".menu", (m) => m.filter((x) => !x.hidden).map((x) => x.id));
    await page.click("#insertBtn");
    assert.deepEqual(await shown(), ["insertMenu"]);
    await page.click("#settingsBtn");
    assert.deepEqual(await shown(), ["settingsMenu"]);
    await page.click("#exportBtn");
    assert.deepEqual(await shown(), ["exportMenu"]);
    await page.click("#insertBtn");
    assert.deepEqual(await shown(), ["insertMenu"]);
    await page.keyboard.press("Escape");
    assert.deepEqual(await shown(), []);
    await page.click('[data-tool="redact"]');
    await page.waitForSelector("#params:not([hidden])");
    await page.click("#settingsBtn");
    await page.waitForFunction(() => getComputedStyle(document.getElementById("params")).opacity === "0");
    await shot("21-menu-over-redact");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => getComputedStyle(document.getElementById("params")).opacity === "1");
    await page.keyboard.press("Escape"); // снять инструмент
  });

  await step("окно печати: предпросмотр и выбор страниц", async () => {
    await open("ru-text.pdf");
    await page.keyboard.down("Control"); await page.keyboard.press("p"); await page.keyboard.up("Control");
    await page.waitForSelector("#printDlg[open]");
    await page.waitForFunction(() => document.getElementById("printPreview").width > 0);
    assert.equal(await page.$eval("#printCount", (e) => e.textContent), "4 страницы");
    await page.click('#printPages [data-v="range"]');
    await page.type("#printRange", "2-3");
    await page.waitForFunction(() => document.getElementById("printCount").textContent === "2 страницы");
    await page.click("#printNext");
    await page.waitForFunction(() => document.getElementById("printAt").textContent === "2 / 2");
    // в браузере принтер, копии и две стороны выбирает окно браузера — у нас их нет
    assert.ok(await page.$eval("#copiesRow", (e) => e.hidden && document.getElementById("printerRow").hidden));
    assert.equal(await page.$eval("#printGo", (b) => b.textContent), "Дальше");
    await page.click('#printColor [data-v="gray"]');
    await new Promise((r) => setTimeout(r, 400));
    await shot("20-print");
    await page.$eval("#printRange", (i) => (i.value = ""));
    await page.type("#printRange", "9");
    await page.waitForFunction(() => document.getElementById("printGo").disabled && document.getElementById("printRange").classList.contains("bad"));
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("#printDlg[open]"));
  });

  await step("настройки: тема, акцент, листание, панель страниц", async () => {
    await open("ru-text.pdf");
    // меню у шестерёнки: пять разделов («Сохранение» — только в программе), Escape закрывает
    await page.click("#settingsBtn");
    await page.waitForSelector("#settingsMenu:not([hidden])");
    assert.equal(await page.$$eval("#settingsMenu [data-sec]", (b) => b.filter((x) => !x.hidden).length), 5);
    await shot("07-settings-menu");
    await page.keyboard.press("Escape");
    await page.waitForSelector("#settingsMenu", { hidden: true });
    await openSet("look");
    await page.click('[data-set="theme"] [data-v="light"]');
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await page.click('#accents [data-v="china"]');
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--blue").trim()), "#B8321F");
    await closeSet();
    await openSet("view");
    await page.click('[data-set="scroll"] [data-v="spread"]');
    await page.waitForFunction(() => document.querySelector(".pdfViewer .spread"));
    await new Promise((r) => setTimeout(r, 400));
    await shot("07-settings-light");
    await page.click('[data-set="scroll"] [data-v="vertical"]');
    await closeSet();
    await openSet("look");
    await page.click('[data-set="theme"] [data-v="dark"]');
    await page.click('#accents [data-v="classic"]');
    await closeSet();
    await openSet("view");
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark" && !document.querySelector(".pdfViewer .spread"));
    await page.click('label.switch:has([data-set="thumbs"])');
    await page.waitForFunction(() => document.querySelector(".body").classList.contains("no-side"));
    await page.click('label.switch:has([data-set="thumbs"])');
    await closeSet();
    await openSet("auth");
    // подлинность: эталон установщика без выбранного файла — подсказка выбрать файл, а не «не совпадает»
    const { createHash } = await import("node:crypto");
    const ref = createHash("sha256").update((await import("node:fs")).readFileSync(fx("form.pdf"))).digest("hex");
    await page.type("#refHash", ref);
    await page.waitForFunction(() => document.getElementById("verdict").classList.contains("info"));
    await page.$eval("#refHash", (i) => (i.value = ""));
    await (await page.$("#checkInput")).uploadFile(fx("form.pdf"));
    await page.waitForSelector("#fileHashRow:not([hidden])");
    await page.type("#refHash", ref.toLowerCase());
    await page.waitForFunction(() => document.getElementById("verdict").classList.contains("ok"));
    await page.$eval("#refHash", (i) => (i.value = ""));
    await page.type("#refHash", "0".repeat(64));
    await page.waitForFunction(() => document.getElementById("verdict").classList.contains("bad"));
    await shot("18-integrity");
    await closeSet();
    await openSet("bug");
    // сообщить об ошибке: пустое описание — подсказка; в браузере — честный отказ с подсказкой скопировать текст
    const toastIs = (t) => page.waitForFunction((t) => document.getElementById("bugVerdict").textContent.startsWith(t), {}, t);
    await page.$eval("#bugSend", (b) => b.scrollIntoView());
    await page.click("#bugSend");
    await toastIs("Опишите");
    await page.type("#bugText", "Не сохраняется файл");
    await page.click("#bugSend");
    await toastIs("Отчёт отправляет установленная программа");
    assert.equal(await page.$eval("#bugText", (t) => t.value), "Не сохраняется файл", "описание не должно пропасть");
    await shot("19-bug-report");
    await page.$eval("#bugText", (t) => (t.value = ""));
    await closeSet();
    // настройки переживают перезапуск
    await page.reload({ waitUntil: "networkidle0", timeout: 120000 });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
    await open("ru-text.pdf");
    await new Promise((r) => setTimeout(r, 500));
    await shot("08-dark");
  });

  await step("оглавление: главы в боковой панели, переход по щелчку", async () => {
    await open("book.pdf");
    await page.waitForSelector("#outlineTab:not([hidden])", { timeout: 10000 });
    assert.ok(!(await page.$("#tabList .tab.on .dot")), "только что открытый файл отмечен как изменённый");
    await page.click("#outlineTab");
    await page.waitForSelector("#outlinePane:not([hidden]) .outline a");
    const titles = await page.$$eval("#outlineList > ul > li > div > a", (a) => a.map((x) => x.textContent));
    assert.deepEqual(titles, ["Глава 1", "Глава 2", "Глава 3"]);
    await page.click("#outlineList > ul > li:nth-child(3) > div > a");
    await page.waitForFunction(() => document.getElementById("pageNum").value === "5", { timeout: 5000 });
    // заголовок главы — у верхнего края окна, а не страницей ниже
    const top = await page.evaluate(() => document.querySelector(".page[data-page-number='5']").getBoundingClientRect().top - document.getElementById("viewerContainer").getBoundingClientRect().top);
    assert.ok(top < 0 && top > -150, `глава 3 не у верхнего края: ${top}`);
    await shot("23-outline");
    await page.click('#sideTabs [data-pane="pages"]');
  });

  await step("миниатюры: перестановка мышью", async () => {
    await page.click(".thumb[data-i='0']").catch(() => {});
    await page.$eval("#thumbs", (t) => (t.scrollTop = 0));
    await page.$eval("#viewerContainer", (v) => (v.scrollTop = 0));
    await page.waitForSelector(".page[data-page-number='1'] .textLayer span");
    const first = await page.$eval(".page[data-page-number='1'] .textLayer", (t) => t.textContent.slice(0, 40));
    const box = async (i) => (await page.$(`.thumb[data-i='${i}']`)).boundingBox();
    const a = await box(0), b = await box(1);
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    for (let k = 1; k <= 10; k++) await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2 + ((b.y + b.height * 0.8 - a.y - a.height / 2) * k) / 10);
    await page.mouse.up();
    await page.waitForFunction((f) => { const t = document.querySelector(".page[data-page-number='2'] .textLayer"); return t && t.textContent.startsWith(f); }, { timeout: 15000 }, first);
    await page.click("#undo");
    await page.waitForFunction((f) => { const t = document.querySelector(".page[data-page-number='1'] .textLayer"); return t && t.textContent.startsWith(f); }, { timeout: 15000 }, first);
  });

  await step("разделить: по 2 страницы и по оглавлению", async () => {
    await page.click("#exportBtn");
    await page.click('[data-export="split"]');
    await page.waitForSelector("#splitDlg[open]");
    await page.$eval("#splitN", (i) => { i.value = "2"; i.dispatchEvent(new Event("input")); });
    assert.match(await page.$eval("#splitHint", (h) => h.textContent), /Получится 3 файла/);
    await page.click('#splitDlg button[value="ok"]');
    let z = await saved();
    assert.equal(z.name, "book (части).zip");
    assert.equal(Buffer.from(z.bytes.slice(0, 2)).toString(), "PK", "ожидался zip");
    assert.ok(Buffer.from(z.bytes).toString("utf8").includes("book (стр. 5-6).pdf"));
    await page.click("#exportBtn");
    await page.click('[data-export="split"]');
    await page.waitForSelector("#splitDlg[open]");
    await page.click('#splitMode [data-v="chapters"]');
    await shot("24-split");
    await page.click('#splitDlg button[value="ok"]');
    z = await saved();
    const text = Buffer.from(z.bytes).toString("utf8");
    for (const n of ["book — 01 Глава 1.pdf", "book — 02 Глава 2.pdf", "book — 03 Глава 3.pdf"]) assert.ok(text.includes(n), `в архиве нет «${n}»`);
  });

  await step("объединить с другими PDF и пакетное сжатие", async () => {
    await page.click("#exportBtn");
    await page.click('[data-export="merge"]');
    await page.waitForSelector("#filesDlg[open]");
    await page.click("#filesAdd");
    await (await page.$("#multiInput")).uploadFile(fx("form.pdf"), fx("ru-text.pdf"));
    await page.waitForFunction(() => document.querySelectorAll("#filesList li[data-i]").length === 3);
    // form.pdf — наверх
    await page.click('#filesList li[data-i="1"] [data-act="up"]');
    assert.match(await page.$eval('#filesList li[data-i="0"]', (l) => l.textContent), /form\.pdf/);
    await shot("25-files");
    await page.click("#filesGo");
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "Объединённый.pdf" && document.getElementById("busy").hidden, { timeout: 20000 });
    assert.equal(await page.$eval("#pageCount", (c) => +c.textContent), 1 + 6 + 4);
    // пакетно: сжать тяжёлый скан и пропустить файл без картинок → архив с одним файлом
    await page.click("#exportBtn");
    await page.click('[data-export="batch"]');
    await page.waitForSelector("#filesDlg[open]");
    await page.click('#filesAction [data-v="compress"]');
    await page.click('#filesList [data-act="del"]'); // убрать текущий
    await page.click("#filesAdd");
    await (await page.$("#multiInput")).uploadFile(fx("heavy.pdf"), fx("form.pdf"));
    await page.waitForFunction(() => document.querySelectorAll("#filesList li[data-i]").length === 2);
    await page.click("#filesGo");
    const z = await saved();
    assert.equal(z.name, "Сжатые.zip");
    const text = Buffer.from(z.bytes).toString("utf8");
    assert.ok(text.includes("heavy (сжато).pdf") && !text.includes("form (сжато).pdf"));
    assert.ok(z.bytes.length < 10 * 1024 * 1024, "сжатый файл не меньше исходного");
  });

  await step("автосохранение: черновик после сбоя открывается снова", async () => {
    const drafts = () => page.evaluate(() => new Promise((ok) => {
      const r = indexedDB.open("as-pdf.drafts");
      r.onsuccess = () => {
        const q = r.result.transaction("drafts").objectStore("drafts").getAll();
        q.onsuccess = () => { ok(q.result.map((d) => d.name)); r.result.close(); };
      };
    }));
    // черновики прежних шагов (после перезагрузки в настройках) — убрать, и закрыть все вкладки
    if (await page.$("#draftBanner:not([hidden])")) {
      await page.click("#draftDrop");
      await page.waitForSelector("#draftBanner", { hidden: true });
    }
    for (let n; (n = (await page.$$("#tabList .tab")).length); ) {
      await page.click("#tabList .tab.on .x");
      await page.waitForFunction((n) => document.querySelectorAll("#tabList .tab").length < n && document.getElementById("busy").hidden, { timeout: 15000 }, n);
    }
    assert.deepEqual(await drafts(), [], "закрытые вкладки оставили черновики");
    await open("ru-text.pdf");
    await page.click(".thumb[data-i='0']");
    await page.click("#pgRotR");
    const landscape = () => page.waitForFunction(() => { const p = document.querySelector(".page[data-page-number='1']"); return p && p.offsetWidth / p.offsetHeight > 1; }, { timeout: 15000 });
    await landscape();
    // через несколько секунд простоя правка уходит в черновик (в веб-версии писать поверх файла некуда)
    for (let i = 0; i < 40 && !(await drafts()).includes("ru-text.pdf"); i++) await new Promise((r) => setTimeout(r, 250));
    assert.deepEqual(await drafts(), ["ru-text.pdf"]);
    // «сбой»: окно перезапустили, не сохранив
    await page.reload({ waitUntil: "networkidle0", timeout: 120000 });
    await page.waitForSelector("#draftBanner:not([hidden])", { timeout: 10000 });
    assert.match(await page.$eval("#draftBanner", (b) => b.textContent), /ru-text\.pdf/);
    await shot("22-draft-banner");
    await page.click("#draftOpen");
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "ru-text.pdf" && document.getElementById("busy").hidden, { timeout: 20000 });
    await landscape();
    assert.ok(await page.$("#tabList .tab.on .dot"), "восстановленный документ должен быть отмечен как несохранённый");
    // сохранили — черновик больше не нужен
    await page.keyboard.down("Control"); await page.keyboard.press("s"); await page.keyboard.up("Control");
    const f = await saved();
    assert.equal((await PDFDocument.load(f.bytes)).getPage(0).getRotation().angle, 90);
    await page.waitForFunction(() => !document.querySelector("#tabList .tab.on .dot"));
    for (let i = 0; i < 20 && (await drafts()).length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(await drafts(), [], "после сохранения черновик остался");
  });

  await step("закладки: добавить, переименовать, удалить (Ctrl+Z возвращает)", async () => {
    await open("book.pdf");
    await page.click("#outlineTab");
    await page.waitForSelector("#outlinePane:not([hidden]) .outline a");
    const titles = () => page.$$eval("#outlineList > ul > li > div > a", (a) => a.map((x) => x.textContent));
    await page.evaluate(() => { window.__prompt = window.prompt; });
    // добавить на страницу 2 — встанет по порядку страниц, после «Глава 1»
    await page.evaluate(() => { document.getElementById("pageNum").value = "2"; document.getElementById("pageNum").dispatchEvent(new Event("change")); });
    await page.waitForFunction(() => document.getElementById("pageNum").value === "2");
    await page.evaluate(() => { window.prompt = () => "Раздел на стр. 2"; });
    await page.click("#markAdd");
    await page.waitForFunction(() => [...document.querySelectorAll("#outlineList > ul > li > div > a")].some((a) => a.textContent === "Раздел на стр. 2"), { timeout: 10000 });
    assert.deepEqual(await titles(), ["Глава 1", "Раздел на стр. 2", "Глава 2", "Глава 3"]);
    // переименовать «Глава 3»
    await page.evaluate(() => { window.prompt = () => "Заключение"; });
    await page.hover("#outlineList > ul > li:nth-child(4) > div");
    await page.click("#outlineList > ul > li:nth-child(4) > div > .ed[data-act='rename']");
    await page.waitForFunction(() => [...document.querySelectorAll("#outlineList > ul > li > div > a")].some((a) => a.textContent === "Заключение"), { timeout: 10000 });
    // удалить «Глава 2»
    await page.hover("#outlineList > ul > li:nth-child(3) > div");
    await page.click("#outlineList > ul > li:nth-child(3) > div > .ed[data-act='del']");
    await page.waitForFunction(() => document.querySelectorAll("#outlineList > ul > li").length === 3, { timeout: 10000 });
    assert.deepEqual(await titles(), ["Глава 1", "Раздел на стр. 2", "Заключение"]);
    await shot("23a-outline-edit");
    // переход по переименованной закладке ведёт туда же, куда вела «Глава 3»
    await page.click("#outlineList > ul > li:nth-child(3) > div > a");
    await page.waitForFunction(() => document.getElementById("pageNum").value === "5", { timeout: 5000 });
    await page.evaluate(() => { window.prompt = window.__prompt; });
    await page.keyboard.down("Control"); await page.keyboard.press("z"); await page.keyboard.up("Control");
    await page.waitForFunction(() => document.querySelectorAll("#outlineList > ul > li").length === 4, { timeout: 10000 });
    await page.click('#sideTabs [data-pane="pages"]');
  });

  await step("нумерация, колонтитул и водяной знак попадают в файл", async () => {
    await open("ru-text.pdf");
    const menu = async (kind) => {
      await page.click("#exportBtn");
      await page.click(`[data-export="${kind}"]`);
      await page.waitForSelector("#decorDlg[open]");
    };
    await menu("numbers");
    await page.click('#numFormat [data-v="Стр. {n} из {N}"]');
    await page.click('#numPos [data-v="br"]');
    await page.$eval("#hdrText", (e) => (e.value = ""));
    await page.type("#hdrText", "Шифр Д-42");
    await shot("24a-numbers-dialog");
    await page.click("#decorGo");
    await page.waitForFunction(() => !document.querySelector("#decorDlg[open]") && document.getElementById("busy").hidden, { timeout: 30000 });
    await menu("watermark");
    await page.click("#wmPresets button:nth-child(1)");
    await page.click('#wmAngle [data-v="diag"]');
    await page.click("#decorGo");
    await page.waitForFunction(() => !document.querySelector("#decorDlg[open]") && document.getElementById("busy").hidden, { timeout: 30000 });
    await page.waitForSelector(".page[data-page-number='1'] .textLayer span", { timeout: 20000 });
    await new Promise((r) => setTimeout(r, 500));
    await shot("24b-numbers-watermark");
    await exportTxt();
    const text = new TextDecoder().decode((await saved()).bytes);
    const total = await pagesCount();
    assert.match(text, new RegExp(`Стр\\. 1 из ${total}`), "нет номера первой страницы");
    assert.match(text, new RegExp(`Стр\\. ${total} из ${total}`), "нет номера последней страницы");
    assert.equal((text.match(/Шифр Д-42/g) || []).length, total, "колонтитул не на всех страницах");
    assert.equal((text.match(/КОПИЯ/g) || []).length, total, "водяной знак не на всех страницах");
  });

  await step("страницы перетаскиваются на вкладку другого документа", async () => {
    await open("ru-text.pdf");
    const before = await pagesCount();
    await open("form.pdf");
    const thumb = await (await page.waitForSelector(".thumb[data-i='0']")).boundingBox();
    const tab = await (await page.$("#tabList .tab:not(.on)")).boundingBox();
    await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
    await page.mouse.down();
    await page.mouse.move(thumb.x + thumb.width / 2 + 20, thumb.y + thumb.height / 2 + 10, { steps: 4 });
    await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2, { steps: 12 });
    assert.ok(await page.$("#tabList .tab.drop-tab"), "вкладка не подсвечена при наведении");
    await page.mouse.up();
    await page.waitForFunction((f) => document.getElementById("docTitle").textContent === f && document.getElementById("busy").hidden, { timeout: 20000 }, "ru-text.pdf");
    await page.waitForFunction((n) => document.querySelectorAll(".pdfViewer .page").length === n, { timeout: 20000 }, before + 1);
    await shot("24c-pages-to-tab");
  });

  await step("Word с вёрсткой: картинки отдельно, шрифты, цвет, линии таблицы", async () => {
    await open("layout.pdf");
    await page.keyboard.down("Control"); await page.keyboard.press("e"); await page.keyboard.up("Control");
    await page.waitForSelector("#exportDlg[open]");
    await page.click('.fmt[data-v="docx"]');
    await page.click('#exportPages [data-v="all"]');
    await page.click("#exportGo");
    const f = await saved();
    writeFileSync(`${SHOTS}/layout.docx`, f.bytes);
    // zip без сжатия: читаем записи по локальным заголовкам
    const files = {};
    const dv = new DataView(f.bytes.buffer);
    for (let o = 0; dv.getUint32(o, true) === 0x04034b50; ) {
      const size = dv.getUint32(o + 18, true), nlen = dv.getUint16(o + 26, true), xlen = dv.getUint16(o + 28, true);
      const name = new TextDecoder().decode(f.bytes.subarray(o + 30, o + 30 + nlen));
      files[name] = f.bytes.subarray(o + 30 + nlen + xlen, o + 30 + nlen + xlen + size);
      o += 30 + nlen + xlen + size;
    }
    const media = Object.keys(files).filter((n) => n.startsWith("word/media/"));
    assert.equal(media.length, 3, `рисунков ${media.length}: ${media}`); // логотип, фото, линии таблицы
    const xml = new TextDecoder().decode(files["word/document.xml"]);
    const text = xml.replace(/<[^>]+>/g, "");
    for (const t of ["Договор поставки № 15/2026", "Срок поставки — 10 рабочих дней.", "Картридж", "18 900", "KZ-2026-0015"]) assert.ok(text.includes(t), `нет «${t}»`);
    for (const re of [/w:ascii="Times New Roman"/, /w:ascii="Arial"/, /w:ascii="Courier New"/, /<w:color w:val="b4443f"\/>/i, /<w:i\/>/, /<w:b\/>/, /<wp:anchor [^>]*behindDoc="1"/])
      assert.match(xml, re);
    assert.equal((xml.match(/<w:pgSz /g) ?? []).length, 1, "одна страница — один раздел");
  });

  await step("шрифт: надпись Times New Roman жирным, строка — другим шрифтом и размером", async () => {
    await open("ru-text.pdf");
    // надпись: шрифт и жирный выбираются до щелчка — новая надпись сразу ими
    await page.click('[data-tool="freetext"]');
    await page.select("#ftFont", "Times New Roman");
    // панель может ещё выезжать (медленный компьютер) — щёлкаем, пока «Ж» не нажмётся
    for (let i = 0; i < 5 && !(await page.$eval("#ftBold", (b) => b.classList.contains("on"))); i++) { await page.click("#ftBold"); await new Promise((r) => setTimeout(r, 300)); }
    const box = await page.$eval(".page[data-page-number='1']", (p) => { const r = p.getBoundingClientRect(); return { x: r.x, y: r.y }; });
    await page.mouse.click(box.x + 300, box.y + 420);
    await page.waitForSelector(".freeTextEditor .internal", { timeout: 5000 });
    await page.keyboard.type("Проверено");
    assert.match(await page.$eval(".freeTextEditor .internal", (d) => getComputedStyle(d).fontFamily + " " + getComputedStyle(d).fontWeight), /Times New Roman.* 700/);
    await page.keyboard.press("Escape");
    await shot("34-freetext-font");
    // строка: Courier New, 20 пт, курсив
    await page.click('[data-tool="edittext"]');
    const pg = await page.$eval(".page[data-page-number='1']", (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
    let found = false;
    for (let dy = 0.03; dy < 0.3 && !found; dy += 0.004) {
      await page.mouse.move(pg.x + pg.w * 0.25, pg.y + pg.h * dy);
      if (await page.$eval(".textEditHover", (h) => h.isConnected && h.title.startsWith("Договор поставки"), null).catch(() => false)) { await page.mouse.click(pg.x + pg.w * 0.25, pg.y + pg.h * dy); found = true; }
    }
    assert.ok(found, "не нашёл заголовок");
    await page.waitForSelector(".textEditBox input");
    await page.select("#etFont", "Courier New");
    await page.click("#etItalic");
    await page.$eval("#etSize", (i) => { i.value = "20"; i.dispatchEvent(new Event("input")); });
    assert.match(await page.$eval(".textEditBox input", (i) => i.style.font), /italic.*Courier New/);
    await shot("35-textedit-font");
    await page.$eval(".textEditBox input", (i) => i.focus());
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("toast").textContent === "Текст изменён", { timeout: 20000 });
    await page.click("#saveBtn");
    const s = await saved();
    const doc = await PDFDocument.load(s.bytes);
    const pdfPage = doc.getPage(0);
    // надпись: свой вид со встроенным шрифтом и запомненный выбор
    const ft = pdfPage.node.Annots().asArray().map((r) => doc.context.lookup(r)).find((a) => String(a.get(PDFName.of("Subtype"))) === "/FreeText");
    assert.ok(ft, "нет надписи");
    assert.equal(ft.lookup(PDFName.of("LumenStyle")).decodeText(), "Times New Roman;b");
    const ap = ft.lookup(PDFName.of("AP")).lookup(PDFName.of("N"));
    const apFont = ap.dict.lookup(PDFName.of("Resources")).lookup(PDFName.of("Font")).lookup(PDFName.of("LumenF"));
    assert.match(String(apFont.get(PDFName.of("BaseFont"))), /Bold/, "надпись не жирным шрифтом");
    // строка: новый шрифт на странице — курсив, размер 20
    const fonts = pdfPage.node.Resources().lookup(PDFName.of("Font"));
    const names = fonts.keys().map((k) => String(fonts.lookup(k).get(PDFName.of("BaseFont"))));
    assert.ok(names.some((n) => /Italic|Oblique/.test(n)), `нет курсива среди ${names}`);
    // с настоящими шрифтами Windows (в программе их отдаёт Rust): строка Times New Roman жирным
    const tb = Array.from(readFileSync("C:/Windows/Fonts/timesbd.ttf"));
    const base = await page.evaluate(async (bytes, font) => {
      const kit = await import("/tests/kit.ts");
      const src = Uint8Array.from(bytes);
      const doc = await kit.open(src);
      const p = await doc.getPage(1);
      const line = kit.pageLines(await p.getTextContent(), 1).find((l) => l.text.startsWith("Абзац 2"));
      const load = async (f) => (f === "timesbd.ttf" ? Uint8Array.from(font) : null);
      const out = await kit.replaceText(src, 0, line.rect, "Абзац 2 — Times New Roman", load, { family: "Times New Roman", bold: true });
      const pdf = await kit.PDFDocument.load(out);
      const fonts = pdf.getPage(0).node.Resources().lookup(kit.PDFName.of("Font"));
      return fonts.keys().map((k) => String(fonts.lookup(k).get(kit.PDFName.of("BaseFont")))).join(" ");
    }, Array.from(s.bytes), tb);
    assert.match(base, /TimesNewRoman.*Bold/, base);
  });

  await step("Word и ODT «удобно править»: абзацы, списки, колонтитулы, сноска, ссылка", async () => {
    await open("office-contract.pdf");
    const exportAs = async (id, mode) => {
      await page.keyboard.down("Control"); await page.keyboard.press("e"); await page.keyboard.up("Control");
      await page.waitForSelector("#exportDlg[open]");
      await page.click(`.fmt[data-v="${id}"]`);
      await page.click(`#exportMode [data-v="${mode}"]`);
      await page.click('#exportPages [data-v="all"]');
      await shot(`41-export-${mode}`);
      await page.click("#exportGo");
      const f = await saved();
      writeFileSync(`${SHOTS}/contract-${mode}.${id}`, f.bytes);
      return new TextDecoder().decode(f.bytes); // архив без сжатия — разметка видна прямо в файле
    };
    const edit = await exportAs("docx", "edit");
    for (const re of [/<w:numPr>/, /<w:footnoteReference /, /<w:hyperlink /, /PAGE/, /<w:tbl>/, /w:headerReference/, /w:val="Heading1"|w:styleId="Heading1"/]) assert.match(edit, re, `нет ${re}`);
    const exact = await exportAs("docx", "exact");
    assert.doesNotMatch(exact, /<w:numPr>/);
    assert.match(exact, /<w:hyperlink /);
    const odt = await exportAs("odt", "edit");
    for (const re of [/<text:list[ >]/, /<text:note /, /<text:page-number/, /<table:table /, /xlink:href="https?:/]) assert.match(odt, re, `нет ${re}`);
    assert.match(await exportAs("odt", "exact"), /<table:table /);
  });

  await step("таблица совсем без линий: в Word и Excel — по ячейкам", async () => {
    const doc = await PDFDocument.create(), p = doc.addPage([595, 842]), font = await doc.embedFont("Helvetica");
    const rows = [["Item", "Qty", "Price"], ["Paper A4", "10", "1200"], ["Pencils", "25", "300"], ["Folders", "4", "980"], ["Staples", "7", "150"]];
    p.drawText("Price list for the office", { x: 60, y: 780, size: 16, font });
    rows.forEach((r, i) => r.forEach((t, c) => p.drawText(t, { x: [60, 260, 400][c], y: 740 - i * 20, size: 11, font })));
    const cells = await page.evaluate(async (b) => {
      const { layoutOf } = await import("/tests/kit.ts");
      return (await layoutOf(Uint8Array.from(b)))[0].tables.map((t) => [t.ys.length - 1, t.xs.length - 1]);
    }, Array.from(await doc.save()));
    assert.deepEqual(cells, [[5, 3]]);
  });

  await step("криво положенный скан: выравнивание, таблица целиком, экспорт ровный", async () => {
    const r = await page.evaluate(async (t) => (await import("/tests/kit.ts")).ocrScore(Uint8Array.from(atob(t), (c) => c.charCodeAt(0)), 3.5), readFileSync(fx("tables.pdf")).toString("base64"));
    assert.ok(r.lost.length <= 4, `потеряно: ${r.lost.join(" ")}`);
    assert.deepEqual(r.tables, [[5, 5], [2, 2]]);
    assert.equal(r.turned, 0);
  });

  await step("таблицы: в Word — таблица с объединёнными ячейками, в Excel — ячейка в ячейку", async () => {
    await open("tables.pdf");
    const exportAs = async (id) => {
      await page.keyboard.down("Control"); await page.keyboard.press("e"); await page.keyboard.up("Control");
      await page.waitForSelector("#exportDlg[open]");
      await page.click(`.fmt[data-v="${id}"]`);
      await page.click('#exportPages [data-v="all"]');
      await page.click("#exportGo");
      return saved();
    };
    const unzip = (bytes) => {
      const files = {}, dv = new DataView(bytes.buffer);
      for (let o = 0; dv.getUint32(o, true) === 0x04034b50; ) {
        const size = dv.getUint32(o + 18, true), nlen = dv.getUint16(o + 26, true), xlen = dv.getUint16(o + 28, true);
        files[new TextDecoder().decode(bytes.subarray(o + 30, o + 30 + nlen))] = new TextDecoder().decode(bytes.subarray(o + 30 + nlen + xlen, o + 30 + nlen + xlen + size));
        o += 30 + nlen + xlen + size;
      }
      return files;
    };
    const doc = unzip((await exportAs("docx")).bytes)["word/document.xml"];
    assert.equal((doc.match(/<w:tbl>/g) ?? []).length, 2, "две таблицы");
    assert.match(doc, /<w:gridSpan w:val="2"\/>/, "«Количество» на два столбца");
    assert.match(doc, /<w:vMerge w:val="restart"\/>/, "«Наименование» на две строки");
    const cells = [...doc.matchAll(/<w:tc>([\s\S]*?)<\/w:tc>/g)].map((m) => m[1].replace(/<[^>]+>/g, ""));
    for (const t of ["Наименование товара", "Бумага офисная А4, 80 г/м², 500 листов в пачке, белизна 146%", "122 500", "Итого:", "198 100", "Петров П. П."]) assert.ok(cells.includes(t), `нет ячейки «${t}»: ${cells.join(" | ")}`);
    const csv = new TextDecoder().decode((await exportAs("csv")).bytes);
    assert.match(csv, /\n1;Бумага офисная А4, 80 г\/м², 500 листов в пачке, белизна 146%;пач\.;50;122 500\r\n/);
    assert.match(csv, /\nИтого:;;;;198 100\r\n/);
    const sheet = unzip((await exportAs("xlsx")).bytes)["xl/worksheets/sheet1.xml"];
    for (const ref of ["C2:D2", "A2:A3", "B2:B3", "E2:E3", "A6:D6"]) assert.match(sheet, new RegExp(`<mergeCell ref="${ref}"/>`));
  });

  await step("Word: таблица без вертикальных линий, повёрнутый текст и водяной знак", async () => {
    await open("turned.pdf");
    const exportAs = async (id) => {
      await page.keyboard.down("Control"); await page.keyboard.press("e"); await page.keyboard.up("Control");
      await page.waitForSelector("#exportDlg[open]");
      await page.click(`.fmt[data-v="${id}"]`);
      await page.click('#exportPages [data-v="all"]');
      await page.click("#exportGo");
      return new TextDecoder().decode((await saved()).bytes);
    };
    const doc = await exportAs("docx"); // zip без сжатия — XML виден прямо в байтах
    assert.equal((doc.match(/<w:tbl>/g) ?? []).length, 1);
    const cells = [...doc.matchAll(/<w:tc>([\s\S]*?)<\/w:tc>/g)].map((m) => m[1].replace(/<[^>]+>/g, ""));
    for (const t of ["Папка-регистратор", "1 350", "Факт"]) assert.ok(cells.includes(t), `нет ячейки «${t}»: ${cells.join(" | ")}`);
    assert.ok(!cells.some((c) => /обычный абзац/.test(c)), "абзац после таблицы попал в неё");
    const boxes = [...doc.matchAll(/<a:xfrm rot="(\d+)">[\s\S]*?<\/wps:txbx>/g)].map((m) => [Math.round(+m[1] / 60000), m[0].replace(/<[^>]+>/g, "")]);
    assert.deepEqual(boxes.sort((a, b) => a[0] - b[0]), [[90, "Подпись и дата"], [270, "Инв. № 4517-ВН"], [315, "КОПИЯ"]]);
    const mark = doc.match(/<w:color w:val="([0-9a-f]{2})[0-9a-f]{4}"\/>(?:(?!<w:t[ >]).)*<w:t[^>]*>КОПИЯ/)?.[1];
    assert.ok(parseInt(mark, 16) > 200, `полупрозрачный знак должен остаться светлым, а он #${mark}…`);
    assert.match(await exportAs("csv"), /\nТовар;План;Факт\r\nБумага А4;1 200;1 350\r\n/);
  });

  await step("электронная подпись: верна, а после подмены байта — нет", async () => {
    await open("signed.pdf");
    await page.waitForSelector("#sigBanner:not([hidden])", { timeout: 15000 });
    assert.match(await page.$eval("#sigBannerText", (e) => e.textContent), /Документ подписан · Иванов Иван Иванович/);
    await page.click("#sigOpen");
    await page.waitForSelector("#sigDlg[open]");
    const card = await page.$eval("#sigList", (e) => e.textContent);
    assert.match(card, /Документ не изменён после подписи, подпись верна/);
    assert.match(card, /ООО Пример/);
    assert.match(card, /самоподписанный/);
    await shot("36-signature");
    await page.keyboard.press("Escape");
    // ECDSA
    await open("signed-ec.pdf");
    await page.waitForSelector("#sigBanner:not([hidden])", { timeout: 15000 });
    assert.match(await page.$eval("#sigBannerText", (e) => e.textContent), /Петрова Анна/);
    // подменённый байт в подписанной части
    const bytes = readFileSync(fx("signed.pdf"));
    bytes[300] ^= 1;
    writeFileSync(`${SHOTS}/signed-bad.pdf`, bytes);
    const input = await page.$("#fileInput");
    await input.evaluate((e) => (e.value = ""));
    await input.uploadFile(`${SHOTS}/signed-bad.pdf`);
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "signed-bad.pdf");
    await page.waitForFunction(() => /не сходится/.test(document.getElementById("sigBannerText").textContent) && !document.getElementById("sigBanner").hidden, { timeout: 15000 });
  });

  await step("бланк из Excel: три строки — три заполненных бланка, кириллица в полях", async () => {
    await open("form.pdf");
    await page.click("#exportBtn");
    await page.click('[data-export="fill"]');
    await page.waitForSelector("#fillDlg[open]");
    await (await page.$("#fillInput")).uploadFile(fx("fill.xlsx"));
    await page.waitForFunction(() => document.getElementById("fillFile").textContent.startsWith("Строк: 3"));
    const map = await page.$eval("#fillMap", (e) => e.textContent);
    assert.match(map, /name← «Name»/);
    assert.match(map, /agree← «Agree»/);
    await shot("37-fill");
    await page.click('#fillOut [data-v="one"]');
    await page.click("#fillGo");
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "form — заполнено.pdf", { timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll(".pdfViewer .page").length === 3, { timeout: 15000 });
    // текст всех трёх страниц — из сохранённого файла (слой текста pdf.js есть только у видимых страниц)
    await page.click("#saveBtn");
    const one = await saved();
    const text = await page.evaluate(async (b) => {
      const kit = await import("/tests/kit.ts");
      const d = await kit.open(Uint8Array.from(b));
      let t = "";
      for (let n = 1; n <= d.numPages; n++) t += (await (await d.getPage(n)).getTextContent()).items.map((i) => i.str).join(" ") + " ";
      return t;
    }, Array.from(one.bytes));
    for (const t of ["Иванов Иван", "Петрова Әсел", "Сидоров П."]) assert.ok(text.includes(t), `нет «${t}» в заполненных бланках: ${text.slice(0, 200)}`);
    // CSV, отдельными файлами (в браузере — zip), поля не закреплены
    await open("form.pdf");
    await page.click("#exportBtn");
    await page.click('[data-export="fill"]');
    await page.waitForSelector("#fillDlg[open]");
    await (await page.$("#fillInput")).uploadFile(fx("fill.csv"));
    await page.waitForFunction(() => document.getElementById("fillFile").textContent.startsWith("Строк: 2"));
    await page.click('#fillOut [data-v="files"]');
    await page.click("#fillGo");
    const z = await saved();
    assert.equal(z.name, "form — заполнено.zip");
    const names = [];
    const dv = new DataView(z.bytes.buffer);
    for (let o = 0; dv.getUint32(o, true) === 0x04034b50; ) {
      const size = dv.getUint32(o + 18, true), nlen = dv.getUint16(o + 26, true);
      names.push(new TextDecoder().decode(z.bytes.subarray(o + 30, o + 30 + nlen)));
      const data = z.bytes.subarray(o + 30 + nlen, o + 30 + nlen + size);
      const pdf = await PDFDocument.load(data);
      const f = pdf.getForm();
      if (names.length === 1) { assert.equal(f.getTextField("name").getText(), "Ким, Анна"); assert.ok(f.getCheckBox("agree").isChecked()); }
      else { assert.equal(f.getTextField("name").getText(), "Орлов"); assert.ok(!f.getCheckBox("agree").isChecked()); }
      o += 30 + nlen + size;
    }
    assert.deepEqual(names, ["form — Ким, Анна.pdf", "form — Орлов.pdf"]);
  });

  await step("поиск по PDF в папке: находит фразу, открывает файл на странице", async () => {
    await open("form.pdf");
    await page.click("#exportBtn");
    await page.click('[data-export="folder"]');
    await page.waitForSelector("#searchDlg[open]");
    // настоящая папка с вложенной: поле выбора папки отдельные файлы не принимает
    const dir = `${SHOTS}/folder`;
    mkdirSync(`${dir}/Договоры/2026`, { recursive: true });
    for (const [f, to] of [["ru-text.pdf", "Договоры/2026"], ["book.pdf", "Договоры"], ["tables.pdf", "."], ["signed.pdf", "."]]) writeFileSync(`${dir}/${to}/${f}`, readFileSync(fx(f)));
    await (await page.$("#searchInput")).uploadFile(dir);
    await page.waitForFunction(() => document.getElementById("searchWhere").textContent === "4 PDF");
    await page.type("#searchQuery", "спецификация товара");
    await page.click("#searchGo");
    await page.waitForFunction(() => document.getElementById("searchState").textContent.startsWith("Найдено в 1 файле из 4"), { timeout: 30000 });
    const res = await page.$eval("#searchResults", (e) => e.textContent);
    assert.match(res, /ru-text\.pdf/);
    assert.match(res, /Договоры\/2026/);
    assert.match(res, /стр\. 3/);
    await shot("38-folder-search");
    await page.$eval("#searchResults li", (li) => li.click());
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "ru-text.pdf" && document.getElementById("busy").hidden, { timeout: 20000 });
    await page.waitForFunction(() => document.getElementById("pageNum").value === "3", { timeout: 10000 });
  });

  await step("16 документов: стрелки и список всех вкладок", async () => {
    await page.reload({ waitUntil: "networkidle0" });
    const dir = `${SHOTS}/many`;
    mkdirSync(dir, { recursive: true });
    const input = await page.$("#fileInput");
    for (let i = 1; i <= 16; i++) {
      const f = `${dir}/Договор поставки ${String(i).padStart(2, "0")}.pdf`;
      writeFileSync(f, readFileSync(fx("form.pdf")));
      await input.evaluate((e) => (e.value = ""));
      await input.uploadFile(f);
      await page.waitForFunction((n) => document.querySelectorAll("#tabList .tab").length === n && document.getElementById("busy").hidden, { timeout: 20000 }, i);
    }
    const title = (t) => page.waitForFunction((x) => document.getElementById("docTitle").textContent === x && document.getElementById("busy").hidden, { timeout: 10000 }, `Договор поставки ${t}.pdf`);
    await title("16");
    const visible = () => page.evaluate(() => { const l = document.getElementById("tabList").getBoundingClientRect(), t = document.querySelector("#tabList .tab.on").getBoundingClientRect(); return t.left >= l.left - 4 && t.right <= l.right + 4; }); // допуск 4 точки — рамка вкладки
    assert.ok(await visible(), "открытая последней вкладка не видна в полосе");
    assert.equal(await page.$eval("#tabAll", (e) => e.textContent), "Все: 16");
    // окно стало уже — активная вкладка остаётся на виду
    await page.setViewport({ width: 1100, height: 900 });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(await visible(), "после сужения окна активная вкладка ушла за край");
    await page.setViewport({ width: 1440, height: 900 });
    await new Promise((r) => setTimeout(r, 400));
    await page.click("#tabPrev");
    await title("15");
    await page.click("#tabNext");
    await title("16");
    await page.click("#tabNext"); // после последнего — первый
    await title("01");
    assert.ok(await visible(), "первая вкладка не прокрутилась в полосу");
    await page.click("#tabAll");
    assert.equal(await page.$$eval("#tabAllMenu button", (b) => b.length), 16);
    await shot("39-tabs-all");
    await page.click("#tabAllMenu button:nth-child(12)");
    await title("12");
    assert.ok(await visible(), "выбранная из списка вкладка не видна");
    assert.ok(await page.$eval("#tabAllMenu", (m) => m.hidden));
    // помещаются — лишнего нет
    await page.reload({ waitUntil: "networkidle0" });
    await open("ru-text.pdf");
    assert.ok(await page.$eval("#tabNext", (e) => e.hidden) && await page.$eval("#tabAllWrap", (e) => e.hidden));
  });

  // место на странице в точках экрана по координатам PDF
  const at = (x, y, n = 1) => page.evaluate((x, y, n) => {
    const p = document.querySelector(`.page[data-page-number="${n}"]`), r = p.getBoundingClientRect(), k = r.width / 595.3;
    return { x: r.x + x * k, y: r.y + r.height - y * k };
  }, x, y, n);
  const toast = (t) => page.waitForFunction((t) => document.getElementById("toast").textContent === t, { timeout: 30000 }, t);
  const pageText = (bytes) => page.evaluate(async (b) => { const k = await import("/tests/kit.ts"); return k.paragraphs(k.pageLines(await (await (await k.open(Uint8Array.from(b))).getPage(1)).getTextContent(), 1, true)).map((p) => p.text); }, Array.from(bytes));

  await step("правка абзаца целиком: перенос строк, жирный, ссылка и сноска на месте", async () => {
    await open("office-contract.pdf");
    await page.click('[data-tool="edittext"]');
    await page.click('#etWhole [data-v="para"]');
    const p = await page.evaluate(async (b) => { const k = await import("/tests/kit.ts"); const x = k.paragraphs(k.pageLines(await (await (await k.open(Uint8Array.from(b))).getPage(1)).getTextContent(), 1, true)).find((p) => p.text.startsWith("1.2.")); return { rect: x.rect, n: x.lines.length, align: x.align }; }, Array.from(readFileSync(fx("office-contract.pdf"))));
    assert.deepEqual([p.n, p.align], [3, "justify"]);
    const c = await at(300, (p.rect[1] + p.rect[3]) / 2);
    await page.mouse.move(c.x, c.y);
    await page.waitForSelector(".textEditHover");
    await page.mouse.click(c.x, c.y);
    await page.waitForSelector(".textEditBox textarea");
    assert.match(await page.$eval(".textEditBox textarea", (t) => t.value), /^1\.2\. Наименование.*example\.com\/price\.$/);
    await shot("40-paragraph");
    await page.$eval(".textEditBox textarea", (t) => { t.value = t.value.replace("Действующий", "Утверждённый и действующий в настоящее время"); });
    await page.keyboard.press("Enter");
    await toast("Текст изменён");
    await page.click("#saveBtn");
    const s = await saved(), texts = await pageText(s.bytes);
    assert.ok(texts.some((t) => /^1\.2\. Наименование.*Утверждённый и действующий в настоящее время прайс-лист опубликован на сайте example\.com\/price\.$/.test(t)), texts.join("\n"));
    assert.ok(texts.some((t) => t.startsWith("1.1. Поставщик обязуется") && t.endsWith("установленные Сторонами.")), "соседний абзац задет");
    const pdf = await PDFDocument.load(s.bytes), fonts = pdf.getPage(0).node.Resources().lookup(PDFName.of("Font"));
    assert.ok(fonts.keys().map((k) => String(fonts.lookup(k).get(PDFName.of("BaseFont")))).filter((n) => /Bold/.test(n)).length, "жирный потерян");
    await page.waitForSelector(".page[data-page-number='1'] .textLayer span");
    await shot("41-paragraph-done");
    await page.click('[data-tool="none"]');
  });

  await step("Excel: оформление, числа и даты, таблица на три страницы — одним листом", async () => {
    await open("office-list.pdf");
    const xl = await page.evaluate(async (b) => {
      const k = await import("/tests/kit.ts"), { toXlsxStyled, buildSheets } = await import("/src/excel.ts");
      const lay = await k.layoutPages(Uint8Array.from(b)), s = buildSheets(lay);
      return { sheets: s.map((x) => [x.name, x.rows.length, x.widths.length]), head: s[0].rows[1].map((c) => [c.text, c.style.bold, c.style.fill]), heads: s[0].rows.filter((r) => r[0]?.text === "№").length, xml: await (toXlsxStyled(lay)).text() };
    }, Array.from(readFileSync(fx("office-list.pdf"))));
    assert.deepEqual(xl.sheets, [["Стр. 1–3", 98, 7]]);
    assert.equal(xl.heads, 1, "шапка повторяется");
    assert.deepEqual(xl.head[1], ["Наименование", true, "DCE4F5"]);
    assert.match(xl.xml, /formatCode="dd\.mm\.yyyy"/);
    assert.match(xl.xml, /<c r="E3" s="\d+"><v>2375\.5<\/v>/);
    assert.match(xl.xml, /Print_Titles/);
  });

  await step("скан с печатью: жирный, засечки, печать, подпись и фото — отдельными картинками", async () => {
    const r = await page.evaluate(async (b) => { const k = await import("/tests/kit.ts"); return k.ocrScore(Uint8Array.from(b), 1.5, true); }, Array.from(readFileSync(fx("office-contract.pdf"))));
    assert.ok(r.lost.length / r.total < 0.12, `потеряно слов: ${r.lost.length} из ${r.total}: ${r.lost}`);
    const [have, want] = r.style.bold.split("/").map(Number);
    assert.ok(have / want > 0.7 && r.style.wrong.length < 4, `жирный ${r.style.bold}, лишние: ${r.style.wrong}`);
    assert.ok(r.style.fonts.includes("Times New Roman"), String(r.style.fonts));
    const near = (x, y) => r.style.pictures.some(([a, b, w, h]) => x > a && x < a + w && y > b && y < b + h);
    assert.ok(near(190, 640) && near(485, 740), `печать и фото: ${JSON.stringify(r.style.pictures)}`);
  });

  await step("картинки в документе: передвинуть, заменить, сохранить, удалить", async () => {
    await open("layout.pdf");
    const tool = async () => { await page.click("#insertBtn"); await page.click('[data-insert="picture"]'); await page.waitForSelector(".pictureLayer .objBox"); };
    const boxes = () => page.$$eval(".pictureLayer .objBox", (l) => l.map((b) => { const r = b.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); }));
    await tool();
    const before = await boxes();
    assert.ok(before.length >= 2, `картинок: ${before.length}`);
    const i = before.reduce((m, b, k) => (b[2] * b[3] > before[m][2] * before[m][3] ? k : m), 0), [x, y, w, h] = before[i];
    await page.mouse.click(x + w / 2, y + h / 2);
    await page.waitForSelector(".pictureLayer .objBox.sel");
    await shot("42-pictures");
    await page.click("#picSave");
    const one = await saved();
    assert.match(one.name, /картинка \d+ \(стр\. 1\)\.(png|jpg)$/);
    assert.ok(one.bytes.length > 500 && (one.bytes[0] === 0x89 || one.bytes[0] === 0xff));
    await page.mouse.move(x + w / 2, y + h / 2); await page.mouse.down(); await page.mouse.move(x + w / 2 + 30, y + h / 2 + 10); await page.mouse.move(x + w / 2 + 60, y + h / 2 + 20); await page.mouse.up();
    await toast("Картинка изменена");
    await page.waitForSelector(".pictureLayer .objBox");
    const moved = await boxes();
    assert.ok(moved.some((b) => Math.abs(b[0] - x - 60) < 3 && Math.abs(b[1] - y - 20) < 3 && Math.abs(b[2] - w) < 3), JSON.stringify([before, moved]));
    await page.mouse.click(x + w / 2 + 60, y + h / 2 + 20);
    await page.waitForSelector(".pictureLayer .objBox.sel");
    await (await page.$("#picInput")).uploadFile(fileURLToPath(new URL("../docs/logo.png", import.meta.url)));
    await toast("Картинка заменена");
    await page.waitForSelector(".pictureLayer .objBox");
    await new Promise((r) => setTimeout(r, 500));
    await shot("43-picture-replaced");
    await page.mouse.click(x + w / 2 + 60, y + h / 2 + 20);
    await page.waitForSelector(".pictureLayer .objBox.sel");
    await page.keyboard.press("Delete");
    await toast("Картинка удалена");
    await page.waitForFunction((n) => document.querySelectorAll(".pictureLayer .objBox").length === n, { timeout: 10000 }, before.length - 1);
    await page.click("#saveBtn");
    const s = await saved();
    assert.equal((await pageText(s.bytes)).join("\n"), (await pageText(readFileSync(fx("layout.pdf")))).join("\n"), "текст не должен меняться");
    await page.keyboard.press("Escape");
    assert.equal(await page.$(".pictureLayer"), null);
  });

  await step("поля бланка: нарисовать, назвать, найти места, заполнить", async () => {
    await open("blank.pdf");
    await page.click("#insertBtn"); await page.click('[data-insert="fields"]');
    await page.waitForSelector(".fieldLayer");
    await page.click("#fldFind");
    await page.waitForFunction(() => document.getElementById("toast").textContent.startsWith("Добавлено полей"), { timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll(".fieldLayer .objBox").length >= 6, { timeout: 10000 });
    const names = await page.$$eval(".fieldLayer .objBox", (l) => l.map((b) => b.title));
    for (const n of ["Фамилия, имя, отчество — строка", "Дата рождения — строка", "Телефон — строка", "Должность — строка", "Согласен на обработку данных — галочка"]) assert.ok(names.includes(n), `${n} нет среди: ${names.join(" | ")}`);
    await page.click('#fldKind [data-v="list"]');
    const a = await at(100, 540), b = await at(260, 520);
    await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(b.x - 5, b.y - 5); await page.mouse.move(b.x, b.y); await page.mouse.up();
    await toast("Поле добавлено");
    await page.waitForSelector("#fldEdit:not([hidden])");
    await page.$eval("#fldOptions", (i) => { i.value = "Алматы; Астана; Шымкент"; i.dispatchEvent(new Event("change")); });
    await toast("Список изменён");
    await page.waitForSelector("#fldEdit:not([hidden])");
    await page.$eval("#fldName", (i) => { i.value = "Город"; i.dispatchEvent(new Event("change")); });
    await toast("Поле переименовано");
    await page.waitForSelector("#fldEdit:not([hidden])");
    await shot("44-fields");
    await page.click("#saveBtn");
    const form = (await PDFDocument.load((await saved()).bytes)).getForm();
    assert.deepEqual(form.getDropdown("Город").getOptions(), ["Алматы", "Астана", "Шымкент"]);
    assert.ok(form.getTextField("Телефон") && form.getCheckBox("Согласен на обработку данных"));
    await page.click('#fldDelete');
    await toast("Поле удалено");
    await page.keyboard.press("Escape");
    // поля живые: заполняются прямо в просмотре
    await page.waitForSelector('.annotationLayer input[name="Телефон"]');
  });

  await step("подписание: подпись внутри PDF, вторая не ломает первую, правка видна", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs"), { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "lumen-e2e-sign-")), ssl = (...a) => execFileSync("openssl", a, { cwd: dir, stdio: "pipe", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
    try {
      ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "k.pem", "-out", "c.pem", "-days", "2", "-subj", "/CN=Test Signer/O=Example");
      await page.exposeFunction("cmsSign", (b64) => { writeFileSync(join(dir, "d.bin"), Buffer.from(b64, "base64")); ssl("cms", "-sign", "-binary", "-in", "d.bin", "-signer", "c.pem", "-inkey", "k.pem", "-outform", "DER", "-out", "s.der", "-md", "sha256", "-nosmimecap"); return readFileSync(join(dir, "s.der")).toString("base64"); });
      // три вида файлов: обычная таблица объектов, таблица потоком, бланк с полями
      for (const f of ["signed.pdf", "ru-text.pdf", "layout.pdf", "form.pdf"]) {
        const r = await page.evaluate(async (b, f) => {
          const { signPdf } = await import("/src/sign.ts"), { checkSignatures } = await import("/src/sigcheck.ts"), k = await import("/tests/kit.ts");
          const cert = { id: "", name: "Иванов Иван Иванович", org: "ООО «Пример»", issuer: "УЦ", serial: "01AB", from: Date.now(), to: Date.now() + 3e10, gost: false };
          const signer = async (d) => { let s = ""; for (let i = 0; i < d.length; i += 8192) s += String.fromCharCode(...d.subarray(i, i + 8192)); return Uint8Array.from(atob(await window.cmsSign(btoa(s))), (c) => c.charCodeAt(0)); };
          const load = async () => null, src = Uint8Array.from(b);
          const one = await signPdf(src, cert, signer, { reason: "Утверждаю", mark: { page: 0, rect: [340, 30, 566, 102] }, load });
          const two = await signPdf(one, { ...cert, name: "Петрова Анна" }, signer, { load });
          const brief = async (x) => (await checkSignatures(x)).map((s) => [s.signer || s.error, s.integrity, s.signature, s.wholeFile, s.reason]);
          const spoiled = two.slice(); spoiled[40] ^= 1;
          const doc = await k.open(two), text = (await (await doc.getPage(1)).getTextContent()).items.length;
          return { prefix: src.every((v, i) => one[i] === v), one: await brief(one), two: await brief(two), bad: (await checkSignatures(spoiled)).at(-1)?.integrity, text, file: f === "layout.pdf" ? Array.from(two) : null };
        }, Array.from(readFileSync(fx(f))), f);
        const was = f === "signed.pdf" ? 1 : 0;
        assert.ok(r.prefix, `${f}: исходные байты изменены`);
        assert.equal(r.one.length, was + 1, f);
        assert.deepEqual(r.one[was].slice(1), ["ok", "ok", true, "Утверждаю"], `${f}: ${JSON.stringify(r.one)}`);
        assert.equal(r.two.length, was + 2, f);
        assert.ok(r.two.every((s) => s[1] === "ok" && s[2] === "ok"), `${f}: ${JSON.stringify(r.two)}`);
        assert.equal(r.bad, "bad", f);
        if (r.file) { writeFileSync(join(SHOTS, "signed-layout.pdf"), Buffer.from(r.file)); await (await page.$("#fileInput")).uploadFile(join(SHOTS, "signed-layout.pdf")); await page.waitForSelector("#sigBanner:not([hidden])"); await new Promise((q) => setTimeout(q, 1200)); await shot("45-signed"); }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await step("PDF/A: признак, профиль цвета, все шрифты внутри; страница с чужим шрифтом — картинкой с текстом", async () => {
    await open("form.pdf");
    const go = async () => { await page.click("#exportBtn"); await page.click('[data-export="pdfa"]'); await page.waitForFunction(() => window.__saved, { timeout: 60000 }); return saved(); };
    const s = await go();
    assert.equal(s.name, "form (PDF-A).pdf");
    const pdf = await PDFDocument.load(s.bytes), raw = Buffer.from(s.bytes).toString("latin1");
    assert.match(raw, /<pdfaid:part>2<\/pdfaid:part><pdfaid:conformance>B/);
    assert.ok(pdf.catalog.has(PDFName.of("OutputIntents")));
    for (const [, o] of pdf.context.enumerateIndirectObjects()) if (o.get?.(PDFName.of("Type")) === PDFName.of("Font") && o.has(PDFName.of("FirstChar"))) assert.ok(o.lookup(PDFName.of("FontDescriptor")).has(PDFName.of("FontFile2")), "шрифт не вложен");
    const e = await PDFDocument.create(), pg = e.addPage([420, 200]);
    pg.drawText("Hello archive", { x: 40, y: 130, size: 28, font: await e.embedFont("Helvetica") });
    pg.drawText("αβγ", { x: 40, y: 60, size: 28, font: await e.embedFont("Symbol") });
    const path = join(SHOTS, "symbol.pdf");
    writeFileSync(path, await e.save());
    await (await page.$("#fileInput")).uploadFile(path);
    await page.waitForFunction(() => document.getElementById("docTitle").textContent === "symbol.pdf");
    const t = await go();
    assert.match((await pageText(t.bytes)).join(" "), /Hello archive/, "текст страницы-картинки не распознан");
  });

  await step("подсказки у пометок по-русски", async () => {
    await open("ru-text.pdf");
    await page.click('[data-tool="freetext"]');
    const b = await page.$eval(".page[data-page-number='1']", (p) => { const r = p.getBoundingClientRect(); return { x: r.x, y: r.y }; });
    await page.mouse.click(b.x + 300, b.y + 500);
    await page.waitForSelector(".freeTextEditor .internal");
    await page.waitForFunction(() => document.querySelector(".freeTextEditor .internal").getAttribute("aria-label") === "Надпись", { timeout: 5000 });
    assert.equal(await page.$eval(".freeTextEditor .internal", (e) => e.getAttribute("default-content")), "Начните печатать…");
    await page.keyboard.type("Текст");
    await page.keyboard.press("Escape");
    await page.mouse.click(b.x + 305, b.y + 505);
    await page.waitForFunction(() => [...document.querySelectorAll(".editToolbar button")].some((x) => x.title === "Удалить надпись"), { timeout: 5000 });
    await page.click('[data-tool="none"]');
  });

  assert.deepEqual(errors.filter((e) => !/favicon/.test(e)), [], "ошибки в консоли");
} catch (e) {
  failed = true;
  console.log("FAIL");
  console.error(e);
  await shot("fail").catch(() => {});
  if (errors.length) console.error("console:", errors);
  console.error("dialogs:", await page.evaluate(() => window.__dlg).catch(() => null));
} finally {
  await browser.close();
}
console.log(failed ? "\nЕсть ошибки" : `\nВсё прошло. Скриншоты: ${SHOTS}`);
process.exit(failed ? 1 : 0);
