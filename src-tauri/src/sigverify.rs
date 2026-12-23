// Проверка подписи PDF средствами Windows (CryptoAPI). Работает со всеми алгоритмами, для которых на компьютере
// есть криптопровайдер: RSA и ECDSA — всегда, ГОСТ — если установлен КриптоПро CSP, ViPNet CSP или подобный.
// Заодно Windows строит цепочку сертификата до корневого из своего хранилища: так видно, выдан ли сертификат
// удостоверяющим центром, которому доверяет этот компьютер. В сеть не ходим: отзыв проверяется только по спискам,
// которые уже есть на компьютере.
use serde::Serialize;

#[derive(Serialize, Debug, PartialEq)]
pub struct Verdict {
    /// ok — подпись верна, bad — документ изменён или подпись не та, unsupported — нет нужного криптопровайдера
    pub signature: &'static str,
    /// trusted, untrusted_root, partial (нет промежуточного сертификата), expired, revoked, bad; пусто — не проверялось
    pub trust: &'static str,
    /// отзыв проверить не удалось: списков отзыва на компьютере нет
    pub revocation_unknown: bool,
}

#[cfg(windows)]
pub fn verify(sig: &[u8], data: &[u8], signed_at_ms: Option<i64>) -> Verdict {
    use windows::Win32::{
        Foundation::{CRYPT_E_HASH_VALUE, CRYPT_E_SIGNER_NOT_FOUND, FILETIME, NTE_BAD_SIGNATURE},
        Security::Cryptography::*,
    };
    let mut out = Verdict { signature: "unsupported", trust: "", revocation_unknown: false };
    let para = CRYPT_VERIFY_MESSAGE_PARA {
        cbSize: size_of::<CRYPT_VERIFY_MESSAGE_PARA>() as u32,
        dwMsgAndCertEncodingType: X509_ASN_ENCODING.0 | PKCS_7_ASN_ENCODING.0,
        ..Default::default()
    };
    let mut cert: *mut CERT_CONTEXT = std::ptr::null_mut();
    // SAFETY: указатели действительны на время вызова; cert освобождаем ниже
    let r = unsafe { CryptVerifyDetachedMessageSignature(&para, 0, sig, 1, &data.as_ptr(), &(data.len() as u32), Some(&mut cert)) };
    match r {
        Ok(()) => out.signature = "ok",
        Err(e) if e.code() == CRYPT_E_HASH_VALUE || e.code() == NTE_BAD_SIGNATURE || e.code() == CRYPT_E_SIGNER_NOT_FOUND || e.code().0 as u32 == 0xC000_A000 /* STATUS_INVALID_SIGNATURE — подпись без атрибутов */ => out.signature = "bad",
        Err(_) => {} // неизвестный алгоритм или нет криптопровайдера
    }
    if cert.is_null() {
        return out;
    }
    // цепочка — на время подписи: истёкший с тех пор сертификат подпись не портит
    let time = signed_at_ms.map(|ms| {
        let t = ((ms + 11_644_473_600_000) * 10_000) as u64; // от 1601 года, по 100 нс
        FILETIME { dwLowDateTime: t as u32, dwHighDateTime: (t >> 32) as u32 }
    });
    let chain_para = CERT_CHAIN_PARA { cbSize: size_of::<CERT_CHAIN_PARA>() as u32, ..Default::default() };
    let mut chain: *mut CERT_CHAIN_CONTEXT = std::ptr::null_mut();
    // SAFETY: cert получен от CryptoAPI, цепочку и сертификат освобождаем после чтения состояния
    unsafe {
        let flags = CERT_CHAIN_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT | CERT_CHAIN_REVOCATION_CHECK_CACHE_ONLY | CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL;
        if CertGetCertificateChain(None, cert, time.as_ref().map(|t| t as *const _), Some((*cert).hCertStore), &chain_para, flags, None, &mut chain).is_ok() && !chain.is_null() {
            let s = (*chain).TrustStatus.dwErrorStatus;
            let has = |bit: u32| s & bit != 0;
            out.revocation_unknown = has(CERT_TRUST_REVOCATION_STATUS_UNKNOWN) || has(CERT_TRUST_IS_OFFLINE_REVOCATION);
            out.trust = if has(CERT_TRUST_IS_REVOKED) {
                "revoked"
            } else if has(CERT_TRUST_IS_NOT_SIGNATURE_VALID) {
                "bad"
            } else if has(CERT_TRUST_IS_UNTRUSTED_ROOT) {
                "untrusted_root"
            } else if has(CERT_TRUST_IS_PARTIAL_CHAIN) {
                "partial"
            } else if has(CERT_TRUST_IS_NOT_TIME_VALID) {
                "expired"
            } else if s & !(CERT_TRUST_REVOCATION_STATUS_UNKNOWN | CERT_TRUST_IS_OFFLINE_REVOCATION) != 0 {
                "bad"
            } else {
                "trusted"
            };
            CertFreeCertificateChain(chain);
        }
        let _ = CertFreeCertificateContext(Some(cert));
    }
    out
}

#[cfg(not(windows))]
pub fn verify(_sig: &[u8], _data: &[u8], _signed_at_ms: Option<i64>) -> Verdict {
    Verdict { signature: "unsupported", trust: "", revocation_unknown: false }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// Подпись и подписанные байты из тестового PDF (/ByteRange и /Contents).
    fn parts(file: &str) -> (Vec<u8>, Vec<u8>) {
        let pdf = std::fs::read(format!("{}/../tests/fixtures/{file}", env!("CARGO_MANIFEST_DIR"))).unwrap();
        let text: String = pdf.iter().map(|&b| b as char).collect();
        let at = text.find("/ByteRange [").unwrap() + 12;
        let n: Vec<usize> = text[at..at + 60].split(']').next().unwrap().split_whitespace().map(|v| v.parse().unwrap()).collect();
        // смещения — в байтах файла, а не строки: знаки больше 127 занимают в строке два байта
        let hex = std::str::from_utf8(&pdf[n[1] + 1..n[2] - 1]).unwrap();
        let mut sig: Vec<u8> = (0..hex.len() / 2).map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap()).collect();
        sig.truncate(4 + ((sig[2] as usize) << 8 | sig[3] as usize)); // без нулей в конце
        (sig, [&pdf[..n[1]], &pdf[n[2]..n[2] + n[3]]].concat())
    }

    #[test]
    fn windows_verifies_rsa_and_ecdsa_and_sees_changes() {
        for f in ["signed.pdf", "signed-ec.pdf"] {
            let (sig, mut data) = parts(f);
            let v = verify(&sig, &data, None);
            assert_eq!((v.signature, v.trust), ("ok", "untrusted_root"), "{f}: сертификат самоподписанный");
            data[300] ^= 1;
            assert_eq!(verify(&sig, &data, None).signature, "bad", "{f}: изменённый документ");
        }
        assert_eq!(verify(b"not a signature", b"x", None).signature, "unsupported");
    }
}
