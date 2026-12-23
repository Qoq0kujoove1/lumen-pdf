// Проверка электронных подписей в PDF. Подпись PDF — это CMS (PKCS #7) над байтами файла, кроме самой подписи
// (/ByteRange). Проверяем: (1) целостность — хэш подписанных байтов совпадает с хэшем внутри подписи;
// (2) саму подпись — открытым ключом сертификата подписанта (RSA, RSA-PSS, ECDSA — средствами WebCrypto);
// (3) дописано ли что-то в файл после подписи. ГОСТ (хэш «Стрибог») браузер не считает, и корневых сертификатов
// у веб-части нет. Поэтому в программе для Windows то же самое спрашиваем у системы (native, sigverify.rs):
// она проверяет и ГОСТ, если установлен КриптоПро или другой криптопровайдер, и доверие к сертификату.
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString, type PDFObject } from "pdf-lib";

// ---------- DER ----------
type Node = { tag: number; start: number; hdr: number; len: number; kids?: Node[]; d: Uint8Array };

function parse(d: Uint8Array, start = 0, end = d.length): Node[] {
  const out: Node[] = [];
  let i = start;
  while (i < end) {
    const tag = d[i];
    let len = d[i + 1], hdr = 2;
    if (len & 0x80) {
      const n = len & 0x7f;
      len = 0;
      for (let k = 0; k < n; k++) len = len * 256 + d[i + 2 + k];
      hdr += n;
    }
    if (i + hdr + len > end) throw new Error("подпись повреждена");
    const node: Node = { tag, start: i, hdr, len, d };
    if (tag & 0x20) node.kids = parse(d, i + hdr, i + hdr + len); // составной: SEQUENCE, SET, [n]
    out.push(node);
    i += hdr + len;
  }
  return out;
}
/** Где кончается первая структура (заголовок + длина). */
function outerEnd(d: Uint8Array) {
  if (!(d[1] & 0x80)) return 2 + d[1];
  const n = d[1] & 0x7f;
  let len = 0;
  for (let k = 0; k < n; k++) len = len * 256 + d[2 + k];
  return 2 + n + len;
}
const body = (n: Node) => n.d.subarray(n.start + n.hdr, n.start + n.hdr + n.len);
const whole = (n: Node) => n.d.subarray(n.start, n.start + n.hdr + n.len);
const kid = (n: Node | undefined, i: number) => n?.kids?.[i];

function oid(n: Node | undefined) {
  if (!n || n.tag !== 0x06) return "";
  const b = body(n);
  const parts = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) { parts.push(v); v = 0; }
  }
  return parts.join(".");
}

function text(n: Node | undefined): string {
  if (!n) return "";
  const b = body(n);
  if (n.tag === 0x1e) { let s = ""; for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]); return s; } // BMPString
  return new TextDecoder(n.tag === 0x0c ? "utf-8" : "latin1").decode(b).trim(); // UTF8String, Printable, IA5, Teletex
}

function time(n: Node | undefined): Date | null {
  if (!n) return null;
  const s = new TextDecoder().decode(body(n));
  // UTCTime (0x17) — год двумя цифрами, GeneralizedTime — четырьмя
  const m = s.match(n.tag === 0x17 ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?/ : /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?/);
  if (!m) return null;
  let y = +m[1];
  if (n.tag === 0x17) y += y < 50 ? 2000 : 1900;
  return new Date(Date.UTC(y, +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)));
}

/** Имя из Name сертификата: CN, организация, e-mail. */
function name(n: Node | undefined) {
  const map: Record<string, string> = {};
  for (const rdn of n?.kids ?? []) for (const atv of rdn.kids ?? []) map[oid(kid(atv, 0))] ??= text(kid(atv, 1));
  const person = map["2.5.4.3"] || [map["2.5.4.4"], map["2.5.4.42"]].filter(Boolean).join(" ");
  return { person, org: map["2.5.4.10"] ?? "", email: map["1.2.840.113549.1.9.1"] ?? "" };
}

