// Сохранение, автосохранение и черновики после сбоя.
import { adoptDraft, draftBytes, dropDraft, orphanDrafts, putDraft } from "../drafts";
import { baseName, desktop, saveFile, systemFont } from "../platform";
import { rewriteClean } from "../clean";
import { $, busy, settings, toast } from "./core";
import { active, dirty, doc, fileId, fileName, rev, setState } from "./state";
import { afterFileSaved, setDirty, updateInfo } from "./document";
import { freeTextItems } from "./tools";
import { openInTab, renderRecent, renderTabs } from "./tabs";

// ---------- Сохранение ----------
export async function currentBytes() {
  const bytes = await doc!.saveDocument(); // с пометками, подписями и заполненными полями
  const ft = freeTextItems();
  if (!ft.any) return bytes;
  try {
    return (await (await import("../freetext")).restyleFreeTexts(bytes, ft.items, systemFont)) ?? bytes;
  } catch (e) {
    console.warn("шрифт надписей не применён", e);
    return bytes;
  }
}

export async function save(as = false) {
  if (!doc) return;
  clearTimeout(autoTimer);
  autoTimer = 0;
  await autoRunning;
  busy("Сохраняю…");
  try {
    // pdf.js дописывает изменения в конец файла — прежние версии остались бы внутри; переписываем начисто
    const { bytes } = await rewriteClean(await currentBytes());
    busy(null);
    const name = /\.pdf$/i.test(fileName) ? fileName : baseName(fileName) + ".pdf";
    const r = await saveFile(new Blob([bytes as BlobPart], { type: "application/pdf" }), name, as ? undefined : fileId);
    if (r) {
      setState({ fileName: r.name });
      setState({ fileId: r.id });
      if (r.id !== undefined) afterFileSaved(r.id);
      $("docTitle").textContent = $("docTitle").title = fileName;
      setDirty(false);
      setState({ autoSavedAt: "" });
      renderTabs();
      renderRecent();
      doc.annotationStorage.resetModified();
      if (active) dropDraft(active.draft);
      toast("Сохранено");
    }
  } catch (e) {
    console.error(e);
    toast("Не удалось сохранить файл", true);
  } finally {
    busy(null);
  }
}
$("saveBtn").addEventListener("click", () => save());

// ---------- Автосохранение ----------
// Через несколько секунд после последней правки. В программе — поверх открытого файла (настройка «Сохранять
// автоматически», по умолчанию включена; перед первой записью Rust откладывает исходную версию в папку копий).
// Если писать некуда (перетащенный файл, PDF из картинок, веб-версия, настройка выключена) или файл занят —
// черновик в IndexedDB (drafts.ts): после сбоя или выключения компьютера программа предложит его восстановить.
const AUTO_DELAY = 4000;
let autoTimer = 0;
let autoRunning: Promise<void> | null = null;
let autoFailShown = false;
let pointerHeld = false;
addEventListener("pointerdown", () => { pointerHeld = true; }, true);
addEventListener("pointerup", () => { pointerHeld = false; }, true);
addEventListener("pointercancel", () => { pointerHeld = false; }, true);
// пока человек рисует или печатает — откладываем
for (const ev of ["pointerdown", "keydown"]) addEventListener(ev, () => { if (autoTimer) scheduleAuto(); }, true);

export function markChanged() {
  setState({ rev: rev + 1 });
  setDirty(true);
  scheduleAuto();
}
export function scheduleAuto() {
  clearTimeout(autoTimer);
  autoTimer = window.setTimeout(() => void autoSave(), AUTO_DELAY);
}
/** Ждущее автосохранение — сейчас (перед сменой вкладки и закрытием). */
export async function flushAuto() {
  if (autoTimer) await autoSave(true);
  await autoRunning;
}
const editingNow = () => pointerHeld || !!document.activeElement?.closest(".annotationEditorLayer, .textEditBox, .notes");

function autoSave(force = false): Promise<void> {
  clearTimeout(autoTimer);
  autoTimer = 0;
  if (!doc || !dirty || !active) return Promise.resolve();
  if (autoRunning || (!force && (!$("busy").hidden || editingNow()))) {
    scheduleAuto();
    return autoRunning ?? Promise.resolve();
  }
  const tab = active, d = doc, rev0 = rev, id = fileId, name = fileName;
  const toFile = desktop && settings.autosave && id !== undefined;
  autoRunning = (async () => {
    let raw: Uint8Array | null = null;
    try {
      raw = await currentBytes();
      d.annotationStorage.resetModified(); // правка во время записи снова вызовет onSetModified → rev++
      if (!toFile) return void (await putDraft(tab.draft, name, raw));
      const { bytes } = await rewriteClean(raw);
      await saveFile(new Blob([bytes as BlobPart], { type: "application/pdf" }), name, id);
      afterFileSaved(id!);
      dropDraft(tab.draft);
      autoFailShown = false;
      if (active === tab && rev === rev0) {
        setState({ autoSavedAt: new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }) });
        setDirty(false);
        updateInfo();
      }
    } catch (e) {
      console.error(e);
      if (raw) await putDraft(tab.draft, name, raw).catch(() => {});
      // файл открыт в другой программе, только для чтения, сетевой диск отключился — говорим один раз
      if (toFile && !autoFailShown) {
        autoFailShown = true;
        toast("Не удалось сохранить автоматически: файл занят или недоступен. Копия сохранена в программе — нажмите «Сохранить»", true);
      }
    } finally {
      autoRunning = null;
    }
  })();
  return autoRunning;
}

/** Черновики, оставшиеся после сбоя или выключения компьютера, — предлагаем открыть. */
export async function offerDrafts() {
  const list = await orphanDrafts().catch(() => []);
  if (!list.length) return;
  const names = list.map((d) => `«${d.name}»`);
  $("draftText").textContent = names.length === 1 ? names[0] : `${names[0]} и ещё ${names.length - 1}`;
  const bar = $("draftBanner");
  bar.hidden = false;
  $("draftOpen").onclick = async () => {
    bar.hidden = true;
    busy("Открываю…");
    try {
      for (const d of list) {
        await adoptDraft(d);
        await openInTab(await draftBytes(d), d.name, undefined, true, d.id);
      }
    } finally {
      busy(null);
    }
  };
  $("draftDrop").onclick = async () => {
    if (!confirm("Удалить несохранённые копии? Вернуть их будет нельзя.")) return;
    bar.hidden = true;
    for (const d of list) await dropDraft(d.id);
  };
}
