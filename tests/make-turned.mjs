// tests/fixtures/turned.pdf: таблица только с горизонтальными линиями, вертикальный текст, водяной знак
// наискось. Запуск: node tests/make-turned.mjs (файл лежит в git).
import { PDFDocument, degrees, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { readFileSync, writeFileSync } from "node:fs";

const pdf = await PDFDocument.create();
pdf.registerFontkit(fontkit);
const dir = new URL("../node_modules/pdfjs-dist/standard_fonts/", import.meta.url);
const reg = await pdf.embedFont(readFileSync(new URL("LiberationSans-Regular.ttf", dir)), { subset: true });
const bold = await pdf.embedFont(readFileSync(new URL("LiberationSans-Bold.ttf", dir)), { subset: true });
const page = pdf.addPage([595, 842]);
const text = (s, x, y, o = {}) => page.drawText(s, { x, y, size: 11, font: reg, ...o });

text("КОПИЯ", 150, 250, { size: 110, font: bold, color: rgb(0.5, 0.5, 0.5), opacity: 0.25, rotate: degrees(45) });
text("Отчёт за квартал", 72, 770, { size: 16, font: bold });
text("Ниже — таблица без вертикальных линий.", 72, 745);
const line = (y, t) => page.drawLine({ start: { x: 72, y }, end: { x: 520, y }, thickness: t, color: rgb(0.15, 0.2, 0.55) });
line(725, 1.5);
text("Продажи, шт.", 330, 709, { font: bold });
text("Товар", 76, 692, { font: bold }); text("План", 300, 692, { font: bold }); text("Факт", 420, 692, { font: bold });
line(685, 0.75);
[["Бумага А4", "1 200", "1 350"], ["Картридж", "80", "64"], ["Папка-регистратор", "300", "298"], ["Скрепки", "15", "15"]].forEach((r, i) => {
  text(r[0], 76, 670 - i * 17); text(r[1], 300, 670 - i * 17); text(r[2], 420, 670 - i * 17);
});
line(612, 1.5);
text("После таблицы идёт обычный абзац, он в таблицу не попадает.", 72, 590);
text("Инв. № 4517-ВН", 40, 300, { rotate: degrees(90) });
text("Подпись и дата", 560, 420, { rotate: degrees(-90), color: rgb(0.7, 0.2, 0.2) });
writeFileSync(new URL("./fixtures/turned.pdf", import.meta.url), await pdf.save());
console.log("turned.pdf");
