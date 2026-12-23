// Политики IT: HKLM\Software\Policies\Lumen PDF (для всех на компьютере) и HKCU\Software\Policies\Lumen PDF
// (для пользователя) — так их раздаёт групповая политика. Заданное здесь пользователь в настройках не меняет.
//   AutoSave           DWORD  1/0 — автосохранение включено/выключено
//   RememberSignature  DWORD  0   — запретить запоминать подпись на компьютере
//   Updates            DWORD  0   — не проверять обновления
//   Department         SZ         — название отдела на круглой печати
//   UpdateDir          SZ         — папка обновлений (важнее той, что запомнил установщик)
//   ReportDir          SZ         — папка отчётов об ошибках
use serde::Serialize;

#[derive(Serialize, Default, Clone)]
pub struct Policies {
    pub autosave: Option<bool>,
    pub remember_signature: Option<bool>,
    pub updates: Option<bool>,
    pub department: Option<String>,
    pub update_dir: Option<String>,
    pub report_dir: Option<String>,
}

#[cfg(windows)]
pub fn read() -> Policies {
    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
    };
    // политика компьютера важнее политики пользователя
    let keys: Vec<RegKey> = [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER]
        .into_iter()
        .filter_map(|root| RegKey::predef(root).open_subkey(r"Software\Policies\Lumen PDF").ok())
        .collect();
    from_keys(&keys)
}

#[cfg(windows)]
fn from_keys(keys: &[winreg::RegKey]) -> Policies {
    let dword = |name: &str| keys.iter().find_map(|k| k.get_value::<u32, _>(name).ok()).map(|v| v != 0);
    let text = |name: &str| keys.iter().find_map(|k| k.get_value::<String, _>(name).ok()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    Policies {
        autosave: dword("AutoSave"),
        remember_signature: dword("RememberSignature"),
        updates: dword("Updates"),
        department: text("Department"),
        update_dir: text("UpdateDir"),
        report_dir: text("ReportDir"),
    }
}

#[cfg(not(windows))]
pub fn read() -> Policies {
    Policies::default()
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use winreg::{RegKey, enums::HKEY_CURRENT_USER};

    #[test]
    fn first_key_wins_and_missing_values_stay_unset() {
        let base = format!(r"Software\Lumen PDF test {}", std::process::id());
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (machine, _) = hkcu.create_subkey(format!(r"{base}\machine")).unwrap();
        let (user, _) = hkcu.create_subkey(format!(r"{base}\user")).unwrap();
        machine.set_value("AutoSave", &0u32).unwrap();
        user.set_value("AutoSave", &1u32).unwrap();
        user.set_value("RememberSignature", &0u32).unwrap();
        user.set_value("Department", &"  Бухгалтерия ").unwrap();
        user.set_value("UpdateDir", &"  ").unwrap();
        let p = from_keys(&[machine, user]);
        hkcu.delete_subkey_all(&base).unwrap();
        assert_eq!(p.autosave, Some(false), "политика компьютера важнее");
        assert_eq!(p.remember_signature, Some(false));
        assert_eq!(p.department.as_deref(), Some("Бухгалтерия"));
        assert_eq!(p.update_dir, None, "пустая строка — не задано");
        assert_eq!(p.updates, None);
    }
}