const HASH: Record<string, string> = {
  "1.3.14.3.2.26": "SHA-1", "2.16.840.1.101.3.4.2.1": "SHA-256", "2.16.840.1.101.3.4.2.2": "SHA-384", "2.16.840.1.101.3.4.2.3": "SHA-512",
  "1.2.840.113549.1.1.5": "SHA-1", "1.2.840.113549.1.1.11": "SHA-256", "1.2.840.113549.1.1.12": "SHA-384", "1.2.840.113549.1.1.13": "SHA-512",
  "1.2.840.10045.4.1": "SHA-1", "1.2.840.10045.4.3.2": "SHA-256", "1.2.840.10045.4.3.3": "SHA-384", "1.2.840.10045.4.3.4": "SHA-512",
};
const GOST = /^1\.2\.643\./;
const CURVE: Record<string, string> = { "1.2.840.10045.3.1.7": "P-256", "1.3.132.0.34": "P-384", "1.3.132.0.35": "P-521" };

// ---------- Результат ----------
/** Ответ системы о подписи (platform.ts verifySignature). */
type Verdict = { signature: "ok" | "bad" | "unsupported"; trust: "" | "trusted" | "untrusted_root" | "partial" | "expired" | "revoked" | "bad"; revocation_unknown: boolean };
export type NativeCheck = (sig: Uint8Array, data: Uint8Array, at: Date | null) => Promise<Verdict | null>;
export type SigCheck = {
  field: string;
  signer: string;
  org: string;
  email: string;
  issuer: string;
  /** время подписи: из самой подписи (signingTime) или из словаря /M */
  signedAt: Date | null;
  reason: string;
  location: string;
  algorithm: string;
  gost: boolean;
  /** ok — подписанные байты не изменены; bad — изменены; unknown — проверить нечем (ГОСТ) */
  integrity: "ok" | "bad" | "unknown";
  /** ok — подпись сделана ключом из сертификата; bad — нет; unknown — алгоритм не поддерживается */
  signature: "ok" | "bad" | "unknown";
  /** подпись покрывает файл до конца (после подписи ничего не дописано) */
  wholeFile: boolean;
  /** сертификат действовал в момент подписи */
  certValid: boolean | null;
  selfSigned: boolean;
  timestamp: boolean;
  /** доверие к сертификату по хранилищу Windows; пусто — не проверялось */
  trust: Verdict["trust"];
  revocationUnknown: boolean;
  error?: string;
};

const str = (o: PDFObject | undefined) => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : "");

/**
 * Есть ли в файле подпись — без разбора всего документа: словарь подписи не может лежать в сжатом потоке
 * объектов (его /ByteRange указывает на байты самого файла), поэтому слово /ByteRange видно прямо в байтах.
 */
export function mayHaveSignature(bytes: Uint8Array) {
  const key = [47, 66, 121, 116, 101, 82, 97, 110, 103, 101]; // «/ByteRange»
  for (let i = bytes.indexOf(47); i >= 0 && i <= bytes.length - key.length; i = bytes.indexOf(47, i + 1)) {
    let k = 1;
    while (k < key.length && bytes[i + k] === key[k]) k++;
    if (k === key.length) return true;
  }
  return false;
}

function signatureDicts(pdf: PDFDocument) {
  const out: { field: string; v: PDFDict }[] = [];
  const acro = pdf.catalog.lookup(PDFName.of("AcroForm"));
  if (!(acro instanceof PDFDict)) return out;
  const walk = (fields: PDFArray | undefined, prefix: string) => {
    for (const ref of fields?.asArray() ?? []) {
      const f = pdf.context.lookup(ref);
      if (!(f instanceof PDFDict)) continue;
      const t = str(f.lookup(PDFName.of("T")));
      const full = prefix && t ? `${prefix}.${t}` : t || prefix;
      const v = f.lookup(PDFName.of("V"));
      if (String(f.lookup(PDFName.of("FT")) ?? "") === "/Sig" && v instanceof PDFDict) out.push({ field: full, v });
      const kids = f.lookup(PDFName.of("Kids"));
      if (kids instanceof PDFArray) walk(kids, full);
    }
  };
  const fields = acro.lookup(PDFName.of("Fields"));
  walk(fields instanceof PDFArray ? fields : undefined, "");
  return out;
}

