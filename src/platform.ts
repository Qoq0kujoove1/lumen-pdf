// Работа с файлами. В программе (Tauri) — системные окна Windows и запись поверх открытого файла,
// в браузере (Docker-версия, разработка) — окно «Сохранить как» браузера или обычная загрузка.
import { invoke } from "@tauri-apps/api/core";

export const desktop = "__TAURI_INTERNALS__" in window;

/** Случайный номер. crypto.randomUUID есть только по https и на localhost, а сайт во внутренней сети бывает и по http. */
export const uid = () => crypto.randomUUID?.() ?? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Файл, открытый с диска в программе: по id его можно перезаписать. */
export type Opened = { file: File; id?: number };
type FileRef = { id: number; name: string };

const typeOf = (name: string) => (/\.png$/i.test(name) ? "image/png" : /\.jpe?g$/i.test(name) ? "image/jpeg" : "application/pdf");
const fromRef = async (r: FileRef): Promise<Opened> => {
  const buf = await invoke<ArrayBuffer>("read_file", { id: r.id });
  return { file: new File([buf], r.name, { type: typeOf(r.name) }), id: r.id };
};
export const readRefs = (refs: FileRef[]) => Promise.all(refs.map(fromRef));

/** Несколько PDF и картинок сразу (только в программе). */
export const openPdfsDialog = async () => readRefs(await invoke<FileRef[]>("open_pdfs"));

/** Папка для нескольких файлов (только в программе); null — отменили. Её номер годится для saveNear. */
export const pickFolder = () => invoke<FileRef | null>("pick_folder");

/** Новый файл в папке (id — папка из pickFolder или файл, рядом с которым кладём). Не перезаписывает: «имя (2).pdf». */
export const saveNear = async (id: number, name: string, bytes: Uint8Array) =>
  invoke<string>("save_near", bytes, { headers: { "x-id": String(id), "x-name": encodeURIComponent(name) } });

/** Прежние версии открытого файла (резервные копии, сделанные перед записью поверх него). */
export type VersionItem = { index: number; time: number; size: number };
export const fileVersions = (id: number) => invoke<VersionItem[]>("file_versions", { id });
export const readVersion = async (id: number, index: number) => new Uint8Array(await invoke<ArrayBuffer>("read_version", { id, index }));

/** Системное окно «Открыть PDF» (только в программе). */
export async function openPdfDialog(): Promise<Opened | null> {
  const r = await invoke<FileRef | null>("open_pdf");
  return r ? fromRef(r) : null;
}

/** PDF, с которым программу запустили (двойной щелчок в Проводнике). */
export async function initialFiles(): Promise<Opened[]> {
  return desktop ? Promise.all((await invoke<FileRef[]>("initial_files")).map(fromRef)) : [];
}

/** Ссылка из PDF: в программе — в системном браузере, в браузере — новой вкладкой. */
export const openUrl = (url: string) => (desktop ? invoke("open_url", { url }) : window.open(url, "_blank", "noopener,noreferrer"));

/**
 * «Сообщить об ошибке»: отчёт отправляет Rust на сервер (server/report.php), тот пишет письмо в IT.
 * Учётную запись, имя компьютера и версию Windows добавляет Rust — веб-части они не видны.
 */
export async function reportError(message: string, errors: string[]) {
  if (!desktop) throw new Error("Отчёт отправляет установленная программа. Из браузера скопируйте текст и передайте администратору");
  // sent — на сервер, folder — файлом в папку отчётов во внутренней сети
  return invoke<"sent" | "folder">("report_error", { message, errors });
}
/** Отчёт текстовым файлом в выбранное место; null — отменили. */
export const reportSave = (message: string, errors: string[]) => invoke<string | null>("report_save", { message, errors });
/** Текст отчёта для «Скопировать» (в программе — с учётной записью и компьютером). */
export const reportPreview = (message: string, errors: string[]) =>
  desktop ? invoke<string>("report_preview", { message, errors }) : Promise.resolve(`Lumen PDF — отчёт об ошибке\n\nЧто случилось:\n${message || "(без описания)"}\n${errors.length ? "\nПоследние ошибки программы:\n" + errors.map((e) => "- " + e).join("\n") : ""}`);
