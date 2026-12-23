import "pdfjs-dist/web/pdf_viewer.css";
import "./styles.css";
import {
  AnnotationEditorParamsType as P,
  AnnotationEditorType as E,
  AnnotationMode,
  GlobalWorkerOptions,
  PasswordResponses,
  getDocument,
  type PDFDocumentProxy,
} from "pdfjs-dist";
import { EventBus, GenericL10n, LinkTarget, PDFFindController, PDFLinkService, PDFViewer, RenderingStates, ScrollMode, SpreadMode } from "pdfjs-dist/web/pdf_viewer.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import * as pages from "./pages";
import * as fmt from "./formats";
import { Thumbs } from "./thumbs";
import { SIGN_KEY, sealStoredSignature, setupSignature } from "./signature";
import { pagesWithoutText } from "./scan";
import { PRESETS, RedactLayer, applyRedactions, findBoxes, type Fill } from "./redact";
import { STAMPS, stampFile } from "./stamps";
import { addComment, listNotes, removeNote, type Note } from "./notes";
import { LEVELS, compress, type Level } from "./compress";
import { diffWords, docWords, type Hunk } from "./compare";
import { rewriteClean } from "./clean";
import { pageLines, paragraphs, type Line, type Para } from "./lines";
import { BoxLayer } from "./boxes";
import type { Kind } from "./formdesign";
import { measure, type Rect } from "./textgeom";
import { FAMILIES, cssFamily, type TextStyle } from "./fonts";
import { historyBudget, lowMemory, maxCanvasPixels } from "./perf";
import { UndoHistory } from "./undo";
import { ACCENTS, applyLook, loadSettings, onSystemTheme, saveSettings, type Settings } from "./settings";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { appIntegrity, integrityStatus, purgeVersions, reportError, reportPreview, reportSave, systemFont, userName, updateCheck, updateInstall, updateKind, type SealStatus, type UpdateInfo } from "./platform";
import { initPrint, parseRange } from "./printdlg";
import { chapters, locate, toMarks, writeOutline, type Mark } from "./outline";
import { columnOrder } from "./columns";
import { hasOffscreen } from "./canvas";
import { partNames, planChapters, planEvery, uniqueNames, type Range } from "./batch";
import { zip } from "./zip";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { adoptDraft, draftBytes, dropDraft, dropSessionDrafts, orphanDrafts, putDraft } from "./drafts";
import { convertOffice, folderPdfs, openWindow, policies, readFileRef, takeHandoff, uid, signCerts, signData, verifySignature, type Policies } from "./platform";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { baseName, clearBackups, clearRecent, desktop, fileVersions, initialFiles, isImage, isPdf, openBackups, openPdfDialog, openPdfsDialog, openRecent, openUrl, pickFolder, readBytes, readRefs, readVersion, recentFiles, saveFile, saveNear, type VersionItem } from "./platform";

GlobalWorkerOptions.workerSrc = workerUrl;
const ASSETS = new URL("pdfjs/", document.baseURI).href;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const $$ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)];

// ---------- Настройки: тема, акцент, масштаб, листание ----------
let settings = loadSettings();

// ---------- Политики IT (реестр, policy.rs) ----------
// Заданное администратором подставляем в настройки и закрываем от правки; в свои настройки пользователя не пишем
let policy: Policies = {};
const ownSettings: Partial<Settings> = {};
const policyReady = policies().then((p) => {
  policy = p;
  if (p.autosave != null) { ownSettings.autosave = settings.autosave; settings.autosave = p.autosave; }
  if (p.department) { ownSettings.dept = settings.dept; settings.dept = p.department; }
  if (p.remember_signature === false) try { localStorage.removeItem(SIGN_KEY); } catch { /* уже нет */ }
  renderSettings();
}).catch(console.error);
function lockByPolicy() {
  const lock = (el: HTMLInputElement, on: boolean) => {
    el.disabled = on;
    const row = el.closest<HTMLElement>("label")!;
    row.classList.toggle("locked", on);
    row.title = on ? "Задано администратором" : "";
  };
  lock(document.querySelector<HTMLInputElement>('[data-set="autosave"]')!, policy.autosave != null);
  lock(document.querySelector<HTMLInputElement>('[data-set="dept"]')!, !!policy.department);
  const remember = $<HTMLInputElement>("signRemember");
  remember.closest("label")!.hidden = policy.remember_signature === false;
  if (policy.remember_signature === false) remember.checked = false;
  if (policy.updates === false) {
    ($("updCheck") as HTMLButtonElement).disabled = true;
    $("updSource").textContent = "Проверка обновлений выключена администратором";
  }
}

applyLook(settings);
onSystemTheme(() => applyLook(settings));

// ---------- Подсказки и ожидание ----------
let toastTimer = 0;
/** Последние ошибки — уходят в отчёт «Сообщить об ошибке». Только в памяти, на диск не пишутся. */
const errorLog: string[] = [];
function logError(text: string) {
  errorLog.push(`${new Date().toLocaleTimeString("ru-RU")} ${text.slice(0, 300)}`);
  if (errorLog.length > 10) errorLog.shift();
}
addEventListener("error", (e) => logError(`${e.message} (${String(e.filename).split("/").pop()}:${e.lineno})`));
addEventListener("unhandledrejection", (e) => logError(String(e.reason?.stack ?? e.reason).split("\n").slice(0, 2).join(" ")));
function toast(text: string, bad = false) {
  if (bad) logError(text);
  const t = $("toast");
  t.textContent = text;
  t.classList.toggle("bad", bad);
  t.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove("on"), bad ? 5000 : 2600);
}
const busy = (text: string | null) => {
  $("busy").hidden = text === null;
  if (text !== null) $("busyText").textContent = text;
};
const progress = (what: string) => (done: number, total: number) => busy(`${what}: ${done} из ${total}`);

// ---------- Просмотрщик pdf.js ----------
const container = $<HTMLDivElement>("viewerContainer");
const eventBus = new EventBus();
// Ссылки из PDF — только в новом окне и без доступа к нашему окну.
const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: "noopener noreferrer nofollow" });
const findController = new PDFFindController({ eventBus, linkService });
// подписи pdf.js у пометок (кнопки, подсказки, диктор): public/l10n/ru.ftl, чего там нет — по-английски
const l10n = new GenericL10n("ru");
const viewer = new PDFViewer({
  container,
  viewer: $<HTMLDivElement>("viewer"),
  eventBus,
  linkService,
  findController,
  // scriptingManager не передаём: JavaScript внутри PDF не выполняется вообще.
  annotationMode: AnnotationMode.ENABLE_FORMS,
  annotationEditorMode: E.NONE,
  annotationEditorHighlightColors: "yellow=#FFE45C,green=#7CE38B,blue=#7CC4FA,pink=#FF8FC0,red=#FF6B6B",
  imageResourcesPath: ASSETS + "images/",
  maxCanvasPixels, // на слабых компьютерах страница не рисуется крупнее 8 Мп — дальше растягивается и дорисовывается видимый кусок
  l10n, // подсказки у пометок по-русски
});
l10n.translate(container); // переданный словарь pdf.js сам к странице не подключает
linkService.setViewer(viewer);

