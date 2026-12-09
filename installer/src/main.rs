// Установщик Lumen PDF: своё окно в стиле программы вместо стандартного NSIS.
// Ставит для текущего пользователя (без прав администратора) в %LOCALAPPDATA%\Programs\Lumen PDF.
// Программа зашита внутрь сжатой; после распаковки сверяем SHA-256 с отпечатком, посчитанным при сборке.
//
// Ключи запуска: без ключей — установка с окном; --quiet — установка без окна (для IT и тестов);
// --update — обновление из программы: без окна, дождаться её закрытия, сохранить прежние ярлык на рабочем столе
// и связь с PDF, после установки снова открыть программу; --uninstall — удаление с окном;
// --uninstall --quiet [--remove-data] — удаление без окна.
// Установщик, запущенный с сетевого диска, запоминает эту папку — оттуда программа берёт обновления.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod sys;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io::Write, path::Path};
use tauri::{AppHandle, Emitter};

const PAYLOAD: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/payload.bin"));
const PAYLOAD_SHA256: &str = include_str!(concat!(env!("OUT_DIR"), "/payload.sha256"));
const VERSION: &str = include_str!(concat!(env!("OUT_DIR"), "/app.version"));
pub const APP: &str = "Lumen PDF";
pub const EXE: &str = "Lumen PDF.exe";
pub const UNINSTALLER: &str = "uninstall.exe";
/// Идентификатор программы (tauri.conf.json) — так называются её папки данных.
pub const IDENT: &str = "app.lumen.pdf";

/// Прежнее название программы — чтобы обновление убрало старую установку (папку, ярлыки, записи в реестре).
/// Задаётся при сборке из scripts/legacy.env (не в git); в открытой сборке его нет.
pub struct Legacy {
    /// имя программы и папки, как было: «Старое имя»
    pub app: &'static str,
    /// идентификатор — имя папок данных
    pub ident: &'static str,
    /// тип файла для «Открыть с помощью»
    pub progid: &'static str,
    /// раздел реестра с Capabilities: Software\Поставщик
    pub vendor_key: &'static str,
}
pub const LEGACY: Option<Legacy> = match (
    option_env!("LUMEN_LEGACY_APP"),
    option_env!("LUMEN_LEGACY_IDENT"),
    option_env!("LUMEN_LEGACY_PROGID"),
    option_env!("LUMEN_LEGACY_REGKEY"),
) {
    (Some(app), Some(ident), Some(progid), Some(vendor_key)) => Some(Legacy { app, ident, progid, vendor_key }),
    _ => None,
};

fn arg(name: &str) -> bool {
    std::env::args().any(|a| a == name)
}

#[derive(Serialize)]
struct Info {
    version: &'static str,
    mode: &'static str,
    installed: Option<String>,
    dir: String,
    running: bool,
}

#[tauri::command]
fn info() -> Info {
    let dir = sys::install_dir();
    Info {
        version: VERSION,
        mode: if arg("--uninstall") { "uninstall" } else { "install" },
        installed: sys::installed_version(),
        running: sys::is_running(&dir.join(EXE)),
        dir: dir.to_string_lossy().into_owned(),
    }
}

#[derive(Deserialize, Default)]
struct InstallOpts {
    desktop: bool,
    associate: bool,
}

#[derive(Serialize, Clone)]
struct Progress {
    text: &'static str,
    part: f32,
}

fn step(app: Option<&AppHandle>, text: &'static str, part: f32) {
    if let Some(app) = app {
        let _ = app.emit("progress", Progress { text, part });
    }
}

/// Распаковка и проверка: длина и SHA-256 должны совпасть с посчитанными при сборке установщика.
fn unpack() -> Result<Vec<u8>, String> {
    let bytes = miniz_oxide::inflate::decompress_to_vec(PAYLOAD).map_err(|_| "установщик повреждён: не удалось распаковать программу")?;
    let sum: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    if sum != PAYLOAD_SHA256.trim() {
        return Err("установщик повреждён: контрольная сумма программы не совпала. Скачайте установщик заново".into());
    }
    Ok(bytes)
}

/// Пишем во временный файл рядом, сбрасываем на диск и подменяем — недописанный exe не останется.
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("new");
    let mut f = fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

fn do_install(app: Option<&AppHandle>, opts: &InstallOpts) -> Result<(), String> {
    let dir = sys::install_dir();
    let exe = dir.join(EXE);
    if sys::is_running(&exe) {
        return Err("Lumen PDF сейчас открыта. Сохраните документы, закройте программу и нажмите «Установить» ещё раз".into());
    }
    step(app, "Убираю прежнюю версию…", 0.05);
    sys::remove_legacy_nsis();
    sys::remove_legacy_install()?;

    step(app, "Распаковываю и проверяю программу…", 0.2);
    let bytes = unpack()?;
    fs::create_dir_all(&dir).map_err(|e| format!("не удалось создать папку {}: {e}", dir.display()))?;
    step(app, "Копирую файлы…", 0.5);
    write_atomic(&exe, &bytes).map_err(|e| format!("не удалось записать программу: {e}"))?;
    // копия установщика — для удаления из «Приложений» Windows
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let uninstaller = dir.join(UNINSTALLER);
    if me != uninstaller {
        write_atomic(&uninstaller, &fs::read(&me).map_err(|e| e.to_string())?).map_err(|e| format!("не удалось записать программу удаления: {e}"))?;
    }

    step(app, "Создаю ярлыки…", 0.7);
    sys::create_shortcut(&sys::start_menu_link(), &exe, &dir)?;
    let desktop = sys::desktop_link();
    if opts.desktop {
        sys::create_shortcut(&desktop, &exe, &dir)?;
    } else {
        let _ = fs::remove_file(desktop);
    }

    step(app, "Регистрирую в Windows…", 0.85);
    let size_kb = ((bytes.len() + PAYLOAD.len()) / 1024) as u32;
    sys::register_uninstall(&dir, VERSION, size_kb).map_err(|e| format!("не удалось записать сведения об установке: {e}"))?;
    if opts.associate {
        sys::register_pdf(&exe).map_err(|e| format!("не удалось связать программу с PDF: {e}"))?;
    } else {
        sys::unregister_pdf();
    }
    sys::notify_assoc_changed();
    sys::remember_update_dir();
    step(app, "Готово", 1.0);
    Ok(())
}

