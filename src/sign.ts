// Подписание PDF электронной подписью. Документ не переписывается: поле подписи и отметка дописываются в конец
// файла (incremental update), поэтому прежние подписи остаются верными. Подпись считается над всем файлом, кроме
// места под саму подпись (/ByteRange). Саму подпись (CMS) делает Windows — см. src-tauri/src/sigsign.rs.
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, rgb, type PDFObject } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { fontBytes, type FontLoader } from "./fonts";
import type { Rect } from "./textgeom";

export type Cert = { id: string; name: string; org: string; issuer: string; serial: string; from: number; to: number; gost: boolean };
export type Signer = (data: Uint8Array) => Promise<Uint8Array>;
/** Отметка о подписи на странице (номер с 0) в прямоугольнике. */
export type Mark = { page: number; rect: Rect };

const SPACE = 24576; // байт под подпись: с промежуточными сертификатами ГОСТ бывает 6–12 КБ
const N = PDFName.of;
const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const day = (t: number) => new Date(t).toLocaleDateString("ru-RU");

/** Прежняя таблица объектов: где она, какого вида и сколько номеров занято (служебные объекты pdf-lib не считает). */
function lastTable(src: Uint8Array) {
  const latin1 = new TextDecoder("latin1"), prev = +(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(latin1.decode(src.subarray(-2048)))?.[1] ?? NaN);
  if (!(prev >= 0 && prev < src.length)) throw new Error("файл повреждён: нет таблицы объектов");
  const classic = /^\s*xref/.test(latin1.decode(src.subarray(prev, prev + 12)));
  const from = classic ? find(src, "trailer", prev) : prev, size = +(/\/Size\s+(\d+)/.exec(latin1.decode(src.subarray(from, from + 4096)))?.[1] ?? NaN);
  if (!(size > 0)) throw new Error("файл повреждён: нет размера таблицы объектов");
  return { prev, classic, size };
}

/** Записывает изменённые и новые объекты в конец исходных байтов. */
function append(src: Uint8Array, pdf: PDFDocument, changed: Set<string>, first: number, { prev, classic }: ReturnType<typeof lastTable>) {
  const parts: Uint8Array[] = [src, latin("\n")], ctx = pdf.context;
  let pos = src.length + 1;
  const put = (b: Uint8Array) => { parts.push(b); pos += b.length; };
  const at = new Map<number, [number, number]>(); // номер объекта → место в файле, поколение
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (ref.objectNumber < first && !changed.has(ref.toString())) continue;
    at.set(ref.objectNumber, [pos, ref.generationNumber]);
    put(latin(`${ref.objectNumber} ${ref.generationNumber} obj\n`));
    const b = new Uint8Array(obj.sizeInBytes());
    obj.copyBytesInto(b, 0);
    put(b);
    put(latin("\nendobj\n"));
  }
  // прежняя таблица: обычная или потоком — новую пишем того же вида
  const size = ctx.largestObjectNumber + (classic ? 1 : 2), t = ctx.trailerInfo;
  const extra = `/Root ${t.Root} ${t.Info instanceof PDFRef ? `/Info ${t.Info} ` : ""}${t.ID ? `/ID ${t.ID} ` : ""}/Prev ${prev}`;
  const start = pos;
  if (!classic) at.set(size - 1, [pos, 0]);
  const nums = [...at.keys()].sort((a, b) => a - b), runs: number[][] = [];
  for (const n of nums) { const r = runs[runs.length - 1]; if (r && r[r.length - 1] === n - 1) r.push(n); else runs.push([n]); }
  if (classic) {
    put(latin(`xref\n${runs.map((r) => `${r[0]} ${r.length}\n${r.map((n) => `${String(at.get(n)![0]).padStart(10, "0")} ${String(at.get(n)![1]).padStart(5, "0")} n \n`).join("")}`).join("")}trailer\n<< /Size ${size} ${extra} >>\n`));
  } else {
    const data = new Uint8Array(nums.length * 7), dv = new DataView(data.buffer);
    nums.forEach((n, i) => { data[i * 7] = 1; dv.setUint32(i * 7 + 1, at.get(n)![0]); dv.setUint16(i * 7 + 5, at.get(n)![1]); });
    put(latin(`${size - 1} 0 obj\n<< /Type /XRef /Size ${size} /W [1 4 2] /Index [${runs.map((r) => `${r[0]} ${r.length}`).join(" ")}] ${extra} /Length ${data.length} >>\nstream\n`));
    put(data);
    put(latin("\nendstream\nendobj\n"));
  }
  put(latin(`startxref\n${start}\n%%EOF\n`));
  const out = new Uint8Array(pos);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const find = (d: Uint8Array, what: string, from: number) => {
  const w = latin(what);
  outer: for (let i = from; i <= d.length - w.length; i++) { for (let k = 0; k < w.length; k++) if (d[i + k] !== w[k]) continue outer; return i; }
  return -1;
};

