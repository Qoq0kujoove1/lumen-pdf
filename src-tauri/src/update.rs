// Проверка обновлений и обновление по кнопке.
//
// Источник — папка (сетевой диск отдела) или адрес в интернете (релизы GitHub): в нём лежат latest.json,
// latest.json.sig и сами установщики. latest.json — {version, date, notes, windows?: {file, sha256, size},
// macos?: {…}}, latest.json.sig — подпись Ed25519 над его байтами (HEX). Подписывает scripts/update-manifest.mjs
// ключом, который есть только у сборщика; проверочный ключ вшит при сборке (LUMEN_UPDATE_PUBKEY). Без верной
// подписи обновление не предлагается, скачанный установщик сверяется с размером и SHA-256 из latest.json.
//
// Где источник: переменная среды LUMEN_UPDATE_SOURCE (для проверок; подпись всё равно обязательна), иначе вшитый
// при сборке LUMEN_UPDATE_SOURCE, иначе папка, из которой запускали установщик с сетевого диска (установщик
// записывает её в HKCU\Software\Lumen PDF\UpdateDir). Нет источника или ключа — проверка выключена.
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

const SOURCE: Option<&str> = option_env!("LUMEN_UPDATE_SOURCE");
const PUBKEY: Option<&str> = option_env!("LUMEN_UPDATE_PUBKEY");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_MANIFEST: u64 = 256 * 1024;
const MAX_FILE: u64 = 1 << 30;

#[derive(Deserialize, Clone, Debug, PartialEq)]
pub struct Asset {
    pub file: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Manifest {
    pub version: String,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub notes: String,
    pub windows: Option<Asset>,
    pub macos: Option<Asset>,
}

#[derive(Serialize)]
pub struct Info {
    pub available: bool,
    pub current: &'static str,
    pub version: String,
    pub date: String,
    pub notes: String,
    pub size: u64,
}

/// Найденное, но ещё не скачанное обновление: источник и файл для этой системы.
static PENDING: Mutex<Option<(String, Asset)>> = Mutex::new(None);

pub fn source() -> Option<String> {
    let given = |s: &str| Some(s.trim().to_string()).filter(|s| !s.is_empty());
    // политика IT важнее вшитого при сборке и запомненного установщиком
    std::env::var("LUMEN_UPDATE_SOURCE").ok().and_then(|s| given(&s)).or_else(|| crate::policy::read().update_dir).or_else(|| SOURCE.and_then(given)).or_else(registry_dir)
}

#[cfg(windows)]
fn registry_dir() -> Option<String> {
    use winreg::{RegKey, enums::HKEY_CURRENT_USER};
    RegKey::predef(HKEY_CURRENT_USER).open_subkey(r"Software\Lumen PDF").ok()?.get_value::<String, _>("UpdateDir").ok().filter(|s| !s.trim().is_empty())
}
#[cfg(not(windows))]
fn registry_dir() -> Option<String> {
    None
}

/// Откуда берём обновления — для подписи в настройках: folder, web или none.
pub fn kind() -> &'static str {
    match (source(), pubkey(PUBKEY)) {
        (Some(s), Some(_)) if is_web(&s) => "web",
        (Some(_), Some(_)) => "folder",
        _ => "none",
    }
}

fn is_web(src: &str) -> bool {
    src.starts_with("https://") || src.starts_with("http://")
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| s.get(i..i + 2).and_then(|h| u8::from_str_radix(h, 16).ok())).collect()
}

fn pubkey(hex: Option<&str>) -> Option<VerifyingKey> {
    let b: [u8; 32] = unhex(hex?)?.try_into().ok()?;
    VerifyingKey::from_bytes(&b).ok()
}

/// Подпись верна — разбираем latest.json.
pub fn parse(json: &[u8], sig_hex: &str, key: &VerifyingKey) -> Result<Manifest, String> {
    let sig: [u8; 64] = unhex(sig_hex).and_then(|b| b.try_into().ok()).ok_or("Подпись обновления повреждена")?;
    key.verify_strict(json, &Signature::from_bytes(&sig))
        .map_err(|_| "Подпись обновления не совпала — это обновление выпущено не разработчиком программы, ставить его нельзя")?;
    serde_json::from_slice(json).map_err(|e| format!("Файл обновления повреждён: {e}"))
}

