// PDF/A-2b — формат для долгого хранения (ISO 19005-2): файл открывается одинаково на любом компьютере и через
// годы. Для этого внутри должны быть все шрифты и описание цвета, а скриптов, вложений и ссылок на внешние данные
// быть не должно. Правила сверены с валидатором veraPDF (tests/pdfa.mjs).
import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream, type PDFObject } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { cleanSave, hasDigitalSignature } from "./clean";
import { familyFor, fontBytes, type FontLoader } from "./fonts";

const N = PDFName.of;
const name = (o: PDFObject | undefined) => (o instanceof PDFName ? o.asString().slice(1) : "");
const num = (o: PDFObject | undefined) => (o instanceof PDFNumber ? o.asNumber() : 0);

/** WinAnsi: коды 128–159 (остальные совпадают с Unicode). */
const WIN = "\u20ac\u2022\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u2022\u017d\u2022\u2022\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u2022\u017e\u0178";
const winAnsi = (c: number) => (c >= 128 && c < 160 ? WIN.charCodeAt(c - 128) : c);

type Simple = { dict: PDFDict; base: string };
/** Шрифты страницы: и вложенных форм, и пометок. */
function fontsOf(pdf: PDFDocument, roots: (PDFObject | undefined)[]) {
  const out = new Set<PDFDict>(), seen = new Set<PDFObject>();
  const visit = (o: PDFObject | undefined, depth: number) => {
    const v = o instanceof PDFRef ? pdf.context.lookup(o) : o;
    if (!v || seen.has(v) || depth > 14) return;
    seen.add(v);
    const d = v instanceof PDFStream ? v.dict : v;
    if (d instanceof PDFArray) { for (const x of d.asArray()) visit(x, depth + 1); return; }
    if (!(d instanceof PDFDict)) return;
    if (name(d.lookup(N("Type"))) === "Font" && d.has(N("Subtype"))) out.add(d);
    for (const [k, x] of d.entries()) if (!["/Parent", "/P", "/Dest", "/A", "/StructParent", "/Popup", "/IRT"].includes(k.asString())) visit(x, depth + 1);
  };
  for (const r of roots) visit(r, 0);
  return out;
}
const embedded = (pdf: PDFDocument, f: PDFDict): boolean => {
  const sub = name(f.lookup(N("Subtype")));
  if (sub === "Type3") return true;
  const kids = f.lookup(N("DescendantFonts")), d = sub === "Type0" && kids instanceof PDFArray ? kids.lookup(0) : f;
  const desc = d instanceof PDFDict ? d.lookup(N("FontDescriptor")) : undefined;
  return desc instanceof PDFDict && ["FontFile", "FontFile2", "FontFile3"].some((k) => desc.has(N(k)));
};
/** Простой шрифт с обычной латинской кодировкой можно вложить заново; остальные — нет. */
const canEmbed = (f: PDFDict) => {
  if (!["Type1", "TrueType"].includes(name(f.lookup(N("Subtype")))) || /symbol|dingbat|webdings|wingdings/i.test(name(f.lookup(N("BaseFont"))))) return false;
  const enc = f.lookup(N("Encoding"));
  return enc instanceof PDFDict ? !enc.has(N("Differences")) : !enc || /WinAnsi|Standard|MacRoman/.test(name(enc));
};

/** Страницы (с 1), у которых шрифта нет в файле и вложить похожий нельзя: их сохраняем картинкой с распознанным текстом. */
export async function pagesToRaster(bytes: Uint8Array): Promise<number[]> {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  return pdf.getPages().flatMap((p, i) => {
    const roots: (PDFObject | undefined)[] = [p.node.Resources()];
    for (const r of p.node.Annots()?.asArray() ?? []) { const a = pdf.context.lookup(r); if (a instanceof PDFDict) roots.push(a.lookup(N("AP"))); }
    return [...fontsOf(pdf, roots)].some((f) => !embedded(pdf, f) && !canEmbed(f)) ? i + 1 : [];
  });
}

