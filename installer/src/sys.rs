// Всё, что касается Windows: папки, ярлыки (COM IShellLink — без PowerShell), реестр текущего пользователя,
// проверка WebView2, безопасный поиск DLL.
use crate::{APP, EXE, IDENT, LEGACY, UNINSTALLER};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};
use windows::{
    Win32::{
        System::{
            Com::{CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile},
            LibraryLoader::{LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, SetDefaultDllDirectories},
        },
        UI::{
            Shell::{FOLDERID_Desktop, FOLDERID_Programs, IShellLinkW, KNOWN_FOLDER_FLAG, SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify, SHGetKnownFolderPath, ShellExecuteW, ShellLink},
            WindowsAndMessaging::{MB_ICONWARNING, MB_OK, MessageBoxW, SW_SHOWNORMAL},
        },
    },
    core::{GUID, HSTRING, Interface, PCWSTR, w},
};
use winreg::{RegKey, enums::HKEY_CURRENT_USER};

const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Lumen PDF";
const UNINSTALL_ROOT: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
const PROGID: &str = "Lumen.PDF.Document";
const VENDOR_KEY: &str = r"Software\Lumen PDF";
const CAPS: &str = r"Software\Lumen PDF\Capabilities";

fn local_app_data() -> PathBuf {
    PathBuf::from(env::var_os("LOCALAPPDATA").unwrap_or_default())
}

/// %LOCALAPPDATA%\Programs\Lumen PDF — стандартное место программ «для текущего пользователя».
pub fn install_dir() -> PathBuf {
    local_app_data().join("Programs").join(APP)
}

/// Папки данных программы: настройки и недавние (Roaming) и хранилище WebView2 с запомненной подписью (Local).
pub fn data_dirs() -> Vec<PathBuf> {
    let roaming = PathBuf::from(env::var_os("APPDATA").unwrap_or_default());
    let mut dirs = vec![roaming.join(IDENT), local_app_data().join(IDENT)];
    if let Some(l) = &LEGACY {
        dirs.extend([roaming.join(l.ident), local_app_data().join(l.ident)]);
    }
    dirs
}

/// Запущенный exe Windows не даёт открыть на запись — по этому и узнаём, что программа открыта.
pub fn is_running(exe: &Path) -> bool {
    exe.exists() && fs::OpenOptions::new().write(true).open(exe).is_err_and(|e| e.raw_os_error() == Some(32))
}

/// Установленная версия; если стоит только программа под прежним названием — её версия (окно покажет «Обновление»).
pub fn installed_version() -> Option<String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let version = |key: &str| hkcu.open_subkey(key).ok()?.get_value::<String, _>("DisplayVersion").ok();
    version(UNINSTALL_KEY).or_else(|| LEGACY.as_ref().and_then(|l| version(&format!(r"{UNINSTALL_ROOT}\{}", l.app))))
}

