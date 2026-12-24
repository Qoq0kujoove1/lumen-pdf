// Открытый документ: открытие, показ, операции со страницами, отмена, очистка памяти.
import { type PDFDocumentProxy, PasswordResponses } from "pdfjs-dist";
import { RenderingStates } from "pdfjs-dist/web/pdf_viewer.mjs";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import * as pages from "../pages";
import { Thumbs } from "../thumbs";
import { desktop, initialFiles, isImage, isPdf, openPdfDialog, openUrl, purgeVersions, readBytes, readRefs, takeHandoff, userName } from "../platform";
import { dropSessionDrafts } from "../drafts";
import { historyBudget } from "../perf";
import { pagesWithoutText } from "../scan";
import { sealStoredSignature } from "../signature";
import { $, busy, container, eventBus, findController, linkService, openPdfJs, settings, toast, viewer } from "./core";
import { activate, openInTab, renderTabs } from "./tabs";
import { active, autoSavedAt, dirty, doc, editorRedo, editorUndo, fileName, history, lastScale, setState, tabs } from "./state";
import { addPages } from "./recognition";
import { applyScroll, change } from "./preferences";
import { checkSigsLater } from "./signing";
import { closeCompare } from "./versions";
import { currentBytes, flushAuto, markChanged, offerDrafts } from "./saving";
import { fldLayer, picLayer } from "./objects";
import { ftStyles, setTool } from "./tools";
import { linesCache, parasCache } from "./text";
import { notesPane } from "./notes";
import { pageNum } from "./reading";
import { redactor, updateRedact } from "./redaction";
import { refreshNotes, renderOutline } from "./bookmarks";

export const thumbs = new Thumbs($("thumbs"), {
  go: (n) => { viewer.currentPageNumber = n; },
  select: (sel) => onSelect(sel),
  move: (order) => pageOp("Порядок страниц изменён", (b) => pages.reorder(b, order), order.indexOf(viewer.currentPageNumber - 1) + 1),
  toTab: (sel, key) => copyPagesToTab(sel, key),
});

/** Миниатюры брошены на вкладку: копии страниц — в конец того документа (там отменяется Ctrl+Z), вкладка открывается. */
async function copyPagesToTab(sel: number[], key: number) {
  const target = tabs.find((t) => t.key === key);
  if (!doc || !target || target === active) return;
  busy("Копирую страницы…");
  let part: Uint8Array;
  try { part = await pages.extract(await currentBytes(), sel); } finally { busy(null); }
  await activate(target);
  if (active !== target || !doc) return;
  const file = new File([part as BlobPart], "страницы.pdf", { type: "application/pdf" });
  const n = doc.numPages;
  await pageOp(`Добавлено страниц: ${sel.length}`, (b) => pages.insertFiles(b, [file], n - 1), n + 1);
}

