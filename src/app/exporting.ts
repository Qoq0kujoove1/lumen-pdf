// Экспорт в другие форматы, PDF/A и печать.
import * as fmt from "../formats";
import { applyRedactions } from "../redact";
import { baseName, saveFile, systemFont } from "../platform";
import { initPrint, parseRange } from "../printdlg";
import { rewriteClean } from "../clean";
import { $, $$, ASSETS, busy, openPdfJs, progress, toast, viewer } from "./core";
import { currentBytes } from "./saving";
import { doc, fileName, selection } from "./state";

// ---------- Экспорт в другие форматы ----------
type Group = "text" | "table" | "image";
type Format = { id: string; name: string; ext: string; note: string; group: Group };
const FORMATS: Format[] = [
  { id: "docx", name: "Word", ext: "docx", note: "Microsoft Word", group: "text" },
  { id: "odt", name: "OpenDocument", ext: "odt", note: "LibreOffice, Р7, МойОфис", group: "text" },
  { id: "rtf", name: "RTF", ext: "rtf", note: "WordPad и любые редакторы", group: "text" },
  { id: "html", name: "Веб-страница", ext: "html", note: "открывается в браузере", group: "text" },
  { id: "md", name: "Markdown", ext: "md", note: "вики, заметки", group: "text" },
  { id: "txt", name: "Текст", ext: "txt", note: "только текст", group: "text" },
  { id: "xlsx", name: "Excel", ext: "xlsx", note: "лист на страницу", group: "table" },
  { id: "csv", name: "CSV", ext: "csv", note: "для 1С и других программ", group: "table" },
  { id: "png", name: "PNG", ext: "png", note: "без потерь", group: "image" },
  { id: "jpg", name: "JPG", ext: "jpg", note: "меньше размер", group: "image" },
  { id: "webp", name: "WebP", ext: "webp", note: "ещё меньше", group: "image" },
  { id: "tiff", name: "TIFF", ext: "tiff", note: "один файл, все страницы", group: "image" },
];
const GROUPS: Record<Group, { title: string; hint: string }> = {
  text: { title: "Документы", hint: "Только текст: заголовки и абзацы, без картинок и оформления." },
  table: { title: "Таблицы", hint: "Каждая строка страницы — строка таблицы, таблицы — ячейка в ячейку, с линиями и без. В Excel — со шрифтами, заливкой и рамками; таблица на несколько страниц собирается на одном листе. Суммы и количества становятся числами." },
  image: { title: "Картинки", hint: "Страницы как есть, с пометками и подписями. Несколько страниц в PNG, JPG и WebP — архивом zip." },
};
const exportDlg = $<HTMLDialogElement>("exportDlg");
// Word и OpenDocument: «точно» — каждая строка на своём месте; «удобно» — настоящие абзацы, списки, колонтитулы
const WORD_MODES: Record<string, string> = {
  exact: "Выглядит как PDF: каждая строка на своём месте, шрифты, цвета, картинки и таблицы те же. Подходит, чтобы отправить или поправить пару слов.",
  edit: "Обычный документ: строки переносятся сами, нумерация, колонтитулы, сноски и ссылки настоящие. Подходит, чтобы дописывать и переделывать; вид может немного отличаться от PDF.",
};
let exp = { fmt: "docx", dpi: 150, pages: "all", mode: "exact" };
try { exp = { ...exp, ...JSON.parse(localStorage.getItem("as-pdf.export") || "{}") }; } catch { /* по умолчанию */ }
$("exportFormats").innerHTML = (Object.keys(GROUPS) as Group[]).map((g) => `<div class="group"><b>${GROUPS[g].title}</b><div class="tiles">${FORMATS.filter((f) => f.group === g)
  .map((f) => `<button type="button" class="fmt" data-v="${f.id}"><span>${f.name} <small>.${f.ext}</small></span><small>${f.note}</small></button>`).join("")}</div></div>`).join("");

