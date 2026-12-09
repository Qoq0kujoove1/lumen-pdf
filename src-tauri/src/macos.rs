// То, что в Windows делают функции системы (lib.rs), — для macOS.
use std::{path::PathBuf, process::Command};

/// Местные год, месяц, день, час, минута — для имён резервных копий.
pub fn local_now() -> (u16, u16, u16, u16, u16) {
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as libc::time_t).unwrap_or(0);
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&t, &mut tm) };
    (tm.tm_year as u16 + 1900, tm.tm_mon as u16 + 1, tm.tm_mday as u16, tm.tm_hour as u16, tm.tm_min as u16)
}

/// Имя файла шрифта Windows (из белого списка правки текста) → файл того же шрифта в macOS.
/// Calibri и Segoe UI в macOS нет — тогда программа возьмёт свой запасной шрифт.
fn mac_name(win: &str) -> Option<&'static str> {
    Some(match win {
        "arial.ttf" => "Arial.ttf",
        "arialbd.ttf" => "Arial Bold.ttf",
        "ariali.ttf" => "Arial Italic.ttf",
        "arialbi.ttf" => "Arial Bold Italic.ttf",
        "times.ttf" => "Times New Roman.ttf",
        "timesbd.ttf" => "Times New Roman Bold.ttf",
        "timesi.ttf" => "Times New Roman Italic.ttf",
        "timesbi.ttf" => "Times New Roman Bold Italic.ttf",
        "cour.ttf" => "Courier New.ttf",
        "courbd.ttf" => "Courier New Bold.ttf",
        "couri.ttf" => "Courier New Italic.ttf",
        "courbi.ttf" => "Courier New Bold Italic.ttf",
        "verdana.ttf" => "Verdana.ttf",
        "verdanab.ttf" => "Verdana Bold.ttf",
        "verdanai.ttf" => "Verdana Italic.ttf",
        "verdanaz.ttf" => "Verdana Bold Italic.ttf",
        "tahoma.ttf" => "Tahoma.ttf",
        "tahomabd.ttf" => "Tahoma Bold.ttf",
        "georgia.ttf" => "Georgia.ttf",
        "georgiab.ttf" => "Georgia Bold.ttf",
        "georgiai.ttf" => "Georgia Italic.ttf",
        "georgiaz.ttf" => "Georgia Bold Italic.ttf",
        _ => return None,
    })
}

/// Где искать файл шрифта (имя — из белого списка, уже проверено).
pub fn font_paths(win: &str) -> Vec<PathBuf> {
    let Some(name) = mac_name(win) else { return vec![] };
    let mut dirs = vec![PathBuf::from("/System/Library/Fonts/Supplemental"), PathBuf::from("/Library/Fonts")];
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(home).join("Library/Fonts"));
    }
    dirs.into_iter().map(|d| d.join(name)).collect()
}

fn run(cmd: &str, args: &[&str]) -> String {
    Command::new(cmd).args(args).output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
}

pub fn login() -> String {
    std::env::var("USER").unwrap_or_else(|_| "неизвестно".into())
}

pub fn computer() -> String {
    let name = run("scutil", &["--get", "ComputerName"]);
    if name.is_empty() { run("hostname", &[]) } else { name }
}

/// «macOS 15.1 (24B83)».
pub fn os_version() -> String {
    format!("macOS {} ({})", run("sw_vers", &["-productVersion"]), run("sw_vers", &["-buildVersion"]))
}