export async function load(bytes: Uint8Array, name: string, opts: { page?: number; keepHistory?: boolean } = {}) {
  const task = openPdfJs(bytes);
  task.onPassword = (update: (pwd: string) => void, reason: number) => askPassword(reason === PasswordResponses.INCORRECT_PASSWORD).then((p) => (p === null ? task.destroy() : update(p)));
  let next: PDFDocumentProxy;
  try {
    next = await task.promise;
  } catch (e) {
    if ((e as Error).name === "AbortException" || task.destroyed) return false;
    console.error(e);
    toast(`Не удалось открыть «${name}»: файл повреждён или это не PDF`, true);
    return false;
  }
  const old = doc;
  setState({ doc: next });
  setState({ loadedBytes: bytes });
  document.querySelector(".body")!.classList.remove("no-doc"); // до setDocument: «по ширине» считается от готовой раскладки
  setState({ fileName: name });
  if (!opts.keepHistory) history.clear();
  // Подписка — до setDocument: «страницы готовы» может прийти, пока ждём закрытия прежнего документа;
  // иначе обработчик пропускал свой документ и срабатывал на следующем с чужими настройками.
  eventBus.on("pagesinit", function once() {
    eventBus.off("pagesinit", once);
    applyScroll();
    viewer.currentScaleValue = opts.page ? String(lastScale || settings.zoom) : settings.zoom;
    if (opts.page) viewer.currentPageNumber = Math.min(opts.page, next.numPages);
    // новый документ — с начала первой страницы, а не с прокрутки прежнего (pdf.js её сохранял)
    else requestAnimationFrame(() => { if (doc === next) viewer.scrollPageIntoView({ pageNumber: 1 }); });
  });
  viewer.setDocument(next);
  linkService.setDocument(next, null);
  findController.setDocument?.(next);
  await old?.loadingTask.destroy();
  (next.annotationStorage as unknown as { onSetModified: () => void }).onSetModified = markChanged;
  if (!opts.keepHistory) { setDirty(false); setState({ autoSavedAt: "" }); } // иначе «несохранено» выставляет тот, кто вызвал
  renderOutline(next);
  await thumbs.set(next);
  thumbs.current(opts.page ?? 1);
  $("empty").hidden = true;
  $("zoom").hidden = false;
  $("pageCount").textContent = String(next.numPages);
  pageNum.value = String(Math.min(opts.page ?? 1, next.numPages));
  ($("pgAdd") as HTMLButtonElement).disabled = false;
  $("docTitle").textContent = name;
  $("docTitle").title = name;
  updateInfo();
  redactor.boxes = []; // прямоугольники привязаны к страницам прежнего документа
  linesCache.clear();
  parasCache.clear();
  picLayer.reset();
  fldLayer.reset();
  ftStyles.clear(); // надписи прежнего документа уже записаны в файл со своим шрифтом
  closeCompare(); // и подсветка сравнения тоже
  if (!opts.keepHistory) {
    $("notesCount").textContent = "";
    if (!notesPane.hidden) queueMicrotask(refreshNotes);
  }
  updateRedact();
  setTool("none", false);
  // Свежий файл без текста на первых страницах — предлагаем распознать.
  $("scanBanner").hidden = true;
  if (!opts.keepHistory) {
    const sample = Math.min(3, next.numPages);
    pagesWithoutText(next, sample).then((empty) => { if (doc === next && empty.length === sample) $("scanBanner").hidden = false; }).catch(() => {});
  }
  checkSigsLater(next);
  return true;
}

export async function updateInfo() {
  if (!doc) return;
  const { info } = (await doc.getMetadata().catch(() => ({ info: {} }))) as { info: Record<string, unknown> };
  // Chrome и некоторые программы пишут в заголовок адрес страницы — такой не показываем.
  const t = typeof info?.Title === "string" ? info.Title.trim() : "";
  const title = t && !/^(about:|https?:|file:)/i.test(t) ? t + " · " : "";
  const n = doc.numPages;
  const word = n % 10 === 1 && n % 100 !== 11 ? "страница" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? "страницы" : "страниц";
  $("docInfo").textContent = `${title}${n} ${word}${dirty ? " · есть несохранённые изменения" : autoSavedAt ? ` · сохранено в ${autoSavedAt}` : ""}`;
}

export function setDirty(v: boolean) {
  if (dirty === v) return;
  setState({ dirty: v });
  updateInfo();
  renderTabs();
}

export function askPassword(wrong: boolean) {
  const dlg = $<HTMLDialogElement>("pwdDlg");
  const input = $<HTMLInputElement>("pwdInput");
  $("pwdMsg").textContent = wrong ? "Пароль не подошёл. Попробуйте ещё раз." : "Введите пароль, чтобы открыть файл.";
  input.value = "";
  dlg.returnValue = "";
  dlg.showModal();
  return new Promise<string | null>((ok) => dlg.addEventListener("close", () => ok(dlg.returnValue === "ok" ? input.value : null), { once: true }));
}

// ---------- Открытие ----------
/** PDF открываются каждый в своей вкладке; картинки — одним новым PDF. */
async function openFiles(files: File[], id?: number) {
  const pdfs = files.filter(isPdf);
  const imgs = files.filter(isImage);
  if (!pdfs.length && !imgs.length) return toast("Это не PDF и не картинка", true);
  busy("Открываю…");
  try {
    for (const pdf of pdfs) await openInTab(await readBytes(pdf), pdf.name, pdfs.length === 1 ? id : undefined);
    if (imgs.length) await openInTab(await pages.insertFiles(null, imgs, -1), "Картинки.pdf", undefined, true);
  } finally {
    busy(null);
  }
}

const fileInput = $<HTMLInputElement>("fileInput");
export const pick = (input: HTMLInputElement) => { input.value = ""; input.click(); };
export async function openPdf() {
  if (!desktop) return pick(fileInput);
  const o = await openPdfDialog().catch((e) => { console.error(e); toast("Не удалось открыть файл", true); return null; });
  if (o) openFiles([o.file], o.id);
}
$("openBtn").addEventListener("click", openPdf);
fileInput.addEventListener("change", () => fileInput.files?.length && openFiles([...fileInput.files]));
$("fromImages").addEventListener("click", () => pick($("imgInput") as HTMLInputElement));
$("imgInput").addEventListener("change", (e) => {
  const f = (e.target as HTMLInputElement).files;
  if (f?.length) openFiles([...f]);
});

