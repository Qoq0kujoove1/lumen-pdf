// Панель инструментов, пометки, подпись-картинка, штампы и шрифт надписей.
import { AnnotationEditorType as E, AnnotationEditorParamsType as P } from "pdfjs-dist";
import { FAMILIES, type TextStyle, cssFamily } from "../fonts";
import { STAMPS, stampFile } from "../stamps";
import { setupSignature } from "../signature";
import { $, $$, container, eventBus, settings, toast, viewer } from "./core";
import { closeTextEdit } from "./text";
import { doc, setState } from "./state";
import { fldLayer, picLayer } from "./objects";
import { markChanged } from "./saving";
import { pick, updateUndo } from "./document";
import { redactor } from "./redaction";

// ---------- Инструменты пометок ----------
const TOOLS: Record<string, number> = { none: E.NONE, highlight: E.HIGHLIGHT, freetext: E.FREETEXT, ink: E.INK, stamp: E.STAMP, redact: E.NONE, comment: E.NONE, edittext: E.NONE, picture: E.NONE, fields: E.NONE };
const COLORS: Record<string, { type: number; list: string[]; value: string }> = {
  highlight: { type: P.HIGHLIGHT_COLOR, list: ["#FFE45C", "#7CE38B", "#7CC4FA", "#FF8FC0", "#FF6B6B"], value: "#FFE45C" },
  freetext: { type: P.FREETEXT_COLOR, list: ["#1E2A3D", "#3A5BC0", "#B4443F", "#2B7A55", "#94621A"], value: "#1E2A3D" },
  ink: { type: P.INK_COLOR, list: ["#1E2A3D", "#3A5BC0", "#B4443F", "#2B7A55", "#C8661F"], value: "#3A5BC0" },
};
export let tool = "none";

// Подпись ≈ 5,6 см по ширине (не выше 2 см) — pdf.js иначе берёт размер по числу точек картинки.
const signature = setupSignature(async (png) => {
  const bmp = await createImageBitmap(png);
  const k = Math.min(160 / bmp.width, 56 / bmp.height);
  placeImage(png, [bmp.width * k, bmp.height * k]);
});

/** apply=false — только интерфейс: новый документ pdf.js и так открывает без инструмента, а лишний
 *  запрос «без инструмента» доходит до pdf.js с опозданием и сбивает инструмент, выбранный сразу после. */
export function setTool(name: string, apply = true) {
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
export function toggleMenu(m: HTMLElement, show = m.hidden) {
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
export const ftStyles = new Map<string, TextStyle>();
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
export function freeTextItems() {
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
  setState({ editorUndo: details.hasSomethingToUndo });
  setState({ editorRedo: details.hasSomethingToRedo });
  updateUndo();
});
eventBus.on("annotationeditormodechanged", ({ mode }: { mode: number }) => {
  // «Изменить текст», «Замазать» и «Комментарий» для pdf.js — тоже «без инструмента»: такое сообщение их не сбрасывает
  if (TOOLS[tool] === mode) return;
  const name = Object.keys(TOOLS).find((k) => TOOLS[k] === mode);
  if (name) setTool(name);
});