/// a новее b: «0.10.0» новее «0.9.3», «1.0» = «1.0.0».
pub fn newer(a: &str, b: &str) -> bool {
    let nums = |s: &str| -> Vec<u64> { s.trim().trim_start_matches('v').split('.').map(|p| p.parse().unwrap_or(0)).collect() };
    let (mut x, mut y) = (nums(a), nums(b));
    let n = x.len().max(y.len());
    x.resize(n, 0);
    y.resize(n, 0);
    x > y
}

/// Файл для этой системы; имя — только имя, без папок (latest.json не может указать на чужой путь).
fn platform_asset(m: &Manifest) -> Option<Asset> {
    let a = if cfg!(windows) { m.windows.clone() } else if cfg!(target_os = "macos") { m.macos.clone() } else { None }?;
    let safe = !a.file.is_empty() && !a.file.contains(['/', '\\', ':']) && !a.file.starts_with('.');
    safe.then_some(a)
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_recv_response(Some(Duration::from_secs(30)))
        .tls_config(ureq::tls::TlsConfig::builder().root_certs(ureq::tls::RootCerts::PlatformVerifier).build())
        .build()
        .into()
}

/// Файл из источника для чтения: из папки или по адресу (пробелы в имени — %20).
fn open(src: &str, name: &str, limit: u64) -> Result<Box<dyn Read>, String> {
    if is_web(src) {
        let url = format!("{}/{}", src.trim_end_matches('/'), name.replace(' ', "%20"));
        let resp = agent().get(&url).call().map_err(|e| format!("Сервер обновлений недоступен: {e}"))?;
        Ok(Box::new(resp.into_body().into_with_config().limit(limit).reader()))
    } else {
        let p = Path::new(src).join(name);
        let f = fs::File::open(&p).map_err(|e| format!("Папка обновлений недоступна ({}): {e}", p.display()))?;
        Ok(Box::new(f.take(limit)))
    }
}

fn read_small(src: &str, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    open(src, name, limit + 1)?.read_to_end(&mut out).map_err(|e| format!("Не удалось прочитать {name}: {e}"))?;
    if out.len() as u64 > limit {
        return Err(format!("{name} слишком большой"));
    }
    Ok(out)
}

/// Есть ли новая версия. Найденное запоминается для download.
pub fn check() -> Result<Info, String> {
    let src = source().ok_or("Источник обновлений в этой сборке не настроен")?;
    let key = pubkey(PUBKEY).ok_or("В этой сборке нет ключа проверки обновлений")?;
    let json = read_small(&src, "latest.json", MAX_MANIFEST)?;
    let sig = read_small(&src, "latest.json.sig", 1024)?;
    let m = parse(&json, &String::from_utf8_lossy(&sig), &key)?;
    let asset = platform_asset(&m);
    let available = asset.is_some() && newer(&m.version, VERSION);
    let size = asset.as_ref().map_or(0, |a| a.size);
    *PENDING.lock().unwrap() = if available { asset.map(|a| (src, a)) } else { None };
    Ok(Info { available, current: VERSION, version: m.version, date: m.date, notes: m.notes, size })
}

/// Копирует установщик во временную папку, сверяя размер и SHA-256. progress(сделано, всего) — в байтах.
pub fn download(progress: impl FnMut(u64, u64)) -> Result<PathBuf, String> {
    let (src, a) = PENDING.lock().unwrap().clone().ok_or("Сначала проверьте обновления")?;
    if a.size == 0 || a.size > MAX_FILE {
        return Err("Файл обновления повреждён (неверный размер)".into());
    }
    let dir = std::env::temp_dir().join("lumen-pdf-update");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать временную папку: {e}"))?;
    let dest = dir.join(&a.file);
    let r = copy_checked(open(&src, &a.file, a.size + 1)?, &dest, &a, progress);
    if r.is_err() {
        let _ = fs::remove_file(&dest);
    }
    r.map(|()| dest)
}

