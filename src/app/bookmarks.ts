// Панель закладок.
import type { PDFDocumentProxy } from "pdfjs-dist";
import { type Mark, locate, toMarks, writeOutline } from "../outline";
import { type Note, listNotes, removeNote } from "../notes";
import { $, $$, esc, viewer } from "./core";
import { currentBytes } from "./saving";
import { doc, fileName, setState } from "./state";
import { load, pageOp } from "./document";
import { showPane } from "./notes";

// ---------- Оглавление (закладки PDF) ----------
let marks: Mark[] = []; // оглавление: страницы с 1, высота на странице; битые закладки (без страницы) не показываем
export async function renderOutline(d: PDFDocumentProxy) {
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
  setState({ lastScale: viewer.currentScaleValue || viewer.currentScale });
  await load(await currentBytes(), fileName, { page, keepHistory: true }); // содержимое то же — «несохранено» не трогаем
}

let notes: Note[] = [];
export async function refreshNotes() {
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