/** Подписывает PDF: подпись внутри файла. mark — видимая отметка на странице. */
export async function signPdf(src: Uint8Array, cert: Cert, sign: Signer, o: { reason?: string; mark?: Mark; load: FontLoader }) {
  const pdf = await PDFDocument.load(src, { updateMetadata: false });
  if (pdf.isEncrypted) throw new Error("файл защищён паролем — подписать нельзя");
  const ctx = pdf.context, table = lastTable(src);
  ctx.largestObjectNumber = Math.max(ctx.largestObjectNumber, table.size - 1);
  const first = ctx.largestObjectNumber + 1, changed = new Set<string>();
  /** Объект, который меняем: сам, если он отдельный, иначе — его хозяин. */
  const touch = (holder: PDFDict, holderRef: PDFRef, key: string, make: () => PDFObject) => {
    const raw = holder.get(N(key));
    if (raw instanceof PDFRef) { changed.add(raw.toString()); return ctx.lookup(raw)!; }
    changed.add(holderRef.toString());
    if (raw) return raw;
    const fresh = make();
    holder.set(N(key), fresh);
    return fresh;
  };
  const page = pdf.getPage(o.mark?.page ?? 0), rootRef = ctx.trailerInfo.Root as PDFRef;
  const sig = ctx.register(ctx.obj({
    Type: "Sig", Filter: "Adobe.PPKLite", SubFilter: "adbe.pkcs7.detached",
    ByteRange: [0, 1111111111, 2222222222, 3333333333],
    Contents: PDFHexString.of("0".repeat(SPACE * 2)),
    Name: PDFHexString.fromText(cert.name), M: PDFString.fromDate(new Date()),
    ...(o.reason ? { Reason: PDFHexString.fromText(o.reason) } : {}),
  }));
  const acro = touch(pdf.catalog, rootRef, "AcroForm", () => ctx.obj({ Fields: [] })) as PDFDict;
  const acroRef = pdf.catalog.get(N("AcroForm")), acroHome = acroRef instanceof PDFRef ? acroRef : rootRef;
  const fields = touch(acro, acroHome, "Fields", () => ctx.obj([])) as PDFArray;
  acro.set(N("SigFlags"), PDFNumber.of(3));
  changed.add(acroHome.toString());
  const names = new Set(fields.asArray().map((r) => { const f = ctx.lookup(r), t = f instanceof PDFDict ? f.lookup(N("T")) : undefined; return t instanceof PDFHexString || t instanceof PDFString ? t.decodeText() : ""; }));
  let k = 1;
  while (names.has(`Подпись${k}`)) k++;
  const widget = ctx.obj({ Type: "Annot", Subtype: "Widget", FT: "Sig", T: PDFHexString.fromText(`Подпись${k}`), V: sig, Rect: o.mark ? [...o.mark.rect] : [0, 0, 0, 0], F: 132, P: page.ref }) as PDFDict;
  if (o.mark) widget.set(N("AP"), ctx.obj({ N: await appearance(pdf, cert, o.mark.rect, o.load) }));
  const wRef = ctx.register(widget);
  fields.push(wRef);
  (touch(page.node, page.ref, "Annots", () => ctx.obj([])) as PDFArray).push(wRef);
  await pdf.flush();

  const out = append(src, pdf, changed, first, table);
  const br = find(out, "/ByteRange [", src.length), hole = find(out, "<" + "0".repeat(64), src.length);
  const old = "/ByteRange [ 0 1111111111 2222222222 3333333333 ]";
  if (br < 0 || hole < 0 || new TextDecoder("latin1").decode(out.subarray(br, br + old.length)) !== old) throw new Error("не нашёл место под подпись");
  const end = hole + SPACE * 2 + 2;
  out.set(latin(`/ByteRange [0 ${hole} ${end} ${out.length - end}]`.padEnd(old.length)), br);
  const data = new Uint8Array(out.length - (end - hole));
  data.set(out.subarray(0, hole));
  data.set(out.subarray(end), hole);
  const cms = await sign(data);
  if (cms.length > SPACE) throw new Error("подпись слишком большая");
  out.set(latin(Array.from(cms, (b) => b.toString(16).padStart(2, "0")).join("")), hole + 1);
  return out;
}