/** Полное имя из учётной записи (для штампов и комментариев по умолчанию). */
export const userName = () => (desktop ? invoke<string>("user_name").catch(() => "") : Promise.resolve(""));
/** После замазывания — удалить прежние версии этого файла из «Резервных копий». */
export const purgeVersions = (id: number) => invoke<number>("purge_versions", { id });

/** Принтеры Windows (только в программе; в браузере — null, там печать через окно браузера). В macOS список пуст
 * и system_dialog: принтер, копии и две стороны выбираются в системном окне печати. */
export const printers = () => (desktop ? invoke<{ list: string[]; default: string | null; system_dialog: boolean }>("printers") : Promise.resolve(null));
export type PrintJob = { printer: string; copies: number; color: boolean; duplex: boolean; landscape: boolean };
/** Печать без системного окна — того, что сейчас подготовлено в #printBox. */
export const printSilent = (job: PrintJob) => invoke("print_silent", job);

type SaveHandle = { createWritable(): Promise<{ write(d: Blob): Promise<void>; close(): Promise<void> }> };
type SavePicker = (o: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<SaveHandle>;

/**
 * Сохраняет файл. id — записать поверх открытого файла без вопросов (только в программе).
 * Возвращает null, если пользователь отменил; иначе — имя и id сохранённого файла.
 */
export async function saveFile(data: Blob, name: string, id?: number): Promise<{ name: string; id?: number } | null> {
  if (desktop) {
    const headers: Record<string, string> = { "x-name": encodeURIComponent(name) };
    if (id !== undefined) headers["x-id"] = String(id);
    const r = await invoke<FileRef | null>("save_file", new Uint8Array(await data.arrayBuffer()), { headers });
    return r && { name: r.name, id: r.id };
  }
  const picker = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  if (picker) {
    const ext = name.slice(name.lastIndexOf("."));
    try {
      const h = await picker({ suggestedName: name, types: [{ description: ext.slice(1).toUpperCase(), accept: { [data.type || "application/octet-stream"]: [ext] } }] });
      const w = await h.createWritable();
      await w.write(data);
      await w.close();
      return { name };
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return null;
      // Нет доступа к выбору места (например, в iframe) — падаем на обычную загрузку.
    }
  }
  const url = URL.createObjectURL(data);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return { name };
}

export const readBytes = async (f: Blob) => new Uint8Array(await f.arrayBuffer());

export const isPdf = (f: File) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
export const isImage = (f: File) => /^image\/(png|jpeg)$/.test(f.type) || /\.(png|jpe?g)$/i.test(f.name);

/** «Отчёт.pdf» → «Отчёт» */
export const baseName = (n: string) => n.replace(/\.[^.]+$/, "") || "документ";

/** Недавние файлы (только в программе): имя, папка для подписи и номер; путь веб-части не отдаём. */
export type RecentItem = { index: number; name: string; folder: string; exists: boolean };
export const recentFiles = () => (desktop ? invoke<RecentItem[]>("recent_files") : Promise.resolve([] as RecentItem[]));
export const openRecent = async (index: number) => fromRef(await invoke<FileRef>("open_recent", { index }));
export const clearRecent = () => invoke("clear_recent");

/** Системный шрифт Windows (только в программе) — для нового текста при правке PDF. */
export const systemFont = async (file: string): Promise<Uint8Array | null> =>
  desktop ? new Uint8Array(await invoke<ArrayBuffer>("system_font", { file })) : null;

/** Папка прежних версий: перед первой записью поверх файла Rust кладёт туда его исходник (хранится 14 дней). */
export const openBackups = () => invoke("open_backups");
export const clearBackups = () => invoke<number>("clear_backups");

/** Фоновая самопроверка программы (Rust seal.rs): ok, bad, dev, skip, error или pending — ещё считает. */
export type SealStatus = { state: "ok" | "bad" | "dev" | "skip" | "error" | "pending"; detail: string; expected: string; actual: string };
export const integrityStatus = () => invoke<SealStatus>("integrity_status");

/** Обновления (Rust update.rs): источник — сетевая папка или релизы GitHub, файл обновления подписан. */
export type UpdateInfo = { available: boolean; current: string; version: string; date: string; notes: string; size: number };
export const updateKind = () => (desktop ? invoke<"folder" | "web" | "none">("update_kind") : Promise.resolve("none" as const));
export const updateCheck = () => invoke<UpdateInfo>("update_check");
/** Скачать, сверить и запустить установку; программа закроется сама. */
export const updateInstall = () => invoke("update_install");

/** SHA-256 файла программы (только в программе). */
export const appIntegrity = () => (desktop ? invoke<{ path: string; sha256: string }>("app_integrity") : Promise.resolve(null));

/** Политики IT из реестра (HKLM/HKCU\Software\Policies\Lumen PDF); в браузере их нет. */
export type Policies = { autosave?: boolean | null; remember_signature?: boolean | null; updates?: boolean | null; department?: string | null; update_dir?: string | null; report_dir?: string | null };
export const policies = async (): Promise<Policies> => (desktop ? invoke<Policies>("policies") : {});

/** Подпись средствами Windows: и ГОСТ, если есть криптопровайдер, и доверие к сертификату. null — не в программе для Windows. */
export type NativeVerdict = { signature: "ok" | "bad" | "unsupported"; trust: "" | "trusted" | "untrusted_root" | "partial" | "expired" | "revoked" | "bad"; revocation_unknown: boolean };
export async function verifySignature(sig: Uint8Array, data: Uint8Array, at: Date | null): Promise<NativeVerdict | null> {
  if (!desktop) return null;
  const body = new Uint8Array(4 + sig.length + data.length);
  new DataView(body.buffer).setUint32(0, sig.length, true);
  body.set(sig, 4);
  body.set(data, 4 + sig.length);
  return invoke<NativeVerdict>("verify_signature", body, { headers: { "x-time": at ? String(at.getTime()) : "" } });
}

/** Сертификаты с закрытым ключом (программа для Windows) и подпись данных выбранным. */
export const signCerts = () => (desktop ? invoke<import("./sign").Cert[]>("sign_certs") : Promise.resolve([]));
export const signData = async (cert: string, data: Uint8Array) => new Uint8Array(await invoke<ArrayBuffer>("sign_data", data, { headers: { "x-cert": cert } }));

/** Документ Word или Excel → PDF рядом с ним (Office или LibreOffice на компьютере). null — отменили выбор. */
export async function convertOffice(): Promise<Opened | null> {
  const r = await invoke<FileRef | null>("convert_office");
  return r ? fromRef(r) : null;
}

/** PDF в выбранной папке и вложенных: номер файла, имя, подпапка. null — отменили. */
export type FolderFile = { id: number; name: string; folder: string };
export const folderPdfs = () => invoke<{ folder: string; files: FolderFile[]; more: boolean } | null>("folder_pdfs");
export const readFileRef = async (f: { id: number; name: string }) => new Uint8Array(await invoke<ArrayBuffer>("read_file", { id: f.id }));

/** Документ вкладки — в новое окно программы (байты с несохранёнными правками, имя, файл на диске). */
export const openWindow = (bytes: Uint8Array, name: string, id: number | undefined, dirty: boolean) =>
  invoke("open_window", bytes, { headers: { "x-name": encodeURIComponent(name), "x-id": id === undefined ? "" : String(id), "x-dirty": dirty ? "1" : "0" } });

/** Новое окно забирает свой документ: сведения и байты. */
export async function takeHandoff(key: number) {
  const all = new Uint8Array(await invoke<ArrayBuffer>("take_handoff", { key }));
  const zero = all.indexOf(0);
  const meta = JSON.parse(new TextDecoder().decode(all.subarray(0, zero))) as { name: string; id: number | null; dirty: boolean };
  return { ...meta, bytes: all.slice(zero + 1) };
}