const thumbs = new Thumbs($("thumbs"), {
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

let doc: PDFDocumentProxy | null = null;
let fileName = "";
let fileId: number | undefined; // в программе: открытый с диска файл, «Сохранить» пишет поверх него
let dirty = false; // есть несохранённые изменения
let rev = 0; // счётчик правок: автосохранение снимает «несохранено», только если за время записи правок не было
let autoSavedAt = ""; // время последнего автосохранения текущего документа
let selection: number[] = [];
// для отмены операций со страницами; у каждой вкладки своя. Хранит не копии, а общие куски байтов (undo.ts)
let history = new UndoHistory();
let loadedBytes: Uint8Array = new Uint8Array(); // с чего открыт текущий документ: без новых пометок его и храним во вкладке
let editorUndo = false, editorRedo = false;

/**
 * forLayout — для экспорта с вёрсткой: имена шрифтов (в просмотре — лишняя память) и отрисовка в этом потоке
 * (в отдельном потоке отрисовки pdf.js 6.5 теряет фильтр команд — слои выходили целой страницей).
 */
const openPdfJs = (bytes: Uint8Array, forLayout = false) =>
  getDocument({
    fontExtraProperties: forLayout,
    disableWorkerRendering: forLayout,
    data: bytes.slice(), // pdf.js забирает буфер в worker — отдаём копию, оригинал нужен для отмены
    cMapUrl: ASSETS + "cmaps/",
    standardFontDataUrl: ASSETS + "standard_fonts/",
    wasmUrl: ASSETS + "wasm/",
    iccUrl: ASSETS + "iccs/",
    // картинки на внеэкранных холстах в фоновом потоке быстрее, но держат память видеокарты — на слабых машинах без них
    isOffscreenCanvasSupported: !lowMemory && hasOffscreen,
    enableXfa: false, // XFA-формы pdf.js превращает в HTML — лишняя поверхность атаки, такие формы редки
  });

async function load(bytes: Uint8Array, name: string, opts: { page?: number; keepHistory?: boolean } = {}) {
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
  doc = next;
  loadedBytes = bytes;
  document.querySelector(".body")!.classList.remove("no-doc"); // до setDocument: «по ширине» считается от готовой раскладки
  fileName = name;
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
  if (!opts.keepHistory) { setDirty(false); autoSavedAt = ""; } // иначе «несохранено» выставляет тот, кто вызвал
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

async function updateInfo() {
  if (!doc) return;
  const { info } = (await doc.getMetadata().catch(() => ({ info: {} }))) as { info: Record<string, unknown> };
  // Chrome и некоторые программы пишут в заголовок адрес страницы — такой не показываем.
  const t = typeof info?.Title === "string" ? info.Title.trim() : "";
  const title = t && !/^(about:|https?:|file:)/i.test(t) ? t + " · " : "";
  const n = doc.numPages;
  const word = n % 10 === 1 && n % 100 !== 11 ? "страница" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? "страницы" : "страниц";
  $("docInfo").textContent = `${title}${n} ${word}${dirty ? " · есть несохранённые изменения" : autoSavedAt ? ` · сохранено в ${autoSavedAt}` : ""}`;
}

function setDirty(v: boolean) {
  if (dirty === v) return;
  dirty = v;
  updateInfo();
  renderTabs();
}

function askPassword(wrong: boolean) {
  const dlg = $<HTMLDialogElement>("pwdDlg");
  const input = $<HTMLInputElement>("pwdInput");
  $("pwdMsg").textContent = wrong ? "Пароль не подошёл. Попробуйте ещё раз." : "Введите пароль, чтобы открыть файл.";
  input.value = "";
  dlg.returnValue = "";
  dlg.showModal();
  return new Promise<string | null>((ok) => dlg.addEventListener("close", () => ok(dlg.returnValue === "ok" ? input.value : null), { once: true }));
}

// ---------- Вкладки ----------
// Активная вкладка живёт в общих переменных (doc, fileName, history…); неактивные хранят байты документа
// (вместе с несохранёнными пометками), историю отмены, страницу и масштаб.
type Tab = { key: number; name: string; fileId?: number; dirty: boolean; history: UndoHistory; bytes: Uint8Array; page: number; scale: string | number; draft: string };
const tabs: Tab[] = [];
let active: Tab | null = null;
let tabSeq = 0;

async function stashActive() {
  if (!active || !doc) return;
  await flushAuto(); // правка, ждущая автосохранения, уходит в файл до смены вкладки
  active.bytes = doc.annotationStorage.size ? await currentBytes() : loadedBytes;
  active.page = viewer.currentPageNumber;
  active.scale = viewer.currentScaleValue || viewer.currentScale;
  active.dirty = dirty;
  active.history = history;
  active.name = fileName;
  active.fileId = fileId;
}

/**
 * Смена документа с эффектом: прежний уезжает в сторону новой вкладки и гаснет, новый выезжает навстречу.
 * dir: 1 — вкладка правее, -1 — левее. В экономичном режиме и при «меньше движения» в Windows — без эффекта.
 */
const calm = () => document.body.classList.contains("eco") || matchMedia("(prefers-reduced-motion: reduce)").matches;
async function swap<T>(dir: number, work: () => Promise<T>): Promise<T> {
  // «Переключаю…» — только если документ грузится заметно долго, иначе вспышка мешает эффекту
  const slow = setTimeout(() => busy("Переключаю…"), 600);
  const animate = !calm() && !!active;
  try {
    if (animate) {
      container.style.setProperty("--dir", String(dir));
      container.classList.add("swap-out");
      await new Promise((r) => setTimeout(r, 160));
    }
    return await work();
  } finally {
    clearTimeout(slow);
    busy(null);
    if (animate) {
      container.classList.replace("swap-out", "swap-in");
      void container.offsetWidth; // зафиксировать начальное положение, чтобы переход сработал
      container.classList.remove("swap-in");
    }
  }
}

async function activate(tab: Tab) {
  if (tab === active) return;
  const dir = active && tabs.indexOf(tab) < tabs.indexOf(active) ? -1 : 1;
  await swap(dir, async () => {
    await stashActive();
    active = tab;
    history = tab.history;
    fileId = tab.fileId;
    lastScale = tab.scale;
    await load(tab.bytes, tab.name, { page: tab.page, keepHistory: true });
    autoSavedAt = "";
    setDirty(tab.dirty);
    if (tab.dirty) scheduleAuto(); // например, в фоне распознали текст, пока вкладка была не на виду
    renderTabs();
    updateUndo();
  });
}

/** Открывает документ в новой вкладке. Тот же файл с диска уже открыт — просто переходим к нему. */
async function openInTab(bytes: Uint8Array, name: string, id?: number, isDirty = false, draft: string = uid()) {
  const same = id !== undefined && tabs.find((t) => (t === active ? fileId : t.fileId) === id);
  if (same) return activate(same);
  await swap(1, async () => {
    await stashActive();
    const prev = { history, fileName, fileId };
    history = new UndoHistory();
    if (!(await load(bytes, name))) {
      ({ history, fileName, fileId } = prev); // не открылся — остаёмся на прежней вкладке
      return;
    }
    fileId = id;
    active = { key: ++tabSeq, name, fileId: id, dirty: isDirty, history, bytes, page: 1, scale: settings.zoom, draft };
    tabs.push(active);
    newTabKey = active.key;
    setDirty(isDirty);
    if (isDirty) scheduleAuto(); // новый PDF из картинок — сразу в черновик
    renderTabs();
    updateUndo();
  });
}
let newTabKey = -1;

/** moved — документ переехал в другое окно: ничего не спрашиваем и не сохраняем здесь. */
async function closeTab(tab: Tab, moved = false) {
  if (tab === active && !moved) await flushAuto();
  if (bgOcr?.tab === tab) bgOcr.ctrl.abort(); // распознавать закрытое незачем
  const isDirty = tab === active ? dirty : tab.dirty;
  if (isDirty && !moved && !confirm(`В «${tab === active ? fileName : tab.name}» есть несохранённые изменения. Закрыть без сохранения?`)) return;
  dropDraft(tab.draft);
  const i = tabs.indexOf(tab);
  tabs.splice(i, 1);
  (tab === active ? history : tab.history).clear(); // её шаги отмены больше не нужны
  if (tab !== active) return renderTabs();
  active = null; // закрываемую не сохраняем
  const next = tabs[Math.min(i, tabs.length - 1)];
  if (next) return activate(next);
  await closeDocument();
}

/** Последняя вкладка закрыта — снова стартовый экран. */
async function closeDocument() {
  const old = doc;
  doc = null;
  viewer.setDocument(null as never);
  linkService.setDocument(null, null);
  await old?.loadingTask.destroy();
  await thumbs.set(null);
  history.clear();
  fileName = "";
  fileId = undefined;
  dirty = false;
  closeCompare();
  redactor.boxes = [];
  setTool("none", false);
  $("empty").hidden = false;
  $("zoom").hidden = true;
  $("scanBanner").hidden = true;
  $("params").hidden = true;
  document.querySelector(".body")!.classList.add("no-doc");
  ($("pgAdd") as HTMLButtonElement).disabled = true;
  $("docTitle").textContent = "Lumen PDF";
  $("docInfo").textContent = "";
  renderTabs();
  updateUndo();
  renderRecent();
}

let shownTab = -1; // вкладка, к которой полосу уже прокрутили
function renderTabs() {
  $("tabbar").hidden = !tabs.length;
  const scroll = $("tabList").scrollLeft;
  $("tabList").innerHTML = tabs.map((t) => {
    const on = t === active;
    const name = on ? fileName : t.name;
    return `<div class="tab${on ? " on" : ""}${t.key === newTabKey ? " fresh" : ""}" role="tab" aria-selected="${on}" data-key="${t.key}" title="${esc(name)}">
      ${(on ? dirty : t.dirty) ? `<i class="dot" title="Есть несохранённые изменения"></i>` : ""}
      <span class="nm">${esc(name)}</span>
      <span class="x" title="Закрыть вкладку (Ctrl+W)">${$("findClose").innerHTML}</span>
    </div>`;
  }).join("");
  newTabKey = -1; // появляется с эффектом один раз
  fitTabs();
  // полосу двигаем, только когда сменился документ: иначе она прыгала бы к нему при каждой правке
  $("tabList").scrollLeft = scroll;
  if (active && active.key !== shownTab) $("tabList").querySelector(".tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  shownTab = active?.key ?? -1;
}
/** Вкладки не помещаются — стрелки «предыдущий / следующий документ» и список всех открытых. */
function fitTabs() {
  const list = $("tabList");
  const extra = [$("tabPrev"), $("tabNext"), $("tabAllWrap")];
  const scroll = list.scrollLeft;
  for (const el of extra) el.hidden = true; // место меряем без них
  const over = list.scrollWidth > list.clientWidth + 1;
  for (const el of extra) el.hidden = !over;
  list.scrollLeft = scroll; // без кнопок полоса шире, и браузер поджимал прокрутку: крайняя вкладка уходила за край
  $("tabAll").textContent = `Все: ${tabs.length}`;
  if (!over) $("tabAllMenu").hidden = true;
}
new ResizeObserver(() => {
  fitTabs();
  $("tabList").querySelector(".tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}).observe($("tabbar"));
$("tabPrev").addEventListener("click", () => cycleTab(-1));
$("tabNext").addEventListener("click", () => cycleTab(1));
$("tabAll").addEventListener("click", (e) => {
  e.stopPropagation();
  $("tabAllMenu").innerHTML = tabs.map((t) => {
    const on = t === active;
    return `<button data-key="${t.key}" class="${on ? "on" : ""}" title="${esc(on ? fileName : t.name)}">${(on ? dirty : t.dirty) ? `<i class="dot"></i>` : ""}<span class="nm">${esc(on ? fileName : t.name)}</span></button>`;
  }).join("");
  toggleMenu($("tabAllMenu"));
  $("tabAllMenu").querySelector(".on")?.scrollIntoView({ block: "nearest" });
});
$("tabAllMenu").addEventListener("click", (e) => {
  const key = (e.target as HTMLElement).closest<HTMLElement>("button")?.dataset.key;
  const t = tabs.find((x) => x.key === +(key ?? -1));
  $("tabAllMenu").hidden = true;
  if (t && t !== active) activate(t);
});
addEventListener("click", (e) => { if (!(e.target as HTMLElement).closest("#tabAllWrap")) $("tabAllMenu").hidden = true; });
$("tabList").addEventListener("wheel", (e) => {
  if (e.ctrlKey || !e.deltaY || $("tabList").scrollWidth <= $("tabList").clientWidth) return;
  e.preventDefault();
  $("tabList").scrollLeft += e.deltaY;
}, { passive: false });
const tabByEl = (e: Event) => tabs.find((t) => t.key === +((e.target as HTMLElement).closest<HTMLElement>(".tab")?.dataset.key ?? -1));
$("tabList").addEventListener("click", (e) => {
  const t = tabByEl(e);
  if (!t) return;
  if ((e.target as HTMLElement).closest(".x")) closeTab(t);
  else activate(t);
});
$("tabList").addEventListener("auxclick", (e) => { const t = tabByEl(e); if (t && e.button === 1) closeTab(t); });
$("tabNew").addEventListener("click", () => openPdf());
const cycleTab = (d: number) => {
  if (tabs.length < 2 || !active) return;
  activate(tabs[(tabs.indexOf(active) + d + tabs.length) % tabs.length]);
};

// ---------- Недавние файлы (только в программе) ----------
async function renderRecent() {
  const list = await recentFiles().catch(() => []);
  $("recent").hidden = !list.length;
  $("recentList").innerHTML = list.map((r) => `<button data-i="${r.index}" ${r.exists ? "" : "disabled"} title="${esc(r.folder)}">
      ${$("openBtn").querySelector("svg")!.outerHTML}<b>${esc(r.name)}</b><small>${r.exists ? esc(r.folder) : "файл переместили или удалили"}</small>
    </button>`).join("");
}
$("recentList").addEventListener("click", async (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-i]");
  if (!b) return;
  busy("Открываю…");
  try {
    const o = await openRecent(+b.dataset.i!);
    await openInTab(await readBytes(o.file), o.file.name, o.id);
  } catch (err) {
    toast(String(err).replace(/^Error: /, "") || "Не удалось открыть файл", true);
    renderRecent();
  } finally {
    busy(null);
  }
});
$("recentClear").addEventListener("click", async () => { await clearRecent(); renderRecent(); });
renderRecent();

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
const pick = (input: HTMLInputElement) => { input.value = ""; input.click(); };
async function openPdf() {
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
const purgeAfterSave = new Set<number>();
function afterFileSaved(id: number) {
  if (!purgeAfterSave.delete(id)) return;
  purgeVersions(id).then((n) => { if (n) toast(`Прежние версии файла с незамазанным текстом удалены: ${n}`); }).catch(console.error);
}

const anyDirty = () => dirty || tabs.some((t) => t !== active && t.dirty);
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
async function openOpened(list: { file: File; id?: number }[]) {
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

// ---------- Сохранение ----------
async function currentBytes() {
  const bytes = await doc!.saveDocument(); // с пометками, подписями и заполненными полями
  const ft = freeTextItems();
  if (!ft.any) return bytes;
  try {
    return (await (await import("./freetext")).restyleFreeTexts(bytes, ft.items, systemFont)) ?? bytes;
  } catch (e) {
    console.warn("шрифт надписей не применён", e);
    return bytes;
  }
}

async function save(as = false) {
  if (!doc) return;
  clearTimeout(autoTimer);
  autoTimer = 0;
  await autoRunning;
  busy("Сохраняю…");
  try {
    // pdf.js дописывает изменения в конец файла — прежние версии остались бы внутри; переписываем начисто
    const { bytes } = await rewriteClean(await currentBytes());
    busy(null);
    const name = /\.pdf$/i.test(fileName) ? fileName : baseName(fileName) + ".pdf";
    const r = await saveFile(new Blob([bytes as BlobPart], { type: "application/pdf" }), name, as ? undefined : fileId);
    if (r) {
      fileName = r.name;
      fileId = r.id;
      if (r.id !== undefined) afterFileSaved(r.id);
      $("docTitle").textContent = $("docTitle").title = fileName;
      setDirty(false);
      autoSavedAt = "";
      renderTabs();
      renderRecent();
      doc.annotationStorage.resetModified();
      if (active) dropDraft(active.draft);
      toast("Сохранено");
    }
  } catch (e) {
    console.error(e);
    toast("Не удалось сохранить файл", true);
  } finally {
    busy(null);
  }
}
$("saveBtn").addEventListener("click", () => save());

// ---------- Автосохранение ----------
// Через несколько секунд после последней правки. В программе — поверх открытого файла (настройка «Сохранять
// автоматически», по умолчанию включена; перед первой записью Rust откладывает исходную версию в папку копий).
// Если писать некуда (перетащенный файл, PDF из картинок, веб-версия, настройка выключена) или файл занят —
// черновик в IndexedDB (drafts.ts): после сбоя или выключения компьютера программа предложит его восстановить.
const AUTO_DELAY = 4000;
let autoTimer = 0;
let autoRunning: Promise<void> | null = null;
let autoFailShown = false;
let pointerHeld = false;
addEventListener("pointerdown", () => { pointerHeld = true; }, true);
addEventListener("pointerup", () => { pointerHeld = false; }, true);
addEventListener("pointercancel", () => { pointerHeld = false; }, true);
// пока человек рисует или печатает — откладываем
for (const ev of ["pointerdown", "keydown"]) addEventListener(ev, () => { if (autoTimer) scheduleAuto(); }, true);

function markChanged() {
  rev++;
  setDirty(true);
  scheduleAuto();
}
function scheduleAuto() {
  clearTimeout(autoTimer);
  autoTimer = window.setTimeout(() => void autoSave(), AUTO_DELAY);
}
/** Ждущее автосохранение — сейчас (перед сменой вкладки и закрытием). */
async function flushAuto() {
  if (autoTimer) await autoSave(true);
  await autoRunning;
}
const editingNow = () => pointerHeld || !!document.activeElement?.closest(".annotationEditorLayer, .textEditBox, .notes");

function autoSave(force = false): Promise<void> {
  clearTimeout(autoTimer);
  autoTimer = 0;
  if (!doc || !dirty || !active) return Promise.resolve();
  if (autoRunning || (!force && (!$("busy").hidden || editingNow()))) {
    scheduleAuto();
    return autoRunning ?? Promise.resolve();
  }
  const tab = active, d = doc, rev0 = rev, id = fileId, name = fileName;
  const toFile = desktop && settings.autosave && id !== undefined;
  autoRunning = (async () => {
    let raw: Uint8Array | null = null;
    try {
      raw = await currentBytes();
      d.annotationStorage.resetModified(); // правка во время записи снова вызовет onSetModified → rev++
      if (!toFile) return void (await putDraft(tab.draft, name, raw));
      const { bytes } = await rewriteClean(raw);
      await saveFile(new Blob([bytes as BlobPart], { type: "application/pdf" }), name, id);
      afterFileSaved(id!);
      dropDraft(tab.draft);
      autoFailShown = false;
      if (active === tab && rev === rev0) {
        autoSavedAt = new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
        setDirty(false);
        updateInfo();
      }
    } catch (e) {
      console.error(e);
      if (raw) await putDraft(tab.draft, name, raw).catch(() => {});
      // файл открыт в другой программе, только для чтения, сетевой диск отключился — говорим один раз
      if (toFile && !autoFailShown) {
        autoFailShown = true;
        toast("Не удалось сохранить автоматически: файл занят или недоступен. Копия сохранена в программе — нажмите «Сохранить»", true);
      }
    } finally {
      autoRunning = null;
    }
  })();
  return autoRunning;
}

/** Черновики, оставшиеся после сбоя или выключения компьютера, — предлагаем открыть. */
async function offerDrafts() {
  const list = await orphanDrafts().catch(() => []);
  if (!list.length) return;
  const names = list.map((d) => `«${d.name}»`);
  $("draftText").textContent = names.length === 1 ? names[0] : `${names[0]} и ещё ${names.length - 1}`;
  const bar = $("draftBanner");
  bar.hidden = false;
  $("draftOpen").onclick = async () => {
    bar.hidden = true;
    busy("Открываю…");
    try {
      for (const d of list) {
        await adoptDraft(d);
        await openInTab(await draftBytes(d), d.name, undefined, true, d.id);
      }
    } finally {
      busy(null);
    }
  };
  $("draftDrop").onclick = async () => {
    if (!confirm("Удалить несохранённые копии? Вернуть их будет нельзя.")) return;
    bar.hidden = true;
    for (const d of list) await dropDraft(d.id);
  };
}

// ---------- Инструменты пометок ----------
const TOOLS: Record<string, number> = { none: E.NONE, highlight: E.HIGHLIGHT, freetext: E.FREETEXT, ink: E.INK, stamp: E.STAMP, redact: E.NONE, comment: E.NONE, edittext: E.NONE, picture: E.NONE, fields: E.NONE };
const COLORS: Record<string, { type: number; list: string[]; value: string }> = {
  highlight: { type: P.HIGHLIGHT_COLOR, list: ["#FFE45C", "#7CE38B", "#7CC4FA", "#FF8FC0", "#FF6B6B"], value: "#FFE45C" },
  freetext: { type: P.FREETEXT_COLOR, list: ["#1E2A3D", "#3A5BC0", "#B4443F", "#2B7A55", "#94621A"], value: "#1E2A3D" },
  ink: { type: P.INK_COLOR, list: ["#1E2A3D", "#3A5BC0", "#B4443F", "#2B7A55", "#C8661F"], value: "#3A5BC0" },
};
let tool = "none";

// Подпись ≈ 5,6 см по ширине (не выше 2 см) — pdf.js иначе берёт размер по числу точек картинки.
const signature = setupSignature(async (png) => {
  const bmp = await createImageBitmap(png);
  const k = Math.min(160 / bmp.width, 56 / bmp.height);
  placeImage(png, [bmp.width * k, bmp.height * k]);
});

/** apply=false — только интерфейс: новый документ pdf.js и так открывает без инструмента, а лишний
 *  запрос «без инструмента» доходит до pdf.js с опозданием и сбивает инструмент, выбранный сразу после. */
function setTool(name: string, apply = true) {
  if (name === "sign") {
    if (!doc) return;
    signature();
    return;
  }
  tool = name;
  requestAnimationFrame(moveDrop); // ширина кнопок меняется: подпись видна только у выбранной
  redactor.active = name === "redact";
  picLayer.active = name === "picture";
  fldLayer.active = name === "fields";
  container.classList.toggle("commenting", name === "comment");
  container.classList.toggle("textediting", name === "edittext");
  if (name !== "edittext") closeTextEdit();
  if (name !== "comment") $("commentPop").hidden = true;
  $("commentAuthor").textContent = settings.author;
  for (const b of $$<HTMLButtonElement>("#tools button[data-tool]")) b.classList.toggle("on", b.dataset.tool === (name === "picture" || name === "fields" ? "stamp" : name));
  moveDrop();
  const params = $("params");
  params.hidden = !doc || name === "none";
  for (const p of $$(".param", params)) p.classList.toggle("on", p.dataset.for === name);
  if (!doc || !apply) return;
  viewer.annotationEditorMode = { mode: TOOLS[name] };
  // параметры применяем после смены режима: pdf.js выставляет их новым пометкам
  queueMicrotask(() => {
    const c = COLORS[name];
    if (c) eventBus.dispatch("switchannotationeditorparams", { source: null, type: c.type, value: c.value });
    if (name === "freetext") eventBus.dispatch("switchannotationeditorparams", { source: null, type: P.FREETEXT_SIZE, value: +$<HTMLInputElement>("ftSize").value });
    if (name === "ink") eventBus.dispatch("switchannotationeditorparams", { source: null, type: P.INK_THICKNESS, value: +$<HTMLInputElement>("inkSize").value });
  });
}

function moveDrop() {
  const on = $("tools").querySelector<HTMLElement>("button.on");
  const drop = $("toolDrop");
  if (!on) return;
  // не offsetLeft: у кнопки с меню он считается от её обёртки
  drop.style.left = on.getBoundingClientRect().left - $("tools").getBoundingClientRect().left - $("tools").clientLeft + "px";
  drop.style.width = on.offsetWidth + "px";
}
addEventListener("resize", moveDrop);
document.fonts.ready.then(moveDrop);

/** Открывает или закрывает меню; остальные меню при этом закрываются — одновременно открыто не больше одного. */
function toggleMenu(m: HTMLElement, show = m.hidden) {
  for (const other of document.querySelectorAll<HTMLElement>(".menu")) if (other !== m) other.hidden = true;
  m.hidden = !show;
}

$("tools").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
  if (!b || b.closest("#insertMenu")) return;
  if (b.id === "insertBtn") {
    e.stopPropagation();
    if (doc) toggleMenu(insertMenu);
    return;
  }
  if (b.dataset.tool) setTool(b.dataset.tool === tool && tool !== "none" ? "none" : b.dataset.tool);
});

// Меню «Вставить»: картинка, подпись, штампы
const insertMenu = $("insertMenu");
addEventListener("click", (e) => { if (!(e.target as HTMLElement).closest("#insertMenu, #insertBtn")) insertMenu.hidden = true; });
insertMenu.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-insert]");
  if (!b) return;
  insertMenu.hidden = true;
  const what = b.dataset.insert!;
  if (what === "image") pick($("stampInput") as HTMLInputElement);
  else if (what === "sign") signature();
  else if (what === "picture" || what === "fields") setTool(what);
  else if (what.startsWith("stamp:")) placeStamp(what.slice(6));
});
$("stampItems").innerHTML = `<hr><small class="menu-title">Штампы</small>` +
  STAMPS.map((s) => `<button data-insert="stamp:${s.id}"><i class="stamp-dot" style="background:${s.color}"></i>${s.name}</button>`).join("");
async function placeStamp(id: string) {
  const def = STAMPS.find((s) => s.id === id)!;
  let text: string | undefined;
  if (id === "custom") {
    text = prompt("Текст штампа", "ПРИНЯТО")?.trim();
    if (!text) return;
  }
  if (id === "seal" && !settings.dept) toast("Название на печати задаётся в настройках (шестерёнка)");
  await document.fonts.ready;
  const s = await stampFile(def, { dept: settings.dept, author: settings.author, text });
  placeImage(s.file, s.size);
}

for (const [name, c] of Object.entries(COLORS)) {
  const box = document.querySelector<HTMLElement>(`.swatches[data-param="${name}"]`)!;
  box.innerHTML = c.list.map((v) => `<button style="background:${v}" data-v="${v}" title="${v}" class="${v === c.value ? "on" : ""}"></button>`).join("");
  box.addEventListener("click", (e) => {
    const v = (e.target as HTMLElement).dataset.v;
    if (!v) return;
    c.value = v;
    for (const b of $$("button", box)) b.classList.toggle("on", b.dataset.v === v);
    eventBus.dispatch("switchannotationeditorparams", { source: null, type: c.type, value: v });
  });
}
const range = (id: string, type: number) => {
  const el = $<HTMLInputElement>(id);
  el.addEventListener("input", () => {
    $(id + "Out").textContent = el.value;
    eventBus.dispatch("switchannotationeditorparams", { source: null, type, value: +el.value });
  });
};
range("ftSize", P.FREETEXT_SIZE);
range("inkSize", P.INK_THICKNESS);

// ---------- Шрифт надписей ----------
// pdf.js шрифт надписи не выбирает: на экране меняем шрифт самой надписи, а при записи файла (currentBytes)
// freetext.ts перестраивает её вид этим шрифтом. ftStyles — какой шрифт у какой надписи (по id редактора pdf.js).
const ftStyles = new Map<string, TextStyle>();
let ftStyle: TextStyle = { family: "Arial", bold: false, italic: false };
try { ftStyle = { ...ftStyle, ...JSON.parse(localStorage.getItem("as-pdf.ftFont") || "{}") }; } catch { /* по умолчанию */ }
const fontOptions = FAMILIES.map((f) => `<option value="${f.name}" style="font-family:${f.css.replace(/"/g, "'")}">${f.name}</option>`).join("");
$("ftFont").innerHTML = fontOptions;
$("etFont").insertAdjacentHTML("beforeend", fontOptions);
function paintFt(div: HTMLElement | null | undefined, st: TextStyle) {
  if (!div) return;
  div.style.fontFamily = cssFamily(st.family);
  div.style.fontWeight = st.bold ? "700" : "400";
  div.style.fontStyle = st.italic ? "italic" : "normal";
}
function renderFt() {
  $<HTMLSelectElement>("ftFont").value = ftStyle.family;
  $("ftBold").classList.toggle("on", ftStyle.bold);
  $("ftItalic").classList.toggle("on", ftStyle.italic);
}
renderFt();
/** Рамка надписи — по тексту новым шрифтом (как pdf.js после правки), иначе в файле текст ужмётся под старую. */
function refit(ed: Editor) {
  const d = ed.div;
  if (!d) return;
  const [w, h] = [d.style.width, d.style.height];
  d.style.width = d.style.height = "";
  const r = d.getBoundingClientRect();
  d.style.width = w;
  d.style.height = h;
  const [pw, ph] = ed.parentDimensions;
  const same = ed.rotation % 180 === ed.parentRotation % 180;
  ed.width = (same ? r.width : r.height) / pw;
  ed.height = (same ? r.height : r.width) / ph;
  ed.setDims();
  ed.fixAndSetPosition();
}
function setFt(patch: Partial<TextStyle>) {
  ftStyle = { ...ftStyle, ...patch };
  try { localStorage.setItem("as-pdf.ftFont", JSON.stringify(ftStyle)); } catch { /* не запомним */ }
  renderFt();
  const ed = uiManager?.firstSelectedEditor;
  if (ed?.div?.classList.contains("freeTextEditor")) {
    ftStyles.set(ed.id, { ...ftStyle });
    paintFt(ed.editorDiv, ftStyle);
    try { refit(ed); } catch (e) { console.warn("не удалось пересчитать рамку надписи", e); }
    markChanged();
  }
}
$("ftFont").addEventListener("change", () => setFt({ family: $<HTMLSelectElement>("ftFont").value }));
$("ftBold").addEventListener("click", () => setFt({ bold: !ftStyle.bold }));
$("ftItalic").addEventListener("click", () => setFt({ italic: !ftStyle.italic }));
// новая надпись получает выбранный шрифт; уже записанные в файл (annotationElementId) хранят свой в самом файле
new MutationObserver((list) => {
  for (const m of list) for (const n of m.addedNodes) {
    if (!(n instanceof HTMLElement) || !n.classList.contains("freeTextEditor")) continue;
    const ed = uiManager?.getEditor(n.id);
    if (!ed) continue;
    if (!ftStyles.has(n.id)) {
      if (ed.annotationElementId) continue;
      ftStyles.set(n.id, { ...ftStyle });
    }
    paintFt(n.querySelector<HTMLElement>(".internal"), ftStyles.get(n.id)!);
  }
}).observe(container, { childList: true, subtree: true });

/** Надписи для freetext.ts: те, что с выбранным шрифтом, и есть ли вообще надписи-редакторы (их pdf.js пишет заново). */
function freeTextItems() {
  const items: { page: number; text: string; rect: number[]; style: TextStyle }[] = [];
  let any = false;
  for (let p = 0; p < (doc?.numPages ?? 0); p++) for (const ed of uiManager?.getEditors(p) ?? []) {
    if (!ed.div?.classList.contains("freeTextEditor") || ed.deleted) continue;
    any = true;
    const st = ftStyles.get(ed.id);
    const ser = st && ed.serialize(true);
    if (st && ser?.value) items.push({ page: ser.pageIndex, text: ser.value, rect: ser.rect, style: st });
  }
  return { items, any };
}

// Менеджер пометок pdf.js — чтобы задать размер только что вставленной картинке.
type Editor = {
  id: string; x: number; y: number; width: number | null; height: number | null; pageDimensions: [number, number]; parentDimensions: [number, number];
  rotation: number; parentRotation: number; div?: HTMLElement; editorDiv?: HTMLElement; annotationElementId?: string | null; deleted?: boolean;
  setDims(): void; fixAndSetPosition(): void; serialize(isForCopying?: boolean): { pageIndex: number; rect: number[]; value?: string } | null;
};
let uiManager: { firstSelectedEditor: Editor | null; getEditor(id: string): Editor | undefined; getEditors(page: number): Iterable<Editor> } | null = null;
eventBus.on("annotationeditoruimanager", ({ uiManager: m }: { uiManager: typeof uiManager }) => { uiManager = m; });

/**
 * Картинка (подпись, штамп) в центр видимой страницы; дальше её двигают и растягивают мышью.
 * sizePt — размер на странице в пунктах: pdf.js берёт его из числа точек картинки, крупная выходит на пол-листа.
 */
async function placeImage(file: File, sizePt?: [number, number]) {
  if (!doc) return;
  if (tool !== "stamp") setTool("stamp");
  await new Promise((r) => setTimeout(r, 0));
  const before = uiManager?.firstSelectedEditor?.id;
  eventBus.dispatch("switchannotationeditorparams", { source: null, type: P.CREATE, value: { bitmapFile: file } });
  if (!sizePt) return;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const ed = uiManager?.firstSelectedEditor;
    if (!ed || ed.id === before || !ed.width) continue;
    try {
      const [pw, ph] = ed.pageDimensions;
      const cx = ed.x + ed.width / 2, cy = ed.y + ed.height! / 2; // центр сохраняем
      ed.width = Math.min(sizePt[0] / pw, 0.9);
      ed.height = Math.min(sizePt[1] / ph, 0.9);
      ed.x = cx - ed.width / 2;
      ed.y = cy - ed.height / 2;
      ed.setDims();
      ed.fixAndSetPosition();
    } catch (e) {
      console.warn("не удалось задать размер картинки", e);
    }
    return;
  }
}
$("stampPick").addEventListener("click", () => pick($("stampInput") as HTMLInputElement));
$("stampInput").addEventListener("change", (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) placeImage(f);
});

eventBus.on("annotationeditorstateschanged", ({ details }: { details: { hasSomethingToUndo: boolean; hasSomethingToRedo: boolean } }) => {
  editorUndo = details.hasSomethingToUndo;
  editorRedo = details.hasSomethingToRedo;
  updateUndo();
});
eventBus.on("annotationeditormodechanged", ({ mode }: { mode: number }) => {
  // «Изменить текст», «Замазать» и «Комментарий» для pdf.js — тоже «без инструмента»: такое сообщение их не сбрасывает
  if (TOOLS[tool] === mode) return;
  const name = Object.keys(TOOLS).find((k) => TOOLS[k] === mode);
  if (name) setTool(name);
});

// ---------- Отмена: сначала пометки (pdf.js), потом операции со страницами ----------
function updateUndo() {
  ($("undo") as HTMLButtonElement).disabled = !editorUndo && !history.length;
  ($("redo") as HTMLButtonElement).disabled = !editorRedo;
  $("undo").title = !editorUndo && history.length ? `Отменить: ${history.lastLabel!.toLowerCase()} (Ctrl+Z)` : "Отменить (Ctrl+Z)";
}
async function undo() {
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
const redo = () => eventBus.dispatch("editingaction", { source: null, name: "redo" });
$("undo").addEventListener("click", undo);
$("redo").addEventListener("click", redo);

// ---------- Страницы ----------
function onSelect(sel: number[]) {
  selection = sel;
  for (const id of ["pgRotL", "pgRotR", "pgExtract", "pgDelete"]) ($(id) as HTMLButtonElement).disabled = !sel.length;
  $("selInfo").textContent = sel.length > 1 ? `выбрано ${sel.length}` : "";
}

let lastScale: number | string = settings.zoom;
/** Общая схема: текущие байты (с пометками) → pdf-lib → открыть заново на нужной странице. */
async function pageOp(label: string, op: (b: Uint8Array) => Promise<Uint8Array>, page = viewer.currentPageNumber) {
  if (!doc) return;
  busy("Минутку…");
  try {
    const before = await currentBytes();
    const after = await op(before);
    history.push(before, viewer.currentPageNumber, label);
    // общие с другими шагами куски хранятся один раз — шаг стоит столько, сколько в нём изменилось;
    // держим не больше 30 шагов и бюджета памяти (на слабых компьютерах меньше), но хотя бы один шаг
    history.trim(30, historyBudget);
    lastScale = viewer.currentScaleValue || viewer.currentScale;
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

// ---------- Колонки: выделение и копирование по колонкам ----------
// Текстовый слой pdf.js идёт в порядке записи в файле. Если строки двух колонок записаны вперемешку,
// выделение в левой колонке захватывает и правую. На страницах с колонками переставляем куски текста
// в порядок чтения (columns.ts); на экране ничего не двигается — у каждого куска своё место на странице.
eventBus.on("textlayerrendered", ({ pageNumber }: { pageNumber: number }) => orderColumns(pageNumber));
function orderColumns(n: number) {
  const layer = container.querySelector<HTMLElement>(`.page[data-page-number="${n}"] .textLayer`);
  if (!layer) return;
  const spans = [...layer.querySelectorAll<HTMLElement>("span")].filter((s) => !s.classList.contains("markedContent") && s.textContent?.trim());
  if (spans.length < 8) return;
  const base = layer.getBoundingClientRect();
  const boxes = spans.map((el) => {
    const r = el.getBoundingClientRect();
    return { el, text: el.textContent ?? "", x0: r.left - base.left, x1: r.right - base.left, y0: r.top - base.top, y1: r.bottom - base.top };
  }).filter((b) => b.x1 > b.x0 && b.y1 > b.y0);
  const order = columnOrder(boxes);
  layer.dataset.columns = order ? "yes" : "no";
  if (!order) return;
  const end = layer.querySelector(".endOfContent");
  for (const br of layer.querySelectorAll("br")) br.remove();
  const frag = document.createDocumentFragment();
  for (const line of order) {
    line.forEach((b, i) => {
      // куски одной строки шли с пробелом между собой только в исходном порядке — ставим его явно
      const prev = line[i - 1];
      // голый пробел между спанами Chrome при копировании выбрасывает — кладём его в свой невидимый спан
      if (prev && b.x0 - prev.x1 > 1 && !/\s$/.test(prev.text) && !/^\s/.test(b.text)) {
        const sp = b.el.cloneNode(false) as HTMLElement;
        sp.textContent = " ";
        frag.append(sp);
      }
      frag.append(b.el);
    });
    frag.append(document.createElement("br"));
  }
  layer.insertBefore(frag, end && end.parentNode === layer ? end : null);
  for (const m of layer.querySelectorAll(".markedContent")) if (!m.textContent) m.remove(); // опустевшие обёртки
}

// ---------- Правка текста ----------
const linesCache = new Map<number, Promise<Line[]>>();
const parasCache = new Map<number, Promise<Para[]>>();
let etWhole = localStorage.getItem("as-pdf.etWhole") !== "line"; // править абзац целиком или одну строку
const linesOf = (n: number) => {
  if (!linesCache.has(n)) linesCache.set(n, doc!.getPage(n).then(async (p) => pageLines(await p.getTextContent(), n)));
  return linesCache.get(n)!;
};
/** Прямоугольник PDF → проценты от размера страницы (не зависят от масштаба). */
function placeOnPage(el: HTMLElement, n: number, r: number[], pad = 0) {
  const vp = viewer.getPageView(n - 1).viewport;
  const [ax, ay] = vp.convertToViewportPoint(r[0] - pad, r[1] - pad), [bx, by] = vp.convertToViewportPoint(r[2] + pad, r[3] + pad);
  el.style.left = (Math.min(ax, bx) / vp.width) * 100 + "%";
  el.style.top = (Math.min(ay, by) / vp.height) * 100 + "%";
  el.style.width = (Math.abs(bx - ax) / vp.width) * 100 + "%";
  el.style.height = (Math.abs(by - ay) / vp.height) * 100 + "%";
  return Math.abs(by - ay) / Math.abs(r[3] - r[1] + 2 * pad); // точек экрана на пункт
}
async function lineAt(e: MouseEvent) {
  const pageDiv = (e.target as HTMLElement).closest<HTMLElement>(".page[data-page-number]");
  if (!pageDiv || !doc) return null;
  const n = +pageDiv.dataset.pageNumber!;
  const vp = viewer.getPageView(n - 1).viewport;
  const r = pageDiv.getBoundingClientRect();
  const [x, y] = vp.convertToPdfPoint((e.clientX - r.left) * (vp.width / r.width), (e.clientY - r.top) * (vp.height / r.height));
  if (etWhole && !parasCache.has(n)) parasCache.set(n, doc.getPage(n).then(async (p) => paragraphs(pageLines(await p.getTextContent(), n, true))));
  const line: Line | Para | undefined = (await (etWhole ? parasCache.get(n)! : linesOf(n))).find((l) => x >= l.rect[0] - 2 && x <= l.rect[2] + 2 && y >= l.rect[1] - 1 && y <= l.rect[3] + 1);
  return line ? { line, pageDiv } : null;
}
let hoverEl: HTMLElement | null = null;
let editing: { line: Line | Para; box: HTMLElement } | null = null;
// оформление строки в панели «Изменить текст»: etFrom — как было у строки, et — как выбрано
type EtStyle = { family: string; size: number; bold: boolean; italic: boolean };
let etFrom: EtStyle = { family: "", size: 12, bold: false, italic: false };
let et: EtStyle = { ...etFrom };
function renderEt() {
  $<HTMLSelectElement>("etFont").value = et.family;
  $<HTMLInputElement>("etSize").value = String(et.size);
  $("etBold").classList.toggle("on", et.bold);
  $("etItalic").classList.toggle("on", et.italic);
  const input = editing?.box.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
  if (!input || !editing) return;
  const k = parseFloat(input.dataset.k!);
  const family = et.family ? cssFamily(et.family) : editing.line.serif ? '"Times New Roman", Times, serif' : "Arial, sans-serif";
  input.style.font = `${et.italic ? "italic " : ""}${et.bold ? 700 : 400} ${et.size * k}px ${family}`;
  if ("lines" in editing.line && input instanceof HTMLTextAreaElement) {
    input.style.lineHeight = `${editing.line.leading * (et.size / etFrom.size) * k}px`;
    input.style.height = "0";
    input.style.height = `${input.scrollHeight}px`;
  }
}
function setEt(patch: Partial<EtStyle>) {
  et = { ...et, ...patch };
  renderEt();
  editing?.box.querySelector<HTMLElement>("input, textarea")?.focus();
}
$("etFont").addEventListener("change", () => setEt({ family: $<HTMLSelectElement>("etFont").value }));
$("etSize").addEventListener("input", () => { const v = parseFloat($<HTMLInputElement>("etSize").value); if (v >= 4 && v <= 144) { et.size = v; renderEt(); } });
$("etSize").addEventListener("keydown", (ev) => { ev.stopPropagation(); if (ev.key === "Enter") commitTextEdit(); });
for (const b of $("etWhole").querySelectorAll<HTMLElement>("button")) {
  b.classList.toggle("on", (b.dataset.v === "para") === etWhole);
  b.addEventListener("click", () => {
    closeTextEdit();
    etWhole = b.dataset.v === "para";
    localStorage.setItem("as-pdf.etWhole", b.dataset.v!);
    for (const x of $("etWhole").querySelectorAll("button")) x.classList.toggle("on", x === b);
  });
}
$("etBold").addEventListener("click", () => setEt({ bold: !et.bold }));
$("etItalic").addEventListener("click", () => setEt({ italic: !et.italic }));
container.addEventListener("mousemove", async (e) => {
  if (tool !== "edittext" || editing) return;
  const hit = await lineAt(e);
  if (!hit) { hoverEl?.remove(); hoverEl = null; return; }
  hoverEl ??= Object.assign(document.createElement("div"), { className: "textEditHover" });
  if (hoverEl.parentElement !== hit.pageDiv) hit.pageDiv.append(hoverEl);
  placeOnPage(hoverEl, hit.line.page, hit.line.rect, 1);
  hoverEl.title = hit.line.text;
});
container.addEventListener("click", async (e) => {
  if (tool !== "edittext" || (e.target as HTMLElement).closest(".textEditBox")) return;
  if (editing) return commitTextEdit();
  const hit = await lineAt(e);
  if (hit) openTextEdit(hit.line, hit.pageDiv);
});
function openTextEdit(line: Line | Para, pageDiv: HTMLElement) {
  hoverEl?.remove(); hoverEl = null;
  const box = Object.assign(document.createElement("div"), { className: "textEditBox" });
  const k = placeOnPage(box, line.page, line.rect, 1);
  const many = "lines" in line && line.lines.length > 1;
  const input = Object.assign(document.createElement(many ? "textarea" : "input"), { value: line.text, spellcheck: true });
  input.dataset.k = String(k);
  box.style.minWidth = box.style.width;
  if (many) {
    box.style.height = "auto";
    if (line.align === "center" || line.align === "right") input.style.textAlign = line.align;
    else input.style.textIndent = `${(line.first - line.rect[0]) * k}px`;
    input.addEventListener("input", renderEt);
  } else {
    box.style.width = "auto";
    input.style.width = `max(100%, ${input.value.length + 2}ch)`;
    input.addEventListener("input", () => { input.style.width = `max(100%, ${input.value.length + 2}ch)`; });
  }
  input.addEventListener("keydown", (e) => {
    const ev = e as KeyboardEvent;
    ev.stopPropagation(); // клавиши — тексту, не горячим клавишам программы
    if (ev.key === "Enter" && !(many && ev.shiftKey)) { ev.preventDefault(); commitTextEdit(); }
    if (ev.key === "Escape") { ev.preventDefault(); closeTextEdit(); }
  });
  box.append(input, Object.assign(document.createElement("small"), { textContent: many ? "Enter — сохранить · Shift+Enter — новая строка · Esc — отмена" : "Enter — сохранить · Esc — отмена" }));
  pageDiv.append(box);
  editing = { line, box };
  etFrom = { family: "", size: Math.round(line.size * 2) / 2, bold: line.bold, italic: false };
  et = { ...etFrom };
  renderEt();
  input.focus();
  input.select();
}
function closeTextEdit() {
  editing?.box.remove();
  editing = null;
  hoverEl?.remove();
  hoverEl = null;
}
async function commitTextEdit() {
  if (!editing) return;
  const { line, box } = editing;
  const value = box.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea")!.value;
  const para = "lines" in line && line.lines.length > 1 ? line : null;
  closeTextEdit();
  // оформление передаём, только если его поменяли: иначе — как у исходной строки
  const style: import("./textedit").EditStyle = {};
  if (et.family) style.family = et.family;
  if (et.bold !== etFrom.bold) style.bold = et.bold;
  if (et.italic !== etFrom.italic) style.italic = et.italic;
  if (et.size !== etFrom.size) style.size = et.size;
  if ((para ? value.trim() : value.replace(/\s+/g, " ").trim()) === line.text && !Object.keys(style).length) return; // ничего не поменяли
  await pageOp(value.trim() ? "Текст изменён" : para ? "Абзац удалён" : "Строка удалена", async (b) => {
    const m = await import("./textedit");
    return para ? m.replaceParagraph(b, line.page - 1, para, value, systemFont, style) : m.replaceText(b, line.page - 1, line.rect, value, systemFont, style);
  }, line.page);
  setTool("edittext"); // правят обычно несколько строк подряд
}

// ---------- Картинки документа ----------
const picLayer = new BoxLayer(viewer, container, {
  cls: "picture", ratio: true,
  items: async (page) => (await (await import("./pictures")).listPictures(loadedBytes, page - 1)).map((p, i) => ({ id: `${page}:${i}`, page, rect: p.rect, title: `Картинка ${p.width}×${p.height} точек. Перетащите, чтобы передвинуть, за угол — изменить размер` })),
  onSelect: (it) => {
    for (const id of ["picReplace", "picSave", "picDelete"]) $<HTMLButtonElement>(id).disabled = !it;
    $("picHint").textContent = it ? "Перетащите картинку или потяните за угол" : "Щёлкните картинку на странице";
  },
  onChange: (it, rect) => changePicture(it.id, "Картинка изменена", { rect }),
});
async function changePicture(id: string, label: string, edit: import("./pictures").PictureEdit) {
  const [page, i] = id.split(":").map(Number);
  await pageOp(label, async (b) => (await import("./pictures")).editPicture(b, page - 1, i, edit), page);
  setTool("picture");
}
$("picReplace").addEventListener("click", () => pick($("picInput") as HTMLInputElement));
$("picInput").addEventListener("change", async () => {
  const input = $("picInput") as HTMLInputElement, file = input.files?.[0], it = picLayer.selected;
  input.value = "";
  if (!file || !it) return;
  const image = new Uint8Array(await file.arrayBuffer());
  if (!(image[0] === 0x89 || (image[0] === 0xff && image[1] === 0xd8))) return toast("Подходят картинки PNG и JPG", true);
  await changePicture(it.id, "Картинка заменена", { image });
});
$("picDelete").addEventListener("click", () => { if (picLayer.selected) void changePicture(picLayer.selected.id, "Картинка удалена", { remove: true }); });
$("picSave").addEventListener("click", async () => {
  const it = picLayer.selected;
  if (!it) return;
  busy("Сохраняю картинку…");
  try {
    const [page, i] = it.id.split(":").map(Number), got = await (await import("./pictures")).takePicture(loadedBytes, page - 1, i);
    let blob: Blob;
    if ("jpg" in got) blob = new Blob([got.jpg as BlobPart], { type: "image/jpeg" });
    else {
      const task = openPdfJs(got.pdf), d = await task.promise, p = await d.getPage(1), vp = p.getViewport({ scale: 1 });
      const c = Object.assign(document.createElement("canvas"), { width: Math.round(vp.width), height: Math.round(vp.height) });
      await p.render({ canvas: c, canvasContext: c.getContext("2d")!, viewport: vp, background: "rgba(0,0,0,0)" }).promise;
      blob = await new Promise<Blob>((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error("картинка не получилась"))), "image/png"));
      c.width = c.height = 0;
      await task.destroy();
    }
    const saved = await saveFile(blob, `${baseName(fileName)} — картинка ${i + 1} (стр. ${page}).${"jpg" in got ? "jpg" : "png"}`);
    if (saved) toast("Картинка сохранена");
  } catch (e) {
    console.error(e);
    toast("Не получилось сохранить картинку", true);
  } finally {
    busy(null);
  }
});

// ---------- Поля бланка ----------
let fldKind: Kind = "text";
const FIELD_NAMES: Record<string, string> = { text: "строка", area: "много строк", check: "галочка", list: "список", other: "поле" };
const fldInfo = new Map<string, import("./formdesign").FieldBox>();
const fldLayer: BoxLayer = new BoxLayer(viewer, container, {
  cls: "field", ratio: false,
  items: async (page) => (await (await import("./formdesign")).pageFields(loadedBytes, page - 1)).map((f) => {
    const id = `${f.widget}:${f.name}`;
    fldInfo.set(id, f);
    return { id, page, rect: f.rect, title: `${f.name} — ${FIELD_NAMES[f.kind]}`, label: f.kind === "check" ? "" : f.name };
  }),
  onSelect: (it) => {
    const f = it && fldInfo.get(it.id);
    $("fldEdit").hidden = !f;
    $("fldHint").hidden = !!f;
    if (!f) return;
    $<HTMLInputElement>("fldName").value = f.name;
    $<HTMLInputElement>("fldRequired").checked = f.required;
    $("fldOptions").hidden = f.kind !== "list";
    $<HTMLInputElement>("fldOptions").value = f.options.join("; ");
  },
  onChange: (it, rect) => changeFld("Поле изменено", { rect }, it),
  onDraw: async (page, r, click) => {
    if (fldKind === "check") { if (click) r = [r[0] - 6, r[1] - 6, r[0] + 6, r[1] + 6]; }
    else if (click) return fldLayer.select(null);
    await addFlds([{ page, rect: r, kind: fldKind, name: await fldLabel(page, r) }]);
  },
});
/** Имя поля — по подписи слева на той же строке или над полем. */
async function fldLabel(page: number, r: Rect) {
  const mid = (r[1] + r[3]) / 2, ls = await linesOf(page);
  const clean = (s: string) => s.replace(/[_.…]{2,}/g, " ").replace(/[\s:;,–—-]+$/, "").replace(/^[\s:;,.)–—-]+/, "").trim();
  const row = ls.filter((l) => l.rect[1] - 3 < mid && l.rect[3] + 3 > mid);
  const words = row.flatMap((l) => l.words).filter((w) => w.x < r[0] - 1).sort((a, b) => a.x - b.x);
  const after = words.slice(words.findLastIndex((w) => /_{3,}/.test(w.text)) + 1).map((w) => w.text).join(" ");
  const right = clean(row.flatMap((l) => l.words).filter((w) => w.x >= r[2] - 1).sort((a, b) => a.x - b.x).slice(0, 5).map((w) => w.text).join(" "));
  const above = ls.filter((l) => l.rect[1] >= r[3] - 2 && l.rect[1] < r[3] + 22 && l.rect[0] < r[2] && l.rect[2] > r[0]).sort((a, b) => a.rect[1] - b.rect[1])[0];
  return (r[2] - r[0] < 25 && right) || clean(after) || (above && clean(above.text)) || "Поле";
}
async function addFlds(list: import("./formdesign").NewField[]) {
  let names: string[] = [];
  await pageOp(list.length > 1 ? `Добавлено полей: ${list.length}` : "Поле добавлено", async (b) => { const out = await (await import("./formdesign")).addFields(b, list); names = out.names; return out.bytes; }, list[0].page);
  setTool("fields");
  if (names.length === 1) await selectFld(list[0].page, names[0]);
}
async function selectFld(page: number, name: string) {
  const it = (await fldLayer.list(page)).find((x) => fldInfo.get(x.id)?.name === name);
  if (it) fldLayer.select(it);
}
async function changeFld(label: string, patch: import("./formdesign").FieldPatch, it = fldLayer.selected) {
  if (!it) return;
  const f = fldInfo.get(it.id)!;
  let name = f.name;
  await pageOp(label, async (b) => { const out = await (await import("./formdesign")).changeField(b, f.name, f.widget, patch, systemFont); name = out.name; return out.bytes; }, it.page);
  setTool("fields");
  if (!patch.remove) await selectFld(it.page, name);
}
for (const b of $("fldKind").querySelectorAll<HTMLElement>("button")) b.addEventListener("click", () => {
  fldKind = b.dataset.v as Kind;
  for (const x of $("fldKind").querySelectorAll("button")) x.classList.toggle("on", x === b);
});
$("fldName").addEventListener("change", () => { const v = $<HTMLInputElement>("fldName").value.trim(); if (v) void changeFld("Поле переименовано", { name: v }); });
$("fldRequired").addEventListener("change", () => changeFld("Поле изменено", { required: $<HTMLInputElement>("fldRequired").checked }));
$("fldOptions").addEventListener("change", () => { const options = $<HTMLInputElement>("fldOptions").value.split(";").map((s) => s.trim()).filter(Boolean); if (options.length) void changeFld("Список изменён", { options }); });
$("fldDelete").addEventListener("click", () => changeFld("Поле удалено", { remove: true }));
$("fldFind").addEventListener("click", async () => {
  if (!doc) return;
  const n = viewer.currentPageNumber, found: { rect: Rect; kind: Kind; name?: string }[] = [];
  busy("Ищу места для полей…");
  try {
    for (const m of measure(await (await doc.getPage(n)).getTextContent())) for (const hit of m.item.str.matchAll(/_{4,}|[☐□]/g)) {
      const rect: Rect = [m.x(hit.index), m.y0, m.x(hit.index + hit[0].length), m.y1], p = found.at(-1), box = hit[0][0] !== "_";
      if (p && !box && p.kind === "text" && Math.abs(p.rect[1] - rect[1]) < 1 && rect[0] - p.rect[2] < 2) p.rect[2] = rect[2]; // черта из нескольких кусков
      else found.push({ rect, kind: box ? "check" : "text" });
    }
    // пустые ячейки таблиц, у которых слева или сверху есть подпись
    const task = openPdfJs(loadedBytes, true), { readLayout } = await import("./layout"), { splitTables } = await import("./rich");
    const [lay] = await readLayout(await task.promise, [n], () => {}, false);
    for (const { t, cells } of splitTables(lay.rows, lay.tables ?? []).placed) for (const row of t.rows) for (const c of row) {
      const textOf = (x: typeof c | undefined) => (x ? (cells.get(x) ?? []).map((l) => l.runs.map((r) => r.text).join(" ")).join(" ").trim() : "");
      const w = t.xs[c.c + c.span] - t.xs[c.c], h = t.ys[c.r + 1] - t.ys[c.r];
      if (c.vmerge === "continue" || textOf(c) || w < 30 || h < 9 || h > 90) continue;
      const left = textOf(row.filter((x) => x.c < c.c && textOf(x)).at(-1)), head = textOf(t.rows[0].find((x) => x.c <= c.c && x.c + x.span > c.c));
      if (!left && !head) continue;
      const name = left && head && head !== left && t.xs.length > 3 ? `${head} — ${left}` : left || head;
      const [x0, y1] = [t.xs[c.c] + 1.5, lay.height - t.ys[c.r] - 1.5];
      found.push({ rect: [x0, y1 - h + 3, x0 + w - 3, y1], kind: h > 34 ? "area" : "text", name });
    }
    await task.destroy();
  } catch (e) {
    console.error(e);
  } finally {
    busy(null);
  }
  const have = await fldLayer.list(n);
  const fresh = found.filter((f) => !have.some((h) => h.rect[0] < f.rect[2] && h.rect[2] > f.rect[0] && h.rect[1] < f.rect[3] && h.rect[3] > f.rect[1]));
  if (!fresh.length) return toast("Подчёркиваний, пустых ячеек и квадратиков не нашлось — обведите места мышью");
  const list = [];
  for (const f of fresh) list.push({ page: n, rect: f.rect, kind: f.kind, name: f.name ?? await fldLabel(n, f.rect) });
  await addFlds(list);
});
addEventListener("keydown", (e) => {
  const layer = picLayer.active ? picLayer : fldLayer.active ? fldLayer : null, it = layer?.selected;
  if (!it || (e.target as HTMLElement).closest("input, textarea, select, dialog, .side")) return;
  const step = e.shiftKey ? 10 : 1, d: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
  if (e.key === "Delete") { e.preventDefault(); $(layer === picLayer ? "picDelete" : "fldDelete").click(); }
  else if (d[e.key]) {
    e.preventDefault();
    const [dx, dy] = d[e.key], r: Rect = [it.rect[0] + dx, it.rect[1] + dy, it.rect[2] + dx, it.rect[3] + dy];
    if (layer === picLayer) void changePicture(it.id, "Картинка изменена", { rect: r }); else void changeFld("Поле изменено", { rect: r });
  }
});

// ---------- Комментарии и список пометок ----------
const commentPop = $<HTMLFormElement>("commentPop");
let pendingComment: { page: number; x: number; y: number } | null = null;
container.addEventListener("click", (e) => {
  if (tool !== "comment" || !doc) return;
  const pageDiv = (e.target as HTMLElement).closest<HTMLElement>(".page[data-page-number]");
  if (!pageDiv) return;
  const n = +pageDiv.dataset.pageNumber!;
  const vp = viewer.getPageView(n - 1).viewport;
  const r = pageDiv.getBoundingClientRect();
  const [x, y] = vp.convertToPdfPoint((e.clientX - r.left) * (vp.width / r.width), (e.clientY - r.top) * (vp.height / r.height));
  pendingComment = { page: n, x, y };
  const stage = document.querySelector(".stage")!.getBoundingClientRect();
  commentPop.style.left = Math.min(e.clientX - stage.left + 12, stage.width - 316) + "px";
  commentPop.style.top = Math.min(e.clientY - stage.top + 12, stage.height - 160) + "px";
  commentPop.hidden = false;
  $("commentWho").textContent = settings.author ? `Подпись: ${settings.author}` : "";
  $<HTMLTextAreaElement>("commentText").value = "";
  $("commentText").focus();
});
$("commentCancel").addEventListener("click", () => { commentPop.hidden = true; });
$("commentText").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) commentPop.requestSubmit();
  if (e.key === "Escape") commentPop.hidden = true;
});
commentPop.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $<HTMLTextAreaElement>("commentText").value.trim();
  if (!text || !pendingComment) return;
  if (!settings.author) {
    const who = prompt("Как подписывать ваши комментарии? (имя сохранится в настройках)", "")?.trim();
    if (!who) return;
    change("author", who);
  }
  const c = pendingComment;
  commentPop.hidden = true;
  await pageOp("Комментарий добавлен", (b) => addComment(b, c.page - 1, c.x, c.y, text, settings.author), c.page);
  if (!notesPane.hidden) refreshNotes();
});