/** Профиль sRGB (ICC v2, матрица и кривая) — собираем сами: 600 байт вместо чужого файла. */
function srgb(): Uint8Array {
  const s15 = (v: number) => Math.round(v * 65536);
  const tag = (type: string, n: number, fill: (d: DataView) => void) => { const b = new Uint8Array(Math.ceil((8 + n) / 4) * 4); b.set(new TextEncoder().encode(type)); fill(new DataView(b.buffer)); return b; };
  const xyz = (x: number, y: number, z: number) => tag("XYZ ", 12, (d) => [x, y, z].forEach((v, i) => d.setInt32(8 + i * 4, s15(v))));
  const curve = tag("curv", 4 + 512, (d) => { d.setUint32(8, 256); for (let i = 0; i < 256; i++) { const v = i / 255; d.setUint16(12 + i * 2, Math.round((v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * 65535)); } });
  const title = "sRGB IEC61966-2.1";
  const desc = tag("desc", 4 + title.length + 1 + 4 + 4 + 2 + 1 + 67, (d) => { d.setUint32(8, title.length + 1); [...title].forEach((c, i) => d.setUint8(12 + i, c.charCodeAt(0))); });
  const text = tag("text", 14, (d) => [..."Public domain"].forEach((c, i) => d.setUint8(8 + i, c.charCodeAt(0))));
  const tags: [string, Uint8Array][] = [["desc", desc], ["cprt", text], ["wtpt", xyz(0.9505, 1, 1.0891)], ["rXYZ", xyz(0.4361, 0.2225, 0.0139)], ["gXYZ", xyz(0.3851, 0.7169, 0.0971)], ["bXYZ", xyz(0.1431, 0.0606, 0.7139)], ["rTRC", curve], ["gTRC", curve], ["bTRC", curve]];
  const at = new Map<Uint8Array, number>();
  let size = 128 + 4 + tags.length * 12;
  for (const [, b] of tags) if (!at.has(b)) { at.set(b, size); size += b.length; }
  const out = new Uint8Array(size), d = new DataView(out.buffer), put = (s: string, o: number) => out.set(new TextEncoder().encode(s), o);
  d.setUint32(0, size); d.setUint32(8, 0x02100000);
  put("mntrRGB XYZ ", 12); [2026, 1, 1, 0, 0, 0].forEach((v, i) => d.setUint16(24 + i * 2, v)); put("acsp", 36);
  [0.9642, 1, 0.8249].forEach((v, i) => d.setInt32(68 + i * 4, s15(v)));
  d.setUint32(128, tags.length);
  tags.forEach(([sig, b], i) => { put(sig, 132 + i * 12); d.setUint32(136 + i * 12, at.get(b)!); d.setUint32(140 + i * 12, b.length); });
  for (const [b, o] of at) out.set(b, o);
  return out;
}

const xml = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!).replace(/[^\t\n\r\x20-\ud7ff\ue000-\ufffd]/g, "");

export type Meta = { title?: string; author?: string; subject?: string; keywords?: string };
export const readMeta = async (bytes: Uint8Array): Promise<Meta> => {
  const p = await PDFDocument.load(bytes, { updateMetadata: false });
  const get = (f: () => string | undefined) => { try { return f()?.trim() || undefined; } catch { return undefined; } };
  return { title: get(() => p.getTitle()), author: get(() => p.getAuthor()), subject: get(() => p.getSubject()), keywords: get(() => p.getKeywords()) };
};