/** Даты PDF «D:20261221153000+05'00'». */
function pdfDate(s: string): Date | null {
  const m = s.match(/D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Z+-])?(\d{2})?'?(\d{2})?/);
  if (!m) return null;
  const utc = Date.UTC(+m[1], +(m[2] ?? 1) - 1, +(m[3] ?? 1), +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  const off = m[7] === "+" || m[7] === "-" ? (m[7] === "+" ? 1 : -1) * (+(m[8] ?? 0) * 60 + +(m[9] ?? 0)) : 0;
  return new Date(utc - off * 60000);
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Проверка всех подписей. bytes — файл как есть на диске (а не пересохранённый). */
export async function checkSignatures(bytes: Uint8Array, native: NativeCheck = async () => null): Promise<SigCheck[]> {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
  const out: SigCheck[] = [];
  for (const { field, v } of signatureDicts(pdf)) {
    const r: SigCheck = {
      field, signer: str(v.lookup(PDFName.of("Name"))), org: "", email: "", issuer: "", signedAt: pdfDate(str(v.lookup(PDFName.of("M")))),
      reason: str(v.lookup(PDFName.of("Reason"))), location: str(v.lookup(PDFName.of("Location"))), algorithm: "", gost: false,
      integrity: "unknown", signature: "unknown", wholeFile: false, certValid: null, selfSigned: false, timestamp: false, trust: "", revocationUnknown: false,
    };
    out.push(r);
    try {
      const br = v.lookup(PDFName.of("ByteRange"));
      const contents = v.lookup(PDFName.of("Contents"));
      if (!(br instanceof PDFArray) || !(contents instanceof PDFHexString || contents instanceof PDFString)) throw new Error("нет данных подписи");
      const [a, b, c, d] = br.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : 0));
      if (c + d > bytes.length || a + b > c) throw new Error("диапазон подписи вне файла");
      r.wholeFile = c + d === bytes.length;
      const signed = new Uint8Array(b + d);
      signed.set(bytes.subarray(a, a + b));
      signed.set(bytes.subarray(c, c + d), b);
      const der = contents.asBytes();
      await verifyCms(der, signed, r);
      const n = await native(der.subarray(0, outerEnd(der)), signed, r.signedAt).catch(() => null);
      if (n) {
        r.trust = n.trust;
        r.revocationUnknown = n.revocation_unknown;
        // что веб-часть проверить не смогла (ГОСТ), берём у системы; «не сходится» от любой из двух — не сходится
        if (n.signature === "bad") r.signature = "bad";
        else if (n.signature === "ok" && r.signature === "unknown") r.signature = "ok";
        if (r.gost && n.signature !== "unsupported") r.integrity = n.signature;
      }
    } catch (e) {
      r.error = (e as Error).message;
    }
  }
  return out;
}

