// Самопроверка программы, обновления и сверка SHA-256.
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { type SealStatus, type UpdateInfo, desktop, integrityStatus, updateCheck, updateInstall, updateKind } from "../platform";
import { $, $$, busy, toast } from "./core";
import { anyDirty, pick } from "./document";
import { flushAuto } from "./saving";
import { openSettings, settingsDlg } from "./preferences";
import { policy, policyReady } from "./policy";
import { toggleMenu } from "./tools";

// ---------- Фоновая самопроверка программы (Rust seal.rs) ----------
// Rust сверяет файл программы с отпечатком, вписанным при сборке: сразу при запуске и потом раз в час.
// Не совпало — Rust больше не читает и не пишет файлы, а здесь окно закрывается плашкой, которую не убрать.
const lockDlg = $<HTMLDialogElement>("lockDlg");
let seal: (SealStatus & { at: Date }) | null = null;
const locked = () => seal?.state === "bad";
function onSeal(s: SealStatus) {
  seal = { ...s, at: new Date() };
  if (settingsDlg.open) renderSealState();
  if (!locked()) return;
  $("lockInfo").textContent = [
    `Причина: ${s.detail}`,
    s.expected && `Отпечаток сборки: ${s.expected}`,
    s.actual && `Отпечаток сейчас: ${s.actual}`,
    `Версия: ${__APP_VERSION__}`,
    `Время: ${seal.at.toLocaleString("ru-RU")}`,
  ].filter(Boolean).join("\n");
  for (const d of $$<HTMLDialogElement>("dialog[open]")) if (d !== lockDlg) d.close();
  for (const m of $$<HTMLElement>(".menu")) m.hidden = true;
  if (!lockDlg.open) lockDlg.showModal();
}
export function renderSealState() {
  const el = $("sealState");
  el.hidden = !seal || seal.state === "pending";
  if (!seal || el.hidden) return;
  const time = seal.at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  el.className = "verdict " + (seal.state === "ok" ? "ok" : seal.state === "bad" ? "bad" : "info");
  el.textContent = seal.state === "ok" ? `Самопроверка в фоне: программа подлинная (проверено в ${time})`
    : seal.state === "error" ? `${seal.detail}. Повторю через час`
    : seal.detail;
}
lockDlg.addEventListener("cancel", (e) => e.preventDefault());
// Chrome закрывает окно со второго Escape, даже если cancel отменён, — открываем снова
lockDlg.addEventListener("close", () => { if (locked()) lockDlg.showModal(); });
// раньше всех остальных клавиш: никаких Ctrl+O, Ctrl+S и Escape, пока программа заблокирована
addEventListener("keydown", (e) => {
  if (!locked() || (e.target as HTMLElement).closest?.("#lockDlg")) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);
$("lockCopy").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("lockInfo").textContent ?? "").catch(() => {});
  toast("Сведения скопированы");
});
$("lockQuit").addEventListener("click", () => getCurrentWindow().destroy());
if (desktop) {
  listen<SealStatus>("lumen://integrity", (e) => onSeal(e.payload)).catch(console.error);
  integrityStatus().then((s) => { if (s.state !== "pending") onSeal(s); }).catch(console.error);
}

