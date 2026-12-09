// Файл обновлений latest.json и его подпись latest.json.sig — их кладут рядом с установщиком (сетевая папка
// или релиз GitHub), программа проверяет подпись вшитым ключом (src-tauri/src/update.rs).
//   node scripts/update-manifest.mjs newkey                 — создать ключ подписи scripts/update-key.txt (если нет)
//   node scripts/update-manifest.mjs pubkey                 — проверочный ключ (64 знака HEX) для сборки программы
//   node scripts/update-manifest.mjs write <папка> --windows <файл> [--macos <файл>]
// Ключ: переменная UPDATE_SIGNING_KEY (PEM, так в GitHub Actions) или scripts/update-key.txt (не в git).
// Формат: latest.json — {version, date, notes, windows?: {file, sha256, size}, macos?: {…}} в UTF-8;
// latest.json.sig — подпись Ed25519 над байтами latest.json, 128 знаков HEX.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const keyFile = join(root, "scripts", "update-key.txt");

function privateKey() {
  const pem = process.env.UPDATE_SIGNING_KEY || (existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "");
  if (!pem.trim()) return null;
  return createPrivateKey(pem);
}

export const publicHex = (key) => Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url").toString("hex").toUpperCase();

/** Раздел версии из CHANGELOG.md простым текстом: без «**», заголовки разделов — отдельными строками. */
export function notesFor(version, changelog) {
  const m = changelog.match(new RegExp(`^## ${version.replace(/\./g, "\\.")}\\b[^\\n]*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m"));
  if (!m) return "";
  return m[1].replace(/\*\*/g, "").replace(/`/g, "").replace(/\n{3,}/g, "\n\n").trim();
}

function entry(dir, file) {
  const bytes = readFileSync(join(dir, file));
  return { file, sha256: createHash("sha256").update(bytes).digest("hex").toUpperCase(), size: statSync(join(dir, file)).size };
}

/** Пишет latest.json и latest.json.sig в папку dir. */
export function writeManifest(dir, files, key, { version, date, notes }) {
  const manifest = { version, date, notes };
  if (files.windows) manifest.windows = entry(dir, files.windows);
  if (files.macos) manifest.macos = entry(dir, files.macos);
  const json = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  writeFileSync(join(dir, "latest.json"), json);
  writeFileSync(join(dir, "latest.json.sig"), sign(null, json, key).toString("hex").toUpperCase());
  return manifest;
}

const isMain = process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  const [cmd, dir, ...rest] = process.argv.slice(2);
  if (cmd === "newkey") {
    if (existsSync(keyFile)) console.log(`ключ уже есть: ${keyFile}`);
    else {
      writeFileSync(keyFile, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }));
      console.log(`создан ключ подписи обновлений: ${keyFile}\nХраните его: без него новые версии не подписать, и программы не примут обновление`);
    }
  } else if (cmd === "pubkey") {
    const key = privateKey();
    if (!key) process.exit(2);
    process.stdout.write(publicHex(key));
  } else if (cmd === "write") {
    const key = privateKey();
    if (!key) { console.error("нет ключа подписи обновлений (UPDATE_SIGNING_KEY или scripts/update-key.txt)"); process.exit(1); }
    const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
    const version = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8")).version;
    const notes = notesFor(version, readFileSync(join(root, "CHANGELOG.md"), "utf8"));
    const m = writeManifest(dir, { windows: opt("--windows"), macos: opt("--macos") }, key, { version, date: new Date().toISOString().slice(0, 10), notes });
    console.log(`latest.json: ${m.version}${m.windows ? ", Windows" : ""}${m.macos ? ", macOS" : ""} — подписан`);
  } else {
    console.error("команды: newkey, pubkey, write <папка> --windows <файл> [--macos <файл>]");
    process.exit(1);
  }
}
