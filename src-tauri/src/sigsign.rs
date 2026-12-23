// Подписание электронной подписью средствами Windows (CryptoAPI): сертификаты с закрытым ключом из хранилища
// «Личное» текущего пользователя, подпись — CMS (PKCS #7), отсоединённая. Ключ программа не видит: подписывает
// криптопровайдер (Windows, КриптоПро CSP, ViPNet CSP…), он же спрашивает пароль или токен своим окном.
use serde::Serialize;

#[derive(Serialize, Debug, Clone)]
pub struct Cert {
    /// отпечаток SHA-1 — по нему сертификат находим при подписании
    pub id: String,
    pub name: String,
    pub org: String,
    pub issuer: String,
    pub serial: String,
    /// мс от 1970 года
    pub from: i64,
    pub to: i64,
    pub gost: bool,
}

/// Алгоритм хэша по алгоритму ключа: у ГОСТ он обязан быть своим, иначе криптопровайдер откажет.
pub fn hash_for(key: &str) -> &'static str {
    match key {
        "1.2.643.7.1.1.1.1" => "1.2.643.7.1.1.2.2", // ГОСТ Р 34.10-2012, 256 бит → «Стрибог»-256
        "1.2.643.7.1.1.1.2" => "1.2.643.7.1.1.2.3", // 512 бит → «Стрибог»-512
        "1.2.643.2.2.19" => "1.2.643.2.2.9",        // ГОСТ Р 34.10-2001 → ГОСТ Р 34.11-94
        _ => "2.16.840.1.101.3.4.2.1",              // RSA, ECDSA → SHA-256
    }
}

/// Время подписи (UTCTime) в DER: дни от 1970 года → дата по григорианскому календарю.
fn utc_time(secs: i64) -> Vec<u8> {
    let (days, s) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let z = days + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097));
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + era * 400 + i64::from(m <= 2);
    let text = format!("{:02}{m:02}{d:02}{:02}{:02}{:02}Z", y % 100, s / 3600, s / 60 % 60, s % 60);
    [&[0x17, text.len() as u8], text.as_bytes()].concat()
}

/// Ссылка на сертификат подписанта (signing-certificate-v2, SHA-256) — с ней подпись соответствует CAdES-BES.
fn cert_ref(der: &[u8]) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    let mut v = vec![0x30, 0x26, 0x30, 0x24, 0x30, 0x22, 0x04, 0x20]; // три вложенных списка и 32 байта хэша
    v.extend(Sha256::digest(der));
    v
}

#[cfg(windows)]
mod win {
    use super::*;
    use windows::{
        Win32::{Foundation::FILETIME, Security::Cryptography::*},
        core::{PSTR, w},
    };

    fn ms(t: FILETIME) -> i64 {
        (((t.dwHighDateTime as i64) << 32) | t.dwLowDateTime as i64) / 10_000 - 11_644_473_600_000
    }
    const ENC: CERT_QUERY_ENCODING_TYPE = CERT_QUERY_ENCODING_TYPE(X509_ASN_ENCODING.0 | PKCS_7_ASN_ENCODING.0);

