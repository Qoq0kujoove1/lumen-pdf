// Вписывает в программу её отпечаток SHA-256 — по нему программа сама проверяет себя в фоне
// (src-tauri/src/seal.rs, там же — что не входит в отпечаток и почему). Запускается Tauri перед упаковкой
// (build.beforeBundleCommand), то есть до MSI, установщика и подписи кода.
//   node scripts/seal.mjs            — программа из src-tauri/target/…/release
//   node scripts/seal.mjs файл.exe   — указанный файл
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAGIC = Buffer.from("LUMEN-PDF-SEAL:1");
const BUNDLE_MARK = Buffer.from("__TAURI_BUNDLE_TYPE_VAR_");

function findAll(hay, needle) {
  const out = [];
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

/** Смещения поля CheckSum и записи таблицы сертификатов в заголовке PE (как pe_fields в seal.rs). */
function peFields(b) {
  if (b.length < 0x40 || b.toString("latin1", 0, 2) !== "MZ") return null;
  const pe = b.readUInt32LE(0x3c);
  if (pe + 4 > b.length || b.toString("latin1", pe, pe + 4) !== "PE\0\0") return null;
  const opt = pe + 24;
  if (opt + 2 > b.length) return null;
  const magic = b.readUInt16LE(opt);
  const dirs = magic === 0x10b ? opt + 96 : magic === 0x20b ? opt + 112 : -1;
  if (dirs < 0) return null;
  const cert = dirs + 4 * 8;
  return cert + 8 <= b.length ? { checksum: opt + 64, cert } : null;
}

/** Отпечаток — тот же расчёт, что digest в seal.rs. */
export function digest(file, sealAt) {
  let b = Buffer.from(file);
  const pe = peFields(b);
  if (pe) {
    const addr = b.readUInt32LE(pe.cert);
    b.fill(0, pe.checksum, pe.checksum + 4);
    b.fill(0, pe.cert, pe.cert + 8);
    if (addr > 0 && addr <= b.length) b = b.subarray(0, addr);
  }
  const padded = Buffer.alloc(Math.ceil(b.length / 8) * 8);
  b.copy(padded);
  b = padded;
  if (sealAt != null && sealAt + 48 <= b.length) b.fill(0, sealAt + 16, sealAt + 48);
  for (const p of findAll(b, BUNDLE_MARK)) {
    const s = p + BUNDLE_MARK.length;
    b.fill(0, s, Math.min(s + 3, b.length));
  }
  return createHash("sha256").update(b).digest();
}

function findExe() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");
  const conf = JSON.parse(readFileSync(join(root, "tauri.conf.json"), "utf8"));
  const target = process.env.CARGO_TARGET_DIR || join(root, "target");
  const profile = process.env.TAURI_ENV_DEBUG === "true" ? "debug" : "release";
  const triple = process.env.TAURI_ENV_TARGET_TRIPLE;
  const name = `${conf.mainBinaryName ?? conf.productName}.exe`;
  const found = [triple && join(target, triple, profile, name), join(target, profile, name)]
    .filter((p) => p && existsSync(p))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!found.length) throw new Error(`не найдена собранная программа ${name} в ${target}`);
  return found[0];
}

const isMain = process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  if (!process.argv[2] && process.platform !== "win32") {
    console.log("seal: не Windows — подлинность проверяет подпись приложения, печать не нужна");
    process.exit(0);
  }
  const exe = process.argv[2] ?? findExe();
  const file = readFileSync(exe);
  const at = findAll(file, MAGIC);
  if (at.length !== 1) {
    console.error(`seal: в ${exe} метка печати встречается ${at.length} раз(а), нужен ровно один`);
    process.exit(1);
  }
  const d = digest(file, at[0]);
  d.copy(file, at[0] + 16);
  writeFileSync(exe, file);
  console.log(`seal: ${exe}\n      ${d.toString("hex").toUpperCase()}`);
}