// Боковая панель: «Страницы» и «Пометки»
const notesPane = $("notesPane");
$("sideTabs").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-pane]");
  if (!b) return;
  for (const x of $$("button", $("sideTabs"))) x.classList.toggle("on", x === b);
  showPane(b.dataset.pane!);
});
function showPane(name: string) {
  for (const x of $$<HTMLButtonElement>("button", $("sideTabs"))) x.classList.toggle("on", x.dataset.pane === name);
  $("pagesPane").hidden = name !== "pages";
  notesPane.hidden = name !== "notes";
  $("outlinePane").hidden = name !== "outline";
  if (!notesPane.hidden) refreshNotes();
}

// ---------- Оглавление (закладки PDF) ----------
let marks: Mark[] = []; // оглавление: страницы с 1, высота на странице; битые закладки (без страницы) не показываем
async function renderOutline(d: PDFDocumentProxy) {
  const m = await toMarks(d);
  if (doc !== d) return;
  marks = m;
  const tree = (list: Mark[], path: number[]): string => `<ul>${list.map((it, i) => {
    const p = [...path, i].join(".");
    const kids = it.items.length ? tree(it.items, [...path, i]) : "";
    return `<li${kids ? ' class="closed"' : ""}><div><button class="tw" tabindex="-1">${kids ? "▼" : ""}</button><a data-path="${p}" title="${esc(it.title)}">${esc(it.title || "Без названия")}</a>`
      + `<button class="ed" data-act="rename" title="Переименовать">✎</button><button class="ed" data-act="del" title="Удалить закладку">✕</button></div>${kids}</li>`;
  }).join("")}</ul>`;
  $("outlineList").innerHTML = m.length ? tree(m, []) : `<div class="empty-note">Закладок нет.<br>«Закладка» вверху добавит её на текущую страницу.</div>`;
  // верхний уровень раскрыт, если пунктов немного
  if (m.length <= 12) for (const li of $$("#outlineList > ul > li")) li.classList.remove("closed");
  $("outlineTab").hidden = false;
}
/** Правка оглавления — операцией над документом (Ctrl+Z отменяет). */
const saveMarks = (label: string, next: Mark[]) => pageOp(label, (b) => writeOutline(b, next));
$("markAdd").addEventListener("click", async () => {
  if (!doc) return;
  const page = viewer.currentPageNumber;
  const title = prompt("Название закладки", `Страница ${page}`)?.trim();
  if (!title) return;
  // верх видимой части страницы — туда и поведёт закладка
  const view = viewer.getPageView(page - 1);
  const box = $("viewerContainer");
  const y = Math.max(0, box.scrollTop - (view.div as HTMLElement).offsetTop);
  const top = view.viewport.convertToPdfPoint(0, y)[1];
  const next = structuredClone(marks);
  const at = next.findIndex((x) => x.page > page);
  next.splice(at < 0 ? next.length : at, 0, { title, page, top, items: [] });
  await saveMarks("Закладка добавлена", next);
  showPane("outline");
});
$("outlineList").addEventListener("click", async (e) => {
  const t = e.target as HTMLElement;
  if (t.closest(".tw")) return void t.closest("li")!.classList.toggle("closed");
  const ed = t.closest<HTMLElement>(".ed");
  if (ed) {
    const path = ed.parentElement!.querySelector<HTMLElement>("a")!.dataset.path!.split(".").map(Number);
    const next = structuredClone(marks);
    const { list, i } = locate(next, path);
    if (ed.dataset.act === "rename") {
      const title = prompt("Новое название закладки", list[i].title)?.trim();
      if (!title || title === list[i].title) return;
      list[i].title = title;
      return void (await saveMarks("Закладка переименована", next));
    }
    const kids = list[i].items.length;
    if (kids && !confirm(`Удалить «${list[i].title}» вместе с вложенными закладками (${kids})?`)) return;
    list.splice(i, 1);
    return void (await saveMarks("Закладка удалена", next));
  }
  const a = t.closest<HTMLElement>("a[data-path]");
  if (!a || !doc) return;
  for (const x of $$(".outline a.cur")) x.classList.remove("cur");
  a.classList.add("cur");
  const { list, i } = locate(marks, a.dataset.path!.split(".").map(Number));
  const m = list[i];
  viewer.scrollPageIntoView({ pageNumber: m.page, destArray: m.top == null ? undefined : ([null, { name: "XYZ" }, null, m.top, null] as never) });
});

