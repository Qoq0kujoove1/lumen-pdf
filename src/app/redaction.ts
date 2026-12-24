// Инструмент «Замазать».
import { type Fill, PRESETS, RedactLayer, applyRedactions, findBoxes } from "../redact";
import { desktop } from "../platform";
import { $, $$, busy, container, eventBus, openPdfJs, toast, viewer } from "./core";
import { doc, fileId } from "./state";
import { fldLayer, picLayer } from "./objects";
import { pageOp, purgeAfterSave } from "./document";
import { renderDiff } from "./versions";
import { setTool } from "./tools";

// ---------- Замазывание ----------
export const redactor = new RedactLayer(viewer, container, () => updateRedact());
eventBus.on("pagerendered", ({ pageNumber }: { pageNumber: number }) => { redactor.renderPage(pageNumber); void picLayer.renderPage(pageNumber); void fldLayer.renderPage(pageNumber); renderDiff(pageNumber); });
export function updateRedact() {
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
  // закладки и вложения прямоугольником не закрыть — уйдут целиком, о чём предупреждаем
  const [outline, files] = await Promise.all([doc.getOutline().catch(() => null), doc.getAttachments().catch(() => null)]);
  const extra = [outline?.length ? "закладки" : "", (files instanceof Map ? files.size : Object.keys(files ?? {}).length) ? "вложенные файлы" : ""].filter(Boolean).join(" и ");
  const msg = [
    `${boxes.every((b) => b.fill === "bg") ? "Закрасить цветом фона" : "Замазать"} ${boxes.length} мест на ${pagesN} стр.?`,
    "Текст под прямоугольниками будет удалён из файла навсегда. Эти страницы станут картинками, текст на них распознается заново, чтобы его можно было искать. Метаданные файла (автор, программа) будут очищены.",
    ...(extra ? [`Из файла также удалятся ${extra}: в них могли остаться те же данные.`] : []),
    "После сохранения вернуть замазанное будет нельзя.",
  ].join("\n\n");
  if (!confirm(msg)) return;
  let done = false;
  await withProgress(`Замазано и удалено из файла: ${boxes.length}`, async (bytes, report, signal) => {
    const r = await applyRedactions(doc!, bytes, boxes, (d, t) => report(`Замазываю: страница ${Math.min(d + 1, t)} из ${t}`, d / t / 2));
    // текст вне прямоугольников распознаём заново
    const tmp = await openPdfJs(r.bytes).promise;
    try {
      const out = await (await import("../ocr")).ocr(tmp, r.bytes, r.pages, (n, ready, total, part) => report(`Распознаю текст вне замазанного: страница ${n}`, 0.5 + (ready + part) / total / 2), signal);
      done = true;
      return out;
    } finally {
      await tmp.loadingTask.destroy();
    }
  });
  if (!done) return; // отменили или не вышло: документ прежний, отметки и прежние версии файла остаются
  if (desktop && fileId !== undefined) purgeAfterSave.add(fileId);
  setTool("none");
});

/** pageOp с полосой хода и кнопкой «Отменить». */
export async function withProgress(label: string, op: (bytes: Uint8Array, report: (text: string, part: number) => void, signal: AbortSignal) => Promise<Uint8Array>) {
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
