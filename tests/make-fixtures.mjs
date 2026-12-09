// Тестовые PDF: русский текст (шрифты Type0 с ToUnicode, как у Word/Chrome) и форма с полями.
// Запуск: NODE_PATH=<папка с puppeteer-core> node tests/make-fixtures.mjs
import puppeteer from "puppeteer-core";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { readFileSync, writeFileSync } from "node:fs";
import fontkit from "@pdf-lib/fontkit";

const dir = new URL("./fixtures/", import.meta.url);
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
const page = await browser.newPage();
const para = (n, soft = "мягких") => `<p>Абзац ${n}. Съешь же ещё этих ${soft} французских булок, да выпей чаю. Ёлка, щука, объявление — «кавычки», № 15, 3,14 ₽.</p>`;
const contract = (v2) => `<html lang="ru"><body style="font:14pt 'Times New Roman';margin:2cm">
  <h1>Договор поставки № ${v2 ? 43 : 42}</h1>${Array.from({ length: 30 }, (_, i) => (v2 && i === 11 ? "" : para(i + 1, v2 && i === 4 ? "свежих" : "мягких"))).join("")}
  <div style="break-before:page"><h2>Приложение 1</h2><p>Спецификация товара. Цена: 1 250 000 руб.${v2 ? " Срок поставки: 10 рабочих дней." : ""}</p></div>
  <div style="break-before:page"><h2>Приложение 2</h2><p>Акт приёма-передачи.</p></div></body></html>`;
await page.setContent(contract(false));
writeFileSync(new URL("ru-text.pdf", dir), await page.pdf({ format: "A4" }));
// Вторая версия для сравнения: другой номер, «свежих» в абзаце 5, нет абзаца 12, новый срок в приложении.
await page.setContent(contract(true));
writeFileSync(new URL("ru-text-v2.pdf", dir), await page.pdf({ format: "A4" }));

// Книга с оглавлением (закладками): три главы по две страницы, в каждой — подразделы. Для панели «Оглавление»
// и «Разделить по оглавлению».
const chapter = (n) => `<section style="break-before:${n > 1 ? "page" : "auto"}"><h1>Глава ${n}</h1>${[1, 2].map((k) => `<h2>Раздел ${n}.${k}</h2>${Array.from({ length: 14 }, (_, i) => para(i + 1)).join("")}`).join("")}</section>`;
await page.setContent(`<html lang="ru"><body style="font:14pt 'Times New Roman';margin:2cm">${[1, 2, 3].map(chapter).join("")}</body></html>`);
writeFileSync(new URL("book.pdf", dir), await page.pdf({ format: "A4", outline: true, tagged: true }));

// «Скан»: страница картинкой без текстового слоя, слегка серая, как из сканера (150 dpi A4).
await page.setViewport({ width: 1240, height: 1754 });
await page.setContent(`<html lang="ru"><body style="margin:0;background:#f4f3ef;font:26pt 'Times New Roman';color:#222;padding:150px 140px">
  <h1 style="font-size:40pt">Акт сверки № 17</h1>
  <p>Поставщик: ООО «Ромашка», ИНН 7701234567.</p>
  <p>Покупатель обязуется оплатить товар в течение десяти дней.</p>
  <p>Сумма к оплате: 48 300 рублей. Invoice total: 48300 RUB.</p></body></html>`);
const scanPng = await page.screenshot({ type: "png" });

// Двуязычная этикетка в две колонки (русский слева, казахский справа), снятая сканером — как у сотрудников:
// распознанный текст должен копироваться по колонкам, а казахские буквы — читаться.
const KZ = [
  ["Область применения: садовая мебель для бытового использования.", "Қолдану саласы: тұрмыстық пайдалануға арналған бақша жиһазы."],
  ["Материал: пластик, сталь.", "Материалы: пластик, болат."],
  ["Цвет: белый, чёрный.", "Түсі: ақ, қара."],
  ["Гарантийный срок: 2 года.", "Кепілдік мерзімі: 2 жыл."],
  ["Сделано в Китае.", "Қытайда жасалған."],
  ["Для товаров, требующих обязательного подтверждения соответствия, копию сертификата можно получить на стойке информации магазина.", "Сәйкестікті міндетті түрде растауды талап ететін тауарлар үшін сертификаттың көшірмесін дүкеннің ақпараттық үстелінен алуға болады."],
];
await page.setViewport({ width: 1240, height: 1754 });
await page.setContent(`<html><body style="margin:0;background:#f6f5f1;font:22pt Arial;color:#222;padding:140px 110px">
  <h1 style="font-size:34pt;margin:0 0 40px">Стол садовый · Бақша үстелі</h1>
  <table style="border-collapse:collapse;width:100%">${KZ.map(([ru, kz]) => `<tr><td style="width:47%;vertical-align:top;padding:0 0 22px">${ru}</td><td style="width:6%"></td><td style="width:47%;vertical-align:top;padding:0 0 22px">${kz}</td></tr>`).join("")}</table></body></html>`);
