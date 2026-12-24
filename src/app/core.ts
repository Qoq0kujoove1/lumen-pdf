// Общее для всех частей окна: доступ к разметке, настройки, подсказки, ожидание и просмотрщик pdf.js.
// Другие модули папки app сюда не импортируются: этот загружается первым.
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { AnnotationMode, AnnotationEditorType as E, GlobalWorkerOptions, getDocument } from "pdfjs-dist";
import { EventBus, GenericL10n, LinkTarget, PDFFindController, PDFLinkService, PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import { type Settings, loadSettings } from "../settings";
import { hasOffscreen } from "../canvas";
import { lowMemory, maxCanvasPixels } from "../perf";

GlobalWorkerOptions.workerSrc = workerUrl;
export const ASSETS = new URL("pdfjs/", document.baseURI).href;

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export const $$ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)];

// ---------- Настройки: тема, акцент, масштаб, листание ----------
export let settings = loadSettings();
export function setSettings(next: Settings) { settings = next; }

// ---------- Подсказки и ожидание ----------
let toastTimer = 0;
/** Последние ошибки — уходят в отчёт «Сообщить об ошибке». Только в памяти, на диск не пишутся. */
export const errorLog: string[] = [];
function logError(text: string) {
  errorLog.push(`${new Date().toLocaleTimeString("ru-RU")} ${text.slice(0, 300)}`);
  if (errorLog.length > 10) errorLog.shift();
}
addEventListener("error", (e) => logError(`${e.message} (${String(e.filename).split("/").pop()}:${e.lineno})`));
addEventListener("unhandledrejection", (e) => logError(String(e.reason?.stack ?? e.reason).split("\n").slice(0, 2).join(" ")));
export function toast(text: string, bad = false) {
  if (bad) logError(text);
  const t = $("toast");
  t.textContent = text;
  t.classList.toggle("bad", bad);
  t.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove("on"), bad ? 5000 : 2600);
}
export const busy = (text: string | null) => {
  $("busy").hidden = text === null;
  if (text !== null) $("busyText").textContent = text;
};
export const progress = (what: string) => (done: number, total: number) => busy(`${what}: ${done} из ${total}`);

// ---------- Просмотрщик pdf.js ----------
export const container = $<HTMLDivElement>("viewerContainer");
export const eventBus = new EventBus();
// Ссылки из PDF — только в новом окне и без доступа к нашему окну.
export const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: "noopener noreferrer nofollow" });
export const findController = new PDFFindController({ eventBus, linkService });
// подписи pdf.js у пометок (кнопки, подсказки, диктор): public/l10n/ru.ftl, чего там нет — по-английски
const l10n = new GenericL10n("ru");
export const viewer = new PDFViewer({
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

/**
 * forLayout — для экспорта с вёрсткой: имена шрифтов (в просмотре — лишняя память) и отрисовка в этом потоке
 * (в отдельном потоке отрисовки pdf.js 6.5 теряет фильтр команд — слои выходили целой страницей).
 */
export const openPdfJs = (bytes: Uint8Array, forLayout = false) =>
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
export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