/** Новые пометки pdf.js живут в памяти до сохранения — «запекаем» их в документ, чтобы они попали в список. */
async function bakeEditors() {
  if (!doc || !doc.annotationStorage.size) return;
  const page = viewer.currentPageNumber;
  lastScale = viewer.currentScaleValue || viewer.currentScale;
  await load(await currentBytes(), fileName, { page, keepHistory: true }); // содержимое то же — «несохранено» не трогаем
}

let notes: Note[] = [];
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
async function refreshNotes() {
  if (!doc) return;
  await bakeEditors();
  notes = await listNotes(doc!);
  $("notesCount").textContent = notes.length ? String(notes.length) : "";
  $("notesList").innerHTML = notes.length
    ? notes.map((n, i) => `<div class="note" data-i="${i}">
        <header><b>${esc(n.kind)}</b>· стр. ${n.page}${n.date ? " · " + n.date.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}</header>
        ${n.author ? `<span class="who">${esc(n.author)}</span>` : ""}
        ${n.text ? `<p>${esc(n.text)}</p>` : ""}
        <button class="icon small danger del" title="Удалить пометку">${$("pgDelete").innerHTML}</button>
      </div>`).join("")
    : `<div class="empty-note">Пометок пока нет.<br>Комментарий — кнопка «Комментарий» вверху или клавиша C.</div>`;
}
$("notesList").addEventListener("click", (e) => {
  const item = (e.target as HTMLElement).closest<HTMLElement>(".note");
  if (!item) return;
  const n = notes[+item.dataset.i!];
  if ((e.target as HTMLElement).closest(".del")) {
    pageOp(`Удалено: ${n.kind.toLowerCase()}`, (b) => removeNote(b, n.page - 1, n.id), n.page).then(refreshNotes);
    return;
  }
  for (const x of $$(".note", $("notesList"))) x.classList.toggle("cur", x === item);
  viewer.scrollPageIntoView({ pageNumber: n.page, destArray: [null, { name: "XYZ" }, n.rect[0] - 40, n.rect[3] + 60, null] });
});

