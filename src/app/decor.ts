// Окно «Нумерация, колонтитулы, водяной знак».
import { $, $$, toast } from "./core";
import { doc } from "./state";
import { pageOp } from "./document";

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
export function openDecor(tab: Decor["tab"]) {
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
  const { addNumbers, addWatermark } = await import("../decorate");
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
