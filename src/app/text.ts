// Инструмент «Изменить текст».
import { type Line, type Para, pageLines, paragraphs } from "../lines";
import { cssFamily } from "../fonts";
import { systemFont } from "../platform";
import { $, container, viewer } from "./core";
import { doc } from "./state";
import { pageOp } from "./document";
import { setTool, tool } from "./tools";

// ---------- Правка текста ----------
export const linesCache = new Map<number, Promise<Line[]>>();
export const parasCache = new Map<number, Promise<Para[]>>();
let etWhole = localStorage.getItem("as-pdf.etWhole") !== "line"; // править абзац целиком или одну строку
export const linesOf = (n: number) => {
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
export function closeTextEdit() {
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
  const style: import("../textedit").EditStyle = {};
  if (et.family) style.family = et.family;
  if (et.bold !== etFrom.bold) style.bold = et.bold;
  if (et.italic !== etFrom.italic) style.italic = et.italic;
  if (et.size !== etFrom.size) style.size = et.size;
  if ((para ? value.trim() : value.replace(/\s+/g, " ").trim()) === line.text && !Object.keys(style).length) return; // ничего не поменяли
  await pageOp(value.trim() ? "Текст изменён" : para ? "Абзац удалён" : "Строка удалена", async (b) => {
    const m = await import("../textedit");
    return para ? m.replaceParagraph(b, line.page - 1, para, value, systemFont, style) : m.replaceText(b, line.page - 1, line.rect, value, systemFont, style);
  }, line.page);
  setTool("edittext"); // правят обычно несколько строк подряд
}