fn do_uninstall(remove_data: bool) -> Result<(), String> {
    let dir = sys::install_dir();
    if sys::is_running(&dir.join(EXE)) {
        return Err("Lumen PDF сейчас открыта. Закройте программу и попробуйте ещё раз".into());
    }
    let _ = fs::remove_file(sys::start_menu_link());
    let _ = fs::remove_file(sys::desktop_link());
    sys::unregister_pdf();
    sys::unregister_uninstall();
    // Всё, кроме самой программы удаления (она сейчас запущена — Windows не даёт удалить её файл).
    let me = std::env::current_exe().ok();
    if let Ok(entries) = fs::read_dir(&dir) {
        for e in entries.flatten() {
            let p = e.path();
            if Some(&p) == me.as_ref() {
                continue;
            }
            let r = if p.is_dir() { fs::remove_dir_all(&p) } else { fs::remove_file(&p) };
            r.map_err(|err| format!("не удалось удалить {}: {err}", p.display()))?;
        }
    }
    // Саму папку с программой удаления уберёт её временная копия, когда этот процесс завершится.
    if me.as_ref().is_some_and(|m| m.starts_with(&dir)) {
        sys::schedule_cleanup(&dir);
    } else {
        let _ = fs::remove_dir_all(&dir);
    }
    if remove_data {
        // настройки, недавние файлы, запомненная подпись (хранилище WebView2)
        for d in sys::data_dirs() {
            let _ = fs::remove_dir_all(d);
        }
    }
    sys::forget_vendor_key();
    sys::notify_assoc_changed();
    Ok(())
}

#[tauri::command]
async fn install(app: AppHandle, opts: InstallOpts) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || sys::with_com(|| do_install(Some(&app), &opts))).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn uninstall(remove_data: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || do_uninstall(remove_data)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn launch() -> Result<(), String> {
    let dir = sys::install_dir();
    std::process::Command::new(dir.join(EXE)).current_dir(&dir).spawn().map(|_| ()).map_err(|e| format!("не удалось запустить: {e}"))
}

/// Windows не даёт программам самим назначать себя «по умолчанию» — открываем нужный раздел параметров.
#[tauri::command]
fn open_default_apps() {
    sys::shell_open(&format!("ms-settings:defaultapps?registeredAppUser={}", APP.replace(' ', "%20")));
}

/// Обновление из программы (--update): она уже закрывается — ждём до минуты, ставим с прежними настройками
/// установки и запускаем снова. Ошибку показываем окном: окна установщика в этом режиме нет.
fn run_update() -> i32 {
    let dir = sys::install_dir();
    let exe = dir.join(EXE);
    for _ in 0..120 {
        if !sys::is_running(&exe) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    let fresh = !exe.exists();
    let opts = InstallOpts { desktop: sys::desktop_link().exists(), associate: fresh || sys::pdf_registered() };
    match do_install(None, &opts) {
        Ok(()) => {
            let _ = std::process::Command::new(&exe).current_dir(&dir).spawn();
            0
        }
        Err(e) => {
            sys::message_box(&format!("Обновление не установлено: {e}"));
            1
        }
    }
}

fn main() {
    sys::harden_dll_search();
    let quiet = arg("--quiet");
    if arg("--update") {
        std::process::exit(sys::with_com(run_update));
    }

    // Временная копия программы удаления: дождаться, пока основная закроется, и убрать папку программы.
    if let Some(dir) = std::env::args().skip_while(|a| a != "--cleanup").nth(1) {
        sys::cleanup(Path::new(&dir));
        std::process::exit(0);
    }
    if arg("--uninstall") {
        if quiet {
            std::process::exit(match do_uninstall(arg("--remove-data")) { Ok(()) => 0, Err(e) => { eprintln!("{e}"); 1 } });
        }
    } else if quiet {
        let opts = InstallOpts { desktop: arg("--desktop"), associate: !arg("--no-associate") };
        std::process::exit(match sys::with_com(|| do_install(None, &opts)) { Ok(()) => 0, Err(e) => { eprintln!("{e}"); 1 } });
    }

    if !sys::webview2_installed() {
        sys::message_box(
            "Для работы установщика и Lumen PDF нужен компонент Microsoft Edge WebView2.\n\nОн входит в Windows 10 и 11; если его нет — попросите IT установить «WebView2 Runtime» с сайта Microsoft.",
        );
        std::process::exit(1);
    }
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![info, install, uninstall, launch, open_default_apps])
        .run(tauri::generate_context!())
        .expect("не удалось запустить установщик Lumen PDF");
}