    /// Поле имени сертификата (CN, O); issuer — из имени издателя.
    unsafe fn name(cert: *const CERT_CONTEXT, oid: &[u8], issuer: bool) -> String {
        let flags = if issuer { CERT_NAME_ISSUER_FLAG } else { 0 };
        let mut buf = [0u16; 512];
        // SAFETY: cert действителен, oid — строка с нулём в конце
        let n = unsafe { CertGetNameStringW(cert, CERT_NAME_ATTR_TYPE, flags, Some(oid.as_ptr().cast()), Some(&mut buf)) };
        String::from_utf16_lossy(&buf[..(n as usize).saturating_sub(1)])
    }
    unsafe fn prop(cert: *const CERT_CONTEXT, id: u32) -> Option<Vec<u8>> {
        let mut n = 0u32;
        // SAFETY: сначала узнаём размер, потом читаем в буфер этого размера
        unsafe {
            CertGetCertificateContextProperty(cert, id, None, &mut n).ok()?;
            let mut v = vec![0u8; n as usize];
            CertGetCertificateContextProperty(cert, id, Some(v.as_mut_ptr().cast()), &mut n).ok()?;
            v.truncate(n as usize);
            Some(v)
        }
    }
    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02X}")).collect()
    }
    unsafe fn key_oid(cert: *const CERT_CONTEXT) -> String {
        // SAFETY: pCertInfo живёт, пока жив cert
        unsafe { (*(*cert).pCertInfo).SubjectPublicKeyInfo.Algorithm.pszObjId.to_string().unwrap_or_default() }
    }

    /// Сертификаты хранилища, которыми сейчас можно подписать: есть закрытый ключ, срок не вышел, ключ — для подписи.
    pub unsafe fn list_in(store: HCERTSTORE) -> Vec<Cert> {
        let mut out = Vec::new();
        let mut cert: *mut CERT_CONTEXT = std::ptr::null_mut();
        // SAFETY: перечисление само освобождает предыдущий сертификат
        unsafe {
            loop {
                cert = CertEnumCertificatesInStore(store, Some(cert));
                if cert.is_null() {
                    return out;
                }
                let info = &*(*cert).pCertInfo;
                if CertVerifyTimeValidity(None, info) != 0 {
                    continue;
                }
                let has_key = [CERT_KEY_PROV_INFO_PROP_ID, CERT_NCRYPT_KEY_HANDLE_PROP_ID, CERT_KEY_CONTEXT_PROP_ID].iter().any(|&p| {
                    let mut n = 0;
                    CertGetCertificateContextProperty(cert, p, None, &mut n).is_ok()
                });
                let mut usage = [0u8; 2];
                // назначение ключа: цифровая подпись (0x80) или неотрекаемость (0x40); не указано — можно
                let usable = CertGetIntendedKeyUsage(ENC, info, &mut usage).is_err() || usage[0] & 0xC0 != 0;
                let Some(id) = prop(cert, CERT_SHA1_HASH_PROP_ID).filter(|_| has_key && usable) else { continue };
                let mut serial = std::slice::from_raw_parts(info.SerialNumber.pbData, info.SerialNumber.cbData as usize).to_vec();
                serial.reverse();
                let cn = name(cert, b"2.5.4.3\0", false);
                let person = [name(cert, b"2.5.4.4\0", false), name(cert, b"2.5.4.42\0", false)].join(" ").trim().to_string(); // фамилия, имя и отчество
                let org = name(cert, b"2.5.4.10\0", false);
                // у сертификата организации CN — её название, человек записан отдельно
                let title = if !person.is_empty() && !cn.contains(&person) { person } else { cn };
                out.push(Cert {
                    id: hex(&id),
                    name: title,
                    org,
                    issuer: Some(name(cert, b"2.5.4.3\0", true)).filter(|s| !s.is_empty()).unwrap_or_else(|| name(cert, b"2.5.4.10\0", true)),
                    serial: hex(&serial),
                    from: ms(info.NotBefore),
                    to: ms(info.NotAfter),
                    gost: key_oid(cert).starts_with("1.2.643."),
                });
            }
        }
    }

    pub unsafe fn sign_in(store: HCERTSTORE, id: &str, data: &[u8]) -> Result<Vec<u8>, String> {
        let raw: Vec<u8> = (0..id.len() / 2).filter_map(|i| u8::from_str_radix(id.get(i * 2..i * 2 + 2)?, 16).ok()).collect();
        if raw.len() != 20 {
            return Err("неверный номер сертификата".into());
        }
        // SAFETY: буферы живут до конца вызовов, сертификаты и цепочку освобождаем
        unsafe {
            let blob = CRYPT_INTEGER_BLOB { cbData: 20, pbData: raw.as_ptr() as *mut u8 };
            let cert = CertFindCertificateInStore(store, ENC, 0, CERT_FIND_SHA1_HASH, Some((&raw const blob).cast()), None);
            if cert.is_null() {
                return Err("сертификат не найден: возможно, вынут токен".into());
            }
            // в подпись кладём сертификат подписанта и промежуточные (без корневого) — чтобы проверяющему хватило корня
            let mut certs = vec![cert];
            let mut chain: *mut CERT_CHAIN_CONTEXT = std::ptr::null_mut();
            let para = CERT_CHAIN_PARA { cbSize: size_of::<CERT_CHAIN_PARA>() as u32, ..Default::default() };
            if CertGetCertificateChain(None, cert, None, None, &para, CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL, None, &mut chain).is_ok() && !chain.is_null() && (*chain).cChain > 0 {
                let c = &**(*chain).rgpChain;
                for e in std::slice::from_raw_parts(c.rgpElement, c.cElement as usize).iter().skip(1) {
                    if (**e).TrustStatus.dwInfoStatus & CERT_TRUST_IS_SELF_SIGNED == 0 {
                        certs.push((**e).pCertContext as *mut _);
                    }
                }
            }
            let mut oid = format!("{}\0", hash_for(&key_oid(cert))).into_bytes();
            let mut p = CRYPT_SIGN_MESSAGE_PARA {
                cbSize: size_of::<CRYPT_SIGN_MESSAGE_PARA>() as u32,
                dwMsgEncodingType: ENC.0,
                pSigningCert: cert,
                cMsgCert: certs.len() as u32,
                rgpMsgCert: certs.as_mut_ptr(),
                ..Default::default()
            };
            p.HashAlgorithm.pszObjId = PSTR(oid.as_mut_ptr());
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
            let der = std::slice::from_raw_parts((*cert).pbCertEncoded, (*cert).cbCertEncoded as usize);
            let (mut time, mut link) = (utc_time(now), cert_ref(der));
            let mut values = [&mut time, &mut link].map(|v| CRYPT_INTEGER_BLOB { cbData: v.len() as u32, pbData: v.as_mut_ptr() });
            let mut oids = [&b"1.2.840.113549.1.9.5\0"[..], b"1.2.840.113549.1.9.16.2.47\0"].map(|o| o.to_vec());
            let mut attrs: Vec<CRYPT_ATTRIBUTE> = oids.iter_mut().zip(values.iter_mut()).map(|(o, v)| CRYPT_ATTRIBUTE { pszObjId: PSTR(o.as_mut_ptr()), cValue: 1, rgValue: v }).collect();
            p.cAuthAttr = attrs.len() as u32;
            p.rgAuthAttr = attrs.as_mut_ptr();
            let (ptr, len) = (data.as_ptr(), data.len() as u32);
            let mut size = 0u32;
            let mut out = Vec::new();
            let mut r = CryptSignMessage(&p, true, 1, Some(&ptr), &len, None, &mut size);
            if r.is_ok() {
                out = vec![0u8; size as usize];
                r = CryptSignMessage(&p, true, 1, Some(&ptr), &len, Some(out.as_mut_ptr()), &mut size);
                out.truncate(size as usize);
            }
            if !chain.is_null() {
                CertFreeCertificateChain(chain);
            }
            let _ = CertFreeCertificateContext(Some(cert));
            r.map(|_| out).map_err(|e| match e.code().0 as u32 {
                0x8010_006E | 0x8009_0036 | 0x8007_04C7 => "отменено".to_string(), // отказ в окне криптопровайдера
                0x8010_006B => "неверный пароль (ПИН-код)".into(),
                0x8009_0016 | 0x8009_000D => "закрытый ключ недоступен: вставьте токен или флешку с ключом".into(),
                0x8009_2004 | 0x8009_000B => "у сертификата нет закрытого ключа на этом компьютере".into(),
                _ => e.message().trim().to_string(),
            })
        }
    }

    fn my<T>(f: impl FnOnce(HCERTSTORE) -> T) -> Result<T, String> {
        // SAFETY: хранилище закрываем после работы
        unsafe {
            let store = CertOpenSystemStoreW(None, w!("MY")).map_err(|e| e.message().to_string())?;
            let r = f(store);
            let _ = CertCloseStore(Some(store), 0);
            Ok(r)
        }
    }
    pub fn list() -> Result<Vec<Cert>, String> {
        // SAFETY: хранилище открыто на время вызова
        my(|s| unsafe { list_in(s) })
    }
    pub fn sign(id: &str, data: &[u8]) -> Result<Vec<u8>, String> {
        // SAFETY: хранилище открыто на время вызова
        my(|s| unsafe { sign_in(s, id, data) })?
    }
}
#[cfg(windows)]
pub use win::{list, sign};

