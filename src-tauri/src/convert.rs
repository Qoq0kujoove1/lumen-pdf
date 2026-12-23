// Документы Word и Excel → PDF средствами того, что установлено на компьютере: Microsoft Word/Excel
// (через COM из PowerShell, окна не показываются), иначе LibreOffice. Пути передаём переменными окружения,
// а не в тексте команды — так имя файла не может стать частью команды. Макросы документа отключены
// (AutomationSecurity = 3): через COM Office по умолчанию запускает их без вопросов.
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

pub const WORD: &[&str] = &["doc", "docx", "docm", "rtf", "odt", "txt"];
pub const EXCEL: &[&str] = &["xls", "xlsx", "xlsm", "ods", "csv"];

#[cfg(windows)]
const WORD_PS: &str = r#"$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$w = New-Object -ComObject Word.Application
$w.Visible = $false; $w.DisplayAlerts = 0; $w.AutomationSecurity = 3
try { $d = $w.Documents.Open($env:LUMEN_IN, $false, $true); $d.ExportAsFixedFormat($env:LUMEN_OUT, 17); $d.Close([ref]0) }
finally { $w.Quit(); [void][Runtime.InteropServices.Marshal]::ReleaseComObject($w) }"#;

#[cfg(windows)]
const EXCEL_PS: &str = r#"$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$x = New-Object -ComObject Excel.Application
$x.Visible = $false; $x.DisplayAlerts = $false; $x.AutomationSecurity = 3
try { $b = $x.Workbooks.Open($env:LUMEN_IN, 0, $true); $b.ExportAsFixedFormat(0, $env:LUMEN_OUT); $b.Close($false) }
finally { $x.Quit(); [void][Runtime.InteropServices.Marshal]::ReleaseComObject($x) }"#;

/// Ждёт процесс не дольше limit; дольше — снимает (Office мог показать невидимое окно и ждать ответа).
fn wait(mut cmd: Command, limit: Duration) -> Result<(), String> {
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().map_err(|e| e.to_string())?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            if status.success() {
                return Ok(());
            }
            let mut raw = Vec::new();
            if let Some(mut e) = child.stderr.take() {
                use std::io::Read;
                let _ = e.read_to_end(&mut raw);
            }
            return Err(String::from_utf8_lossy(&raw).lines().find(|l| !l.trim().is_empty()).unwrap_or("ошибка").trim().to_string());
        }
        if start.elapsed() > limit {
            let _ = child.kill();
            return Err("не дождался конвертации".into());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

#[cfg(windows)]
fn office(script: &str, input: &Path, output: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .env("LUMEN_IN", input)
        .env("LUMEN_OUT", output)
        .creation_flags(0x0800_0000); // без окна консоли
    wait(cmd, Duration::from_secs(180))?;
    if output.is_file() { Ok(()) } else { Err("Office не создал PDF".into()) }
}

fn soffice() -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = if cfg!(windows) {
        ["ProgramFiles", "ProgramFiles(x86)"]
            .iter()
            .filter_map(std::env::var_os)
            .map(|d| PathBuf::from(d).join(r"LibreOffice\program\soffice.exe"))
            .collect()
    } else {
        vec![PathBuf::from("/Applications/LibreOffice.app/Contents/MacOS/soffice"), PathBuf::from("/usr/bin/soffice")]
    };
    candidates.into_iter().find(|p| p.is_file())
}

/// LibreOffice: пишет «имя.pdf» в папку — конвертируем во временную, потом переносим.
fn libre(input: &Path, output: &Path) -> Result<(), String> {
    let exe = soffice().ok_or("на компьютере нет ни Microsoft Office, ни LibreOffice")?;
    let tmp = std::env::temp_dir().join(format!("lumen-convert-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(exe);
    cmd.arg("--headless").arg("--norestore").arg("--convert-to").arg("pdf").arg("--outdir").arg(&tmp).arg(input);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let r = wait(cmd, Duration::from_secs(180));
    let made = input.file_stem().map(|s| tmp.join(s).with_extension("pdf"));
    let moved = match (&r, made) {
        (Ok(()), Some(m)) if m.is_file() => std::fs::copy(&m, output).map(|_| ()).map_err(|e| e.to_string()),
        (Ok(()), _) => Err("LibreOffice не создал PDF".into()),
        (Err(e), _) => Err(e.clone()),
    };
    let _ = std::fs::remove_dir_all(&tmp);
    moved
}

/// Документ → PDF в output. Сначала Office (Word или Excel по расширению), не вышло — LibreOffice.
pub fn to_pdf(input: &Path, output: &Path) -> Result<(), String> {
    let ext = input.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    #[cfg(windows)]
    {
        let script = if EXCEL.contains(&ext.as_str()) { EXCEL_PS } else { WORD_PS };
        office(script, input, output).or_else(|office_err| libre(input, output).map_err(|e| format!("{office_err}; {e}")))
    }
    #[cfg(not(windows))]
    {
        let _ = ext;
        libre(input, output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// cargo test --lib convert -- --ignored (нужны Word или LibreOffice; LUMEN_CONVERT_TEST — путь к .docx)
    #[test]
    #[ignore]
    fn word_document_becomes_pdf() {
        let input = PathBuf::from(std::env::var("LUMEN_CONVERT_TEST").expect("LUMEN_CONVERT_TEST"));
        let out = std::env::temp_dir().join("lumen-convert-test.pdf");
        let _ = std::fs::remove_file(&out);
        to_pdf(&input, &out).unwrap();
        let bytes = std::fs::read(&out).unwrap();
        assert!(bytes.starts_with(b"%PDF"), "не PDF");
    }
}