const kzPng = await page.screenshot({ type: "png" });

// «Тяжёлый» скан: фото-подобная страница 300 dpi, сохранённая без потерь (PNG → Flate), как дают многие сканеры.
await page.setViewport({ width: 2480, height: 3508 });
await page.setContent(`<canvas id="c" width="2480" height="3508"></canvas>`);
await page.evaluate(() => {
  const c = document.getElementById("c"), x = c.getContext("2d");
  const g = x.createLinearGradient(0, 0, 2480, 3508);
  g.addColorStop(0, "#f2efe6"); g.addColorStop(1, "#dcd6c8");
  x.fillStyle = g; x.fillRect(0, 0, 2480, 3508);
  const d = x.getImageData(0, 0, 2480, 3508);
  for (let i = 0; i < d.data.length; i += 4) { const n = (Math.random() - 0.5) * 18; d.data[i] += n; d.data[i + 1] += n; d.data[i + 2] += n; }
  x.putImageData(d, 0, 0);
  x.fillStyle = "#222"; x.font = "64px Times New Roman";
  for (let i = 0; i < 30; i++) x.fillText("Тяжёлый скан: строка " + (i + 1) + ". Съешь же ещё этих мягких булок.", 200, 300 + i * 100);
});
const heavyPng = await page.screenshot({ type: "png" });
await browser.close();
const scan = await PDFDocument.create();
const img = await scan.embedPng(scanPng);
scan.addPage([595, 842]).drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
writeFileSync(new URL("scan.pdf", dir), await scan.save());
const kzScan = await PDFDocument.create();
kzScan.addPage([595, 842]).drawImage(await kzScan.embedPng(kzPng), { x: 0, y: 0, width: 595, height: 842 });
writeFileSync(new URL("scan-kz.pdf", dir), await kzScan.save());

// Текстовый PDF в две колонки, где строки записаны вперемешку: левая, правая, левая… (так пишут многие
// программы вёрстки) — без перестановки выделение в левой колонке цепляет правую.
{
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(readFileSync(new URL("../public/fonts/golos.ttf", import.meta.url)), { subset: true });
  const pg = pdf.addPage([595, 842]);
  pg.drawText("Стол садовый · Бақша үстелі", { x: 50, y: 780, size: 18, font });
  const wrap = (t) => { const out = []; let line = ""; for (const w of t.split(" ")) { const next = line ? `${line} ${w}` : w; if (font.widthOfTextAtSize(next, 11) > 230) { out.push(line); line = w; } else line = next; } return [...out, line]; };
  let y = 740;
  for (const [ru, kz] of KZ) {
    const [a, b] = [wrap(ru), wrap(kz)];
    for (let i = 0; i < Math.max(a.length, b.length); i++, y -= 15) {
      if (a[i]) pg.drawText(a[i], { x: 50, y, size: 11, font });
      if (b[i]) pg.drawText(b[i], { x: 315, y, size: 11, font });
    }
    y -= 10;
  }
  writeFileSync(new URL("columns.pdf", dir), await pdf.save());
}
const heavy = await PDFDocument.create();
heavy.addPage([595, 842]).drawImage(await heavy.embedPng(heavyPng), { x: 0, y: 0, width: 595, height: 842 });
writeFileSync(new URL("heavy.pdf", dir), await heavy.save()); // большой — в .gitignore, создаётся заново

const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
const p = doc.addPage([595, 842]);
p.drawText("Application form", { x: 50, y: 780, size: 20, font });
p.drawText("Name:", { x: 50, y: 720, size: 12, font });
p.drawText("Agree:", { x: 50, y: 680, size: 12, font });
const form = doc.getForm();
form.createTextField("name").addToPage(p, { x: 120, y: 712, width: 300, height: 22 });
form.createCheckBox("agree").addToPage(p, { x: 120, y: 676, width: 16, height: 16 });
writeFileSync(new URL("form.pdf", dir), await doc.save());
console.log("fixtures ok");
