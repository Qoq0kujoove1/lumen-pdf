// Самопроверка программы в фоне. При сборке scripts/seal.mjs вписывает в SEAL отпечаток SHA-256 файла
// программы (beforeBundleCommand: после компиляции, до упаковки в MSI и до подписи кода). Сразу при запуске
// (в своём потоке, окно не ждёт) и потом раз в час программа считает отпечаток своего файла заново. Не совпал — Rust
// перестаёт читать и писать файлы (guard), а окно закрывается плашкой «Проверка подлинности не прошла».
//
// Отпечаток считается не по всему файлу: законные шаги после запечатывания его не меняют. Это подпись кода
// (поле CheckSum, запись таблицы сертификатов и сами сертификаты в конце файла — как у Authenticode),
// пометка Tauri о типе установщика (__TAURI_BUNDLE_TYPE_VAR_xxx) и сами 32 байта отпечатка.
// Тот же расчёт — в scripts/seal.mjs; совпадение проверяет тест seal_script_matches_rust.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

/// Метка печати. Встречается в файле программы ровно один раз — в SEAL (во время работы её не используем,
/// иначе компилятор положит в файл вторую копию и seal.mjs откажется запечатывать).
const MAGIC: [u8; 16] = *b"LUMEN-PDF-SEAL:1";

#[used]
static SEAL: [u8; 48] = {
    let mut s = [0u8; 48];
    let mut i = 0;
    while i < MAGIC.len() {
        s[i] = MAGIC[i];
        i += 1;
    }
    s
};

const BUNDLE_MARK: &[u8] = b"__TAURI_BUNDLE_TYPE_VAR_";
const RECHECK: Duration = Duration::from_secs(3600);

static TAMPERED: AtomicBool = AtomicBool::new(false);
static LAST: Mutex<Option<Status>> = Mutex::new(None);

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Status {
    /// ok — совпало; bad — не совпало (программа заблокирована); dev — сборка разработчика без печати;
    /// skip — проверку делает система (macOS проверяет подпись сама); error — файл не прочитать (не блокируем,
    /// повторим через час); pending — ещё считаем.
    pub state: &'static str,
    pub detail: String,
    pub expected: String,
    pub actual: String,
}

impl Status {
    fn new(state: &'static str, detail: impl Into<String>) -> Self {
        Status { state, detail: detail.into(), expected: String::new(), actual: String::new() }
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02X}")).collect()
}

fn find_all<'a>(hay: &'a [u8], needle: &'a [u8]) -> impl Iterator<Item = usize> + 'a {
    hay.windows(needle.len()).enumerate().filter(move |(_, w)| *w == needle).map(|(i, _)| i)
}

/// Смещения поля CheckSum и записи таблицы сертификатов (каталог 4) в заголовке PE.
fn pe_fields(b: &[u8]) -> Option<(usize, usize)> {
    let u16at = |o: usize| b.get(o..o + 2).map(|s| u16::from_le_bytes([s[0], s[1]]));
    let u32at = |o: usize| b.get(o..o + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]));
    if b.get(0..2)? != b"MZ" {
        return None;
    }
    let pe = u32at(0x3C)? as usize;
    if b.get(pe..pe + 4)? != b"PE\0\0" {
        return None;
    }
    let opt = pe + 24;
    let dirs = match u16at(opt)? {
        0x10b => opt + 96,
        0x20b => opt + 112,
        _ => return None,
    };
    let cert = dirs + 4 * 8;
    (cert + 8 <= b.len()).then_some((opt + 64, cert))
}

/// Отпечаток файла программы; seal_at — где в файле лежит SEAL (его 32 байта отпечатка не считаются).
pub fn digest(file: &[u8], seal_at: Option<usize>) -> [u8; 32] {
    let mut b = file.to_vec();
    if let Some((checksum, cert)) = pe_fields(&b) {
        let addr = u32::from_le_bytes(b[cert..cert + 4].try_into().unwrap()) as usize;
        b[checksum..checksum + 4].fill(0);
        b[cert..cert + 8].fill(0);
        if addr > 0 && addr <= b.len() {
            b.truncate(addr);
        }
    }
    // signtool перед сертификатами выравнивает файл нулями до 8 байт — выравниваем и неподписанный
    b.resize(b.len().div_ceil(8) * 8, 0);
    if let Some(p) = seal_at.filter(|p| p + 48 <= b.len()) {
        b[p + 16..p + 48].fill(0);
    }
    let marks: Vec<usize> = find_all(&b, BUNDLE_MARK).collect();
    for p in marks {
        let s = p + BUNDLE_MARK.len();
        let e = (s + 3).min(b.len());
        b[s..e].fill(0);
    }
    Sha256::digest(&b).into()
}

/// Сверяет файл программы с печатью.
pub fn check() -> Status {
    if !cfg!(windows) {
        return Status::new("skip", "Подлинность программы проверяет система (подпись приложения)");
    }
    // читаем через volatile: иначе компилятор подставит нули, которые видел при сборке, а не вписанный отпечаток
    let seal = unsafe { std::ptr::read_volatile(&raw const SEAL) };
    let expected = &seal[16..];
    if expected.iter().all(|&x| x == 0) {
        return if cfg!(debug_assertions) {
            Status::new("dev", "Сборка разработчика: печати нет, проверка пропущена")
        } else {
            Status::new("bad", "В программе нет отпечатка: она собрана не официальным способом")
        };
    }
    let file = match std::env::current_exe().and_then(std::fs::read) {
        Ok(f) => f,
        Err(e) => return Status::new("error", format!("Не удалось прочитать файл программы: {e}")),
    };
    let Some(at) = find_all(&file, &seal).next() else {
        return Status { expected: hex(expected), ..Status::new("bad", "Отпечаток в файле программы повреждён") };
    };
    let actual = digest(&file, Some(at));
    let state = if actual == expected { "ok" } else { "bad" };
    let detail = if state == "ok" { "Программа совпадает с отпечатком, вписанным при сборке" } else { "Файл программы изменён после сборки" };
    Status { state, detail: detail.into(), expected: hex(expected), actual: hex(&actual) }
}

