// Окно настроек и отчёт об ошибке.
import { ScrollMode, SpreadMode } from "pdfjs-dist/web/pdf_viewer.mjs";
import { ACCENTS, type Settings, applyLook, saveSettings } from "../settings";
import { SIGN_KEY } from "../signature";
import { appIntegrity, clearBackups, desktop, openBackups, reportError, reportPreview, reportSave } from "../platform";
import { $, $$, errorLog, setSettings, settings, toast, viewer } from "./core";
import { compareHashes, renderSealState, renderUpdateState, setMenu } from "./trust";
import { dirty, doc } from "./state";
import { lockByPolicy, ownSettings, policyReady } from "./policy";
import { scheduleAuto } from "./saving";

// ---------- Окно настроек ----------
export const settingsDlg = $<HTMLDialogElement>("settingsDlg");
$("appVersion").textContent = __APP_VERSION__;
$("accents").innerHTML = Object.entries(ACCENTS)
  .map(([k, a]) => `<button type="button" data-v="${k}" title="${a.name}"><i style="background:${a.c[0][0]}"></i>${a.name}</button>`)
  .join("");

export function applyScroll() {
  if (!doc) return;
  viewer.scrollMode = settings.scroll === "page" ? ScrollMode.PAGE : ScrollMode.VERTICAL;
  viewer.spreadMode = settings.scroll === "spread" ? SpreadMode.ODD : SpreadMode.NONE;
}
function applySide() {
  document.querySelector(".body")!.classList.toggle("no-side", !settings.thumbs);
}
applySide();

function renderSettings() {
  for (const seg of $$("[data-set]", settingsDlg)) {
    const key = seg.dataset.set as keyof Settings;
    if (seg instanceof HTMLInputElement && seg.type === "text") { if (document.activeElement !== seg) seg.value = String(settings[key] ?? ""); }
    else if (seg instanceof HTMLInputElement) seg.checked = !!settings[key];
    else for (const b of $$("button", seg)) b.classList.toggle("on", b.dataset.v === settings[key]);
  }
  for (const b of $$("button", $("accents"))) b.classList.toggle("on", b.dataset.v === settings.accent);
  let hasSign = false;
  try { hasSign = !!localStorage.getItem(SIGN_KEY); } catch { /* нет хранилища — нет и подписи */ }
  $("signState").textContent = hasSign ? "Подпись запомнена на этом компьютере" : "Сохранённой подписи нет";
  ($("signForget") as HTMLButtonElement).disabled = !hasSign;
  lockByPolicy();
}

export function change<K extends keyof Settings>(key: K, value: Settings[K]) {
  setSettings({ ...settings, [key]: value });
  saveSettings({ ...settings, ...ownSettings }); // заданное администратором в свои настройки не пишем
  renderSettings();
  if (key === "theme" || key === "accent" || key === "nightPages" || key === "eco") applyLook(settings);
  if (key === "scroll") applyScroll();
  if (key === "zoom" && doc) viewer.currentScaleValue = settings.zoom;
  if (key === "thumbs") applySide();
  if (key === "autosave" && value && dirty) scheduleAuto();
}

settingsDlg.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-v]");
  if (!b) return;
  const key = (b.closest<HTMLElement>("[data-set]")?.dataset.set ?? "accent") as keyof Settings;
  change(key, b.dataset.v as never);
});
settingsDlg.addEventListener("change", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.set && t.type === "checkbox") change(t.dataset.set as keyof Settings, t.checked as never);
});
settingsDlg.addEventListener("input", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.set && t.type === "text") change(t.dataset.set as keyof Settings, t.value.trim() as never);
});
// щелчок по затемнению вокруг панели — закрыть
settingsDlg.addEventListener("pointerdown", (e) => { if (e.target === settingsDlg) settingsDlg.close(); });
$("signForget").addEventListener("click", () => {
  try { localStorage.removeItem(SIGN_KEY); } catch { /* уже нет */ }
  renderSettings();
  toast("Сохранённая подпись удалена");
});
// Автосохранение поверх файла и папка прежних версий есть только в программе; в веб-версии — черновики сами
$("setSaveItem").hidden = !desktop;
$("backupsOpen").addEventListener("click", () => openBackups().catch((e) => toast(String(e), true)));
$("backupsClear").addEventListener("click", async () => {
  if (!confirm("Удалить все прежние версии файлов? Вернуть их будет нельзя.")) return;
  try { toast(`Удалено копий: ${await clearBackups()}`); } catch (e) { toast(String(e), true); }
});
/** Окно одного раздела настроек: look, view, save, sign, auth, bug. */
export function openSettings(sec: string) {
  renderSettings();
  for (const s of $$<HTMLElement>("section[data-sec]", settingsDlg)) s.hidden = s.dataset.sec !== sec;
  $("setTitle").textContent = setMenu.querySelector(`[data-sec="${sec}"]`)?.textContent?.trim() ?? "Настройки";
  $("bugVerdict").hidden = true;
  settingsDlg.showModal();
  if (sec === "update") renderUpdateState();
  if (sec !== "auth") return;
  renderSealState();
  appIntegrity().then((r) => {
    $("selfHash").textContent = r ? r.sha256 : "в веб-версии недоступно — проверьте файл кнопкой ниже";
    $("selfHash").title = r?.path ?? "";
    compareHashes();
  }).catch((e) => { $("selfHash").textContent = String(e); });
}

void policyReady.then(renderSettings); // заданное администратором видно в окне настроек

// ---------- Сообщить об ошибке ----------
$("bugSend").addEventListener("click", async () => {
  // ответ — прямо в разделе: подсказка внизу экрана оказалась бы под затемнением настроек
  const v = $("bugVerdict");
  const say = (kind: "ok" | "bad" | "info", text: string) => { v.className = "verdict " + kind; v.textContent = text; v.hidden = false; };
  const what = $<HTMLTextAreaElement>("bugText").value.trim();
  if (!what && !errorLog.length) return say("info", "Опишите, что случилось");
  const btn = $<HTMLButtonElement>("bugSend");
  btn.disabled = true;
  say("info", "Отправляю…");
  try {
    const how = await reportError(what, errorLog.slice().reverse());
    $<HTMLTextAreaElement>("bugText").value = "";
    say("ok", how === "folder" ? "Отчёт записан в папку отчётов IT. Спасибо!" : "Отчёт отправлен в IT. Спасибо!");
  } catch (e) {
    say("bad", e instanceof Error ? e.message : String(e));
  } finally {
    btn.disabled = false;
  }
});

$("bugSave").addEventListener("click", async () => {
  const v = $("bugVerdict");
  try {
    const name = await reportSave($<HTMLTextAreaElement>("bugText").value.trim(), errorLog.slice().reverse());
    if (name) { v.className = "verdict ok"; v.textContent = `Отчёт сохранён: ${name}. Передайте файл администратору`; v.hidden = false; }
  } catch (e) { v.className = "verdict bad"; v.textContent = String(e); v.hidden = false; }
});
$("bugSave").hidden = !desktop;
$("bugCopy").addEventListener("click", async () => {
  const text = await reportPreview($<HTMLTextAreaElement>("bugText").value.trim(), errorLog.slice().reverse());
  await navigator.clipboard.writeText(text).catch(() => {});
  toast("Текст отчёта скопирован — вставьте его в письмо или сообщение администратору");
});