// ---------- Замазывание ----------
const redactor = new RedactLayer(viewer, container, () => updateRedact());
eventBus.on("pagerendered", ({ pageNumber }: { pageNumber: number }) => { redactor.renderPage(pageNumber); void picLayer.renderPage(pageNumber); void fldLayer.renderPage(pageNumber); renderDiff(pageNumber); });
function updateRedact() {
  const n = redactor.boxes.length;
  const pagesN = new Set(redactor.boxes.map((b) => b.page)).size;
  $("redactCount").textContent = n ? `${n} на ${pagesN} стр.` : "ничего не отмечено";
  ($("redactApply") as HTMLButtonElement).disabled = ($("redactClear") as HTMLButtonElement).disabled = !n;
}
async function redactFind(query: string | RegExp, what: string) {
  if (!doc || (typeof query === "string" && !query.trim())) return;
  busy("Ищу…");
  try {
    const found = await findBoxes(doc, query);
    redactor.add(found);
    toast(found.length ? `${what}: отмечено ${found.length}` : `${what}: ничего не найдено`, !found.length);
    if (found.length && !found.some((b) => b.page === viewer.currentPageNumber)) viewer.currentPageNumber = found[0].page;
  } finally {
    busy(null);
  }
}
$("redactPresets").innerHTML = Object.entries(PRESETS).map(([k, p]) => `<button type="button" data-preset="${k}">${p.name}</button>`).join("");
$("redactPresets").addEventListener("click", (e) => {
  const k = (e.target as HTMLElement).dataset.preset;
  if (k) redactFind(PRESETS[k].re, PRESETS[k].name);
});
$("redactFind").addEventListener("click", () => { const q = $<HTMLInputElement>("redactQuery").value; redactFind(q, `«${q.trim()}»`); });
$("redactQuery").addEventListener("keydown", (e) => { if (e.key === "Enter") $("redactFind").click(); });
$("redactClear").addEventListener("click", () => redactor.clear());
// чем закрывать — запоминается между запусками
const fillKey = "as-pdf.redactFill";
function setRedactFill(f: Fill) {
  redactor.fill = f;
  for (const b of $$<HTMLButtonElement>("#redactFill button")) b.classList.toggle("on", b.dataset.fill === f);
  try { localStorage.setItem(fillKey, f); } catch { /* без хранилища — просто не запомним */ }
}
$("redactFill").addEventListener("click", (e) => {
  const f = (e.target as HTMLElement).closest<HTMLButtonElement>("button")?.dataset.fill as Fill | undefined;
  if (f) setRedactFill(f);
});
try { if (localStorage.getItem(fillKey) === "bg") setRedactFill("bg"); } catch { /* нет хранилища */ }
$("redactApply").addEventListener("click", async () => {
  if (!doc || !redactor.boxes.length) return;
  const boxes = redactor.boxes;
  const pagesN = new Set(boxes.map((b) => b.page)).size;
  const msg = [
    `${boxes.every((b) => b.fill === "bg") ? "Закрасить цветом фона" : "Замазать"} ${boxes.length} мест на ${pagesN} стр.?`,
    "Текст под прямоугольниками будет удалён из файла навсегда. Эти страницы станут картинками, текст на них распознается заново, чтобы его можно было искать. Метаданные файла (автор, программа) будут очищены.",
    "После сохранения вернуть замазанное будет нельзя.",
  ].join("\n\n");
  if (!confirm(msg)) return;
  await withProgress(`Замазано и удалено из файла: ${boxes.length}`, async (bytes, report, signal) => {
    const r = await applyRedactions(doc!, bytes, boxes, (d, t) => report(`Замазываю: страница ${Math.min(d + 1, t)} из ${t}`, d / t / 2));
    // текст вне прямоугольников распознаём заново
    const tmp = await openPdfJs(r.bytes).promise;
    try {
      return await (await import("./ocr")).ocr(tmp, r.bytes, r.pages, (n, done, total, part) => report(`Распознаю текст вне замазанного: страница ${n}`, 0.5 + (done + part) / total / 2), signal);
    } finally {
      await tmp.loadingTask.destroy();
    }
  });
  if (desktop && fileId !== undefined) purgeAfterSave.add(fileId);
  setTool("none");
});

/** pageOp с полосой хода и кнопкой «Отменить». */
async function withProgress(label: string, op: (bytes: Uint8Array, report: (text: string, part: number) => void, signal: AbortSignal) => Promise<Uint8Array>) {
  const ctrl = new AbortController();
  const cancel = $("busyCancel");
  const bar = $("busyBar");
  const fill = bar.firstElementChild as HTMLElement;
  const onCancel = () => ctrl.abort();
  cancel.addEventListener("click", onCancel);
  await pageOp(label, async (bytes) => {
    cancel.hidden = bar.hidden = false;
    return op(bytes, (text, part) => { busy(text); fill.style.width = `${Math.round(part * 100)}%`; }, ctrl.signal);
  });
  cancel.removeEventListener("click", onCancel);
  cancel.hidden = bar.hidden = true;
  fill.style.width = "0";
}

// ---------- Распознавание сканов ----------
// Идёт в фоне: распознаём копию документа (свой экземпляр pdf.js), а человек тем временем читает, листает,
// ставит пометки и переключает вкладки. Ход — в плашке внизу слева. Готовый текст вшивается в документ той
// вкладки, с которой начали (отменяется Ctrl+Z, автосохранение пишет его в файл). Если страницы за это время
// удалили или повернули — честно говорим, что надо запустить снова.
let bgOcr: { tab: Tab; ctrl: AbortController } | null = null;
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
    const again = await (await import("./ocr")).ocrLayerPages(await currentBytes()).catch(() => [] as number[]);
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
    const result = await (await import("./ocr")).recognize(own, targets, (n, done, total, part) =>
      ocrPill(total > 1 ? `Распознаю текст: стр. ${n} · ${done + 1} из ${total}` : `Распознаю текст на стр. ${n}`, (done + part) / total), ctrl.signal);
    ocrPill("Вшиваю текст в документ…", 1);
    const { writeOcr } = await import("./ocr");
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
const addPages = (files: File[]) => {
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

// ---------- Навигация и масштаб ----------
const pageNum = $<HTMLInputElement>("pageNum");
eventBus.on("pagechanging", ({ pageNumber }: { pageNumber: number }) => {
  pageNum.value = String(pageNumber);
  thumbs.current(pageNumber);
});
pageNum.addEventListener("change", () => {
  const n = parseInt(pageNum.value, 10);
  if (doc && n >= 1 && n <= doc.numPages) viewer.currentPageNumber = n;
  else pageNum.value = String(viewer.currentPageNumber);
});
pageNum.addEventListener("focus", () => pageNum.select());
$("pagePrev").addEventListener("click", () => viewer.previousPage());
$("pageNext").addEventListener("click", () => viewer.nextPage());
eventBus.on("scalechanging", ({ scale }: { scale: number }) => { $("zoomVal").textContent = Math.round(scale * 100) + "%"; });
$("zoomIn").addEventListener("click", () => viewer.increaseScale());
$("zoomOut").addEventListener("click", () => viewer.decreaseScale());
$("zoomVal").addEventListener("click", () => {
  // авто (по ширине, но не крупнее 125%) → страница целиком → строго по ширине
  const order = ["auto", "page-fit", "page-width"];
  viewer.currentScaleValue = order[(order.indexOf(viewer.currentScaleValue) + 1) % order.length];
});
// Окно или панель поменяли размер — «по ширине» и «целиком» пересчитываются, как в браузерном просмотрщике.
new ResizeObserver(() => {
  const v = viewer.currentScaleValue;
  if (doc && (v === "page-width" || v === "page-fit" || v === "auto")) viewer.currentScaleValue = v;
}).observe(container);
container.addEventListener("wheel", (e) => {
  if (!e.ctrlKey || !doc) return;
  e.preventDefault();
  viewer.updateScale({ scaleFactor: Math.exp(-e.deltaY / 300), origin: [e.clientX, e.clientY], drawingDelay: 300 });
}, { passive: false });

// ---------- Поиск ----------
const findbar = $("findbar");
const findInput = $<HTMLInputElement>("findInput");
const find = (type: string, findPrevious = false) =>
  eventBus.dispatch("find", { source: null, type, query: findInput.value, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious, matchDiacritics: false });
function openFind() {
  if (!doc) return;
  findbar.hidden = false;
  findInput.focus();
  findInput.select();
}
function closeFind() {
  findbar.hidden = true;
  eventBus.dispatch("findbarclose", { source: null });
  container.focus();
}
$("findBtn").addEventListener("click", () => (findbar.hidden ? openFind() : closeFind()));
$("findClose").addEventListener("click", closeFind);
findInput.addEventListener("input", () => find(""));
findInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); find("again", e.shiftKey); }
  if (e.key === "Escape") closeFind();
});
$("findNext").addEventListener("click", () => find("again"));
$("findPrev").addEventListener("click", () => find("again", true));
const showCount = ({ current, total }: { current: number; total: number }) => {
  const out = $("findCount");
  out.textContent = !findInput.value ? "" : total ? `${current} из ${total}` : "не найдено";
  out.classList.toggle("miss", !!findInput.value && !total);
};
eventBus.on("updatefindmatchescount", ({ matchesCount }: { matchesCount: { current: number; total: number } }) => showCount(matchesCount));
eventBus.on("updatefindcontrolstate", ({ matchesCount }: { matchesCount?: { current: number; total: number } }) => matchesCount && showCount(matchesCount));

// ---------- Экспорт ----------
const menu = $("exportMenu");
$("exportBtn").addEventListener("click", (e) => { e.stopPropagation(); toggleMenu(menu); });
addEventListener("click", (e) => { if (!(e.target as HTMLElement).closest(".menu-wrap")) menu.hidden = true; });
menu.addEventListener("click", async (e) => {
  const kind = (e.target as HTMLElement).dataset.export;
  if (kind === "office") { menu.hidden = true; return openOffice(); }
  if (kind === "folder") { menu.hidden = true; return openSearch(); }
  if (!kind || !doc) return;
  menu.hidden = true;
  if (kind === "signatures") return showSignatures(true);
  if (kind === "esign") return openSign();
  if (kind === "pdfa") return savePdfA();
  if (kind === "fill") return openFill();
  if (kind === "window") return moveToWindow();
  if (kind === "saveas") return save(true);
  if (kind === "compress") return openCompress();
  if (kind === "versions") return openVersions();
  if (kind === "numbers") return openDecor("numbers");
  if (kind === "watermark") return openDecor("mark");
  if (kind === "split") return openSplit();
  if (kind === "merge") return openFilesDlg("merge", true);
  if (kind === "batch") return openFilesDlg("ocr", true);
  if (kind === "compare") return startCompare();
  if (kind === "export") return openExport();
  if (kind === "print") return openPrint();
});