/// Программа под прежним названием, поставленная нашим установщиком: папка, ярлыки и записи в реестре.
/// Её папки данных переносит сама программа при первом запуске (LUMEN_LEGACY_IDENT в src-tauri).
pub fn remove_legacy_install() -> Result<(), String> {
    let Some(l) = &LEGACY else { return Ok(()) };
    let dir = local_app_data().join("Programs").join(l.app);
    let exe = dir.join(format!("{}.exe", l.app));
    if is_running(&exe) {
        return Err(format!("{} (прежнее название программы) сейчас открыта. Закройте её и нажмите «Установить» ещё раз", l.app));
    }
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = format!(r"{UNINSTALL_ROOT}\{}", l.app);
    let ours = hkcu.open_subkey(&key).and_then(|k| k.get_value::<String, _>("InstallLocation")).is_ok_and(|p| Path::new(&p) == dir);
    if !ours && !exe.exists() {
        return Ok(());
    }
    for link in [known_folder(&FOLDERID_Programs), known_folder(&FOLDERID_Desktop)] {
        let _ = fs::remove_file(link.join(format!("{}.lnk", l.app)));
    }
    if ours {
        let _ = hkcu.delete_subkey_all(&key);
    }
    let _ = hkcu.delete_subkey_all(format!(r"Software\Classes\{}", l.progid));
    if let Ok(k) = hkcu.open_subkey_with_flags(r"Software\Classes\.pdf\OpenWithProgids", winreg::enums::KEY_SET_VALUE) {
        let _ = k.delete_value(l.progid);
    }
    let _ = hkcu.delete_subkey_all(format!(r"Software\Classes\Applications\{}.exe", l.app));
    let _ = hkcu.delete_subkey_all(l.vendor_key);
    if let Ok(k) = hkcu.open_subkey_with_flags(r"Software\RegisteredApplications", winreg::enums::KEY_SET_VALUE) {
        let _ = k.delete_value(l.app);
    }
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

/// Первая версия ставилась стандартным установщиком NSIS в %LOCALAPPDATA%\<прежнее название> — убираем её тихо.
pub fn remove_legacy_nsis() {
    let Some(l) = &LEGACY else { return };
    let legacy_key = format!(r"{UNINSTALL_ROOT}\{}", l.app);
    let dir = local_app_data().join(l.app);
    let un = dir.join("uninstall.exe");
    if un.exists() {
        // _?= — NSIS удаляет «на месте»; но удалитель Tauri всё равно доделывает работу в фоне и стирает
        // свою запись в «Установленных приложениях». Ждём, пока он закончит.
        let _ = Command::new(&un).arg("/S").arg(format!("_?={}", dir.display())).status();
        let legacy = |k: &RegKey| k.get_value::<String, _>("UninstallString").is_ok_and(|s| s.to_lowercase().contains(&dir.to_string_lossy().to_lowercase()));
        for _ in 0..150 {
            match RegKey::predef(HKEY_CURRENT_USER).open_subkey(&legacy_key) {
                Ok(k) if legacy(&k) => std::thread::sleep(std::time::Duration::from_millis(200)),
                _ => break,
            }
        }
        if let Ok(k) = RegKey::predef(HKEY_CURRENT_USER).open_subkey(&legacy_key) {
            if legacy(&k) {
                let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(&legacy_key);
            }
        }
    }
    if dir.join(format!("{}.exe", l.app)).exists() || un.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
    // Старый установщик назначал .pdf тип «PDF», а его удалитель в фоне убирает сам тип, но не ссылку
    // на него. Тип «PDF», который открывает старую папку (или уже удалён), убираем вместе со ссылкой.
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let old_type = hkcu.open_subkey(r"Software\Classes\PDF\shell\open\command").and_then(|k| k.get_value::<String, _>(""));
    let ours_old = match &old_type {
        Ok(cmd) => cmd.to_lowercase().contains(&dir.to_string_lossy().to_lowercase()),
        Err(_) => true, // типа уже нет — ссылка на него висячая
    };
    if let Ok(k) = hkcu.open_subkey_with_flags(r"Software\Classes\.pdf", winreg::enums::KEY_READ | winreg::enums::KEY_SET_VALUE) {
        if k.get_value::<String, _>("").is_ok_and(|v| v == "PDF") && ours_old {
            let _ = k.delete_value("");
            let _ = hkcu.delete_subkey_all(r"Software\Classes\PDF");
        }
    }
}

fn known_folder(id: &GUID) -> PathBuf {
    unsafe {
        match SHGetKnownFolderPath(id, KNOWN_FOLDER_FLAG(0), None) {
            Ok(p) => {
                let s = p.to_string().unwrap_or_default();
                CoTaskMemFree(Some(p.0 as _));
                PathBuf::from(s)
            }
            Err(_) => PathBuf::new(),
        }
    }
}
pub fn start_menu_link() -> PathBuf {
    known_folder(&FOLDERID_Programs).join(format!("{APP}.lnk"))
}
/// Рабочий стол может быть перенаправлен (OneDrive, политика) — берём настоящий путь у Windows.
pub fn desktop_link() -> PathBuf {
    known_folder(&FOLDERID_Desktop).join(format!("{APP}.lnk"))
}

/// COM в этом потоке на время f.
pub fn with_com<T>(f: impl FnOnce() -> T) -> T {
    let inited = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
    let r = f();
    if inited {
        unsafe { CoUninitialize() };
    }
    r
}

pub fn create_shortcut(link: &Path, target: &Path, workdir: &Path) -> Result<(), String> {
    let err = |e: windows::core::Error| format!("не удалось создать ярлык {}: {e}", link.display());
    unsafe {
        let sl: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(err)?;
        sl.SetPath(&HSTRING::from(target.as_os_str())).map_err(err)?;
        sl.SetWorkingDirectory(&HSTRING::from(workdir.as_os_str())).map_err(err)?;
        sl.SetDescription(&HSTRING::from("Просмотр и редактирование PDF")).map_err(err)?;
        sl.SetIconLocation(&HSTRING::from(target.as_os_str()), 0).map_err(err)?;
        if let Some(parent) = link.parent() {
            let _ = fs::create_dir_all(parent);
        }
        sl.cast::<IPersistFile>().map_err(err)?.Save(&HSTRING::from(link.as_os_str()), true).map_err(err)?;
    }
    Ok(())
}

/// Запись в «Установленные приложения» Windows.
pub fn register_uninstall(dir: &Path, version: &str, size_kb: u32) -> std::io::Result<()> {
    let (k, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(UNINSTALL_KEY)?;
    let exe = dir.join(EXE).to_string_lossy().into_owned();
    let un = dir.join(UNINSTALLER).to_string_lossy().into_owned();
    k.set_value("DisplayName", &APP)?;
    k.set_value("DisplayVersion", &version)?;
    k.set_value("Publisher", &APP)?;
    k.set_value("DisplayIcon", &format!("\"{exe}\",0"))?;
    k.set_value("InstallLocation", &dir.to_string_lossy().into_owned())?;
    k.set_value("UninstallString", &format!("\"{un}\" --uninstall"))?;
    k.set_value("QuietUninstallString", &format!("\"{un}\" --uninstall --quiet"))?;
    k.set_value("EstimatedSize", &size_kb)?;
    k.set_value("NoModify", &1u32)?;
    k.set_value("NoRepair", &1u32)?;
    Ok(())
}

pub fn unregister_uninstall() {
    let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(UNINSTALL_KEY);
}

/// Программа в списке «Открыть с помощью» для .pdf и в «Приложениях по умолчанию». Сам выбор
/// программы по умолчанию Windows оставляет пользователю — чужие программы его менять не могут.
pub fn register_pdf(exe: &Path) -> std::io::Result<()> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let exe = exe.to_string_lossy().into_owned();
    let open = format!("\"{exe}\" \"%1\"");
    let icon = format!("\"{exe}\",0");

    let (p, _) = hkcu.create_subkey(format!(r"Software\Classes\{PROGID}"))?;
    p.set_value("", &"Документ PDF")?;
    p.set_value("FriendlyTypeName", &"Документ PDF")?;
    p.create_subkey("DefaultIcon")?.0.set_value("", &icon)?;
    p.create_subkey(r"shell\open\command")?.0.set_value("", &open)?;

    hkcu.create_subkey(r"Software\Classes\.pdf\OpenWithProgids")?.0.set_value(PROGID, &"")?;

    let (a, _) = hkcu.create_subkey(format!(r"Software\Classes\Applications\{EXE}"))?;
    a.set_value("FriendlyAppName", &APP)?;
    a.create_subkey(r"shell\open\command")?.0.set_value("", &open)?;
    a.create_subkey("SupportedTypes")?.0.set_value(".pdf", &"")?;

    let (c, _) = hkcu.create_subkey(CAPS)?;
    c.set_value("ApplicationName", &APP)?;
    c.set_value("ApplicationDescription", &"Просмотр и редактирование PDF")?;
    c.create_subkey("FileAssociations")?.0.set_value(".pdf", &PROGID)?;
    hkcu.create_subkey(r"Software\RegisteredApplications")?.0.set_value(APP, &CAPS)?;
    Ok(())
}

/// Связь с PDF уже есть (обновление её сохраняет).
pub fn pdf_registered() -> bool {
    RegKey::predef(HKEY_CURRENT_USER).open_subkey(format!(r"Software\Classes\{PROGID}")).is_ok()
}

/// Папка установщика на сетевом диске — источник обновлений для программы (HKCU\Software\Lumen PDF\UpdateDir).
/// С локального диска (в том числе обновление из %TEMP%) прежнее значение не трогаем.
pub fn remember_update_dir() {
    let Some(dir) = env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)) else { return };
    if !is_network(&dir) {
        return;
    }
    if let Ok((k, _)) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(VENDOR_KEY) {
        let _ = k.set_value("UpdateDir", &dir.to_string_lossy().into_owned());
    }
}

