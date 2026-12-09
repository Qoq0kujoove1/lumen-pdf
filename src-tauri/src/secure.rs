// Шифрование ключом учётной записи Windows (DPAPI) и полное имя пользователя.
// Запомненную подпись и черновики веб-часть хранит зашифрованными: скопированные на другой компьютер или
// открытые под другой учётной записью, они не читаются. На других системах шифрования здесь нет — веб-часть
// узнаёт это по `available()` и хранит как раньше.

/// Дополнительная «соль» DPAPI: чужая программа той же учётной записи без неё не расшифрует.
#[cfg(windows)]
const ENTROPY: &[u8] = b"Lumen PDF local data v1";

pub fn available() -> bool {
    cfg!(windows)
}

#[cfg(windows)]
fn dpapi(data: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    use windows::Win32::{
        Foundation::{HLOCAL, LocalFree},
        Security::Cryptography::{CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData},
    };
    let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
    let entropy = CRYPT_INTEGER_BLOB { cbData: ENTROPY.len() as u32, pbData: ENTROPY.as_ptr() as *mut u8 };
    let mut out = CRYPT_INTEGER_BLOB::default();
    unsafe {
        let r = if encrypt {
            CryptProtectData(&input, windows::core::w!("Lumen PDF"), Some(&entropy), None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        } else {
            CryptUnprotectData(&input, None, Some(&entropy), None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        };
        r.map_err(|e| if encrypt { format!("не удалось зашифровать: {e}") } else { "не удалось расшифровать: данные с другого компьютера или другой учётной записи".to_string() })?;
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(out.pbData as _)));
        Ok(bytes)
    }
}

#[cfg(windows)]
pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
    dpapi(data, true)
}
#[cfg(windows)]
pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
    dpapi(data, false)
}
#[cfg(not(windows))]
pub fn protect(_: &[u8]) -> Result<Vec<u8>, String> {
    Err("шифрование есть только в Windows".into())
}
#[cfg(not(windows))]
pub fn unprotect(_: &[u8]) -> Result<Vec<u8>, String> {
    Err("шифрование есть только в Windows".into())
}

/// «Иванов Иван Иванович» — отображаемое имя из домена (NameDisplay); вне домена — пусто.
#[cfg(windows)]
pub fn full_name() -> String {
    use windows::{Win32::Security::Authentication::Identity::{GetUserNameExW, NameDisplay}, core::PWSTR};
    let mut buf = vec![0u16; 256];
    let mut len = buf.len() as u32;
    let ok = unsafe { GetUserNameExW(NameDisplay, Some(PWSTR(buf.as_mut_ptr())), &mut len) };
    if !ok {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..len as usize]).trim().to_string()
}

/// macOS: полное имя учётной записи (`id -F`).
#[cfg(not(windows))]
pub fn full_name() -> String {
    std::process::Command::new("id").arg("-F").output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn dpapi_round_trip_and_tamper() {
        let secret = "подпись: data:image/png;base64,AAAA".as_bytes();
        let enc = protect(secret).unwrap();
        assert_ne!(enc, secret);
        assert_eq!(unprotect(&enc).unwrap(), secret);
        let mut bad = enc.clone();
        let n = bad.len() - 5;
        bad[n] ^= 0xFF;
        assert!(unprotect(&bad).is_err());
    }
}
