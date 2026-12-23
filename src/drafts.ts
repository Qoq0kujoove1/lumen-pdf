// Черновики несохранённых документов — на случай сбоя, выключения света или закрытия вкладки браузера.
// Лежат в IndexedDB окна (в программе это папка данных WebView2 в %LOCALAPPDATA%\app.lumen.pdf, её убирает
// удаление с --remove-data). Каждая запущенная копия программы отмечается раз в 10 с; черновики копии,
// которая давно не отмечалась, при следующем запуске предлагаем восстановить.

import { uid } from "./platform";
import { canProtect, protect, unprotect } from "./secure";

// байты — ArrayBuffer, не Blob: движок Safari (окно программы на Mac) не умеет класть Blob в IndexedDB;
// черновики прежних версий ещё могут лежать как Blob — их тоже читаем (draftBytes)
// enc — байты зашифрованы ключом учётной записи Windows (secure.ts)
export type Draft = { id: string; session: string; name: string; time: number; bytes: ArrayBuffer | Blob; enc?: boolean };
export async function draftBytes(d: Draft) {
  const raw = new Uint8Array(d.bytes instanceof Blob ? await d.bytes.arrayBuffer() : d.bytes);
  return d.enc ? unprotect(raw) : raw;
}

export const session = uid();
const ALIVE = "as-pdf.alive";
const STALE = 30_000;

const db = new Promise<IDBDatabase>((ok, fail) => {
  const r = indexedDB.open("as-pdf.drafts", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("drafts", { keyPath: "id" });
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
});

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const tx = (await db).transaction("drafts", mode);
  const req = fn(tx.objectStore("drafts"));
  return new Promise((ok, fail) => {
    tx.oncomplete = () => ok(req.result);
    tx.onerror = tx.onabort = () => fail(tx.error);
  });
}

export async function putDraft(id: string, name: string, bytes: Uint8Array) {
  const enc = await canProtect();
  const data = enc ? await protect(bytes) : bytes.slice();
  return run("readwrite", (s) => s.put({ id, session, name, time: Date.now(), bytes: data.buffer as ArrayBuffer, enc } satisfies Draft));
}
export const dropDraft = (id: string) => run("readwrite", (s) => s.delete(id)).catch(() => {});
const all = () => run<Draft[]>("readonly", (s) => s.getAll());

/** Черновик переходит к этой копии программы (после восстановления). */
export const adoptDraft = async (d: Draft) => { await run("readwrite", (s) => s.put({ ...d, session })); };

/** Отметки живых копий: { session: время }. */
function alive(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(ALIVE) || "{}"); } catch { return {}; }
}
function beat(remove = false) {
  const now = Date.now();
  const map = Object.fromEntries(Object.entries(alive()).filter(([, t]) => now - t < STALE));
  if (remove) delete map[session];
  else map[session] = now;
  try { localStorage.setItem(ALIVE, JSON.stringify(map)); } catch { /* без хранилища — восстановление предложим всё равно */ }
}
beat();
setInterval(beat, 10_000);
addEventListener("pagehide", () => beat(true));

/** Черновики, оставшиеся от закрывшихся или упавших копий программы, — новые сверху. */
export async function orphanDrafts(): Promise<Draft[]> {
  const live = alive(), now = Date.now();
  return (await all()).filter((d) => d.session !== session && !(now - (live[d.session] ?? 0) < STALE)).sort((a, b) => b.time - a.time);
}

/** Все черновики этой копии — при закрытии программы, когда пользователь согласился не сохранять. */
export async function dropSessionDrafts() {
  for (const d of await all().catch(() => [])) if (d.session === session) await dropDraft(d.id);
}