/// \\сервер\папка или буква сетевого диска.
fn is_network(dir: &Path) -> bool {
    let s = dir.to_string_lossy();
    if s.starts_with(r"\\") && !s.starts_with(r"\\?\") {
        return true;
    }
    let Some(root) = s.get(..3).filter(|r| r.ends_with(":\\")) else { return false };
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    const DRIVE_REMOTE: u32 = 4;
    unsafe { GetDriveTypeW(&HSTRING::from(root)) == DRIVE_REMOTE }
}

/// Удаление программы: раздел с Capabilities и папкой обновлений целиком.
pub fn forget_vendor_key() {
    let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(VENDOR_KEY);
}

pub fn unregister_pdf() {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let _ = hkcu.delete_subkey_all(format!(r"Software\Classes\{PROGID}"));
    if let Ok(k) = hkcu.open_subkey_with_flags(r"Software\Classes\.pdf\OpenWithProgids", winreg::enums::KEY_SET_VALUE) {
        let _ = k.delete_value(PROGID);
    }
    let _ = hkcu.delete_subkey_all(format!(r"Software\Classes\Applications\{EXE}"));
    let _ = hkcu.delete_subkey_all(CAPS);
    if let Ok(k) = hkcu.open_subkey_with_flags(r"Software\RegisteredApplications", winreg::enums::KEY_SET_VALUE) {
        let _ = k.delete_value(APP);
    }
}