/// Команды, которые читают и пишут файлы, сначала спрашивают здесь.
/// Файл, открытый двойным щелчком, читается в первые же мгновения — ждём первую проверку (до 3 с),
/// чтобы он не успел попасть в изменённую программу.
pub fn guard() -> Result<(), String> {
    for _ in 0..60 {
        if LAST.lock().unwrap().is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    if TAMPERED.load(Ordering::Relaxed) {
        return Err("Проверка подлинности программы не прошла — работа с файлами заблокирована".into());
    }
    Ok(())
}

pub fn status() -> Status {
    LAST.lock().unwrap().clone().unwrap_or_else(|| Status::new("pending", "Проверяю…"))
}

/// Фоновая проверка: первая — сразу при запуске (≈0,1 с на 20 МБ, в своём потоке), потом раз в час.
/// Каждый результат уходит в окно событием lumen://integrity.
pub fn spawn(on_result: impl Fn(&Status) + Send + 'static) {
    std::thread::spawn(move || {
        loop {
            let s = check();
            if s.state == "bad" {
                TAMPERED.store(true, Ordering::Relaxed);
            }
            *LAST.lock().unwrap() = Some(s.clone());
            on_result(&s);
            if s.state == "bad" || s.state == "skip" || s.state == "dev" {
                return;
            }
            std::thread::sleep(RECHECK);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Маленький «PE»: заголовок PE32+, данные с меткой печати и пометкой Tauri.
    fn fake_pe(tail: &[u8]) -> Vec<u8> {
        let mut b = vec![0u8; 0x200];
        b[0..2].copy_from_slice(b"MZ");
        b[0x3C..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        b[0x80..0x84].copy_from_slice(b"PE\0\0");
        b[0x80 + 24..0x80 + 26].copy_from_slice(&0x20bu16.to_le_bytes());
        b.extend_from_slice(b"some code");
        b.extend_from_slice(&SEAL_TEMPLATE());
        b.extend_from_slice(b"__TAURI_BUNDLE_TYPE_VAR_UNK");
        b.extend_from_slice(tail);
        b
    }

    #[allow(non_snake_case)]
    fn SEAL_TEMPLATE() -> [u8; 48] {
        let mut s = [0u8; 48];
        s[..16].copy_from_slice(&MAGIC);
        s
    }

    fn seal(b: &mut [u8]) -> usize {
        let at = find_all(b, &MAGIC).next().unwrap();
        let d = digest(b, Some(at));
        b[at + 16..at + 48].copy_from_slice(&d);
        at
    }

    /// Подпись кода: CheckSum, запись каталога 4 и сертификат в конце после выравнивания до 8 байт.
    fn sign(b: &mut Vec<u8>) {
        let opt = 0x80 + 24;
        b[opt + 64..opt + 68].copy_from_slice(&0x1234_5678u32.to_le_bytes());
        b.resize(b.len().div_ceil(8) * 8, 0);
        let at = b.len() as u32;
        let cert = opt + 112 + 32;
        b[cert..cert + 4].copy_from_slice(&at.to_le_bytes());
        b[cert + 4..cert + 8].copy_from_slice(&64u32.to_le_bytes());
        b.extend_from_slice(&[0xAB; 64]);
    }

    #[test]
    fn signing_and_bundle_type_do_not_break_seal() {
        let mut b = fake_pe(b"odd");
        let at = seal(&mut b);
        let want: [u8; 32] = b[at + 16..at + 48].try_into().unwrap();
        // Tauri меняет UNK на MSI, подпись дописывает сертификат
        let p = find_all(&b, b"VAR_UNK").next().unwrap();
        b[p + 4..p + 7].copy_from_slice(b"MSI");
        sign(&mut b);
        assert_eq!(digest(&b, Some(at)), want);
        // повторная подпись (новый сертификат) — тоже
        let opt = 0x80 + 24;
        let cert_at = u32::from_le_bytes(b[opt + 144..opt + 148].try_into().unwrap()) as usize;
        b.truncate(cert_at);
        b.extend_from_slice(&[0xCD; 80]);
        assert_eq!(digest(&b, Some(at)), want);
    }

    #[test]
    fn any_other_change_breaks_seal() {
        let mut b = fake_pe(b"payload");
        let at = seal(&mut b);
        let want: [u8; 32] = b[at + 16..at + 48].try_into().unwrap();
        let mut changed = b.clone();
        let p = find_all(&changed, b"some code").next().unwrap();
        changed[p] = b'S';
        assert_ne!(digest(&changed, Some(at)), want);
        let mut appended = b.clone();
        appended.extend_from_slice(b"virus");
        assert_ne!(digest(&appended, Some(at)), want);
    }

    /// scripts/seal.mjs считает так же, как Rust (нужен node в PATH; без него тест пропускается).
    #[test]
    fn seal_script_matches_rust() {
        let dir = std::env::temp_dir().join(format!("lumen-seal-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("app.exe");
        let mut b = fake_pe(b"x");
        std::fs::write(&file, &b).unwrap();
        let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/seal.mjs");
        let Ok(out) = std::process::Command::new("node").arg(&script).arg(&file).output() else {
            eprintln!("node не найден — пропускаю");
            return;
        };
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let sealed = std::fs::read(&file).unwrap();
        seal(&mut b);
        assert_eq!(sealed, b);
        std::fs::remove_dir_all(&dir).ok();
    }
}
