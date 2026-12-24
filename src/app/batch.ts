// Сжатие, разделение и обработка нескольких файлов.
import * as pages from "../pages";
import { LEVELS, type Level, compress } from "../compress";
import { type Range, partNames, planChapters, planEvery, uniqueNames } from "../batch";
import { baseName, desktop, isImage, isPdf, openPdfsDialog, pickFolder, readBytes, saveFile, saveNear } from "../platform";
import { chapters } from "../outline";
import { pagesWithoutText } from "../scan";
import { zip } from "../zip";
import { $, $$, busy, esc, openPdfJs, toast } from "./core";
import { currentBytes } from "./saving";
import { doc, fileId, fileName } from "./state";
import { openInTab } from "./tabs";
import { openPrint } from "./exporting";
import { pick } from "./document";
import { withProgress } from "./redaction";

// ---------- Сжатие ----------
const compressDlg = $<HTMLDialogElement>("compressDlg");
let level: Level = "medium";
export const mb = (n: number) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} КБ` : (n / 1048576).toLocaleString("ru-RU", { maximumFractionDigits: n < 10485760 ? 1 : 0 }) + " МБ");
function renderLevel() {
  for (const b of $$("button", $("compressLevel"))) b.classList.toggle("on", b.dataset.v === level);
  $("compressHint").textContent = LEVELS[level].hint;
}
$("compressLevel").addEventListener("click", (e) => {
  const v = (e.target as HTMLElement).dataset.v as Level | undefined;
  if (v) { level = v; renderLevel(); }
});
export function openCompress() {
  renderLevel();
  compressDlg.returnValue = "";
  compressDlg.showModal();
}
compressDlg.addEventListener("close", async () => {
  if (compressDlg.returnValue !== "ok" || !doc) return;
  let summary = "";
  await withProgress("Файл сжат", async (bytes, report) => {
    const r = await compress(bytes, level, (d, t) => report(`Сжимаю картинки: ${Math.min(d + 1, t)} из ${t}`, t ? d / t : 1));
    if (!r.changed || r.bytes.length >= bytes.length) throw Object.assign(new Error("Сжимать нечего: картинки уже сжаты или их нет"), { name: "AbortError" });
    summary = `Файл сжат: было ${mb(bytes.length)}, стало ${mb(r.bytes.length)} (пережато картинок: ${r.changed})`;
    return r.bytes;
  });
  if (summary) toast(summary);
});

// ---------- Несколько файлов: объединить, распознать, сжать, напечатать ----------
type Action = "merge" | "ocr" | "compress" | "print";
const ACTIONS: Record<Action, { go: string; hint: string; images: boolean }> = {
  merge: { go: "Объединить", hint: "Файлы станут одним документом в этом порядке. Картинки — отдельными страницами.", images: true },
  ocr: { go: "Распознать", hint: "Сканы станут документами с текстом. Результат — рядом с исходными, с пометкой «распознано».", images: false },
  compress: { go: "Сжать", hint: "Картинки в файлах пережимаются. Результат — рядом с исходными, с пометкой «сжато».", images: false },
  print: { go: "Дальше", hint: "Все файлы печатаются одним заданием в этом порядке.", images: true },
};
type Item = { file: File; id?: number };
let items: Item[] = [];
let action: Action = "merge";
const filesDlg = $<HTMLDialogElement>("filesDlg");
export const word = (n: number, one: string, few: string, many: string) => (n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many);

function renderFiles() {
  for (const b of $$("button", $("filesAction"))) b.classList.toggle("on", b.dataset.v === action);
  $("filesGo").textContent = ACTIONS[action].go;
  $("filesHint").textContent = ACTIONS[action].hint;
  const [up, down, x] = [$("pagePrev").innerHTML, $("pageNext").innerHTML, $("scanClose").innerHTML];
  $("filesList").innerHTML = items.length
    ? items.map((it, i) => `<li data-i="${i}"><span class="name" title="${esc(it.file.name)}">${esc(it.file.name)}<small>${isPdf(it.file) ? "" : "картинка · "}${mb(it.file.size)}</small></span>
        <button type="button" class="icon small" data-act="up" title="Выше"${i ? "" : " disabled"}>${up}</button>
        <button type="button" class="icon small" data-act="down" title="Ниже"${i < items.length - 1 ? "" : " disabled"}>${down}</button>
        <button type="button" class="icon small" data-act="del" title="Убрать из списка">${x}</button></li>`).join("")
    : `<li class="empty-note">Добавьте файлы кнопкой ниже</li>`;
  const n = items.length;
  $("filesCount").textContent = n ? `${n} ${word(n, "файл", "файла", "файлов")}` : "";
  ($("filesGo") as HTMLButtonElement).disabled = !n || (action === "merge" && n < 2);
}

export async function openFilesDlg(act: Action, withCurrent: boolean) {
  items = [];
  if (withCurrent && doc) items.push({ file: new File([(await currentBytes()) as BlobPart], fileName, { type: "application/pdf" }), id: fileId });
  action = act;
  renderFiles();
  filesDlg.returnValue = "";
  filesDlg.showModal();
}
$("emptyBatch").addEventListener("click", () => openFilesDlg("merge", false));

function addItems(list: Item[]) {
  const ok = list.filter((it) => isPdf(it.file) || (ACTIONS[action].images && isImage(it.file)));
  if (ok.length < list.length) toast(ACTIONS[action].images ? "Пропущены файлы, которые не PDF и не картинки" : "Для этого действия нужны PDF — картинки пропущены", true);
  items.push(...ok);
  renderFiles();
}
$("filesAdd").addEventListener("click", async () => {
  if (!desktop) return pick($("multiInput") as HTMLInputElement);
  addItems(await openPdfsDialog().catch(() => []));
});
$("multiInput").addEventListener("change", (e) => addItems([...((e.target as HTMLInputElement).files ?? [])].map((file) => ({ file }))));
$("filesAction").addEventListener("click", (e) => {
  const v = (e.target as HTMLElement).closest<HTMLElement>("[data-v]")?.dataset.v as Action | undefined;
  if (!v) return;
  action = v;
  if (!ACTIONS[v].images) items = items.filter((it) => isPdf(it.file));
  renderFiles();
});
$("filesList").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("button[data-act]");
  if (!b) return;
  const i = +b.closest<HTMLElement>("li")!.dataset.i!;
  if (b.dataset.act === "del") items.splice(i, 1);
  else {
    const j = b.dataset.act === "up" ? i - 1 : i + 1;
    [items[i], items[j]] = [items[j], items[i]];
  }
  renderFiles();
});
filesDlg.addEventListener("close", () => {
  if (filesDlg.returnValue === "ok" && items.length) runBatch(action, [...items]);
});

/**
 * Несколько готовых файлов: в программе — каждый рядом со своим исходником (near), остальные в выбранную папку;
 * в браузере — одним zip. Возвращает, куда сохранено, или null, если отменили.
 */
export async function saveOutputs(parts: { name: string; bytes: Uint8Array; near?: number }[], zipName: string) {
  if (!desktop) {
    const names = uniqueNames(parts.map((p) => p.name));
    return (await saveFile(zip(parts.map((p, i) => ({ name: names[i], data: p.bytes }))), zipName)) ? "в архив" : null;
  }
  let folder: number | undefined;
  for (const p of parts) {
    let id = p.near;
    if (id === undefined) {
      folder ??= (await pickFolder())?.id;
      if (folder === undefined) return null;
      id = folder;
    }
    await saveNear(id, p.name, p.bytes);
  }
  return parts.every((p) => p.near !== undefined) ? "рядом с исходными" : "в выбранную папку";
}

async function runBatch(act: Action, list: Item[]) {
  if (act === "merge" || act === "print") {
    busy("Объединяю файлы…");
    try {
      const bytes = await pages.insertFiles(null, list.map((it) => it.file), -1);
      busy(null);
      if (act === "merge") return void (await openInTab(bytes, "Объединённый.pdf", undefined, true));
      await openInTab(bytes, `Печать — ${list.length} ${word(list.length, "файл", "файла", "файлов")}.pdf`);
      await openPrint();
    } catch (e) {
      console.error(e);
      toast("Не удалось объединить: один из файлов повреждён или защищён паролем", true);
    } finally {
      busy(null);
    }
    return;
  }
  const ctrl = new AbortController();
  const cancel = $("busyCancel"), bar = $("busyBar"), fill = bar.firstElementChild as HTMLElement;
  const onCancel = () => ctrl.abort();
  cancel.addEventListener("click", onCancel);
  cancel.hidden = bar.hidden = false;
  const report = (text: string, part: number) => { busy(text); fill.style.width = `${Math.round(part * 100)}%`; };
  const out: { name: string; bytes: Uint8Array; near?: number }[] = [];
  let skipped = 0;
  try {
    for (const [k, it] of list.entries()) {
      if (ctrl.signal.aborted) throw new DOMException("Отменено", "AbortError");
      const head = list.length > 1 ? `Файл ${k + 1} из ${list.length}` : it.file.name;
      report(head, k / list.length);
      const bytes = await readBytes(it.file);
      let res: Uint8Array | null = null;
      if (act === "ocr") {
        const d = await openPdfJs(bytes).promise;
        try {
          const targets = await pagesWithoutText(d);
          if (targets.length)
            res = await (await import("../ocr")).ocr(d, bytes, targets, (pg, done, total, part) => report(`${head} · распознаю страницу ${pg}`, (k + (done + part) / total) / list.length), ctrl.signal);
        } finally {
          await d.loadingTask.destroy();
        }
      } else {
        const r = await compress(bytes, "medium", (d, t) => report(`${head} · сжимаю картинки`, (k + (t ? d / t : 1)) / list.length));
        if (r.changed && r.bytes.length < bytes.length) res = r.bytes;
      }
      if (!res) { skipped++; continue; }
      out.push({ name: `${baseName(it.file.name)} (${act === "ocr" ? "распознано" : "сжато"}).pdf`, bytes: res, near: it.id });
    }
    cancel.hidden = bar.hidden = true;
    busy(null);
    if (!out.length) return toast(act === "ocr" ? "Распознавать нечего: текст уже есть во всех файлах" : "Сжимать нечего: картинки уже сжаты или их нет");
    const where = await saveOutputs(out, act === "ocr" ? "Распознанные.zip" : "Сжатые.zip");
    if (where) toast(`Готово: ${out.length} ${word(out.length, "файл", "файла", "файлов")} ${where}${skipped ? ` · пропущено ${skipped}: ${act === "ocr" ? "текст уже есть" : "сжимать нечего"}` : ""}`);
  } catch (e) {
    if ((e as Error).name === "AbortError") toast("Отменено");
    else { console.error(e); toast("Не получилось обработать файлы: один из них повреждён или защищён паролем", true); }
  } finally {
    cancel.removeEventListener("click", onCancel);
    cancel.hidden = bar.hidden = true;
    fill.style.width = "0";
    busy(null);
  }
}

// ---------- Разделить на части ----------
const splitDlg = $<HTMLDialogElement>("splitDlg");
let splitMode: "every" | "chapters" | "single" = "every";
let docChapters: { title: string; page: number }[] = [];
const splitPlan = (): Range[] => {
  const total = doc?.numPages ?? 0;
  if (splitMode === "chapters") return planChapters(docChapters, total);
  return planEvery(total, splitMode === "single" ? 1 : +($("splitN") as HTMLInputElement).value);
};
function renderSplit() {
  for (const b of $$("button", $("splitMode"))) b.classList.toggle("on", b.dataset.v === splitMode);
  $("splitEvery").hidden = splitMode !== "every";
  const plan = splitPlan();
  const names = partNames(baseName(fileName), plan, splitMode === "chapters");
  $("splitHint").textContent = `Получится ${plan.length} ${word(plan.length, "файл", "файла", "файлов")}: ${names.slice(0, 3).join(", ")}${plan.length > 3 ? ", …" : ""}`;
}
export async function openSplit() {
  if (!doc) return;
  docChapters = await chapters(doc);
  const btn = $<HTMLButtonElement>("splitChapters");
  btn.disabled = docChapters.length < 2;
  btn.title = btn.disabled ? "В документе нет оглавления с несколькими главами" : "";
  if (btn.disabled && splitMode === "chapters") splitMode = "every";
  renderSplit();
  splitDlg.returnValue = "";
  splitDlg.showModal();
}
$("splitMode").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-v]");
  if (!b || b.disabled) return;
  splitMode = b.dataset.v as typeof splitMode;
  renderSplit();
});
$("splitN").addEventListener("input", renderSplit);
splitDlg.addEventListener("close", async () => {
  if (splitDlg.returnValue !== "ok" || !doc) return;
  const plan = splitPlan();
  if (plan.length < 2) return toast("Получится один файл — делить нечего");
  const names = partNames(baseName(fileName), plan, splitMode === "chapters");
  busy("Делю на части…");
  try {
    const bytes = await currentBytes();
    const parts = [];
    for (const [i, r] of plan.entries()) {
      busy(`Делю на части: ${i + 1} из ${plan.length}`);
      parts.push({ name: names[i], bytes: await pages.extract(bytes, Array.from({ length: r.to - r.from + 1 }, (_, k) => r.from - 1 + k)) });
    }
    busy(null);
    const where = await saveOutputs(parts, `${baseName(fileName)} (части).zip`);
    if (where) toast(`Готово: ${parts.length} ${word(parts.length, "часть", "части", "частей")} ${where}`);
  } catch (e) {
    console.error(e);
    toast("Не получилось разделить документ", true);
  } finally {
    busy(null);
  }
});
