// Окно «Заполнить бланк из Excel».
import { baseName, systemFont } from "../platform";
import { $, $$, busy, esc, toast } from "./core";
import { currentBytes } from "./saving";
import { fileId, fileName } from "./state";
import { openInTab } from "./tabs";
import { saveOutputs, word } from "./batch";

// ---------- Бланки из Excel (fill.ts) ----------
const fillDlg = $<HTMLDialogElement>("fillDlg");
let fillTemplate: Uint8Array = new Uint8Array();
let fillFields: import("../fill").FieldInfo[] = [];
let fillTable: import("../fill").Table | null = null;
let fillMapping = new Map<string, number>();
let fillOut = "files";
export async function openFill() {
  fillTemplate = await currentBytes();
  const { formFields } = await import("../fill");
  fillFields = (await formFields(fillTemplate).catch(() => [])).filter((f) => f.kind !== "other");
  if (!fillFields.length) return toast("В этом PDF нет полей для заполнения — откройте бланк с полями формы", true);
  fillTable = null;
  renderFill();
  fillDlg.returnValue = "";
  fillDlg.showModal();
}
function renderFill() {
  const t = fillTable;
  $("fillFile").textContent = t ? `Строк: ${t.rows.length} · столбцов: ${t.headers.length}` : `Полей в бланке: ${fillFields.length}. Таблица не выбрана`;
  $("fillMap").innerHTML = t ? fillFields.map((f) => {
    const i = fillMapping.get(f.name);
    return `<li class="${i === undefined ? "miss" : ""}"><span>${esc(f.name)}</span><span>${i === undefined ? "нет такого столбца" : `← «${esc(t.headers[i])}»`}</span></li>`;
  }).join("") : "";
  $("fillNameRow").hidden = !t;
  if (t) $("fillName").innerHTML = t.headers.map((h, i) => `<option value="${i}" ${i === [...fillMapping.values()][0] ? "selected" : ""}>${esc(h || `Столбец ${i + 1}`)}</option>`).join("");
  for (const b of $$("button", $("fillOut"))) b.classList.toggle("on", b.dataset.v === fillOut);
  ($("fillGo") as HTMLButtonElement).disabled = !t || !t.rows.length || !fillMapping.size;
}
$("fillPick").addEventListener("click", () => $<HTMLInputElement>("fillInput").click());
$("fillInput").addEventListener("change", async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = "";
  if (!file) return;
  try {
    const { readTable, match } = await import("../fill");
    fillTable = await readTable(file);
    fillMapping = match(fillFields, fillTable.headers);
    if (!fillMapping.size) toast("Ни один заголовок таблицы не совпал с названием поля бланка", true);
  } catch (err) {
    console.error(err);
    fillTable = null;
    toast("Не получилось прочитать таблицу — нужен файл .xlsx или .csv", true);
  }
  renderFill();
});
$("fillOut").addEventListener("click", (e) => { const v = (e.target as HTMLElement).closest<HTMLElement>("[data-v]")?.dataset.v; if (v) { fillOut = v; renderFill(); } });
fillDlg.addEventListener("close", async () => {
  if (fillDlg.returnValue !== "ok" || !fillTable) return;
  const t = fillTable, flatten = $<HTMLInputElement>("fillFlatten").checked, nameCol = +$<HTMLSelectElement>("fillName").value;
  const f = await import("../fill");
  const base = baseName(fileName);
  try {
    const parts: { name: string; bytes: Uint8Array; near?: number }[] = [];
    for (const [i, row] of t.rows.entries()) {
      busy(`Заполняю бланки: ${i + 1} из ${t.rows.length}`);
      parts.push({ name: f.fileName(base, row, nameCol, i + 1), bytes: await f.fillOne(fillTemplate, fillMapping, row, systemFont, flatten), near: fileId });
    }
    if (fillOut === "one") {
      busy("Собираю один файл…");
      const all = await f.joinAll(parts.map((x) => x.bytes));
      busy(null);
      return void (await openInTab(all, `${base} — заполнено.pdf`, undefined, true));
    }
    busy(null);
    const where = await saveOutputs(parts, `${base} — заполнено.zip`);
    if (where) toast(`Готово: ${parts.length} ${word(parts.length, "файл", "файла", "файлов")} ${where}`);
  } catch (err) {
    console.error(err);
    toast("Не получилось заполнить бланки", true);
  } finally {
    busy(null);
  }
});
