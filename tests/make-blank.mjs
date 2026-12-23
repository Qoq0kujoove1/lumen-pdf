// Бланк без полей для проверки «Поля бланка»: node tests/make-blank.mjs → tests/fixtures/blank.pdf
import puppeteer from "puppeteer-core";
import { fileURLToPath } from "node:url";
const b = await puppeteer.launch({ executablePath: process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
const p = await b.newPage();
await p.setContent(`<meta charset="utf-8"><style>body{font:12pt Arial;margin:0}table{border-collapse:collapse;width:100%}td{border:1px solid #333;padding:5px 8px;height:20px}p{margin:14px 0}</style>
<h2>Анкета сотрудника</h2>
<p>Фамилия, имя, отчество: ______________________________________</p>
<p>Дата рождения: ______________ Телефон: ____________________</p>
<table><tr><td width="35%">Должность</td><td></td></tr><tr><td>Подразделение</td><td></td></tr></table>
<p>☐ Согласен на обработку данных</p>`);
await p.pdf({ path: fileURLToPath(new URL("./fixtures/blank.pdf", import.meta.url)), format: "A4", margin: { top: "20mm", left: "20mm", right: "20mm", bottom: "20mm" } });
await b.close();
