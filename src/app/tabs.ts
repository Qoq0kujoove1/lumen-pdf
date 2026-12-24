// Вкладки, недавние файлы и вкладка в отдельном окне.
import { UndoHistory } from "../undo";
import { clearRecent, desktop, openRecent, openWindow, readBytes, recentFiles, uid } from "../platform";
import { dropDraft } from "../drafts";
import { $, busy, container, esc, linkService, settings, toast, viewer } from "./core";
import { type Tab, active, dirty, doc, fileId, fileName, history, loadedBytes, setState, tabs } from "./state";
import { bgOcr } from "./recognition";
import { closeCompare } from "./versions";
import { currentBytes, flushAuto, scheduleAuto } from "./saving";
import { load, openPdf, setDirty, thumbs, updateUndo } from "./document";
import { redactor } from "./redaction";
import { setTool, toggleMenu } from "./tools";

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

export async function activate(tab: Tab) {
  if (tab === active) return;
  const dir = active && tabs.indexOf(tab) < tabs.indexOf(active) ? -1 : 1;
  await swap(dir, async () => {
    await stashActive();
    setState({ active: tab });
    setState({ history: tab.history });
    setState({ fileId: tab.fileId });
    setState({ lastScale: tab.scale });
    await load(tab.bytes, tab.name, { page: tab.page, keepHistory: true });
    setState({ autoSavedAt: "" });
    setDirty(tab.dirty);
    if (tab.dirty) scheduleAuto(); // например, в фоне распознали текст, пока вкладка была не на виду
    renderTabs();
    updateUndo();
  });
}

/** Открывает документ в новой вкладке. Тот же файл с диска уже открыт — просто переходим к нему. */
export async function openInTab(bytes: Uint8Array, name: string, id?: number, isDirty = false, draft: string = uid()) {
  const same = id !== undefined && tabs.find((t) => (t === active ? fileId : t.fileId) === id);
  if (same) return activate(same);
  await swap(1, async () => {
    await stashActive();
    const prev = { history, fileName, fileId };
    setState({ history: new UndoHistory() });
    if (!(await load(bytes, name))) {
      setState(prev); // не открылся — остаёмся на прежней вкладке
      return;
    }
    setState({ fileId: id });
    const tab: Tab = { key: ++tabSeq, name, fileId: id, dirty: isDirty, history, bytes, page: 1, scale: settings.zoom, draft };
    setState({ active: tab });
    tabs.push(tab);
    newTabKey = tab.key;
    setDirty(isDirty);
    if (isDirty) scheduleAuto(); // новый PDF из картинок — сразу в черновик
    renderTabs();
    updateUndo();
  });
}
let newTabKey = -1;

/** moved — документ переехал в другое окно: ничего не спрашиваем и не сохраняем здесь. */
export async function closeTab(tab: Tab, moved = false) {
  if (tab === active && !moved) await flushAuto();
  if (bgOcr?.tab === tab) bgOcr.ctrl.abort(); // распознавать закрытое незачем
  const isDirty = tab === active ? dirty : tab.dirty;
  if (isDirty && !moved && !confirm(`В «${tab === active ? fileName : tab.name}» есть несохранённые изменения. Закрыть без сохранения?`)) return;
  dropDraft(tab.draft);
  const i = tabs.indexOf(tab);
  tabs.splice(i, 1);
  (tab === active ? history : tab.history).clear(); // её шаги отмены больше не нужны
  if (tab !== active) return renderTabs();
  setState({ active: null }); // закрываемую не сохраняем
  const next = tabs[Math.min(i, tabs.length - 1)];
  if (next) return activate(next);
  await closeDocument();
}

/** Последняя вкладка закрыта — снова стартовый экран. */
async function closeDocument() {
  const old = doc;
  setState({ doc: null });
  viewer.setDocument(null as never);
  linkService.setDocument(null, null);
  await old?.loadingTask.destroy();
  await thumbs.set(null);
  history.clear();
  setState({ fileName: "" });
  setState({ fileId: undefined });
  setState({ dirty: false });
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
export function renderTabs() {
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
export const cycleTab = (d: number) => {
  if (tabs.length < 2 || !active) return;
  activate(tabs[(tabs.indexOf(active) + d + tabs.length) % tabs.length]);
};

// ---------- Недавние файлы (только в программе) ----------
export async function renderRecent() {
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

// ---------- Вкладка в отдельное окно ----------
export async function moveToWindow() {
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