const BLUE = rgb(0.21, 0.31, 0.78);
/** Отметка привычного вида: «Документ подписан электронной подписью», владелец, сертификат, срок. */
async function appearance(pdf: PDFDocument, c: Cert, r: Rect, load: FontLoader): Promise<PDFRef> {
  pdf.registerFontkit(fontkit);
  const [w, h] = [r[2] - r[0], r[3] - r[1]], u = h / 72;
  const lines = [`Сертификат: ${c.serial}`, `Владелец: ${c.name}`, ...(c.org && c.org !== c.name ? [c.org] : []), `Действителен: с ${day(c.from)} по ${day(c.to)}`, `Подписано: ${new Date().toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" })}`];
  const title = "ДОКУМЕНТ ПОДПИСАН ЭЛЕКТРОННОЙ ПОДПИСЬЮ";
  const bold = await pdf.embedFont(await fontBytes({ family: "Arial", bold: true, italic: false }, load, title), { subset: true });
  const font = await pdf.embedFont(await fontBytes({ family: "Arial", bold: false, italic: false }, load, lines.join("")), { subset: true });
  const ops: string[] = [];
  const col = `${BLUE.red} ${BLUE.green} ${BLUE.blue}`;
  ops.push(`q ${col} RG 1 w 0.5 0.5 ${w - 1} ${h - 1} re S Q`);
  const put = (f: typeof font, name: string, s: string, size: number, x: number, y: number) => {
    let z = size;
    while (z > 3 && f.widthOfTextAtSize(s, z) > w - 12 * u) z -= 0.25;
    ops.push(`BT ${col} rg /${name} ${z} Tf ${x} ${y} Td ${f.encodeText(s)} Tj ET`);
  };
  put(bold, "B", title, 7.4 * u, 6 * u, h - 12 * u);
  const step = Math.min(11, 50 / lines.length) * u;
  lines.forEach((s, i) => put(font, "F", s, 7 * u, 6 * u, h - 25 * u - i * step));
  return pdf.context.register(pdf.context.flateStream(ops.join("\n"), { Type: "XObject", Subtype: "Form", BBox: [0, 0, w, h], Resources: { Font: { B: bold.ref, F: font.ref } } }));
}

/** Свободное место для отметки: снизу вверх, справа налево по картинке страницы; занято всё — правый нижний угол. */
export function freeSpot(canvas: HTMLCanvasElement, w: number, h: number, k: number): [number, number] {
  const d = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height), [W, H] = [canvas.width, canvas.height];
  // суммы тёмных точек: проверка любого прямоугольника — четыре сложения
  const s = new Uint32Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) for (let x = 0, row = 0; x < W; x++) { const i = (y * W + x) * 4; if (d.data[i] + d.data[i + 1] + d.data[i + 2] < 690) row++; s[(y + 1) * (W + 1) + x + 1] = s[y * (W + 1) + x + 1] + row; }
  const [bw, bh, m] = [Math.round(w * k), Math.round(h * k), Math.round(28 * k)];
  for (let y = H - m - bh; y >= m; y -= 4) for (let x = W - m - bw; x >= m; x -= 8) {
    const [a, b, c, e] = [Math.max(0, x - 6), Math.max(0, y - 6), Math.min(W, x + bw + 6), Math.min(H, y + bh + 6)];
    if (s[e * (W + 1) + c] - s[b * (W + 1) + c] - s[e * (W + 1) + a] + s[b * (W + 1) + a] === 0) return [x / k, y / k];
  }
  return [(W - m - bw) / k, (H - m - bh) / k];
}
