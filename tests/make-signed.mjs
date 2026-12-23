// Подписанные PDF для проверки электронной подписи: node tests/make-signed.mjs (нужен openssl в PATH).
// Делает tests/fixtures/signed.pdf (RSA, SHA-256) и signed-ec.pdf (ECDSA P-256) — самоподписанные сертификаты
// с русским именем. Файлы лежат в git, так что openssl нужен только чтобы сделать их заново.
import { PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString, StandardFonts } from "pdf-lib";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SIG_SPACE = 8192; // байт под подпись (в файле — вдвое больше: шестнадцатеричная запись)
const dir = mkdtempSync(join(tmpdir(), "lumen-sign-"));

async function make(out, keyArgs, cn) {
  const key = join(dir, "key.pem"), cert = join(dir, "cert.pem"), data = join(dir, "data.bin"), sig = join(dir, "sig.der");
  // имя — через файл настроек: в аргументах командной строки Windows кириллицу искажает
  const conf = join(dir, "req.cnf");
  writeFileSync(conf, `[req]
prompt = no
utf8 = yes
string_mask = utf8only
distinguished_name = dn
[dn]
CN = ${cn}
O = ООО Пример
`);
  execFileSync("openssl", ["req", "-x509", ...keyArgs, "-nodes", "-keyout", key, "-out", cert, "-days", "3650", "-config", conf], { stdio: "pipe" });

  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  page.drawText("Signed document / Dokument podpisan", { x: 72, y: 760, size: 18, font: await pdf.embedFont(StandardFonts.Helvetica) });
  const ctx = pdf.context;
  // место под подпись: /ByteRange с запасом цифр и /Contents из нулей — заполним после записи
  const v = ctx.obj({
    Type: "Sig", Filter: "Adobe.PPKLite", SubFilter: "adbe.pkcs7.detached",
    ByteRange: [0, 1111111111, 2222222222, 3333333333],
    Contents: PDFHexString.of("0".repeat(SIG_SPACE * 2)),
    Name: PDFHexString.fromText(cn), Reason: PDFHexString.fromText("Согласовано"), M: PDFString.fromDate(new Date("2026-12-21T10:00:00Z")),
  });
  const vRef = ctx.register(v);
  const widget = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Widget", FT: "Sig", T: PDFHexString.fromText("Подпись1"), V: vRef, Rect: [0, 0, 0, 0], F: 132, P: page.ref }));
  page.node.set(PDFName.of("Annots"), ctx.obj([widget]));
  pdf.catalog.set(PDFName.of("AcroForm"), ctx.obj({ Fields: [widget], SigFlags: PDFNumber.of(3) }));
  let bytes = await pdf.save({ useObjectStreams: false });

  const text = Buffer.from(bytes).toString("latin1");
  const placeholder = text.match(/\/ByteRange \[ ?0 1111111111 2222222222 3333333333 ?\]/);
  if (!placeholder) throw new Error("нет места под /ByteRange");
  const br = placeholder.index;
  const start = text.indexOf("<" + "0".repeat(64));
  const end = start + 2 + SIG_SPACE * 2;
  const range = [0, start, end, bytes.length - end];
  const brText = `/ByteRange [${range.join(" ")}]`.padEnd(placeholder[0].length, " ");
  bytes = Buffer.concat([Buffer.from(bytes.subarray(0, br)), Buffer.from(brText, "latin1"), Buffer.from(bytes.subarray(br + brText.length))]);
  writeFileSync(data, Buffer.concat([bytes.subarray(0, start), bytes.subarray(end)]));
  execFileSync("openssl", ["cms", "-sign", "-binary", "-in", data, "-signer", cert, "-inkey", key, "-outform", "DER", "-out", sig, "-md", "sha256", "-nosmimecap"], { stdio: "pipe" });
  const hex = readFileSync(sig).toString("hex").padEnd(SIG_SPACE * 2, "0");
  if (hex.length > SIG_SPACE * 2) throw new Error("подпись не влезла");
  bytes.write(hex, start + 1, "latin1");
  writeFileSync(new URL(`./fixtures/${out}`, import.meta.url), bytes);
  console.log(`${out}: ${bytes.length} байт`);
}

try {
  await make("signed.pdf", ["-newkey", "rsa:2048"], "Иванов Иван Иванович");
  await make("signed-ec.pdf", ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"], "Петрова Анна");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
