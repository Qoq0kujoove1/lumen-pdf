// Шифрование ключом учётной записи Windows (DPAPI, Rust secure.rs) для запомненной подписи и черновиков.
// Скопированные на другой компьютер или открытые под другой учётной записью, они не читаются. В браузере
// и на Mac шифрования нет — данные хранятся как раньше. Прежние незашифрованные значения читаются тоже.
import { invoke } from "@tauri-apps/api/core";
import { desktop } from "./platform";

let avail: Promise<boolean> | null = null;
export const canProtect = () => (avail ??= desktop ? invoke<boolean>("secure_available").catch(() => false) : Promise.resolve(false));
export const protect = async (b: Uint8Array) => new Uint8Array(await invoke<ArrayBuffer>("protect", b));
export const unprotect = async (b: Uint8Array) => new Uint8Array(await invoke<ArrayBuffer>("unprotect", b));

const PREFIX = "dpapi:";
const b64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export const isSealed = (s: string) => s.startsWith(PREFIX);
/** Строка для хранения: зашифрованная, если можно. */
export async function sealText(s: string) {
  return (await canProtect()) ? PREFIX + b64(await protect(new TextEncoder().encode(s))) : s;
}
/** Обратно; незашифрованная — как есть. */
export async function openText(s: string) {
  return isSealed(s) ? new TextDecoder().decode(await unprotect(unb64(s.slice(PREFIX.length)))) : s;
}