#[cfg(not(windows))]
pub fn list() -> Result<Vec<Cert>, String> {
    Ok(Vec::new())
}
#[cfg(not(windows))]
pub fn sign(_id: &str, _data: &[u8]) -> Result<Vec<u8>, String> {
    Err("подписание работает в программе для Windows".into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::process::Command;
    use windows::Win32::Security::Cryptography::*;
    use windows::core::HSTRING;

    #[test]
    fn signed_attributes_are_valid_der() {
        assert_eq!(utc_time(1_798_034_706), [&[0x17u8, 13][..], b"261223140506Z"].concat());
        assert_eq!(utc_time(951_782_400), [&[0x17u8, 13][..], b"000229000000Z"].concat());
        assert_eq!(cert_ref(b"x")[..8], [0x30, 0x26, 0x30, 0x24, 0x30, 0x22, 0x04, 0x20]);
    }

    #[test]
    fn gost_key_gets_gost_hash() {
        assert_eq!(hash_for("1.2.643.7.1.1.1.1"), "1.2.643.7.1.1.2.2");
        assert_eq!(hash_for("1.2.840.113549.1.1.1"), "2.16.840.1.101.3.4.2.1");
    }

    /// Ключ — только в памяти (PKCS12_NO_PERSIST_KEY): хранилище сертификатов компьютера не трогаем.
    #[test]
    fn signs_with_key_from_memory_and_windows_verifies() {
        let ssl = ["openssl", r"C:\Program Files\Git\usr\bin\openssl.exe", r"C:\Program Files\Git\mingw64\bin\openssl.exe"]
            .into_iter()
            .find(|p| Command::new(p).arg("version").output().is_ok_and(|o| o.status.success()));
        let Some(ssl) = ssl else { return eprintln!("openssl не найден — пропуск") };
        let dir = std::env::temp_dir().join(format!("lumen-sigsign-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for (kind, args) in [("rsa", vec!["-newkey", "rsa:2048"]), ("ec", vec!["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"])] {
            let run = |a: &[&str]| {
                let o = Command::new(ssl).args(a).current_dir(&dir).env("MSYS_NO_PATHCONV", "1").output().unwrap();
                assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
            };
            let mut a = vec!["req", "-x509"];
            a.extend(args);
            a.extend(["-nodes", "-keyout", "k.pem", "-out", "c.pem", "-days", "2", "-subj", "/CN=Test Signer/O=Example"]);
            run(&a);
            run(&["pkcs12", "-export", "-inkey", "k.pem", "-in", "c.pem", "-out", "t.pfx", "-passout", "pass:1"]);
            let mut pfx = std::fs::read(dir.join("t.pfx")).unwrap();
            let blob = CRYPT_INTEGER_BLOB { cbData: pfx.len() as u32, pbData: pfx.as_mut_ptr() };
            unsafe {
                let store = PFXImportCertStore(&blob, &HSTRING::from("1"), PKCS12_NO_PERSIST_KEY | PKCS12_ALWAYS_CNG_KSP).unwrap();
                let certs = win::list_in(store);
                assert_eq!(certs.len(), 1, "{kind}");
                assert_eq!((certs[0].name.as_str(), certs[0].org.as_str(), certs[0].gost), ("Test Signer", "Example", false));
                let data = b"document bytes".repeat(1000);
                let sig = win::sign_in(store, &certs[0].id, &data).unwrap();
                assert_eq!(crate::sigverify::verify(&sig, &data, None).signature, "ok", "{kind}");
                assert_eq!(crate::sigverify::verify(&sig, b"other", None).signature, "bad", "{kind}");
                assert!(win::sign_in(store, &"00".repeat(20), &data).is_err());
                let _ = CertCloseStore(Some(store), 0);
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
        list().unwrap(); // настоящее хранилище читается (содержимое не печатаем)
    }
}
