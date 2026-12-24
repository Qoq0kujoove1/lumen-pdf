// Комментарии и список пометок.
import { addComment } from "../notes";
import { $, $$, container, settings, viewer } from "./core";
import { change } from "./preferences";
import { doc } from "./state";
import { pageOp } from "./document";
import { refreshNotes } from "./bookmarks";
import { tool } from "./tools";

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
export const notesPane = $("notesPane");
$("sideTabs").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-pane]");
  if (!b) return;
  for (const x of $$("button", $("sideTabs"))) x.classList.toggle("on", x === b);
  showPane(b.dataset.pane!);
});
export function showPane(name: string) {
  for (const x of $$<HTMLButtonElement>("button", $("sideTabs"))) x.classList.toggle("on", x.dataset.pane === name);
  $("pagesPane").hidden = name !== "pages";
  notesPane.hidden = name !== "notes";
  $("outlinePane").hidden = name !== "outline";
  if (!notesPane.hidden) refreshNotes();
}