/** Переводит документ в PDF/A-2b. cmyk — профиль для цветов CMYK (файл лежит рядом с pdf.js). */
export async function toPdfA(bytes: Uint8Array, load: FontLoader, meta: Meta, cmyk: () => Promise<Uint8Array>): Promise<Uint8Array> {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false }), ctx = pdf.context, cat = pdf.catalog;
  if (pdf.isEncrypted) throw new Error("файл защищён паролем");
  if (hasDigitalSignature(pdf)) throw new Error("документ подписан: перевод в PDF/A сломает подпись. Сначала переведите, потом подписывайте");
  if (cat.has(N("AcroForm"))) {
    const form = cat.lookup(N("AcroForm"));
    if (form instanceof PDFDict) {
      form.delete(N("XFA")); form.delete(N("NeedAppearances"));
      // запасные шрифты полей, которые вложить нельзя, ничего не рисуют — убираем
      const dr = form.lookup(N("DR")), fonts = dr instanceof PDFDict ? dr.lookup(N("Font")) : undefined;
      if (fonts instanceof PDFDict) for (const [k] of fonts.entries()) { const f = fonts.lookup(k); if (f instanceof PDFDict && !embedded(pdf, f) && !canEmbed(f)) fonts.delete(k); }
    }
  }
  for (const k of ["OpenAction", "AA", "JavaScript", "Requirements", "Perms", "Legal", "Collection", "AF", "PieceInfo", "SpiderInfo", "Threads", "NeedsRendering"]) cat.delete(N(k));
  const names = cat.lookup(N("Names"));
  if (names instanceof PDFDict) for (const k of ["JavaScript", "EmbeddedFiles", "AlternatePresentations"]) names.delete(N(k));
  const oc = cat.lookup(N("OCProperties"));
  if (oc instanceof PDFDict) {
    const configs = [oc.lookup(N("D")), ...((oc.lookup(N("Configs")) as PDFArray | undefined)?.asArray().map((x) => ctx.lookup(x)) ?? [])];
    configs.forEach((c, i) => { if (c instanceof PDFDict) { c.delete(N("AS")); c.set(N("Name"), PDFHexString.fromText(`Слои ${i + 1}`)); c.delete(N("Order")); } });
  }

  // ---------- Шрифты ----------
  const made = new Map<string, { file: PDFRef; font: ReturnType<typeof fontkit.create> }>();
  const embed = async ({ dict, base }: Simple) => {
    const look = { family: familyFor(base, /times|serif|roman/i.test(base) && !/sans/i.test(base)), bold: /bold|black/i.test(base), italic: /italic|oblique/i.test(base) }, key = JSON.stringify(look);
    if (!made.has(key)) {
      const file = await fontBytes(look, load, "");
      made.set(key, { file: ctx.register(ctx.flateStream(file, { Length1: file.length })), font: fontkit.create(file) });
    }
    const { file, font } = made.get(key)!, k = 1000 / font.unitsPerEm;
    const widths = Array.from({ length: 224 }, (_, i) => Math.round(font.glyphForCodePoint(winAnsi(i + 32)).advanceWidth * k));
    const ps = (font.postscriptName || look.family).replace(/\s/g, "");
    const box = font.bbox;
    dict.set(N("Subtype"), N("TrueType")); dict.set(N("BaseFont"), N(ps));
    const mac = name(dict.lookup(N("Encoding"))) === "MacRomanEncoding";
    if (mac) throw new Error("кодировка шрифта Mac не поддерживается");
    dict.set(N("Encoding"), N("WinAnsiEncoding"));
    dict.set(N("FirstChar"), PDFNumber.of(32)); dict.set(N("LastChar"), PDFNumber.of(255)); dict.set(N("Widths"), ctx.obj(widths));
    dict.set(N("FontDescriptor"), ctx.register(ctx.obj({ Type: "FontDescriptor", FontName: ps, Flags: 32 + (look.italic ? 64 : 0), FontBBox: [box.minX * k, box.minY * k, box.maxX * k, box.maxY * k].map(Math.round), ItalicAngle: font.italicAngle || 0, Ascent: Math.round(font.ascent * k), Descent: Math.round(font.descent * k), CapHeight: Math.round((font.capHeight || font.ascent * 0.7) * k), StemV: look.bold ? 140 : 80, FontFile2: file })));
  };

  // ---------- Все объекты файла ----------
  let usesCmyk = false, cmykRef: PDFRef | undefined;
  const seen = new Set<PDFObject>(), simple: Simple[] = [], stack: PDFObject[] = [cat];
  const recode = new Map<string, PDFRawStream>();
  while (stack.length) {
    let o = stack.pop()!;
    if (o instanceof PDFRef) {
      const ref = o, v = ctx.lookup(ref);
      if (!v || seen.has(v)) continue;
      if (v instanceof PDFRawStream && /LZWDecode/.test(String(v.dict.lookup(N("Filter"))))) recode.set(ref.toString(), v);
      if (v instanceof PDFRawStream && recode.has(ref.toString())) { // LZW в PDF/A нельзя
        const d = v.dict.clone(ctx);
        d.delete(N("Filter")); d.delete(N("DecodeParms"));
        const fresh = ctx.flateStream(decodePDFRawStream(v).decode(), Object.fromEntries(d.entries().map(([k, x]) => [k.asString().slice(1), x])));
        ctx.assign(ref, fresh);
        o = fresh;
      } else o = v;
    }
    if (seen.has(o)) continue;
    seen.add(o);
    if (o instanceof PDFName && o === N("DeviceCMYK")) usesCmyk = true;
    if (o instanceof PDFArray) { stack.push(...o.asArray()); continue; }
    const d = o instanceof PDFStream ? o.dict : o;
    if (!(d instanceof PDFDict)) continue;
    const type = name(d.lookup(N("Type"))), sub = name(d.lookup(N("Subtype")));
    if (d !== cat) d.delete(N("Metadata"));
    d.delete(N("AA"));
    if (o instanceof PDFStream) {
      for (const k of ["F", "FFilter", "FDecodeParms"]) d.delete(N(k));
      if (sub === "Image") { for (const k of ["Alternates", "OPI"]) d.delete(N(k)); if (d.has(N("Interpolate"))) d.set(N("Interpolate"), PDFBool.False); }
      if (sub === "Form") for (const k of ["OPI", "PS", "Ref", "Subtype2"]) d.delete(N(k));
    }
    if (type === "ExtGState" || d.has(N("TR")) && d.has(N("OP"))) for (const k of ["TR", "TR2", "HTP", "HTO", "HT"]) d.delete(N(k));
    if (d.has(N("S")) && /^(JavaScript|Launch|Sound|Movie|ResetForm|ImportData|Hide|SetOCGState|Rendition|Trans|GoTo3DView)$/.test(name(d.lookup(N("S")))) && !d.has(N("K"))) { for (const [k] of d.entries()) d.delete(k); d.set(N("S"), N("Named")); d.set(N("N"), N("NextPage")); }
    if (type === "Font") {
      const desc = d.lookup(N("FontDescriptor"));
      if (desc instanceof PDFDict) { desc.delete(N("CIDSet")); desc.delete(N("CharSet")); }
      if (sub === "CIDFontType2" && !d.has(N("CIDToGIDMap"))) d.set(N("CIDToGIDMap"), N("Identity"));
      if (["Type1", "TrueType", "MMType1"].includes(sub) && !embedded(pdf, d)) simple.push({ dict: d, base: name(d.lookup(N("BaseFont"))) });
    }
    for (const [, v] of d.entries()) stack.push(v);
  }
  for (const f of simple) await embed(f);

  // ---------- Пометки ----------
  for (const page of pdf.getPages()) {
    const annots = page.node.Annots();
    if (annots) {
      const keep = annots.asArray().filter((r) => {
        const a = ctx.lookup(r);
        if (!(a instanceof PDFDict)) return false;
        const sub = name(a.lookup(N("Subtype"))), ap = a.lookup(N("AP"));
        if (/^(FileAttachment|Sound|Movie|Screen|3D|RichMedia|TrapNet)$/.test(sub)) return false;
        const flags = num(a.lookup(N("F")));
        if (flags & 2 && sub !== "Popup") return false; // скрытые пометки в архиве не допускаются
        if (sub !== "Popup") a.set(N("F"), PDFNumber.of((flags | 4 | (sub === "Text" ? 24 : 0)) & ~(1 | 2 | 32 | 256)));
        if (ap instanceof PDFDict) { ap.delete(N("D")); ap.delete(N("R")); }
        const r4 = a.lookup(N("Rect")), empty = r4 instanceof PDFArray && num(r4.lookup(0)) === num(r4.lookup(2)) && num(r4.lookup(1)) === num(r4.lookup(3));
        if (!(ap instanceof PDFDict) && !["Popup", "Link"].includes(sub) && !empty) { // вид пометки обязан быть в файле — рисуем сами
          const [x0, y0, x1, y1] = r4 instanceof PDFArray ? r4.asArray().map((v) => num(ctx.lookup(v) ?? v)) : [0, 0, 0, 0];
          const nums = (k: string) => { const v = a.lookup(N(k)); return v instanceof PDFArray ? v.asArray().map((x) => num(ctx.lookup(x) ?? x)) : []; };
          const [w, h, color] = [Math.abs(x1 - x0), Math.abs(y1 - y0), nums("C").length === 3 ? nums("C") : [1, 0.85, 0.2]], q = nums("QuadPoints");
          let draw = "";
          if (sub === "Text") draw = `${color.join(" ")} rg 0.3 G 0.8 w 1 1 ${w - 2} ${h - 2} re B ${[0.35, 0.55, 0.75].map((k) => `${w * 0.22} ${h * k} m ${w * 0.78} ${h * k} l`).join(" ")} S`;
          else for (let i = 0; i + 7 < q.length; i += 8) {
            const [l, r, b, t] = [Math.min(q[i], q[i + 4]) - x0, Math.max(q[i + 2], q[i + 6]) - x0, Math.min(q[i + 5], q[i + 7]) - y0, Math.max(q[i + 1], q[i + 3]) - y0];
            const y = sub === "StrikeOut" ? (b + t) / 2 : b + 1;
            draw += sub === "Highlight" ? `/M gs ${color.join(" ")} rg ${l} ${b} ${r - l} ${t - b} re f ` : `${color.join(" ")} RG 1 w ${l} ${y} m ${r} ${y} l S `;
          }
          a.set(N("AP"), ctx.obj({ N: ctx.register(ctx.stream(draw, { Type: "XObject", Subtype: "Form", BBox: [0, 0, w, h], Resources: { ExtGState: { M: { Type: "ExtGState", BM: "Multiply" } } } })) }));
        }
        return true;
      });
      page.node.set(N("Annots"), ctx.obj(keep));
    }
    page.node.delete(N("PieceInfo"));
    // цвета CMYK: явный профиль для страницы
    const text = contentText(pdf, page.node.Contents());
    if (usesCmyk || /(?:^|\s)[kK](?=\s|$)/.test(text)) {
      const res = (page.node.Resources() ?? ctx.obj({})).clone(ctx), cs = res.lookup(N("ColorSpace")), all = cs instanceof PDFDict ? cs.clone(ctx) : ctx.obj({});
      cmykRef ??= ctx.register(ctx.obj([N("ICCBased"), ctx.register(ctx.flateStream(await cmyk(), { N: 4 }))]));
      all.set(N("DefaultCMYK"), cmykRef);
      res.set(N("ColorSpace"), all);
      page.node.set(N("Resources"), res);
    }
  }

  // ---------- Цвет, описание, признак PDF/A ----------
  const icc = ctx.register(ctx.flateStream(srgb(), { N: 3 }));
  cat.set(N("OutputIntents"), ctx.obj([{ Type: "OutputIntent", S: "GTS_PDFA1", OutputConditionIdentifier: PDFString.of("sRGB IEC61966-2.1"), Info: PDFString.of("sRGB IEC61966-2.1"), DestOutputProfile: icc }]));
  const now = new Date(Math.floor(Date.now() / 1000) * 1000), iso = now.toISOString().replace(".000Z", "Z");
  ctx.trailerInfo.Info = ctx.register(ctx.obj({}));
  if (meta.title) pdf.setTitle(meta.title);
  if (meta.author) pdf.setAuthor(meta.author);
  if (meta.subject) pdf.setSubject(meta.subject);
  if (meta.keywords) pdf.setKeywords([meta.keywords]);
  pdf.setCreator("Lumen PDF"); pdf.setProducer("Lumen PDF"); pdf.setCreationDate(now); pdf.setModificationDate(now);
  const alt = (tag: string, v?: string) => (v ? `<dc:${tag}><rdf:Alt><rdf:li xml:lang="x-default">${xml(v)}</rdf:li></rdf:Alt></dc:${tag}>` : "");
  const packet = `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/">
<pdfaid:part>2</pdfaid:part><pdfaid:conformance>B</pdfaid:conformance>${alt("title", meta.title)}${meta.author ? `<dc:creator><rdf:Seq><rdf:li>${xml(meta.author)}</rdf:li></rdf:Seq></dc:creator>` : ""}${alt("description", meta.subject)}${meta.keywords ? `<pdf:Keywords>${xml(meta.keywords)}</pdf:Keywords>` : ""}
<xmp:CreatorTool>Lumen PDF</xmp:CreatorTool><pdf:Producer>Lumen PDF</pdf:Producer><xmp:CreateDate>${iso}</xmp:CreateDate><xmp:ModifyDate>${iso}</xmp:ModifyDate>
</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>`;
  cat.set(N("Metadata"), ctx.register(ctx.stream(new TextEncoder().encode(packet), { Type: "Metadata", Subtype: "XML" })));
  const id = PDFHexString.of([...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join(""));
  ctx.trailerInfo.ID = ctx.obj([id, id]);
  return cleanSave(pdf);
}

function contentText(pdf: PDFDocument, c: PDFObject | undefined): string {
  const list = c instanceof PDFArray ? c.asArray().map((r) => pdf.context.lookup(r)) : [c];
  return list.map((s) => (s instanceof PDFRawStream ? new TextDecoder("latin1").decode(decodePDFRawStream(s).decode()) : "")).join("\n");
}
