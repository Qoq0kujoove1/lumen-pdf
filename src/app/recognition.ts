// Распознавание сканов в фоне.
import type { PDFDocumentProxy } from "pdfjs-dist";
import * as pages from "../pages";
import { baseName, isImage, isPdf, saveFile } from "../platform";
import { historyBudget } from "../perf";
import { pagesWithoutText } from "../scan";
import { $, busy, openPdfJs, toast, viewer } from "./core";
import { type Tab, active, doc, fileName, selection, tabs } from "./state";
import { currentBytes } from "./saving";
import { pageOp, pick } from "./document";
import { renderTabs } from "./tabs";

// ---------- Распознавание сканов ----------
// Идёт в фоне: распознаём копию документа (свой экземпляр pdf.js), а человек тем временем читает, листает,
// ставит пометки и переключает вкладки. Ход — в плашке внизу слева. Готовый текст вшивается в документ той
// вкладки, с которой начали (отменяется Ctrl+Z, автосохранение пишет его в файл). Если страницы за это время
// удалили или повернули — честно говорим, что надо запустить снова.
export let bgOcr: { tab: Tab; ctrl: AbortController } | null = null;
function ocrPill(text: string | null, part = 0) {
  $("ocrPill").hidden = text === null;
  if (text === null) return;
  $("ocrPillText").textContent = text;
  ($("ocrPill").querySelector(".bar-progress i") as HTMLElement).style.width = `${Math.round(part * 100)}%`;
}
$("ocrPillCancel").addEventListener("click", () => bgOcr?.ctrl.abort());

async function runOcr() {
  if (!doc || !active) return;
  if (bgOcr) return toast(bgOcr.tab === active ? "Распознавание уже идёт — ход внизу слева" : "Распознавание уже идёт в другой вкладке — дождитесь его или отмените");
  $("scanBanner").hidden = true;
  let targets = await pagesWithoutText(doc).catch(() => [] as number[]);
  let replace = false;
  if (!targets.length) {
    // текст уже распознан (например, старой версией, которая путала казахские буквы) — предлагаем заново
    const again = await (await import("../ocr")).ocrLayerPages(await currentBytes()).catch(() => [] as number[]);
    if (!again.length) return toast("Текст уже есть на всех страницах — распознавать нечего");
    if (!confirm(`Текст ${again.length > 1 ? `на ${again.length} стр.` : "на странице"} уже распознан. Распознать заново? Прежний распознанный текст заменится новым.`)) return;
    targets = again;
    replace = true;
  }
  const tab = active, ctrl = new AbortController();
  bgOcr = { tab, ctrl };
  ocrPill("Запускаю распознавание…");
  let own: PDFDocumentProxy | null = null;
  try {
    own = await openPdfJs(await currentBytes()).promise;
    const result = await (await import("../ocr")).recognize(own, targets, (n, done, total, part) =>
      ocrPill(total > 1 ? `Распознаю текст: стр. ${n} · ${done + 1} из ${total}` : `Распознаю текст на стр. ${n}`, (done + part) / total), ctrl.signal);
    ocrPill("Вшиваю текст в документ…", 1);
    const { writeOcr } = await import("../ocr");
    const label = `Текст распознан на ${targets.length} стр. — теперь его можно выделять, копировать и искать`;
    if (!tabs.includes(tab)) return; // вкладку закрыли — результат не нужен
    if (tab === active) {
      await pageOp(label, (b) => writeOcr(b, result, replace));
    } else {
      // вкладка в фоне: пишем в её сохранённые байты, отмена и «несохранено» — как у обычной операции
      const after = await writeOcr(tab.bytes, result, replace);
      tab.history.push(tab.bytes, tab.page, label);
      tab.history.trim(30, historyBudget);
      tab.bytes = after;
      tab.dirty = true;
      renderTabs();
      toast(`Текст распознан в «${tab.name}»`);
    }
  } catch (e) {
    if ((e as Error).name === "AbortError") toast((e as Error).message || "Распознавание отменено");
    else { console.error(e); toast("Не получилось распознать текст", true); }
  } finally {
    await own?.loadingTask.destroy();
    bgOcr = null;
    ocrPill(null);
  }
}
$("ocrBtn").addEventListener("click", runOcr);
$("scanOcr").addEventListener("click", runOcr);
$("scanClose").addEventListener("click", () => { $("scanBanner").hidden = true; });

const sel = () => (selection.length ? selection : [viewer.currentPageNumber - 1]);
$("pgRotL").addEventListener("click", () => pageOp("Страницы повёрнуты", (b) => pages.rotate(b, sel(), -90)));
$("pgRotR").addEventListener("click", () => pageOp("Страницы повёрнуты", (b) => pages.rotate(b, sel(), 90)));
$("pgDelete").addEventListener("click", () => {
  const s = sel();
  if (s.length >= doc!.numPages) return toast("Нельзя удалить все страницы", true);
  const first = s[0];
  pageOp(s.length > 1 ? `Удалено страниц: ${s.length}` : "Страница удалена", (b) => pages.remove(b, s), Math.min(first + 1, doc!.numPages - s.length));
});
$("pgExtract").addEventListener("click", async () => {
  const s = sel();
  busy("Готовлю файл…");
  try {
    const bytes = await pages.extract(await currentBytes(), s);
    busy(null);
    const range = s.length === 1 ? `стр ${s[0] + 1}` : `стр ${s[0] + 1}-${s.at(-1)! + 1}`;
    if (await saveFile(new Blob([bytes as BlobPart], { type: "application/pdf" }), `${baseName(fileName)} (${range}).pdf`)) toast("Страницы сохранены отдельным файлом");
  } catch (e) {
    console.error(e);
    toast("Не получилось сохранить страницы", true);
  } finally {
    busy(null);
  }
});
export const addPages = (files: File[]) => {
  const ok = files.filter((f) => isPdf(f) || isImage(f));
  if (!ok.length) return toast("Добавить можно PDF, PNG или JPG", true);
  const at = selection.length ? selection.at(-1)! : viewer.currentPageNumber - 1;
  pageOp("Страницы добавлены", (b) => pages.insertFiles(b, ok, at), at + 2);
};
$("pgAdd").addEventListener("click", () => pick($("addInput") as HTMLInputElement));
$("addInput").addEventListener("change", (e) => {
  const f = (e.target as HTMLInputElement).files;
  if (f?.length) addPages([...f]);
});
