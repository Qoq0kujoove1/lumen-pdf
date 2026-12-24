// Политики IT: заданное администратором подставляется в настройки и закрывается от правки.
import { type Policies, policies } from "../platform";
import { SIGN_KEY } from "../signature";
import { type Settings, applyLook, onSystemTheme } from "../settings";
import { $, settings } from "./core";

// ---------- Политики IT (реестр, policy.rs) ----------
// Заданное администратором подставляем в настройки и закрываем от правки; в свои настройки пользователя не пишем
export let policy: Policies = {};
export const ownSettings: Partial<Settings> = {};
export const policyReady = policies().then((p) => {
  policy = p;
  if (p.autosave != null) { ownSettings.autosave = settings.autosave; settings.autosave = p.autosave; }
  if (p.department) { ownSettings.dept = settings.dept; settings.dept = p.department; }
  if (p.remember_signature === false) try { localStorage.removeItem(SIGN_KEY); } catch { /* уже нет */ }
}).catch(console.error);
export function lockByPolicy() {
  const lock = (el: HTMLInputElement, on: boolean) => {
    el.disabled = on;
    const row = el.closest<HTMLElement>("label")!;
    row.classList.toggle("locked", on);
    row.title = on ? "Задано администратором" : "";
  };
  lock(document.querySelector<HTMLInputElement>('[data-set="autosave"]')!, policy.autosave != null);
  lock(document.querySelector<HTMLInputElement>('[data-set="dept"]')!, !!policy.department);
  const remember = $<HTMLInputElement>("signRemember");
  remember.closest("label")!.hidden = policy.remember_signature === false;
  if (policy.remember_signature === false) remember.checked = false;
  if (policy.updates === false) {
    ($("updCheck") as HTMLButtonElement).disabled = true;
    $("updSource").textContent = "Проверка обновлений выключена администратором";
  }
}

applyLook(settings);
onSystemTheme(() => applyLook(settings));