// ---------- Оформление страниц: нумерация, колонтитулы, водяной знак (decorate.ts) ----------
const decorDlg = $<HTMLDialogElement>("decorDlg");
const DECOR_KEY = "as-pdf.decor";
type Decor = { tab: "numbers" | "mark"; format: string; pos: "bc" | "br" | "tr"; start: number; skipFirst: boolean; header: string; footer: string; wm: string; diagonal: boolean; color: "gray" | "red" | "blue"; opacity: number };
const decor: Decor = { tab: "numbers", format: "Стр. {n} из {N}", pos: "bc", start: 1, skipFirst: false, header: "", footer: "", wm: "КОПИЯ", diagonal: true, color: "gray", opacity: 20 };
try { Object.assign(decor, JSON.parse(localStorage.getItem(DECOR_KEY) || "{}")); } catch { /* по умолчанию */ }
const segOn = (id: string, v: string) => { for (const b of $$<HTMLButtonElement>("button", $(id))) b.classList.toggle("on", b.dataset.v === v); };
function renderDecor() {
  segOn("decorTabs", decor.tab);
  for (const s of $$<HTMLElement>("section[data-decor]", decorDlg)) s.hidden = s.dataset.decor !== decor.tab;
  segOn("numFormat", decor.format);
  segOn("numPos", decor.pos);
  segOn("wmAngle", decor.diagonal ? "diag" : "flat");
  segOn("wmColor", decor.color);
  $("decorGo").textContent = decor.tab === "numbers" ? "Пронумеровать" : "Добавить знак";
}
function openDecor(tab: Decor["tab"]) {
  if (!doc) return toast("Сначала откройте PDF");
  decor.tab = tab;
  $<HTMLInputElement>("numStart").value = String(decor.start);
  $<HTMLInputElement>("numSkipFirst").checked = decor.skipFirst;
  $<HTMLInputElement>("hdrText").value = decor.header;
  $<HTMLInputElement>("ftrText").value = decor.footer;
  $<HTMLInputElement>("wmText").value = decor.wm;
  $<HTMLInputElement>("wmOpacity").value = String(decor.opacity);
  renderDecor();
  decorDlg.showModal();
}
decorDlg.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
  const box = b?.parentElement;
  if (!b || !box) return;
  if (box.id === "decorTabs") decor.tab = b.dataset.v as Decor["tab"];
  else if (box.id === "numFormat") decor.format = b.dataset.v!;
  else if (box.id === "numPos") decor.pos = b.dataset.v as Decor["pos"];
  else if (box.id === "wmAngle") decor.diagonal = b.dataset.v === "diag";
  else if (box.id === "wmColor") decor.color = b.dataset.v as Decor["color"];
  else if (box.id === "wmPresets") $<HTMLInputElement>("wmText").value = b.textContent!;
  else return;
  renderDecor();
});
$("decorGo").addEventListener("click", async () => {
  decor.start = Math.max(0, parseInt($<HTMLInputElement>("numStart").value, 10) || 1);
  decor.skipFirst = $<HTMLInputElement>("numSkipFirst").checked;
  decor.header = $<HTMLInputElement>("hdrText").value;
  decor.footer = $<HTMLInputElement>("ftrText").value;
  decor.wm = $<HTMLInputElement>("wmText").value;
  decor.opacity = +$<HTMLInputElement>("wmOpacity").value;
  try { localStorage.setItem(DECOR_KEY, JSON.stringify(decor)); } catch { /* не запомним */ }
  const { addNumbers, addWatermark } = await import("./decorate");
  if (decor.tab === "numbers") {
    if (!decor.format && !decor.header.trim() && !decor.footer.trim()) return toast("Выберите номер или впишите колонтитул", true);
    decorDlg.close();
    await pageOp("Страницы пронумерованы", (b) => addNumbers(b, { format: decor.format, pos: decor.pos, start: decor.start, skipFirst: decor.skipFirst, header: decor.header, footer: decor.footer }));
  } else {
    if (!decor.wm.trim()) return toast("Впишите текст водяного знака", true);
    decorDlg.close();
    await pageOp("Водяной знак добавлен", (b) => addWatermark(b, { text: decor.wm, diagonal: decor.diagonal, color: decor.color, opacity: decor.opacity / 100 }));
  }
});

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
function openExport() {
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
        const { readLayout, layoutHasContent } = await import("./layout");
        const { DOCX_MIME, exactFiles, toHtmlLayout } = await import("./rich");
        const edit = f.id !== "html" && exp.mode === "edit";
        const lay = await readLayout(own, list, progress("Переношу текст и картинки"), true, edit);
        if (!layoutHasContent(lay)) return toast("На этих страницах нечего переносить", true);
        let blob: Blob;
        if (f.id === "html") blob = toHtmlLayout(lay, baseName(fileName));
        else {
          const files = edit ? (await import("./flow")).flowFiles(lay) : exactFiles(lay);
          blob = f.id === "odt" ? (await import("./odt")).toOdt(files) : (await import("./zip")).zip(files, DOCX_MIME);
        }
        out = { blob, name: `${base}.${f.ext}` };
      } finally {
        await own.loadingTask.destroy();
      }
    } else if (f.id === "xlsx" || f.id === "csv") {
      // таблицы — по линиям сетки (и на сканах), ячейка в ячейку; картинки не нужны
      const own = await openPdfJs(await currentBytes(), true).promise;
      try {
        const { readLayout } = await import("./layout");
        const lay = await readLayout(own, list, progress("Ищу таблицы"), false);
        const csv = async (l: typeof lay) => { const { sheetRows } = await import("./rich"); return fmt.toCsv(l.map((p) => ({ blocks: [], ...sheetRows(p) }))); };
        if (!lay.some((p) => p.rows.length || p.turned.length)) return toast("На этих страницах нет текста — это скан. Сначала распознайте текст (кнопка OCR)", true);
        out = { blob: f.id === "xlsx" ? (await import("./excel")).toXlsxStyled(lay, list) : await csv(lay), name: `${base}.${f.ext}` };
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
const openPrint = initPrint({
  doc: () => doc,
  current: () => viewer.currentPageNumber,
  selection: () => selection,
  busy,
  progress,
  toast,
});

// ---------- Сжатие ----------
const compressDlg = $<HTMLDialogElement>("compressDlg");
let level: Level = "medium";
const mb = (n: number) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} КБ` : (n / 1048576).toLocaleString("ru-RU", { maximumFractionDigits: n < 10485760 ? 1 : 0 }) + " МБ");
function renderLevel() {
  for (const b of $$("button", $("compressLevel"))) b.classList.toggle("on", b.dataset.v === level);
  $("compressHint").textContent = LEVELS[level].hint;
}
$("compressLevel").addEventListener("click", (e) => {
  const v = (e.target as HTMLElement).dataset.v as Level | undefined;
  if (v) { level = v; renderLevel(); }
});
function openCompress() {
  renderLevel();
  compressDlg.returnValue = "";
  compressDlg.showModal();
}
compressDlg.addEventListener("close", async () => {
  if (compressDlg.returnValue !== "ok" || !doc) return;
  let summary = "";
  await withProgress("Файл сжат", async (bytes, report) => {
    const r = await compress(bytes, level, (d, t) => report(`Сжимаю картинки: ${Math.min(d + 1, t)} из ${t}`, t ? d / t : 1));
    if (!r.changed || r.bytes.length >= bytes.length) throw Object.assign(new Error("Сжимать нечего: картинки уже сжаты или их нет"), { name: "AbortError" });
    summary = `Файл сжат: было ${mb(bytes.length)}, стало ${mb(r.bytes.length)} (пережато картинок: ${r.changed})`;
    return r.bytes;
  });
  if (summary) toast(summary);
});

// ---------- Несколько файлов: объединить, распознать, сжать, напечатать ----------
type Action = "merge" | "ocr" | "compress" | "print";
const ACTIONS: Record<Action, { go: string; hint: string; images: boolean }> = {
  merge: { go: "Объединить", hint: "Файлы станут одним документом в этом порядке. Картинки — отдельными страницами.", images: true },
  ocr: { go: "Распознать", hint: "Сканы станут документами с текстом. Результат — рядом с исходными, с пометкой «распознано».", images: false },
  compress: { go: "Сжать", hint: "Картинки в файлах пережимаются. Результат — рядом с исходными, с пометкой «сжато».", images: false },
  print: { go: "Дальше", hint: "Все файлы печатаются одним заданием в этом порядке.", images: true },
};
type Item = { file: File; id?: number };
let items: Item[] = [];
let action: Action = "merge";
const filesDlg = $<HTMLDialogElement>("filesDlg");
const word = (n: number, one: string, few: string, many: string) => (n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many);

function renderFiles() {
  for (const b of $$("button", $("filesAction"))) b.classList.toggle("on", b.dataset.v === action);
  $("filesGo").textContent = ACTIONS[action].go;
  $("filesHint").textContent = ACTIONS[action].hint;
  const [up, down, x] = [$("pagePrev").innerHTML, $("pageNext").innerHTML, $("scanClose").innerHTML];
  $("filesList").innerHTML = items.length
    ? items.map((it, i) => `<li data-i="${i}"><span class="name" title="${esc(it.file.name)}">${esc(it.file.name)}<small>${isPdf(it.file) ? "" : "картинка · "}${mb(it.file.size)}</small></span>
        <button type="button" class="icon small" data-act="up" title="Выше"${i ? "" : " disabled"}>${up}</button>
        <button type="button" class="icon small" data-act="down" title="Ниже"${i < items.length - 1 ? "" : " disabled"}>${down}</button>
        <button type="button" class="icon small" data-act="del" title="Убрать из списка">${x}</button></li>`).join("")
    : `<li class="empty-note">Добавьте файлы кнопкой ниже</li>`;
  const n = items.length;
  $("filesCount").textContent = n ? `${n} ${word(n, "файл", "файла", "файлов")}` : "";
  ($("filesGo") as HTMLButtonElement).disabled = !n || (action === "merge" && n < 2);
}

async function openFilesDlg(act: Action, withCurrent: boolean) {
  items = [];
  if (withCurrent && doc) items.push({ file: new File([(await currentBytes()) as BlobPart], fileName, { type: "application/pdf" }), id: fileId });
  action = act;
  renderFiles();
  filesDlg.returnValue = "";
  filesDlg.showModal();
}
$("emptyBatch").addEventListener("click", () => openFilesDlg("merge", false));

function addItems(list: Item[]) {
  const ok = list.filter((it) => isPdf(it.file) || (ACTIONS[action].images && isImage(it.file)));
  if (ok.length < list.length) toast(ACTIONS[action].images ? "Пропущены файлы, которые не PDF и не картинки" : "Для этого действия нужны PDF — картинки пропущены", true);
  items.push(...ok);
  renderFiles();
}
$("filesAdd").addEventListener("click", async () => {
  if (!desktop) return pick($("multiInput") as HTMLInputElement);
  addItems(await openPdfsDialog().catch(() => []));
});
$("multiInput").addEventListener("change", (e) => addItems([...((e.target as HTMLInputElement).files ?? [])].map((file) => ({ file }))));
$("filesAction").addEventListener("click", (e) => {
  const v = (e.target as HTMLElement).closest<HTMLElement>("[data-v]")?.dataset.v as Action | undefined;
  if (!v) return;
  action = v;
  if (!ACTIONS[v].images) items = items.filter((it) => isPdf(it.file));
  renderFiles();
});
$("filesList").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("button[data-act]");
  if (!b) return;
  const i = +b.closest<HTMLElement>("li")!.dataset.i!;
  if (b.dataset.act === "del") items.splice(i, 1);
  else {
    const j = b.dataset.act === "up" ? i - 1 : i + 1;
    [items[i], items[j]] = [items[j], items[i]];
  }
  renderFiles();
});
filesDlg.addEventListener("close", () => {
  if (filesDlg.returnValue === "ok" && items.length) runBatch(action, [...items]);
});

/**
 * Несколько готовых файлов: в программе — каждый рядом со своим исходником (near), остальные в выбранную папку;
 * в браузере — одним zip. Возвращает, куда сохранено, или null, если отменили.
 */
async function saveOutputs(parts: { name: string; bytes: Uint8Array; near?: number }[], zipName: string) {
  if (!desktop) {
    const names = uniqueNames(parts.map((p) => p.name));
    return (await saveFile(zip(parts.map((p, i) => ({ name: names[i], data: p.bytes }))), zipName)) ? "в архив" : null;
  }
  let folder: number | undefined;
  for (const p of parts) {
    let id = p.near;
    if (id === undefined) {
      folder ??= (await pickFolder())?.id;
      if (folder === undefined) return null;
      id = folder;
    }
    await saveNear(id, p.name, p.bytes);
  }
  return parts.every((p) => p.near !== undefined) ? "рядом с исходными" : "в выбранную папку";
}

async function runBatch(act: Action, list: Item[]) {
  if (act === "merge" || act === "print") {
    busy("Объединяю файлы…");
    try {
      const bytes = await pages.insertFiles(null, list.map((it) => it.file), -1);
      busy(null);
      if (act === "merge") return void (await openInTab(bytes, "Объединённый.pdf", undefined, true));
      await openInTab(bytes, `Печать — ${list.length} ${word(list.length, "файл", "файла", "файлов")}.pdf`);
      await openPrint();
    } catch (e) {
      console.error(e);
      toast("Не удалось объединить: один из файлов повреждён или защищён паролем", true);
    } finally {
      busy(null);
    }
    return;
  }
  const ctrl = new AbortController();
  const cancel = $("busyCancel"), bar = $("busyBar"), fill = bar.firstElementChild as HTMLElement;
  const onCancel = () => ctrl.abort();
  cancel.addEventListener("click", onCancel);
  cancel.hidden = bar.hidden = false;
  const report = (text: string, part: number) => { busy(text); fill.style.width = `${Math.round(part * 100)}%`; };
  const out: { name: string; bytes: Uint8Array; near?: number }[] = [];
  let skipped = 0;
  try {
    for (const [k, it] of list.entries()) {
      if (ctrl.signal.aborted) throw new DOMException("Отменено", "AbortError");
      const head = list.length > 1 ? `Файл ${k + 1} из ${list.length}` : it.file.name;
      report(head, k / list.length);
      const bytes = await readBytes(it.file);
      let res: Uint8Array | null = null;
      if (act === "ocr") {
        const d = await openPdfJs(bytes).promise;
        try {
          const targets = await pagesWithoutText(d);
          if (targets.length)
            res = await (await import("./ocr")).ocr(d, bytes, targets, (pg, done, total, part) => report(`${head} · распознаю страницу ${pg}`, (k + (done + part) / total) / list.length), ctrl.signal);
        } finally {
          await d.loadingTask.destroy();
        }
      } else {
        const r = await compress(bytes, "medium", (d, t) => report(`${head} · сжимаю картинки`, (k + (t ? d / t : 1)) / list.length));
        if (r.changed && r.bytes.length < bytes.length) res = r.bytes;
      }
      if (!res) { skipped++; continue; }
      out.push({ name: `${baseName(it.file.name)} (${act === "ocr" ? "распознано" : "сжато"}).pdf`, bytes: res, near: it.id });
    }
    cancel.hidden = bar.hidden = true;
    busy(null);
    if (!out.length) return toast(act === "ocr" ? "Распознавать нечего: текст уже есть во всех файлах" : "Сжимать нечего: картинки уже сжаты или их нет");
    const where = await saveOutputs(out, act === "ocr" ? "Распознанные.zip" : "Сжатые.zip");
    if (where) toast(`Готово: ${out.length} ${word(out.length, "файл", "файла", "файлов")} ${where}${skipped ? ` · пропущено ${skipped}: ${act === "ocr" ? "текст уже есть" : "сжимать нечего"}` : ""}`);
  } catch (e) {
    if ((e as Error).name === "AbortError") toast("Отменено");
    else { console.error(e); toast("Не получилось обработать файлы: один из них повреждён или защищён паролем", true); }
  } finally {
    cancel.removeEventListener("click", onCancel);
    cancel.hidden = bar.hidden = true;
    fill.style.width = "0";
    busy(null);
  }
}

// ---------- Разделить на части ----------
const splitDlg = $<HTMLDialogElement>("splitDlg");
let splitMode: "every" | "chapters" | "single" = "every";
let docChapters: { title: string; page: number }[] = [];
const splitPlan = (): Range[] => {
  const total = doc?.numPages ?? 0;
  if (splitMode === "chapters") return planChapters(docChapters, total);
  return planEvery(total, splitMode === "single" ? 1 : +($("splitN") as HTMLInputElement).value);
};
function renderSplit() {
  for (const b of $$("button", $("splitMode"))) b.classList.toggle("on", b.dataset.v === splitMode);
  $("splitEvery").hidden = splitMode !== "every";
  const plan = splitPlan();
  const names = partNames(baseName(fileName), plan, splitMode === "chapters");
  $("splitHint").textContent = `Получится ${plan.length} ${word(plan.length, "файл", "файла", "файлов")}: ${names.slice(0, 3).join(", ")}${plan.length > 3 ? ", …" : ""}`;
}
async function openSplit() {
  if (!doc) return;
  docChapters = await chapters(doc);
  const btn = $<HTMLButtonElement>("splitChapters");
  btn.disabled = docChapters.length < 2;
  btn.title = btn.disabled ? "В документе нет оглавления с несколькими главами" : "";
  if (btn.disabled && splitMode === "chapters") splitMode = "every";
  renderSplit();
  splitDlg.returnValue = "";
  splitDlg.showModal();
}
$("splitMode").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-v]");
  if (!b || b.disabled) return;
  splitMode = b.dataset.v as typeof splitMode;
  renderSplit();
});
$("splitN").addEventListener("input", renderSplit);
splitDlg.addEventListener("close", async () => {
  if (splitDlg.returnValue !== "ok" || !doc) return;
  const plan = splitPlan();
  if (plan.length < 2) return toast("Получится один файл — делить нечего");
  const names = partNames(baseName(fileName), plan, splitMode === "chapters");
  busy("Делю на части…");
  try {
    const bytes = await currentBytes();
    const parts = [];
    for (const [i, r] of plan.entries()) {
      busy(`Делю на части: ${i + 1} из ${plan.length}`);
      parts.push({ name: names[i], bytes: await pages.extract(bytes, Array.from({ length: r.to - r.from + 1 }, (_, k) => r.from - 1 + k)) });
    }
    busy(null);
    const where = await saveOutputs(parts, `${baseName(fileName)} (части).zip`);
    if (where) toast(`Готово: ${parts.length} ${word(parts.length, "часть", "части", "частей")} ${where}`);
  } catch (e) {
    console.error(e);
    toast("Не получилось разделить документ", true);
  } finally {
    busy(null);
  }
});

// ---------- Версии файла (резервные копии, которые Rust делает перед записью поверх файла) ----------
const versionsDlg = $<HTMLDialogElement>("versionsDlg");
let versions: VersionItem[] = [];
$("versionsItem").hidden = !desktop;
const versionDate = (v: VersionItem) => new Date(v.time * 1000).toLocaleString("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
async function openVersions() {
  if (!desktop || !doc) return;
  if (fileId === undefined) return toast("Версии есть только у файлов на диске — сначала сохраните документ", true);
  await flushAuto();
  versions = await fileVersions(fileId).catch(() => []);
  $("versionsList").innerHTML = versions.length
    ? versions.map((v, i) => `<li data-i="${i}"><span class="name">${versionDate(v)}<small>${mb(v.size)}</small></span>
        <button type="button" class="btn ghost small" data-act="compare">Сравнить</button>
        <button type="button" class="btn ghost small" data-act="open">Открыть</button>
        <button type="button" class="btn primary small" data-act="restore">Вернуть</button></li>`).join("")
    : `<li class="empty-note">Прежних версий пока нет — они появятся после первой записи поверх файла</li>`;
  versionsDlg.showModal();
}
$("versionsList").addEventListener("click", async (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("button[data-act]");
  if (!b || fileId === undefined) return;
  const v = versions[+b.closest<HTMLElement>("li")!.dataset.i!];
  const when = versionDate(v);
  if (b.dataset.act === "restore" && !confirm(`Вернуть версию от ${when}?\n\nТекущее содержимое можно будет вернуть кнопкой «Отменить».`)) return;
  versionsDlg.close();
  try {
    const bytes = await readVersion(fileId, v.index);
    const name = `${baseName(fileName)} (версия ${when}).pdf`;
    if (b.dataset.act === "open") await openInTab(bytes, name);
    else if (b.dataset.act === "compare") await runCompare(new File([bytes as BlobPart], name, { type: "application/pdf" }));
    else await pageOp(`Возвращена версия от ${when}`, async () => bytes, 1);
  } catch (err) {
    console.error(err);
    toast(`Не удалось прочитать версию: ${err}`, true);
  }
});

// ---------- Сравнение версий ----------
// Открытый документ — новая версия, выбранный файл — прежняя. Добавленное подсвечивается прямо в документе.
let hunks: Hunk[] = [];
type DiffMark = { page: number; rect: number[]; kind: "ins" | "del"; hunk: number };
let diffMarks: DiffMark[] = [];

async function startCompare() {
  if (!doc) return;
  if (!desktop) return pick($("compareInput") as HTMLInputElement);
  const o = await openPdfDialog().catch(() => null);
  if (o) runCompare(o.file);
}
$("compareInput").addEventListener("change", (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) runCompare(f);
});

async function runCompare(file: File) {
  if (!doc) return;
  busy("Сравниваю версии…");
  try {
    const task = openPdfJs(await readBytes(file));
    task.onPassword = (update: (p: string) => void, reason: number) => askPassword(reason === PasswordResponses.INCORRECT_PASSWORD).then((p) => (p === null ? task.destroy() : update(p)));
    const other = await task.promise;
    const [oldWords, newWords] = [await docWords(other, false), await docWords(doc, true)];
    await other.loadingTask.destroy();
    if (!oldWords.length || !newWords.length) {
      busy(null);
      return toast("В одном из файлов нет текстового слоя — сначала распознайте скан (OCR)", true);
    }
    hunks = diffWords(oldWords, newWords);
    showCompare(file.name);
  } catch (e) {
    console.error(e);
    toast("Не удалось сравнить: файл повреждён или это не PDF", true);
  } finally {
    busy(null);
  }
}

const words = (n: number) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? "слово" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? "слова" : "слов"}`;
const clip = (ws: { t: string }[], max = 40) => esc(ws.slice(0, max).map((w) => w.t).join(" ")) + (ws.length > max ? ` … (ещё ${words(ws.length - max)})` : "");

function showCompare(oldName: string) {
  const ins = hunks.reduce((s, h) => s + h.ins.length, 0), del = hunks.reduce((s, h) => s + h.del.length, 0);
  $("cmpFiles").textContent = `Было: ${oldName} → стало: ${fileName}`;
  $("cmpSum").innerHTML = hunks.length
    ? `Изменений: <b>${hunks.length}</b> · добавлено ${words(ins)} · удалено ${words(del)}`
    : `<b>Текст совпадает полностью.</b> Вёрстка, картинки и пометки не сравниваются.`;
  $("cmpList").innerHTML = hunks.map((h, i) => `<div class="hunk" data-i="${i}">
      <span class="pg">Стр. ${h.page}</span>
      <span class="ctx">${h.before.length ? "… " + clip(h.before) : ""}</span>
      ${h.del.length ? `<del>${clip(h.del)}</del>` : ""} ${h.ins.length ? `<ins>${clip(h.ins)}</ins>` : ""}
      <span class="ctx">${clip(h.after)}${h.after.length ? " …" : ""}</span>
    </div>`).join("");
  diffMarks = hunks.flatMap((h, i) => [
    ...h.ins.filter((w) => w.rect).map((w) => ({ page: w.page, rect: w.rect!, kind: "ins" as const, hunk: i })),
    ...(h.del.length && !h.ins.length && h.anchor ? [{ page: h.page, rect: h.anchor, kind: "del" as const, hunk: i }] : []),
  ]);
  $("comparePanel").hidden = false;
  document.querySelector(".stage")!.classList.add("comparing");
  for (const p of $$(".page[data-page-number]", container)) renderDiff(+p.dataset.pageNumber!);
}

function renderDiff(n: number) {
  const pageDiv = container.querySelector<HTMLElement>(`.page[data-page-number="${n}"]`);
  if (!pageDiv) return;
  pageDiv.querySelector(".diffLayer")?.remove();
  const marks = diffMarks.filter((m) => m.page === n);
  if (!marks.length) return;
  const vp = viewer.getPageView(n - 1)?.viewport;
  if (!vp) return;
  const layer = document.createElement("div");
  layer.className = "diffLayer";
  for (const m of marks) {
    const [ax, ay] = vp.convertToViewportPoint(m.rect[0], m.rect[1]), [bx, by] = vp.convertToViewportPoint(m.rect[2], m.rect[3]);
    const el = document.createElement("div");
    el.className = `diffMark ${m.kind === "ins" ? "diffIns" : "diffDel"}`;
    el.dataset.hunk = String(m.hunk);
    el.style.left = (Math.min(ax, bx) / vp.width) * 100 + "%";
    el.style.top = (Math.min(ay, by) / vp.height) * 100 + "%";
    el.style.width = (Math.abs(bx - ax) / vp.width) * 100 + "%";
    el.style.height = (Math.abs(by - ay) / vp.height) * 100 + "%";
    layer.append(el);
  }
  pageDiv.append(layer);
}

function closeCompare() {
  hunks = [];
  diffMarks = [];
  $("comparePanel").hidden = true;
  document.querySelector(".stage")!.classList.remove("comparing");
  for (const l of $$(".diffLayer", container)) l.remove();
}
$("cmpClose").addEventListener("click", closeCompare);
$("cmpList").addEventListener("click", (e) => {
  const item = (e.target as HTMLElement).closest<HTMLElement>(".hunk");
  if (!item) return;
  const i = +item.dataset.i!;
  const h = hunks[i];
  for (const x of $$(".hunk", $("cmpList"))) x.classList.toggle("cur", x === item);
  for (const x of $$(".diffMark", container)) x.classList.toggle("cur", +x.dataset.hunk! === i);
  const r = h.ins.find((w) => w.rect)?.rect ?? h.anchor;
  viewer.scrollPageIntoView({ pageNumber: h.page, destArray: r ? [null, { name: "XYZ" }, r[0] - 60, r[3] + 120, null] : undefined });
});

// ---------- Фоновая самопроверка программы (Rust seal.rs) ----------
// Rust сверяет файл программы с отпечатком, вписанным при сборке: сразу при запуске и потом раз в час.
// Не совпало — Rust больше не читает и не пишет файлы, а здесь окно закрывается плашкой, которую не убрать.
const lockDlg = $<HTMLDialogElement>("lockDlg");
let seal: (SealStatus & { at: Date }) | null = null;
const locked = () => seal?.state === "bad";
function onSeal(s: SealStatus) {
  seal = { ...s, at: new Date() };
  if (settingsDlg.open) renderSealState();
  if (!locked()) return;
  $("lockInfo").textContent = [
    `Причина: ${s.detail}`,
    s.expected && `Отпечаток сборки: ${s.expected}`,
    s.actual && `Отпечаток сейчас: ${s.actual}`,
    `Версия: ${__APP_VERSION__}`,
    `Время: ${seal.at.toLocaleString("ru-RU")}`,
  ].filter(Boolean).join("\n");
  for (const d of $$<HTMLDialogElement>("dialog[open]")) if (d !== lockDlg) d.close();
  for (const m of $$<HTMLElement>(".menu")) m.hidden = true;
  if (!lockDlg.open) lockDlg.showModal();
}
function renderSealState() {
  const el = $("sealState");
  el.hidden = !seal || seal.state === "pending";
  if (!seal || el.hidden) return;
  const time = seal.at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  el.className = "verdict " + (seal.state === "ok" ? "ok" : seal.state === "bad" ? "bad" : "info");
  el.textContent = seal.state === "ok" ? `Самопроверка в фоне: программа подлинная (проверено в ${time})`
    : seal.state === "error" ? `${seal.detail}. Повторю через час`
    : seal.detail;
}
lockDlg.addEventListener("cancel", (e) => e.preventDefault());
// Chrome закрывает окно со второго Escape, даже если cancel отменён, — открываем снова
lockDlg.addEventListener("close", () => { if (locked()) lockDlg.showModal(); });
// раньше всех остальных клавиш: никаких Ctrl+O, Ctrl+S и Escape, пока программа заблокирована
addEventListener("keydown", (e) => {
  if (!locked() || (e.target as HTMLElement).closest?.("#lockDlg")) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);
$("lockCopy").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("lockInfo").textContent ?? "").catch(() => {});
  toast("Сведения скопированы");
});
$("lockQuit").addEventListener("click", () => getCurrentWindow().destroy());
if (desktop) {
  listen<SealStatus>("lumen://integrity", (e) => onSeal(e.payload)).catch(console.error);
  integrityStatus().then((s) => { if (s.state !== "pending") onSeal(s); }).catch(console.error);
}

