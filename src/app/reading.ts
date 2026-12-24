// Чтение: порядок колонок, номер страницы, масштаб, поиск и меню «Файл».
import { columnOrder } from "../columns";
import { $, container, eventBus, viewer } from "./core";
import { doc } from "./state";
import { moveToWindow } from "./tabs";
import { openCompress, openFilesDlg, openSplit } from "./batch";
import { openDecor } from "./decor";
import { openExport, openPrint, savePdfA } from "./exporting";
import { openFill } from "./fill";
import { openOffice, openSearch } from "./folder";
import { openSign, showSignatures } from "./signing";
import { openVersions, startCompare } from "./versions";
import { save } from "./saving";
import { thumbs } from "./document";
import { toggleMenu } from "./tools";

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

// ---------- Навигация и масштаб ----------
export const pageNum = $<HTMLInputElement>("pageNum");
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
export const findbar = $("findbar");
export const findInput = $<HTMLInputElement>("findInput");
export const find = (type: string, findPrevious = false) =>
  eventBus.dispatch("find", { source: null, type, query: findInput.value, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious, matchDiacritics: false });
export function openFind() {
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
export const menu = $("exportMenu");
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