async function verifyCms(der: Uint8Array, signed: Uint8Array, r: SigCheck) {
  // место под подпись в файле с запасом и добито нулями — разбираем только саму структуру
  const top = parse(der, 0, Math.min(der.length, outerEnd(der)))[0];
  if (oid(kid(top, 0)) !== "1.2.840.113549.1.7.2") throw new Error("это не подпись CMS");
  const sd = kid(kid(top, 1), 0)!; // [0] → SignedData
  const parts = sd.kids ?? [];
  const certSet = parts.find((n) => n.tag === 0xa0);
  const signerInfo = kid(parts.at(-1), 0); // SignerInfos — последний SET
  if (!signerInfo) throw new Error("в подписи нет подписанта");
  const si = signerInfo.kids ?? [];
  const sid = si[1];
  const digestOid = oid(kid(si[2], 0));
  const signedAttrs = si.find((n) => n.tag === 0xa0);
  const sigAlgIdx = si.indexOf(signedAttrs!) >= 0 ? si.indexOf(signedAttrs!) + 1 : 3;
  const sigAlg = oid(kid(si[sigAlgIdx], 0));
  const sigValue = body(si[sigAlgIdx + 1]);
  r.timestamp = si.some((n) => n.tag === 0xa1 && (n.kids ?? []).some((a) => oid(kid(a, 0)) === "1.2.840.113549.1.9.16.2.14"));
  r.gost = GOST.test(digestOid) || GOST.test(sigAlg);

  // сертификат подписанта: по серийному номеру из sid (issuerAndSerialNumber), иначе первый
  const certs = (certSet?.kids ?? []).filter((n) => n.tag === 0x30);
  const serialOf = (c: Node) => { const tbs = kid(c, 0)!; const k = tbs.kids![0].tag === 0xa0 ? 1 : 0; return body(tbs.kids![k]); };
  const wanted = sid?.tag === 0x30 ? body(kid(sid, 1)!) : null;
  const cert = certs.find((c) => wanted && sameBytes(serialOf(c), wanted)) ?? certs[0];
  let validity: (Date | null)[] = [];
  if (cert) {
    const tbs = kid(cert, 0)!.kids!;
    const k = tbs[0].tag === 0xa0 ? 1 : 0; // версия
    const issuer = name(tbs[k + 2]), subject = name(tbs[k + 4]);
    r.signer = subject.person || r.signer;
    r.org = subject.org;
    r.email = subject.email;
    r.issuer = issuer.person || issuer.org;
    r.selfSigned = sameBytes(whole(tbs[k + 2]), whole(tbs[k + 4]));
    validity = [time(kid(tbs[k + 3], 0)), time(kid(tbs[k + 3], 1))];
  }

  // подписанные атрибуты: хэш документа и время подписи
  let digest: Uint8Array | null = null;
  for (const attr of signedAttrs?.kids ?? []) {
    const id = oid(kid(attr, 0));
    const value = kid(kid(attr, 1), 0);
    if (id === "1.2.840.113549.1.9.4" && value) digest = body(value);
    if (id === "1.2.840.113549.1.9.5" && value) r.signedAt = time(value) ?? r.signedAt;
  }
  // срок сертификата — на время подписи (из самой подписи, иначе из словаря PDF)
  const [from, to] = validity, at = r.signedAt ?? new Date();
  if (from && to) r.certValid = at >= from && at <= to;
  const hash = HASH[digestOid];
  r.algorithm = r.gost ? "ГОСТ Р 34.10/34.11" : `${hash ?? digestOid}${sigAlg.startsWith("1.2.840.10045") ? " / ECDSA" : sigAlg === "1.2.840.113549.1.1.10" ? " / RSA-PSS" : " / RSA"}`;
  if (r.gost || !hash || !crypto.subtle) return; // проверить нечем (crypto.subtle нет на сайте без https)

  const actual = new Uint8Array(await crypto.subtle.digest(hash, signed as BufferSource));
  if (signedAttrs) r.integrity = digest && sameBytes(actual, digest) ? "ok" : "bad";
  if (!cert) return;
  // подписан DER атрибутов с тегом SET (в подписи они записаны как [0])
  const data = signedAttrs ? Uint8Array.from(whole(signedAttrs), (x, i) => (i === 0 ? 0x31 : x)) : signed;
  const tbs = kid(cert, 0)!.kids!;
  const spki = tbs[tbs[0].tag === 0xa0 ? 6 : 5];
  const keyAlg = oid(kid(kid(spki, 0), 0));
  try {
    let ok: boolean;
    if (keyAlg === "1.2.840.10045.2.1") {
      const namedCurve = CURVE[oid(kid(kid(spki, 0), 1))];
      if (!namedCurve) return;
      const key = await crypto.subtle.importKey("spki", whole(spki) as BufferSource, { name: "ECDSA", namedCurve }, false, ["verify"]);
      ok = await crypto.subtle.verify({ name: "ECDSA", hash }, key, ecdsaRaw(sigValue, namedCurve) as BufferSource, data as BufferSource);
    } else if (sigAlg === "1.2.840.113549.1.1.10") {
      const key = await crypto.subtle.importKey("spki", whole(spki) as BufferSource, { name: "RSA-PSS", hash }, false, ["verify"]);
      ok = await crypto.subtle.verify({ name: "RSA-PSS", saltLength: { "SHA-1": 20, "SHA-256": 32, "SHA-384": 48, "SHA-512": 64 }[hash] ?? 32 }, key, sigValue as BufferSource, data as BufferSource);
    } else {
      const key = await crypto.subtle.importKey("spki", whole(spki) as BufferSource, { name: "RSASSA-PKCS1-v1_5", hash }, false, ["verify"]);
      ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigValue as BufferSource, data as BufferSource);
    }
    r.signature = ok ? "ok" : "bad";
    if (!signedAttrs) r.integrity = r.signature; // без атрибутов подписан сам документ
  } catch {
    r.signature = "unknown";
  }
}

/** Подпись ECDSA в DER (r, s) → «сырые» r‖s, как ждёт WebCrypto. */
function ecdsaRaw(der: Uint8Array, curve: string) {
  const size = curve === "P-256" ? 32 : curve === "P-384" ? 48 : 66;
  const seq = parse(der)[0];
  const out = new Uint8Array(size * 2);
  [kid(seq, 0)!, kid(seq, 1)!].forEach((n, i) => {
    let v = body(n);
    while (v.length > size && v[0] === 0) v = v.subarray(1);
    out.set(v, i * size + size - v.length);
  });
  return out;
}