// ---------- Обновления (Rust update.rs) ----------
// Через минуту после запуска и потом раз в сутки — в фоне и молча; найдено новое — плашка справа внизу.
// Ставится только по кнопке: документы сохраняются, программа закрывается, установщик открывает её снова.
const updateDlg = $<HTMLDialogElement>("updateDlg");
let upd: UpdateInfo | null = null;
let updKind: "folder" | "web" | "none" = "none";
let updChecked: Date | null = null;
let updError = "";
const mbText = (n: number) => `${(n / 1048576).toFixed(1).replace(".", ",")} МБ`;
async function checkUpdates(manual = false) {
  if (!desktop || updKind === "none") return;
  try {
    upd = await updateCheck();
    updError = "";
  } catch (e) {
    updError = String(e);
    if (manual) toast(updError, true);
  }
  updChecked = new Date();
  if (upd?.available) {
    $("updatePillText").textContent = `Доступна версия ${upd.version}`;
    $("updatePill").hidden = false;
  }
  if (settingsDlg.open) renderUpdateState();
}
function renderUpdateState() {
  $("updCurrent").textContent = __APP_VERSION__;
  $("updSource").textContent = updKind === "folder" ? "Обновления берутся из сетевой папки, которую указал администратор"
    : updKind === "web" ? "Обновления берутся со страницы выпусков программы в интернете"
    : "В этой сборке проверка обновлений не настроена";
  ($("updCheck") as HTMLButtonElement).disabled = updKind === "none";
  const v = $("updVerdict");
  const time = updChecked?.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  v.hidden = !updChecked;
  $("updGo").hidden = !upd?.available;
  if (!updChecked) return;
  if (updError) { v.className = "verdict bad"; v.textContent = updError; return; }
  v.className = "verdict " + (upd?.available ? "info" : "ok");
  v.textContent = upd?.available ? `Доступна версия ${upd.version} (${mbText(upd.size)})` : `У вас последняя версия (проверено в ${time})`;
}
function showUpdateNotes() {
  if (!upd) return;
  $("updDlgTitle").textContent = `Lumen PDF ${upd.version}`;
  $("updDlgMeta").textContent = [upd.date && new Date(upd.date).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" }), mbText(upd.size)].filter(Boolean).join(" · ");
  $("updDlgNotes").textContent = upd.notes || "Описание изменений не приложено.";
  updateDlg.showModal();
}
async function runUpdate() {
  if (!upd?.available || locked()) return;
  await flushAuto();
  // что не записалось в файл (новый документ, ошибка записи), лежит в черновиках — их предложат после перезапуска
  if (anyDirty() && !confirm("В открытых документах есть изменения, которые не сохранены в файлы. Они останутся черновиками и откроются после обновления. Обновить сейчас?")) return;
  updateDlg.close();
  settingsDlg.close();
  $("updatePill").hidden = true;
  const bar = $("busyBar"), fill = bar.firstElementChild as HTMLElement;
  busy(`Скачиваю обновление ${upd.version}…`);
  bar.hidden = false;
  fill.style.width = "0%";
  const off = await getCurrentWebviewWindow().listen<{ done: number; total: number }>("lumen://update-progress", (e) => {
    fill.style.width = `${Math.round((e.payload.done / e.payload.total) * 100)}%`;
    if (e.payload.done === e.payload.total) busy("Устанавливаю — программа откроется снова через несколько секунд…");
  });
  try {
    await updateInstall(); // при успехе программа закрывается
  } catch (e) {
    off();
    busy(null);
    bar.hidden = true;
    $("updatePill").hidden = false;
    toast(`Обновление не установлено: ${e}`, true);
  }
}
$("updateNotes").addEventListener("click", showUpdateNotes);
$("updateGo").addEventListener("click", runUpdate);
$("updDlgGo").addEventListener("click", runUpdate);
$("updGo").addEventListener("click", runUpdate);
$("updateLater").addEventListener("click", () => { $("updatePill").hidden = true; });
$("updCheck").addEventListener("click", async () => {
  const b = $("updCheck") as HTMLButtonElement;
  b.disabled = true;
  b.textContent = "Проверяю…";
  await checkUpdates(true);
  b.textContent = "Проверить сейчас";
  renderUpdateState();
});
$("setUpdateItem").hidden = !desktop;
if (desktop) {
  Promise.all([updateKind(), policyReady]).then(([k]) => {
    updKind = k;
    if (k === "none" || policy.updates === false) return;
    setTimeout(() => checkUpdates(), 60_000);
    setInterval(() => checkUpdates(), 24 * 3600_000);
  }).catch(console.error);
}

// ---------- Электронные подписи (sigcheck.ts) ----------
type SigCheck = import("./sigcheck").SigCheck;
let sigResults: SigCheck[] | null = null;
/** В файле есть подпись — проверяем в фоне и показываем плашку. Проверяем байты файла как он открыт. */
async function checkSigsLater(d: PDFDocumentProxy) {
  sigResults = null;
  $("sigBanner").hidden = true;
  const bytes = loadedBytes;
  const sc = await import("./sigcheck");
  if (!sc.mayHaveSignature(bytes)) return;
  const res = await sc.checkSignatures(bytes, verifySignature).catch(() => [] as SigCheck[]);
  if (doc !== d || !res.length) return;
  sigResults = res;
  const bad = res.some((r) => r.integrity === "bad" || r.signature === "bad" || r.error);
  const who = [...new Set(res.map((r) => r.signer).filter(Boolean))].join(", ");
  $("sigBannerText").innerHTML = bad ? "<b>Подпись не сходится:</b> документ изменён после подписи или подпись повреждена"
    : res.every((r) => r.gost && r.signature !== "ok") ? `<b>Документ подписан по ГОСТ</b>${who ? ` · ${esc(who)}` : ""}`
    : `<b>Документ подписан</b>${who ? ` · ${esc(who)}` : ""}`;
  $("sigBanner").classList.toggle("bad", bad);
  $("sigBanner").hidden = false;
}
const dt = (d: Date | null) => (d ? d.toLocaleString("ru-RU", { dateStyle: "long", timeStyle: "short" }) : "время не указано");
async function showSignatures(fromMenu = false) {
  if (!doc) return;
  if (!sigResults && fromMenu) {
    busy("Проверяю подписи…");
    try { sigResults = await (await import("./sigcheck")).checkSignatures(loadedBytes, verifySignature); } catch { sigResults = []; } finally { busy(null); }
  }
  if (!sigResults?.length) return toast("В документе нет электронных подписей");
  $("sigList").innerHTML = sigResults.map((r) => {
    const v: [string, string][] = [];
    if (r.error) v.push(["bad", `Подпись повреждена: ${r.error}`]);
    else if (r.gost && r.signature === "unknown") v.push(["warn", "Подпись по ГОСТ: для проверки на компьютере нужен криптопровайдер (КриптоПро CSP, ViPNet CSP). Подписант и время — из самой подписи."]);
    else if (r.integrity === "bad") v.push(["bad", "Документ изменён после подписи — подписанное содержимое не совпадает"]);
    else if (r.signature === "bad") v.push(["bad", "Подпись не сходится с сертификатом подписанта"]);
    else if (r.integrity === "ok" && r.signature === "ok") v.push(["ok", "Документ не изменён после подписи, подпись верна"]);
    else v.push(["warn", crypto.subtle ? `Проверить не удалось (${r.algorithm || "неизвестный алгоритм"})` : "Проверить не удалось: сайт открыт не по https, и браузер не даёт проверять подписи"]);
    if (!r.error && !r.wholeFile) v.push(["warn", "После подписи в файл вносились изменения: пометки, поля или ещё подписи. Подписанная часть — до них."]);
    if (r.certValid === false) v.push(["warn", "Сертификат не действовал в момент подписи"]);
    if (r.trust === "trusted") v.push(["ok", `Сертификату доверяет этот компьютер${r.revocationUnknown ? " (отзыв не проверен: нет списка отзыва)" : ""}`]);
    if (r.trust === "revoked") v.push(["bad", "Сертификат отозван удостоверяющим центром"]);
    if (r.trust === "bad") v.push(["bad", "Сертификат не проходит проверку Windows"]);
    if (r.trust === "partial" || (r.trust === "untrusted_root" && !r.selfSigned)) v.push(["warn", "Удостоверяющий центр не известен этому компьютеру: его сертификат не установлен"]);
    if (r.selfSigned) v.push(["warn", "Сертификат самоподписанный: подписант выпустил его сам, удостоверяющий центр его не заверял"]);
    const who = [r.org, r.email].filter(Boolean).join(" · ");
    const extra = [r.reason && `Причина: ${r.reason}`, r.location && `Место: ${r.location}`, r.issuer && `Сертификат выдал: ${r.issuer}`, r.timestamp && "Есть метка времени"].filter(Boolean).join(" · ");
    return `<div class="sig-card"><b>${esc(r.signer || "Подписант не указан")}</b>${who ? `<span class="muted">${esc(who)}</span>` : ""}<span>Подписано: ${esc(dt(r.signedAt))}${r.algorithm ? ` · ${esc(r.algorithm)}` : ""}</span>${extra ? `<span class="muted">${esc(extra)}</span>` : ""}${v.map(([k, t]) => `<div class="verdict ${k}">${esc(t)}</div>`).join("")}</div>`;
  }).join("");
  $<HTMLDialogElement>("sigDlg").showModal();
}
$("sigOpen").addEventListener("click", () => showSignatures());
$("sigClose").addEventListener("click", () => { $("sigBanner").hidden = true; });

// ---------- Подписать электронной подписью (sign.ts, sigsign.rs) ----------
const esignDlg = $<HTMLDialogElement>("esignDlg");
let esCerts: import("./sign").Cert[] = [], esHow = "pdf";
$("esignItem").hidden = !desktop || !/Windows/.test(navigator.userAgent);
const esPicked = () => esCerts.find((c) => c.id === $<HTMLSelectElement>("esCert").value);
function renderSign() {
  const c = esPicked(), day = (t: number) => new Date(t).toLocaleDateString("ru-RU");
  $("esNote").textContent = c
    ? [c.org !== c.name && c.org, `выдал: ${c.issuer}`, `действует до ${day(c.to)}`, c.gost ? "ГОСТ" : ""].filter(Boolean).join(" · ")
    : "Сертификатов с закрытым ключом не нашлось. Вставьте токен и проверьте, что сертификат установлен в хранилище «Личное» (в КриптоПро CSP: Сервис → Просмотреть сертификаты в контейнере → Установить).";
  $<HTMLButtonElement>("esGo").disabled = !c;
  $("esReasonRow").hidden = $("esMarkRow").hidden = esHow !== "pdf";
}
async function openSign() {
  if (!doc) return;
  try { esCerts = await signCerts(); } catch (e) { console.error(e); esCerts = []; }
  const last = localStorage.getItem("as-pdf.esCert");
  $("esCert").innerHTML = esCerts.map((c) => `<option value="${esc(c.id)}"${c.id === last ? " selected" : ""}>${esc(c.name)}${c.org && c.org !== c.name ? ` — ${esc(c.org)}` : ""}</option>`).join("");
  renderSign();
  esignDlg.showModal();
}
$("esCert").addEventListener("change", renderSign);
for (const b of $("esHow").querySelectorAll<HTMLElement>("button")) b.addEventListener("click", () => {
  esHow = b.dataset.v!;
  for (const x of $("esHow").querySelectorAll("button")) x.classList.toggle("on", x === b);
  renderSign();
});
$("esGo").addEventListener("click", async () => {
  const cert = esPicked();
  if (!cert || !doc) return;
  esignDlg.close();
  localStorage.setItem("as-pdf.esCert", cert.id);
  busy("Подписываю…");
  try {
    const signer = (data: Uint8Array) => signData(cert.id, data);
    if (esHow === "sig") {
      // подписываем ровно тот файл, что лежит на диске: несохранённые правки сначала записать
      if (dirty) { busy(null); await save(); if (dirty) return; busy("Подписываю…"); }
      const file = fileId !== undefined ? await readFileRef({ id: fileId, name: fileName }) : (await rewriteClean(await currentBytes())).bytes;
      const sig = await signer(file);
      busy(null);
      if (await saveFile(new Blob([sig as BlobPart], { type: "application/pkcs7-signature" }), `${/\.pdf$/i.test(fileName) ? fileName : `${fileName}.pdf`}.sig`)) toast("Подпись сохранена. Храните её вместе с документом");
      return;
    }
    const { signPdf, freeSpot } = await import("./sign");
    const { bytes } = await rewriteClean(await currentBytes());
    let mark: import("./sign").Mark | undefined;
    if ($<HTMLInputElement>("esMark").checked) {
      const n = doc.numPages, p = await doc.getPage(n), k = 0.6, vp = p.getViewport({ scale: k, rotation: 0 });
      const c = Object.assign(document.createElement("canvas"), { width: Math.floor(vp.width), height: Math.floor(vp.height) });
      await p.render({ canvas: c, canvasContext: c.getContext("2d", { willReadFrequently: true })!, viewport: vp }).promise;
      const [w, h] = [226, 72], [x, y] = freeSpot(c, w, h, k);
      const [px, py] = vp.convertToPdfPoint(x * k, (y + h) * k);
      mark = { page: n - 1, rect: [px, py, px + w, py + h] };
    }
    const out = await signPdf(bytes, cert, signer, { reason: $<HTMLInputElement>("esReason").value.trim() || undefined, mark, load: systemFont });
    // сразу проверяем то, что получилось
    const check = (await (await import("./sigcheck")).checkSignatures(out, verifySignature)).at(-1);
    if (!check || check.integrity === "bad" || check.signature === "bad") throw new Error("проверка новой подписи не прошла");
    busy(null);
    const saved = await saveFile(new Blob([out as BlobPart], { type: "application/pdf" }), `${baseName(fileName)} (подписан).pdf`);
    if (saved) toast(`Документ подписан: ${saved.name}`);
  } catch (e) {
    console.error(e);
    const why = String((e as Error)?.message ?? e);
    toast(why === "отменено" ? "Подписание отменено" : `Не получилось подписать: ${why}`, why !== "отменено");
  } finally {
    busy(null);
  }
});

// ---------- Сохранить для архива: PDF/A-2b (pdfa.ts) ----------
async function savePdfA() {
  if (!doc) return;
  const ctrl = new AbortController(), cancel = $("busyCancel"), stop = () => ctrl.abort();
  busy("Готовлю PDF/A…");
  cancel.addEventListener("click", stop);
  try {
    const { pagesToRaster, readMeta, toPdfA } = await import("./pdfa");
    let { bytes } = await rewriteClean(await currentBytes());
    const meta = await readMeta(bytes), pagesN = await pagesToRaster(bytes);
    if (pagesN.length) {
      // шрифта нет ни в файле, ни на компьютере: страница — картинкой, текст распознаём, чтобы искался
      cancel.hidden = false;
      const src = openPdfJs(bytes);
      const r = await applyRedactions(await src.promise, bytes, pagesN.map((page) => ({ page, rect: [-20, -20, -10, -10] })), (d, t) => busy(`Страница ${Math.min(d + 1, t)} из ${t}`));
      await src.destroy();
      const tmp = openPdfJs(r.bytes);
      bytes = await (await import("./ocr")).ocr(await tmp.promise, r.bytes, r.pages, (n) => busy(`Распознаю страницу ${n}`), ctrl.signal);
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

// ---------- Бланки из Excel (fill.ts) ----------
const fillDlg = $<HTMLDialogElement>("fillDlg");
let fillTemplate: Uint8Array = new Uint8Array();
let fillFields: import("./fill").FieldInfo[] = [];
let fillTable: import("./fill").Table | null = null;
let fillMapping = new Map<string, number>();
let fillOut = "files";
async function openFill() {
  fillTemplate = await currentBytes();
  const { formFields } = await import("./fill");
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
    const { readTable, match } = await import("./fill");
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
  const f = await import("./fill");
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

// ---------- Поиск по PDF в папке ----------
const searchDlg = $<HTMLDialogElement>("searchDlg");
type SearchSrc = { name: string; folder: string; read: () => Promise<Uint8Array>; id?: number; file?: File };
let searchSrc: SearchSrc[] = [];
let searchRun: AbortController | null = null;
function openSearch() {
  searchDlg.showModal();
  $("searchQuery").focus();
}
$("searchPick").addEventListener("click", async () => {
  if (!desktop) return $<HTMLInputElement>("searchInput").click();
  const list = await folderPdfs().catch((e) => { toast(String(e), true); return null; });
  if (!list) return;
  searchSrc = list.files.map((f) => ({ name: f.name, folder: f.folder, id: f.id, read: () => readFileRef(f) }));
  $("searchWhere").textContent = `«${list.folder}»: ${searchSrc.length} PDF${list.more ? " (показаны первые)" : ""}`;
});
$("searchInput").addEventListener("change", (e) => {
  const files = [...((e.target as HTMLInputElement).files ?? [])].filter((f) => /\.pdf$/i.test(f.name));
  searchSrc = files.map((f) => ({ name: f.name, folder: f.webkitRelativePath.split("/").slice(1, -1).join("/"), file: f, read: async () => new Uint8Array(await f.arrayBuffer()) }));
  $("searchWhere").textContent = `${searchSrc.length} PDF`;
});
const fold = (t: string) => t.toLowerCase().replace(/ё/g, "е").replace(/­/g, "");
async function runSearch() {
  const q = $<HTMLInputElement>("searchQuery").value.replace(/\s+/g, " ").trim();
  if (q.length < 2) return toast("Введите хотя бы два знака", true);
  if (!searchSrc.length) return toast("Сначала выберите папку", true);
  searchRun?.abort();
  const run = (searchRun = new AbortController());
  const out = $("searchResults");
  out.innerHTML = "";
  const needle = fold(q);
  let found = 0;
  for (const [i, src] of searchSrc.entries()) {
    if (run.signal.aborted) return;
    $("searchState").textContent = `Просмотрено ${i} из ${searchSrc.length}, найдено в ${found}`;
    let d: PDFDocumentProxy | null = null;
    try {
      d = await openPdfJs(await src.read()).promise;
      const hits: { page: number; snip: string }[] = [];
      let total = 0;
      for (let n = 1; n <= d.numPages && !run.signal.aborted; n++) {
        const p = await d.getPage(n);
        const text = (await p.getTextContent()).items.map((it) => ("str" in it ? it.str : "")).join(" ").replace(/\s+/g, " ");
        p.cleanup();
        const hay = fold(text);
        for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
          total++;
          if (hits.length < 3 && !hits.some((h) => h.page === n)) {
            const a = Math.max(0, at - 50), b = Math.min(text.length, at + needle.length + 50);
            hits.push({ page: n, snip: `${a ? "…" : ""}${esc(text.slice(a, at))}<mark>${esc(text.slice(at, at + needle.length))}</mark>${esc(text.slice(at + needle.length, b))}${b < text.length ? "…" : ""}` });
          }
        }
      }
      if (hits.length && !run.signal.aborted) {
        found++;
        const li = document.createElement("li");
        li.innerHTML = `<span class="name"><b>${esc(src.name)}</b>${src.folder ? ` <span class="muted">${esc(src.folder)}</span>` : ""}</span><span class="muted">${total} ${word(total, "совпадение", "совпадения", "совпадений")} · стр. ${hits.map((h) => h.page).join(", ")}${total > hits.length ? "…" : ""}</span>${hits.map((h) => `<span class="snip">${h.snip}</span>`).join("")}`;
        li.addEventListener("click", () => openFound(src, hits[0].page, q));
        out.append(li);
      }
    } catch {
      // зашифрованный или повреждённый файл — пропускаем
    } finally {
      await d?.loadingTask.destroy();
    }
  }
  $("searchState").textContent = found ? `Найдено в ${found} ${word(found, "файле", "файлах", "файлах")} из ${searchSrc.length}` : `Ничего не найдено в ${searchSrc.length} ${word(searchSrc.length, "файле", "файлах", "файлах")}`;
}
async function openFound(src: SearchSrc, page: number, q: string) {
  searchDlg.close();
  await openInTab(await src.read(), src.name, src.id);
  // страница и подсветка — когда документ показан
  setTimeout(() => {
    viewer.currentPageNumber = page;
    findInput.value = q;
    findbar.hidden = false;
    find("");
  }, 300);
}
$("searchGo").addEventListener("click", runSearch);
$("searchQuery").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); runSearch(); } });
searchDlg.addEventListener("close", () => { searchRun?.abort(); searchRun = null; });

