// Встраиваем программу в установщик: берём собранный «Lumen PDF.exe» (путь — LUMEN_PAYLOAD или папка сборки
// приложения), сжимаем и считаем SHA-256 — установщик сверит его после распаковки на диск.
use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf};

fn main() {
    let payload = env::var("LUMEN_PAYLOAD").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("../src-tauri/target/release/Lumen PDF.exe"));
    println!("cargo:rerun-if-env-changed=LUMEN_PAYLOAD");
    println!("cargo:rerun-if-changed={}", payload.display());
    let bytes = fs::read(&payload).unwrap_or_else(|e| panic!("нет собранной программы {}: {e}. Сначала npx tauri build в корне проекта", payload.display()));
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    fs::write(out.join("payload.bin"), miniz_oxide::deflate::compress_to_vec(&bytes, 9)).unwrap();
    fs::write(out.join("payload.sha256"), hex(&Sha256::digest(&bytes))).unwrap();
    fs::write(out.join("payload.len"), bytes.len().to_string()).unwrap();
    // версия программы — из её tauri.conf.json
    let conf = fs::read_to_string("../src-tauri/tauri.conf.json").unwrap();
    let ver = conf.split("\"version\"").nth(1).and_then(|s| s.split('"').nth(1)).unwrap_or("0.0.0");
    fs::write(out.join("app.version"), ver).unwrap();
    println!("cargo:rerun-if-changed=../src-tauri/tauri.conf.json");
    tauri_build::build()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