function renderExport() {
  const f = FORMATS.find((x) => x.id === exp.fmt) ?? FORMATS[0];
  for (const b of $$<HTMLElement>(".fmt", exportDlg)) b.classList.toggle("on", b.dataset.v === f.id);
  for (const b of $$<HTMLElement>("button", $("exportPages"))) b.classList.toggle("on", b.dataset.v === exp.pages);
  for (const b of $$<HTMLElement>("button", $("exportDpi"))) b.classList.toggle("on", b.dataset.v === String(exp.dpi));
  $("exportRange").hidden = exp.pages !== "range";
  const word = f.id === "docx" || f.id === "odt";
  if (!(exp.mode in WORD_MODES)) exp.mode = "exact";
  for (const b of $$<HTMLElement>("button", $("exportMode"))) b.classList.toggle("on", b.dataset.v === exp.mode);
  // обе настройки — на одном месте: высота окна от выбора формата не прыгает
  $("exportModeRow").hidden = !word;
  $("exportDpiRow").hidden = word;
  $("exportDpiRow").style.visibility = f.group === "image" ? "" : "hidden";
  $("exportHint").textContent = word ? WORD_MODES[exp.mode] : f.id === "html" ? "Выглядит как PDF: текст, картинки, таблицы и ссылки на своих местах." : GROUPS[f.group].hint;
}
export function openExport() {
  if (!doc) return;
  if (exp.pages === "range") exp.pages = "all";
  const range = $<HTMLInputElement>("exportRange");
  range.classList.remove("bad");
  // выбранные миниатюры — готовый диапазон
  if (selection.length > 1) { exp.pages = "range"; range.value = selection.map((i) => i + 1).join(", "); }
  renderExport();
  exportDlg.returnValue = "";
  exportDlg.showModal();
}
exportDlg.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("button[data-v]");
  if (!b) return;
  const box = b.closest<HTMLElement>("#exportFormats, #exportPages, #exportDpi, #exportMode");
  if (box?.id === "exportFormats") exp.fmt = b.dataset.v!;
  else if (box?.id === "exportPages") { exp.pages = b.dataset.v!; if (exp.pages === "range") queueMicrotask(() => $("exportRange").focus()); }
  else if (box?.id === "exportDpi") exp.dpi = +b.dataset.v!;
  else if (box?.id === "exportMode") exp.mode = b.dataset.v!;
  renderExport();
});
// двойной щелчок по формату — сразу экспорт
$("exportFormats").addEventListener("dblclick", (e) => { if ((e.target as HTMLElement).closest(".fmt")) $("exportGo").click(); });
$("exportGo").addEventListener("click", (e) => {
  if (exp.pages === "range" && !parseRange($<HTMLInputElement>("exportRange").value, doc?.numPages ?? 0)) {
    e.preventDefault();
    $("exportRange").classList.add("bad");
    $("exportRange").focus();
  }
});
$("exportRange").addEventListener("input", () => $("exportRange").classList.remove("bad"));
exportDlg.addEventListener("close", async () => {
  if (exportDlg.returnValue !== "ok" || !doc) return;
  try { localStorage.setItem("as-pdf.export", JSON.stringify({ fmt: exp.fmt, dpi: exp.dpi, mode: exp.mode })); } catch { /* не запомним */ }
  const f = FORMATS.find((x) => x.id === exp.fmt) ?? FORMATS[0];
  const list = exp.pages === "current" ? [viewer.currentPageNumber]
    : exp.pages === "range" ? parseRange($<HTMLInputElement>("exportRange").value, doc.numPages) ?? []
    : Array.from({ length: doc.numPages }, (_, i) => i + 1);
  const base = baseName(fileName) + (list.length === 1 && doc.numPages > 1 ? ` (стр. ${list[0]})` : "");
  try {
    let out: { blob: Blob; name: string };
    if (f.group === "image") {
      const step = progress(f.id === "tiff" ? "Готовлю TIFF" : "Готовлю картинки");
      out = f.id === "tiff"
        ? { blob: await fmt.toTiff(doc, list, exp.dpi, step), name: `${base}.tiff` }
        : await fmt.toImages(doc, list, baseName(fileName), f.id as fmt.ImageKind, exp.dpi, step);
    } else if (f.id === "docx" || f.id === "odt" || f.id === "html") {
      // с вёрсткой: свой экземпляр pdf.js по текущим байтам (с пометками) — ему нужны имена шрифтов
      const own = await openPdfJs(await currentBytes(), true).promise;
      try {
        const { readLayout, layoutHasContent } = await import("../layout");
        const { DOCX_MIME, exactFiles, toHtmlLayout } = await import("../rich");
        const edit = f.id !== "html" && exp.mode === "edit";
        const lay = await readLayout(own, list, progress("Переношу текст и картинки"), true, edit);
        if (!layoutHasContent(lay)) return toast("На этих страницах нечего переносить", true);
        let blob: Blob;
        if (f.id === "html") blob = toHtmlLayout(lay, baseName(fileName));
        else {
          const files = edit ? (await import("../flow")).flowFiles(lay) : exactFiles(lay);
          blob = f.id === "odt" ? (await import("../odt")).toOdt(files) : (await import("../zip")).zip(files, DOCX_MIME);
        }
        out = { blob, name: `${base}.${f.ext}` };
      } finally {
        await own.loadingTask.destroy();
      }
    } else if (f.id === "xlsx" || f.id === "csv") {
      // таблицы — по линиям сетки (и на сканах), ячейка в ячейку; картинки не нужны
      const own = await openPdfJs(await currentBytes(), true).promise;
      try {
        const { readLayout } = await import("../layout");
        const lay = await readLayout(own, list, progress("Ищу таблицы"), false);
        const csv = async (l: typeof lay) => { const { sheetRows } = await import("../rich"); return fmt.toCsv(l.map((p) => ({ blocks: [], ...sheetRows(p) }))); };
        if (!lay.some((p) => p.rows.length || p.turned.length)) return toast("На этих страницах нет текста — это скан. Сначала распознайте текст (кнопка OCR)", true);
        out = { blob: f.id === "xlsx" ? (await import("../excel")).toXlsxStyled(lay, list) : await csv(lay), name: `${base}.${f.ext}` };
      } finally {
        await own.loadingTask.destroy();
      }
    } else {
      const text = await fmt.readPages(doc, list, progress("Извлекаю текст"));
      if (!fmt.hasText(text)) return toast("На этих страницах нет текста — это скан. Сначала распознайте текст (кнопка OCR)", true);
      const blob = { rtf: fmt.toRtf, md: fmt.toMarkdown, txt: fmt.toTxt}[f.id]!(text);
      out = { blob, name: `${base}.${f.ext}` };
    }
    busy(null);
    if (await saveFile(out.blob, out.name)) toast(`Сохранено: ${out.name}`);
  } catch (err) {
    console.error(err);
    toast("Не получилось выполнить экспорт", true);
  } finally {
    busy(null);
  }
});