// ---------- Обновления (Rust update.rs) ----------
// Через минуту после запуска и потом раз в сутки — в фоне и молча; найдено новое — плашка справа внизу.
// Ставится только по кнопке: документы сохраняются, программа закрывается, установщик открывает её снова.
const updateDlg = $<HTMLDialogElement>("updateDlg");
let upd: UpdateInfo | null = null;
let updKind: "folder" | "web" | "none" = "none";
let updChecked: Date | null = null;
let updError = "";
const mbText = (n: number) => `${(n / 1048576).toFixed(1).replace(".", ",")} МБ`;
async function checkUpdates(manual = false) {
  if (!desktop || updKind === "none") return;
  try {
    upd = await updateCheck();
    updError = "";
  } catch (e) {
    updError = String(e);
    if (manual) toast(updError, true);
  }
  updChecked = new Date();
  if (upd?.available) {
    $("updatePillText").textContent = `Доступна версия ${upd.version}`;
    $("updatePill").hidden = false;
  }
  if (settingsDlg.open) renderUpdateState();
}
export function renderUpdateState() {
  $("updCurrent").textContent = __APP_VERSION__;
  $("updSource").textContent = updKind === "folder" ? "Обновления берутся из сетевой папки, которую указал администратор"
    : updKind === "web" ? "Обновления берутся со страницы выпусков программы в интернете"
    : "В этой сборке проверка обновлений не настроена";
  ($("updCheck") as HTMLButtonElement).disabled = updKind === "none";
  const v = $("updVerdict");
  const time = updChecked?.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  v.hidden = !updChecked;
  $("updGo").hidden = !upd?.available;
  if (!updChecked) return;
  if (updError) { v.className = "verdict bad"; v.textContent = updError; return; }
  v.className = "verdict " + (upd?.available ? "info" : "ok");
  v.textContent = upd?.available ? `Доступна версия ${upd.version} (${mbText(upd.size)})` : `У вас последняя версия (проверено в ${time})`;
}
function showUpdateNotes() {
  if (!upd) return;
  $("updDlgTitle").textContent = `Lumen PDF ${upd.version}`;
  $("updDlgMeta").textContent = [upd.date && new Date(upd.date).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" }), mbText(upd.size)].filter(Boolean).join(" · ");
  $("updDlgNotes").textContent = upd.notes || "Описание изменений не приложено.";
  updateDlg.showModal();
}
async function runUpdate() {
  if (!upd?.available || locked()) return;
  await flushAuto();
  // что не записалось в файл (новый документ, ошибка записи), лежит в черновиках — их предложат после перезапуска
  if (anyDirty() && !confirm("В открытых документах есть изменения, которые не сохранены в файлы. Они останутся черновиками и откроются после обновления. Обновить сейчас?")) return;
  updateDlg.close();
  settingsDlg.close();
  $("updatePill").hidden = true;
  const bar = $("busyBar"), fill = bar.firstElementChild as HTMLElement;
  busy(`Скачиваю обновление ${upd.version}…`);
  bar.hidden = false;
  fill.style.width = "0%";
  const off = await getCurrentWebviewWindow().listen<{ done: number; total: number }>("lumen://update-progress", (e) => {
    fill.style.width = `${Math.round((e.payload.done / e.payload.total) * 100)}%`;
    if (e.payload.done === e.payload.total) busy("Устанавливаю — программа откроется снова через несколько секунд…");
  });
  try {
    await updateInstall(); // при успехе программа закрывается
  } catch (e) {
    off();
    busy(null);
    bar.hidden = true;
    $("updatePill").hidden = false;
    toast(`Обновление не установлено: ${e}`, true);
  }
}
$("updateNotes").addEventListener("click", showUpdateNotes);
$("updateGo").addEventListener("click", runUpdate);
$("updDlgGo").addEventListener("click", runUpdate);
$("updGo").addEventListener("click", runUpdate);
$("updateLater").addEventListener("click", () => { $("updatePill").hidden = true; });
$("updCheck").addEventListener("click", async () => {
  const b = $("updCheck") as HTMLButtonElement;
  b.disabled = true;
  b.textContent = "Проверяю…";
  await checkUpdates(true);
  b.textContent = "Проверить сейчас";
  renderUpdateState();
});
$("setUpdateItem").hidden = !desktop;
if (desktop) {
  Promise.all([updateKind(), policyReady]).then(([k]) => {
    updKind = k;
    if (k === "none" || policy.updates === false) return;
    setTimeout(() => checkUpdates(), 60_000);
    setInterval(() => checkUpdates(), 24 * 3600_000);
  }).catch(console.error);
}

// ---------- Подлинность: SHA-256 программы и любого файла против эталона из вики ----------
let fileHash = "";
const normHash = (s: string) => s.replace(/[^0-9a-f]/gi, "").toUpperCase();
export function compareHashes() {
  const ref = normHash($<HTMLInputElement>("refHash").value);
  const v = $("verdict");
  v.hidden = !ref;
  if (!ref) return;
  const self = normHash($("selfHash").textContent ?? "");
  const say = (kind: "ok" | "bad" | "info", text: string) => { v.className = "verdict " + kind; v.textContent = text; };
  if (ref.length !== 64) return say("info", "Отпечаток SHA-256 — это 64 знака 0–9 и A–F. Скопируйте его из статьи в вики целиком");
  // Эталон бывает от установщика или от самой программы: сначала сверяем с выбранным файлом, потом с программой
  if (fileHash) {
    if (fileHash === ref) return say("ok", "Файл совпадает с эталоном — подлинный, можно запускать");
    if (self === ref) return say("info", "Это отпечаток самой программы — она подлинная. Выбранный файл с ним не сравнить: для него вставьте его собственный эталон из вики");
    return say("bad", "Выбранный файл НЕ совпадает с эталоном. Не запускайте его — сообщите в IT. Проверьте, что вставили эталон именно этого файла");
  }
  if (self === ref) return say("ok", "Программа совпадает с эталоном — подлинная");
  // строка не от программы: скорее всего, это эталон установщика — его сверяют с файлом, а не с программой
  say("info", "Это не отпечаток самой программы. Если вы вставили эталон установщика — нажмите «Выбрать файл…» и выберите файл установщика");
}
$("refHash").addEventListener("input", compareHashes);
$("selfHashCopy").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("selfHash").textContent ?? "").catch(() => {});
  toast("Отпечаток скопирован");
});
$("checkFile").addEventListener("click", () => pick($("checkInput") as HTMLInputElement));
$("checkInput").addEventListener("change", async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  if (!crypto.subtle) return toast("Проверка недоступна: страница открыта не по защищённому адресу", true);
  busy(`Считаю отпечаток «${f.name}»…`);
  try {
    const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", await f.arrayBuffer()));
    fileHash = [...sum].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
    $("fileHash").textContent = `${f.name}: ${fileHash}`;
    $("fileHashRow").hidden = false;
    compareHashes();
  } finally {
    busy(null);
  }
});
export const setMenu = $("settingsMenu");
export const toggleSetMenu = () => toggleMenu(setMenu);
$("settingsBtn").addEventListener("click", (e) => { e.stopPropagation(); toggleSetMenu(); });
addEventListener("click", (e) => { if (!(e.target as HTMLElement).closest(".menu-wrap")) setMenu.hidden = true; });
setMenu.addEventListener("click", (e) => {
  const sec = (e.target as HTMLElement).closest<HTMLElement>("[data-sec]")?.dataset.sec;
  if (!sec) return;
  setMenu.hidden = true;
  openSettings(sec);
});
