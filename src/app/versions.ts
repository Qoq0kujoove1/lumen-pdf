// Прежние версии файла и сравнение документов.
import { PasswordResponses } from "pdfjs-dist";
import { type Hunk, diffWords, docWords } from "../compare";
import { type VersionItem, baseName, desktop, fileVersions, openPdfDialog, readBytes, readVersion } from "../platform";
import { $, $$, busy, container, esc, openPdfJs, toast, viewer } from "./core";
import { askPassword, pageOp, pick } from "./document";
import { doc, fileId, fileName } from "./state";
import { flushAuto } from "./saving";
import { mb } from "./batch";
import { openInTab } from "./tabs";

// ---------- Версии файла (резервные копии, которые Rust делает перед записью поверх файла) ----------
const versionsDlg = $<HTMLDialogElement>("versionsDlg");
let versions: VersionItem[] = [];
$("versionsItem").hidden = !desktop;
const versionDate = (v: VersionItem) => new Date(v.time * 1000).toLocaleString("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
export async function openVersions() {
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

export async function startCompare() {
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

export function renderDiff(n: number) {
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

export function closeCompare() {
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