// ---------- Печать: своё окно ----------
export const openPrint = initPrint({
  doc: () => doc,
  current: () => viewer.currentPageNumber,
  selection: () => selection,
  busy,
  progress,
  toast,
});

// ---------- Сохранить для архива: PDF/A-2b (pdfa.ts) ----------
export async function savePdfA() {
  if (!doc) return;
  const ctrl = new AbortController(), cancel = $("busyCancel"), stop = () => ctrl.abort();
  busy("Готовлю PDF/A…");
  cancel.addEventListener("click", stop);
  try {
    const { pagesToRaster, readMeta, toPdfA } = await import("../pdfa");
    let { bytes } = await rewriteClean(await currentBytes());
    const meta = await readMeta(bytes), pagesN = await pagesToRaster(bytes);
    if (pagesN.length) {
      // шрифта нет ни в файле, ни на компьютере: страница — картинкой, текст распознаём, чтобы искался
      cancel.hidden = false;
      const src = openPdfJs(bytes);
      const r = await applyRedactions(await src.promise, bytes, pagesN.map((page) => ({ page, rect: [-20, -20, -10, -10] })), (d, t) => busy(`Страница ${Math.min(d + 1, t)} из ${t}`), false);
      await src.destroy();
      const tmp = openPdfJs(r.bytes);
      bytes = await (await import("../ocr")).ocr(await tmp.promise, r.bytes, r.pages, (n) => busy(`Распознаю страницу ${n}`), ctrl.signal);
      await tmp.destroy();
    }
    const out = await toPdfA(bytes, systemFont, meta, async () => new Uint8Array(await (await fetch(`${ASSETS}iccs/CGATS001Compat-v2-micro.icc`)).arrayBuffer()));
    busy(null);
    const saved = await saveFile(new Blob([out as BlobPart], { type: "application/pdf" }), `${baseName(fileName)} (PDF-A).pdf`);
    if (saved) toast(pagesN.length ? `Сохранено в PDF/A. Страниц картинкой: ${pagesN.length} — в файле не было их шрифтов` : "Сохранено в PDF/A-2b");
  } catch (e) {
    if ((e as Error).name === "AbortError") return toast("Отменено");
    console.error(e);
    toast(`Не получилось сохранить в PDF/A: ${(e as Error).message}`, true);
  } finally {
    cancel.removeEventListener("click", stop);
    cancel.hidden = true;
    busy(null);
  }
}