fn copy_checked(mut from: Box<dyn Read>, dest: &Path, a: &Asset, mut progress: impl FnMut(u64, u64)) -> Result<(), String> {
    let mut out = fs::File::create(dest).map_err(|e| format!("Не удалось сохранить обновление: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut done = 0u64;
    loop {
        let n = from.read(&mut buf).map_err(|e| format!("Обновление не скачалось: {e}"))?;
        if n == 0 {
            break;
        }
        done += n as u64;
        if done > a.size {
            return Err("Файл обновления больше, чем указано, — не ставлю".into());
        }
        hasher.update(&buf[..n]);
        out.write_all(&buf[..n]).map_err(|e| format!("Не удалось сохранить обновление: {e}"))?;
        progress(done, a.size);
    }
    out.sync_all().map_err(|e| e.to_string())?;
    let sum: String = hasher.finalize().iter().map(|b| format!("{b:02X}")).collect();
    if done != a.size || !sum.eq_ignore_ascii_case(a.sha256.trim()) {
        return Err("Файл обновления повреждён (не совпал отпечаток) — попробуйте ещё раз позже".into());
    }
    Ok(())
}

/// Windows: установщик с --update сам дождётся закрытия программы, поставит новую версию тихо, сохранив
/// ярлыки и связь с PDF, и снова запустит программу. Вызывающий закрывает программу сразу после.
#[cfg(windows)]
pub fn launch(setup: &Path) -> Result<(), String> {
    std::process::Command::new(setup)
        .arg("--update")
        .current_dir(setup.parent().unwrap_or(Path::new(".")))
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Не удалось запустить установщик: {e}"))
}

/// macOS: скрипт ждёт выхода программы, подменяет .app содержимым образа, снимает карантин и открывает.
#[cfg(target_os = "macos")]
pub fn launch(dmg: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let app = exe.ancestors().nth(3).filter(|p| p.extension().is_some_and(|e| e == "app")).ok_or("Программа запущена не из .app — обновите вручную")?;
    let parent = app.parent().ok_or("нет папки программы")?;
    let probe = parent.join(".lumen-pdf-write-test");
    if fs::write(&probe, b"").is_err() {
        return Err(format!("Нет прав на запись в {} — скачайте новую версию вручную", parent.display()));
    }
    let _ = fs::remove_file(&probe);
    std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(MAC_SWAP)
        .arg("sh")
        .arg(std::process::id().to_string())
        .arg(dmg)
        .arg(app)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Не удалось запустить обновление: {e}"))
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn launch(_: &Path) -> Result<(), String> {
    Err("Обновление на этой системе не поддерживается".into())
}

/// $1 — процесс программы, $2 — образ .dmg, $3 — папка .app. Если копирование не удалось — возвращаем старую.
#[cfg(any(target_os = "macos", test))]
pub const MAC_SWAP: &str = r#"
pid="$1"; dmg="$2"; app="$3"
while kill -0 "${pid}" 2>/dev/null; do sleep 0.3; done
mnt="$(mktemp -d)"
hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "${mnt}" "${dmg}" >/dev/null || exit 1
src="$(ls -d "${mnt}"/*.app 2>/dev/null | head -n 1)"
if [ -n "${src}" ]; then
  rm -rf "${app}.old"
  if mv "${app}" "${app}.old"; then
    if cp -R "${src}" "${app}"; then rm -rf "${app}.old"; else rm -rf "${app}"; mv "${app}.old" "${app}"; fi
  fi
fi
hdiutil detach "${mnt}" -quiet; rmdir "${mnt}" 2>/dev/null
xattr -dr com.apple.quarantine "${app}" 2>/dev/null
open "${app}"
"#;

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn key() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }
    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02X}")).collect()
    }

    #[test]
    fn versions_compare_by_numbers() {
        assert!(newer("0.10.0", "0.9.3"));
        assert!(newer("0.4.1", "0.4.0"));
        assert!(newer("1.0", "0.99.99"));
        assert!(!newer("0.4.0", "0.4.0"));
        assert!(!newer("1.0", "1.0.0"));
        assert!(!newer("0.3.9", "0.4.0"));
    }

    #[test]
    fn signature_is_required() {
        let json = br#"{"version":"9.0.0","windows":{"file":"Setup.exe","sha256":"AA","size":1}}"#;
        let k = key();
        let sig = hex(&k.sign(json).to_bytes());
        assert_eq!(parse(json, &sig, &k.verifying_key()).unwrap().version, "9.0.0");
        // чужой ключ, изменённый файл, мусор вместо подписи
        let other = SigningKey::from_bytes(&[8u8; 32]);
        assert!(parse(json, &hex(&other.sign(json).to_bytes()), &k.verifying_key()).unwrap_err().contains("не совпала"));
        let mut changed = json.to_vec();
        changed[14] = b'8';
        assert!(parse(&changed, &sig, &k.verifying_key()).is_err());
        assert!(parse(json, "zz", &k.verifying_key()).unwrap_err().contains("повреждена"));
    }

    #[test]
    fn asset_name_cannot_point_elsewhere() {
        let m = |file: &str| Manifest {
            version: "9.0.0".into(),
            date: String::new(),
            notes: String::new(),
            windows: Some(Asset { file: file.into(), sha256: "AA".into(), size: 1 }),
            macos: Some(Asset { file: file.into(), sha256: "AA".into(), size: 1 }),
        };
        assert!(platform_asset(&m("Lumen PDF Setup 9.0.0.exe")).is_some());
        for bad in [r"..\evil.exe", "../evil", r"C:\evil.exe", ".hidden", ""] {
            assert!(platform_asset(&m(bad)).is_none(), "{bad}");
        }
    }

    /// Из папки: подпись проверена, найдено обновление, скачанное сверено; подменённый установщик отклонён.
    #[test]
    fn folder_update_end_to_end() {
        let dir = std::env::temp_dir().join(format!("lumen-update-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let setup = b"MZ fake installer bytes";
        fs::write(dir.join("Lumen PDF Setup 9.0.0.exe"), setup).unwrap();
        let sum = hex(&Sha256::digest(setup));
        let file = if cfg!(target_os = "macos") { "macos" } else { "windows" };
        let json = format!(r#"{{"version":"9.0.0","date":"2026-12-09","notes":"Новое","{file}":{{"file":"Lumen PDF Setup 9.0.0.exe","sha256":"{sum}","size":{}}}}}"#, setup.len());
        let k = key();
        let src = dir.to_string_lossy().into_owned();
        // check() берёт вшитый ключ — здесь проверяем те же шаги с тестовым ключом
        let m = parse(json.as_bytes(), &hex(&k.sign(json.as_bytes()).to_bytes()), &k.verifying_key()).unwrap();
        let a = platform_asset(&m).unwrap();
        *PENDING.lock().unwrap() = Some((src.clone(), a.clone()));
        let got = download(|_, _| {}).unwrap();
        assert_eq!(fs::read(&got).unwrap(), setup);
        // в папке подменили установщик — отпечаток не совпадёт
        fs::write(dir.join("Lumen PDF Setup 9.0.0.exe"), b"MZ evil installer bytes").unwrap();
        *PENDING.lock().unwrap() = Some((src, a));
        assert!(download(|_, _| {}).unwrap_err().contains("отпечаток"));
        fs::remove_dir_all(&dir).ok();
    }

    /// Скрипт подмены .app на Mac хотя бы разбирается оболочкой (нет sh — пропуск).
    #[test]
    fn mac_swap_script_parses() {
        let Ok(out) = std::process::Command::new("sh").args(["-n", "-c", MAC_SWAP]).output() else { return };
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }

    /// scripts/update-manifest.mjs подписывает так, что Rust принимает (нужен node; без него — пропуск).
    #[test]
    fn manifest_script_signature_verifies() {
        let dir = std::env::temp_dir().join(format!("lumen-manifest-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("Setup.exe"), b"installer").unwrap();
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/update-manifest.mjs").to_string_lossy().replace('\\', "/");
        let code = format!(
            "const m = await import('file:///{script}'); const c = await import('node:crypto'); const k = c.generateKeyPairSync('ed25519').privateKey; \
             m.writeManifest(process.argv[1], {{ windows: 'Setup.exe', macos: 'Setup.exe' }}, k, {{ version: '9.1.0', date: '2026-12-09', notes: 'Строка 1\\nСтрока 2' }}); \
             console.log(m.publicHex(k));"
        );
        let Ok(out) = std::process::Command::new("node").args(["--input-type=module", "-e", &code]).arg(&dir).output() else {
            eprintln!("node не найден — пропускаю");
            return;
        };
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let pubhex = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let json = fs::read(dir.join("latest.json")).unwrap();
        let sig = fs::read_to_string(dir.join("latest.json.sig")).unwrap();
        let m = parse(&json, &sig, &pubkey(Some(&pubhex)).unwrap()).unwrap();
        assert_eq!(m.version, "9.1.0");
        assert_eq!(m.notes, "Строка 1\nСтрока 2");
        assert_eq!(m.windows.unwrap().sha256, hex(&Sha256::digest(b"installer")));
        fs::remove_dir_all(&dir).ok();
    }
}