// Перетаскивание файлов в окно (перетаскивание миниатюр обрабатывает Thumbs).
let dragDepth = 0;
const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
addEventListener("dragenter", (e) => { if (!desktop && hasFiles(e)) { dragDepth++; document.body.classList.add("dragging"); } });
addEventListener("dragleave", (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("dragging"); } });
addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  const files = [...(e.dataTransfer?.files ?? [])];
  // Файл, брошенный на миниатюры открытого документа, — добавить страницы; в остальное окно — открыть.
  if (doc && (e.target as HTMLElement).closest?.(".side")) addPages(files);
  else openFiles(files);
});

// Замазанный документ записан на диск — прежние версии этого файла с незамазанным текстом удаляем из
// «Резервных копий» (Rust purge_versions). Копия, которую Rust делает перед первой записью, — тоже среди них.
export const purgeAfterSave = new Set<number>();
export function afterFileSaved(id: number) {
  if (!purgeAfterSave.delete(id)) return;
  purgeVersions(id).then((n) => { if (n) toast(`Прежние версии файла с незамазанным текстом удалены: ${n}`); }).catch(console.error);
}

export const anyDirty = () => dirty || tabs.some((t) => t !== active && t.dirty);
const leaveMsg = "В открытых документах есть несохранённые изменения. Закрыть без сохранения?";
if (desktop) getCurrentWindow().onCloseRequested(async (e) => {
  await flushAuto();
  if (anyDirty() && !confirm(leaveMsg)) return e.preventDefault();
  await dropSessionDrafts(); // закрыли без сохранения сознательно — черновики не нужны
});
// в веб-версии черновики остаются: при следующем заходе предложим восстановить
else addEventListener("beforeunload", (e) => { if (anyDirty()) e.preventDefault(); });
// новое окно программы («Открыть в отдельном окне»): забирает документ вкладки; иначе — файлы запуска
const handoff = new URLSearchParams(location.search).get("handoff");
if (desktop && handoff) {
  takeHandoff(+handoff)
    .then((h) => openInTab(h.bytes, h.name, h.id ?? undefined, h.dirty))
    .catch((e) => toast(`Не удалось открыть документ: ${e}`, true));
} else initialFiles().then(openOpened).catch(console.error).finally(offerDrafts);
if (desktop) {
  sealStoredSignature();
  // имя в штампах и комментариях по умолчанию — из учётной записи Windows (ФИО из домена); своё — в настройках
  if (!settings.author) userName().then((n) => { if (n && !settings.author) change("author", n); });
}

/** Файлы из программы (с номерами): PDF — каждый своей вкладкой, картинки — одним новым PDF. */
export async function openOpened(list: { file: File; id?: number }[]) {
  for (const o of list.filter((o) => isPdf(o.file))) await openFiles([o.file], o.id);
  const imgs = list.filter((o) => !isPdf(o.file)).map((o) => o.file);
  if (imgs.length) await openFiles(imgs);
}

if (desktop) {
  // второй запуск (двойной щелчок по PDF при открытом окне) — файлы приходят сюда, окно уже на переднем плане
  // окон программы может быть несколько: события — только этому окну
  const win = getCurrentWebviewWindow();
  win.listen<{ id: number; name: string }[]>("lumen://open", async (e) => openOpened(await readRefs(e.payload))).catch(console.error);
  // перетаскивание в окно принимает Tauri: у файла есть путь, «Сохранить» и автосохранение пишут поверх него
  win.listen<{ files: { id: number; name: string }[]; x: number; y: number }>("lumen://dropped", async (e) => {
    const list = await readRefs(e.payload.files);
    if (!list.length) return toast("Это не PDF и не картинка", true);
    if (doc && document.elementFromPoint(e.payload.x, e.payload.y)?.closest(".side")) return addPages(list.map((o) => o.file));
    await openOpened(list);
  }).catch(console.error);
  getCurrentWebview().onDragDropEvent((e) => {
    document.body.classList.toggle("dragging", e.payload.type === "enter" || e.payload.type === "over");
  }).catch(console.error);
}