pub fn notify_assoc_changed() {
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
}

pub fn shell_open(uri: &str) {
    unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(uri), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
}

pub fn message_box(text: &str) {
    unsafe { MessageBoxW(None, &HSTRING::from(text), &HSTRING::from(APP), MB_OK | MB_ICONWARNING) };
}

/// DLL — только из папки программы и System32, не из текущей папки и PATH: установщик обычно
/// запускают из «Загрузок», куда злоумышленник мог подложить одноимённую системную DLL.
pub fn harden_dll_search() {
    unsafe {
        let _ = SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    }
}

/// WebView2 есть, если у Edge Update записана его версия (машинная или пользовательская установка).
pub fn webview2_installed() -> bool {
    const ID: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    let hklm = RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE);
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    [
        (&hklm, format!(r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{ID}")),
        (&hklm, format!(r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{ID}")),
        (&hkcu, format!(r"Software\Microsoft\EdgeUpdate\Clients\{ID}")),
    ]
    .iter()
    .any(|(root, path)| root.open_subkey(path).and_then(|k| k.get_value::<String, _>("pv")).is_ok_and(|v| !v.is_empty() && v != "0.0.0.0"))
}

/// Программа удаления не может удалить свой собственный файл, пока работает. Копируем себя во временную
/// папку и запускаем копию с --cleanup: она подождёт, пока этот процесс закроется, и удалит папку.
pub fn schedule_cleanup(dir: &Path) {
    let Ok(me) = env::current_exe() else { return };
    let tmp = env::temp_dir().join(format!("lumen-pdf-cleanup-{}.exe", std::process::id()));
    if fs::copy(&me, &tmp).is_ok() {
        let _ = Command::new(&tmp).arg("--cleanup").arg(dir).current_dir(env::temp_dir()).spawn();
    }
}

/// До минуты пробуем удалить папку: файл программы удаления освободится, как только она закроется.
/// Заодно убираем данные окна установщика (WebView2 установщика — его собственная папка).
pub fn cleanup(dir: &Path) {
    for _ in 0..120 {
        match fs::remove_dir_all(dir) {
            Ok(()) => break,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(500)),
        }
    }
    let _ = fs::remove_dir_all(local_app_data().join(format!("{IDENT}.setup")));
}