// ---------- Word или Excel → PDF (convert.rs) ----------
async function openOffice() {
  if (!desktop) return toast("Это есть только в программе для Windows и Mac", true);
  busy("Перевожу в PDF… (Word или Excel работают без окна, до минуты)");
  try {
    const o = await convertOffice();
    if (o) { await openOpened([o]); toast(`Сохранено рядом с исходным: ${o.file.name}`); }
  } catch (e) {
    toast(`Не получилось перевести в PDF: ${e}`, true);
  } finally {
    busy(null);
  }
}
$("emptyOffice").addEventListener("click", openOffice);
$("emptyFolder").addEventListener("click", openSearch);
$("emptyOffice").hidden = $("officeItem").hidden = $("windowItem").hidden = !desktop;

// ---------- Вкладка в отдельное окно ----------
async function moveToWindow() {
  if (!desktop || !active || !doc) return;
  busy("Открываю окно…");
  try {
    await openWindow(await currentBytes(), fileName, fileId, dirty);
    await closeTab(active, true);
  } catch (e) {
    toast(`Не получилось открыть окно: ${e}`, true);
  } finally {
    busy(null);
  }
}

// ---------- Клавиши ----------
// Escape закрывает открытое окно раньше всех: pdf.js перехватывает Escape, когда на странице выделена
// пометка, и без этого окно настроек или подписи не закрывалось.
addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  // открытое меню («Файл», настройки) — закрыть его, а не сбрасывать инструмент
  const openMenu = [...document.querySelectorAll<HTMLElement>(".menu")].filter((m) => !m.hidden);
  if (openMenu.length) { for (const m of openMenu) m.hidden = true; e.preventDefault(); e.stopImmediatePropagation(); return; }
  const open = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (!open) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  open.close("cancel");
}, true);
addEventListener("keydown", (e) => {
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && (e.key === "," || e.key === "б")) { e.preventDefault(); toggleSetMenu(); return; }
  const typing = (e.target as HTMLElement).closest("input, textarea, [contenteditable=true], dialog");
  const k = e.key.toLowerCase();
  if (ctrl && (k === "o" || k === "щ")) { e.preventDefault(); openPdf(); return; }
  if (!doc) return;
  if (ctrl && (k === "s" || k === "ы")) { e.preventDefault(); save(e.shiftKey); return; }
  if (ctrl && (k === "w" || k === "ц")) { e.preventDefault(); if (active) closeTab(active); return; }
  if (ctrl && (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp")) { e.preventDefault(); cycleTab(e.shiftKey || e.key === "PageUp" ? -1 : 1); return; }
  if (ctrl && (k === "f" || k === "а")) { e.preventDefault(); openFind(); return; }
  if (ctrl && (k === "p" || k === "з")) { e.preventDefault(); menu.querySelector<HTMLElement>('[data-export="print"]')!.click(); return; }
  if (ctrl && (k === "e" || k === "у")) { e.preventDefault(); if (doc) openExport(); return; }
  if (typing) return;
  if (ctrl && (k === "z" || k === "я") && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (ctrl && ((k === "y" || k === "н") || ((k === "z" || k === "я") && e.shiftKey))) { e.preventDefault(); redo(); return; }
  if (ctrl && (e.key === "=" || e.key === "+")) { e.preventDefault(); viewer.increaseScale(); return; }
  if (ctrl && e.key === "-") { e.preventDefault(); viewer.decreaseScale(); return; }
  if (ctrl && e.key === "0") { e.preventDefault(); viewer.currentScaleValue = settings.zoom; return; }
  if (ctrl) return;
  // Del на выбранных миниатюрах — удалить страницы
  if (e.key === "Delete" && (e.target as HTMLElement).closest?.(".side") && selection.length) { $("pgDelete").click(); return; }
  if (e.key === "Escape" && tool !== "none") { setTool("none"); return; }
  const hot: Record<string, string> = { e: "edittext", у: "edittext", c: "comment", с: "comment", v: "none", м: "none", h: "highlight", р: "highlight", t: "freetext", е: "freetext", d: "ink", в: "ink", i: "stamp", ш: "stamp", r: "redact", к: "redact" };
  if (hot[k] && viewer.annotationEditorMode.mode !== E.FREETEXT) setTool(hot[k]);
});

// ---------- Окно настроек ----------
const settingsDlg = $<HTMLDialogElement>("settingsDlg");
$("appVersion").textContent = __APP_VERSION__;
$("accents").innerHTML = Object.entries(ACCENTS)
  .map(([k, a]) => `<button type="button" data-v="${k}" title="${a.name}"><i style="background:${a.c[0][0]}"></i>${a.name}</button>`)
  .join("");

function applyScroll() {
  if (!doc) return;
  viewer.scrollMode = settings.scroll === "page" ? ScrollMode.PAGE : ScrollMode.VERTICAL;
  viewer.spreadMode = settings.scroll === "spread" ? SpreadMode.ODD : SpreadMode.NONE;
}
function applySide() {
  document.querySelector(".body")!.classList.toggle("no-side", !settings.thumbs);
}
applySide();

function renderSettings() {
  for (const seg of $$("[data-set]", settingsDlg)) {
    const key = seg.dataset.set as keyof Settings;
    if (seg instanceof HTMLInputElement && seg.type === "text") { if (document.activeElement !== seg) seg.value = String(settings[key] ?? ""); }
    else if (seg instanceof HTMLInputElement) seg.checked = !!settings[key];
    else for (const b of $$("button", seg)) b.classList.toggle("on", b.dataset.v === settings[key]);
  }
  for (const b of $$("button", $("accents"))) b.classList.toggle("on", b.dataset.v === settings.accent);
  let hasSign = false;
  try { hasSign = !!localStorage.getItem(SIGN_KEY); } catch { /* нет хранилища — нет и подписи */ }
  $("signState").textContent = hasSign ? "Подпись запомнена на этом компьютере" : "Сохранённой подписи нет";
  ($("signForget") as HTMLButtonElement).disabled = !hasSign;
  lockByPolicy();
}

function change<K extends keyof Settings>(key: K, value: Settings[K]) {
  settings = { ...settings, [key]: value };
  saveSettings({ ...settings, ...ownSettings }); // заданное администратором в свои настройки не пишем
  renderSettings();
  if (key === "theme" || key === "accent" || key === "nightPages" || key === "eco") applyLook(settings);
  if (key === "scroll") applyScroll();
  if (key === "zoom" && doc) viewer.currentScaleValue = settings.zoom;
  if (key === "thumbs") applySide();
  if (key === "autosave" && value && dirty) scheduleAuto();
}

settingsDlg.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-v]");
  if (!b) return;
  const key = (b.closest<HTMLElement>("[data-set]")?.dataset.set ?? "accent") as keyof Settings;
  change(key, b.dataset.v as never);
});
settingsDlg.addEventListener("change", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.set && t.type === "checkbox") change(t.dataset.set as keyof Settings, t.checked as never);
});
settingsDlg.addEventListener("input", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.set && t.type === "text") change(t.dataset.set as keyof Settings, t.value.trim() as never);
});
// щелчок по затемнению вокруг панели — закрыть
settingsDlg.addEventListener("pointerdown", (e) => { if (e.target === settingsDlg) settingsDlg.close(); });
$("signForget").addEventListener("click", () => {
  try { localStorage.removeItem(SIGN_KEY); } catch { /* уже нет */ }
  renderSettings();
  toast("Сохранённая подпись удалена");
});
// Автосохранение поверх файла и папка прежних версий есть только в программе; в веб-версии — черновики сами
$("setSaveItem").hidden = !desktop;
$("backupsOpen").addEventListener("click", () => openBackups().catch((e) => toast(String(e), true)));
$("backupsClear").addEventListener("click", async () => {
  if (!confirm("Удалить все прежние версии файлов? Вернуть их будет нельзя.")) return;
  try { toast(`Удалено копий: ${await clearBackups()}`); } catch (e) { toast(String(e), true); }
});
/** Окно одного раздела настроек: look, view, save, sign, auth, bug. */
function openSettings(sec: string) {
  renderSettings();
  for (const s of $$<HTMLElement>("section[data-sec]", settingsDlg)) s.hidden = s.dataset.sec !== sec;
  $("setTitle").textContent = setMenu.querySelector(`[data-sec="${sec}"]`)?.textContent?.trim() ?? "Настройки";
  $("bugVerdict").hidden = true;
  settingsDlg.showModal();
  if (sec === "update") renderUpdateState();
  if (sec !== "auth") return;
  renderSealState();
  appIntegrity().then((r) => {
    $("selfHash").textContent = r ? r.sha256 : "в веб-версии недоступно — проверьте файл кнопкой ниже";
    $("selfHash").title = r?.path ?? "";
    compareHashes();
  }).catch((e) => { $("selfHash").textContent = String(e); });
}

// ---------- Подлинность: SHA-256 программы и любого файла против эталона из вики ----------
let fileHash = "";
const normHash = (s: string) => s.replace(/[^0-9a-f]/gi, "").toUpperCase();
function compareHashes() {
  const ref = normHash($<HTMLInputElement>("refHash").value);
  const v = $("verdict");
  v.hidden = !ref;
  if (!ref) return;
  const self = normHash($("selfHash").textContent ?? "");
  const say = (kind: "ok" | "bad" | "info", text: string) => { v.className = "verdict " + kind; v.textContent = text; };
  if (ref.length !== 64) return say("info", "Отпечаток SHA-256 — это 64 знака 0–9 и A–F. Скопируйте его из статьи в вики целиком");
  // Эталон бывает от установщика или от самой программы: сначала сверяем с выбранным файлом, потом с программой
  if (fileHash) {
    if (fileHash === ref) return say("ok", "Файл совпадает с эталоном — подлинный, можно запускать");
    if (self === ref) return say("info", "Это отпечаток самой программы — она подлинная. Выбранный файл с ним не сравнить: для него вставьте его собственный эталон из вики");
    return say("bad", "Выбранный файл НЕ совпадает с эталоном. Не запускайте его — сообщите в IT. Проверьте, что вставили эталон именно этого файла");
  }
  if (self === ref) return say("ok", "Программа совпадает с эталоном — подлинная");
  // строка не от программы: скорее всего, это эталон установщика — его сверяют с файлом, а не с программой
  say("info", "Это не отпечаток самой программы. Если вы вставили эталон установщика — нажмите «Выбрать файл…» и выберите файл установщика");
}
$("refHash").addEventListener("input", compareHashes);
$("selfHashCopy").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("selfHash").textContent ?? "").catch(() => {});
  toast("Отпечаток скопирован");
});
$("checkFile").addEventListener("click", () => pick($("checkInput") as HTMLInputElement));
$("checkInput").addEventListener("change", async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  if (!crypto.subtle) return toast("Проверка недоступна: страница открыта не по защищённому адресу", true);
  busy(`Считаю отпечаток «${f.name}»…`);
  try {
    const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", await f.arrayBuffer()));
    fileHash = [...sum].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
    $("fileHash").textContent = `${f.name}: ${fileHash}`;
    $("fileHashRow").hidden = false;
    compareHashes();
  } finally {
    busy(null);
  }
});
const setMenu = $("settingsMenu");
const toggleSetMenu = () => toggleMenu(setMenu);
$("settingsBtn").addEventListener("click", (e) => { e.stopPropagation(); toggleSetMenu(); });
addEventListener("click", (e) => { if (!(e.target as HTMLElement).closest(".menu-wrap")) setMenu.hidden = true; });
setMenu.addEventListener("click", (e) => {
  const sec = (e.target as HTMLElement).closest<HTMLElement>("[data-sec]")?.dataset.sec;
  if (!sec) return;
  setMenu.hidden = true;
  openSettings(sec);
});

// ---------- Сообщить об ошибке ----------
$("bugSend").addEventListener("click", async () => {
  // ответ — прямо в разделе: подсказка внизу экрана оказалась бы под затемнением настроек
  const v = $("bugVerdict");
  const say = (kind: "ok" | "bad" | "info", text: string) => { v.className = "verdict " + kind; v.textContent = text; v.hidden = false; };
  const what = $<HTMLTextAreaElement>("bugText").value.trim();
  if (!what && !errorLog.length) return say("info", "Опишите, что случилось");
  const btn = $<HTMLButtonElement>("bugSend");
  btn.disabled = true;
  say("info", "Отправляю…");
  try {
    const how = await reportError(what, errorLog.slice().reverse());
    $<HTMLTextAreaElement>("bugText").value = "";
    say("ok", how === "folder" ? "Отчёт записан в папку отчётов IT. Спасибо!" : "Отчёт отправлен в IT. Спасибо!");
  } catch (e) {
    say("bad", e instanceof Error ? e.message : String(e));
  } finally {
    btn.disabled = false;
  }
});

$("bugSave").addEventListener("click", async () => {
  const v = $("bugVerdict");
  try {
    const name = await reportSave($<HTMLTextAreaElement>("bugText").value.trim(), errorLog.slice().reverse());
    if (name) { v.className = "verdict ok"; v.textContent = `Отчёт сохранён: ${name}. Передайте файл администратору`; v.hidden = false; }
  } catch (e) { v.className = "verdict bad"; v.textContent = String(e); v.hidden = false; }
});
$("bugSave").hidden = !desktop;
$("bugCopy").addEventListener("click", async () => {
  const text = await reportPreview($<HTMLTextAreaElement>("bugText").value.trim(), errorLog.slice().reverse());
  await navigator.clipboard.writeText(text).catch(() => {});
  toast("Текст отчёта скопирован — вставьте его в письмо или сообщение администратору");
});

setTool("none");
document.querySelector(".body")!.classList.add("no-doc");