// Ссылки из PDF: показываем адрес и спрашиваем — так фишинговая ссылка в документе не откроется незаметно.
container.addEventListener("click", (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>(".annotationLayer a[href]");
  if (!a || !/^(https?:|mailto:)/i.test(a.href)) return;
  e.preventDefault();
  // в программе спрашивает сама оболочка на Rust (системным окном) — веб-часть этот вопрос обойти не может
  if (desktop) return void Promise.resolve(openUrl(a.href)).catch(() => {});
  if (confirm(`Открыть ссылку в браузере?

${a.href}`)) openUrl(a.href);
}, true);

// Без документа кнопки, которым он нужен, бледные (класс needs-doc), но не немые: подсказываем, что делать.
addEventListener("click", (e) => {
  if (doc || !(e.target as HTMLElement).closest?.(".needs-doc")) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  toast("Сначала откройте PDF: кнопка «Открыть PDF» или перетащите файл в окно");
  const open = $("openBtn");
  open.classList.remove("nudge");
  void open.offsetWidth; // перезапуск анимации
  open.classList.add("nudge");
}, true);

// ---------- Отмена: сначала пометки (pdf.js), потом операции со страницами ----------
export function updateUndo() {
  ($("undo") as HTMLButtonElement).disabled = !editorUndo && !history.length;
  ($("redo") as HTMLButtonElement).disabled = !editorRedo;
  $("undo").title = !editorUndo && history.length ? `Отменить: ${history.lastLabel!.toLowerCase()} (Ctrl+Z)` : "Отменить (Ctrl+Z)";
}
export async function undo() {
  if (editorUndo) return eventBus.dispatch("editingaction", { source: null, name: "undo" });
  const h = history.pop();
  if (!h) return;
  busy("Отменяю…");
  try {
    await load(h.bytes, fileName, { page: h.page, keepHistory: true });
    markChanged();
    toast(`Отменено: ${h.label.toLowerCase()}`);
  } finally {
    busy(null);
    updateUndo();
  }
}
export const redo = () => eventBus.dispatch("editingaction", { source: null, name: "redo" });
$("undo").addEventListener("click", undo);
$("redo").addEventListener("click", redo);

// ---------- Страницы ----------
function onSelect(sel: number[]) {
  setState({ selection: sel });
  for (const id of ["pgRotL", "pgRotR", "pgExtract", "pgDelete"]) ($(id) as HTMLButtonElement).disabled = !sel.length;
  $("selInfo").textContent = sel.length > 1 ? `выбрано ${sel.length}` : "";
}
/** Общая схема: текущие байты (с пометками) → pdf-lib → открыть заново на нужной странице. */
export async function pageOp(label: string, op: (b: Uint8Array) => Promise<Uint8Array>, page = viewer.currentPageNumber) {
  if (!doc) return;
  busy("Минутку…");
  try {
    const before = await currentBytes();
    const after = await op(before);
    history.push(before, viewer.currentPageNumber, label);
    // общие с другими шагами куски хранятся один раз — шаг стоит столько, сколько в нём изменилось;
    // держим не больше 30 шагов и бюджета памяти (на слабых компьютерах меньше), но хотя бы один шаг
    history.trim(30, historyBudget);
    setState({ lastScale: viewer.currentScaleValue || viewer.currentScale });
    await load(after, fileName, { page: Math.max(1, page), keepHistory: true });
    markChanged();
    toast(label);
  } catch (e) {
    if ((e as Error).name === "AbortError") return toast((e as Error).message || "Отменено");
    if ((e as Error).name === "EditError") return toast(`Не получилось изменить текст: ${(e as Error).message}`, true);
    console.error(e);
    toast(/encrypt/i.test(String(e)) ? "Файл защищён от изменений владельцем" : "Не получилось изменить страницы", true);
  } finally {
    busy(null);
    updateUndo();
  }
}

// ---------- Память ----------
// pdf.js держит разобранные шрифты и картинки всех пролистанных страниц, пока его не попросят их отпустить
// (в полном просмотрщике Firefox это делает таймер простоя, в компоненте его нет). На 200 страницах это
// сотни мегабайт — чистим через 8 с простоя, когда ничего не рисуется.
let cleanupTimer = 0;
const scheduleCleanup = () => { clearTimeout(cleanupTimer); cleanupTimer = window.setTimeout(freeMemory, 8000); };
function freeMemory() {
  if (!doc) return;
  const drawing = Array.from({ length: doc.numPages }, (_, i) => viewer.getPageView(i)?.renderingState).some((s) => s === RenderingStates.RUNNING);
  if (!$("busy").hidden || thumbs.rendering || drawing) return scheduleCleanup(); // занято — позже
  viewer.cleanup();
  doc.cleanup().catch(() => {});
}
eventBus.on("pagerendered", scheduleCleanup);
