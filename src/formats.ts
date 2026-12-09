// Экспорт в другие форматы. Всё считается на этом компьютере, без сети.
// Текст разбираем по положению на странице: строки → абзацы (по расстоянию между строками), заголовки
// (по размеру шрифта), ячейки таблиц (по широким промежуткам в строке). Вёрстка и картинки в текстовые
// форматы не переносятся — для этого есть экспорт картинками.
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import { renderPage, toBlob } from "./export";
import { zip } from "./zip";
import { columnOrder } from "./columns";

export type Progress = (done: number, total: number) => void;
export type Block = { kind: "h1" | "h2" | "p"; text: string };
/** Страница: абзацы и заголовки — для текстовых форматов; строки, разбитые на ячейки, — для таблиц. */
export type PageText = { blocks: Block[]; rows: string[][] };

type Line = { text: string; cells: string[]; size: number; y: number; boxes: { text: string; x0: number; x1: number }[] };

/** Строки страницы с ячейками: новая ячейка — где промежуток между кусками текста шире полутора букв. */
function lines(items: TextItem[]): Line[] {
  const out: Line[] = [];
  let cur: { parts: { x: number; end: number; str: string }[]; size: number; y: number } | null = null;
  const flush = () => {
    if (!cur) return;
    const parts = cur.parts.filter((p) => p.str.trim()).sort((a, b) => a.x - b.x);
    if (parts.length) {
      const cells: string[] = [];
      const boxes: Line["boxes"] = [];
      let text = "", cell = "", prevEnd = -Infinity, cellX = parts[0].x;
      for (const p of parts) {
        const gap = p.x - prevEnd;
        if (cell && gap > cur.size * 1.5) { cells.push(cell.trim()); boxes.push({ text: cell.trim(), x0: cellX, x1: prevEnd }); cell = ""; text += " "; cellX = p.x; }
        else if (cell && gap > cur.size * 0.2 && !/\s$/.test(cell) && !/^\s/.test(p.str)) { cell += " "; text += " "; }
        cell += p.str;
        text += p.str;
        prevEnd = p.end;
      }
      cells.push(cell.trim());
      boxes.push({ text: cell.trim(), x0: cellX, x1: prevEnd });
      out.push({ text: text.replace(/\s+/g, " ").trim(), cells: cells.map((c) => c.replace(/\s+/g, " ")), size: cur.size, y: cur.y, boxes });
    }
    cur = null;
  };
  for (const it of items) {
    const [, , c, d, x, y] = it.transform;
    const size = Math.hypot(c, d) || it.height || 10;
    if (cur && Math.abs(y - cur.y) > Math.max(size, cur.size) * 0.5) flush();
    if (it.str) {
      cur ??= { parts: [], size, y };
      cur.size = Math.max(cur.size, size);
      cur.parts.push({ x, end: x + it.width, str: it.str });
    }
    if (it.hasEOL) flush();
  }
  flush();
  return out;
}

/** Строки → абзацы и заголовки. Размер основного текста — самый частый по числу букв во всём документе. */
function blocks(ls: Line[], body: number): Block[] {
  const out: Block[] = [];
  let prev: Line | null = null;
  for (const l of ls) {
    const kind: Block["kind"] = l.size >= body * 1.6 ? "h1" : l.size >= body * 1.2 && l.text.length < 160 ? "h2" : "p";
    const last = out.at(-1);
    const sameSize = prev && Math.abs(prev.size - l.size) <= prev.size * 0.1;
    const close = prev && prev.y - l.y > 0 && prev.y - l.y <= l.size * 1.8;
    if (last && prev && last.kind === kind && sameSize && close) {
      // перенос слова: «приня-» + «тие» → «принятие»
      last.text = /[а-яёa-z]-$/i.test(last.text) && /^[а-яёa-z]/.test(l.text) ? last.text.slice(0, -1) + l.text : `${last.text} ${l.text}`;
    } else out.push({ kind, text: l.text });
    prev = l;
  }
  return out;
}

/**
 * Для абзацев страница с колонками читается по колонкам: строки делятся по промежутку между колонками,
 * сначала идёт вся левая колонка, потом правая (columns.ts). Таблицы (rows) остаются по строкам.
 */
function byColumns(ls: Line[]): Line[] {
  const pieces = ls.flatMap((l) => l.boxes.map((b) => ({ ...b, size: l.size, y: l.y, y0: -(l.y + l.size), y1: -l.y })));
  const order = columnOrder(pieces);
  if (!order) return ls;
  return order.map((u) => {
    const text = u.map((p) => p.text).join(" ").replace(/\s+/g, " ").trim();
    return { text, cells: [text], size: Math.max(...u.map((p) => p.size)), y: u[0].y, boxes: [] };
  });
}

/** Текст выбранных страниц (номера с 1). */
export async function readPages(doc: PDFDocumentProxy, pages: number[], onProgress: Progress): Promise<PageText[]> {
  const all: Line[][] = [];
  for (const [i, n] of pages.entries()) {
    const page = await doc.getPage(n);
    all.push(lines((await page.getTextContent()).items.filter((it): it is TextItem => "str" in it)));
    page.cleanup();
    onProgress(i + 1, pages.length);
  }
  const weight = new Map<number, number>();
  for (const l of all.flat()) weight.set(Math.round(l.size), (weight.get(Math.round(l.size)) ?? 0) + l.text.length);
  const body = [...weight].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 11;
  return all.map((ls) => ({ blocks: blocks(byColumns(ls), body), rows: ls.map((l) => l.cells) }));
}

export const hasText = (pages: PageText[]) => pages.some((p) => p.blocks.length);

const XML_ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
// управляющие символы в XML запрещены — Word и LibreOffice откажутся открывать файл
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => XML_ESC[c]).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");
const XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;

// ---------- Простой текст и разметка ----------
export const toTxt = (pages: PageText[]) =>
  new Blob(["﻿" + pages.map((p) => p.blocks.map((b) => b.text).join("\r\n\r\n")).join("\r\n\f\r\n")], { type: "text/plain;charset=utf-8" });

export function toMarkdown(pages: PageText[]) {
  const md = (b: Block) => (b.kind === "h1" ? "# " : b.kind === "h2" ? "## " : "") + b.text.replace(/^([#>*+-]|\d+\.)\s/, "\\$1 ");
  return new Blob([pages.map((p) => p.blocks.map(md).join("\n\n")).join("\n\n---\n\n") + "\n"], { type: "text/markdown;charset=utf-8" });
}

export function toHtml(pages: PageText[], title: string) {
  const tag = (b: Block) => `<${b.kind}>${esc(b.text)}</${b.kind}>`;
  const body = pages.map((p, i) => `<section aria-label="Страница ${i + 1}">\n${p.blocks.map(tag).join("\n")}\n</section>`).join("\n<hr>\n");
  return new Blob([`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{max-width:760px;margin:40px auto;padding:0 16px;font:16px/1.6 "Segoe UI",Arial,sans-serif;color:#1e2a3d}h1,h2{font-family:Georgia,"Times New Roman",serif;line-height:1.2}hr{border:0;border-top:1px solid #dde2ea;margin:32px 0}</style>
</head><body>
${body}
</body></html>
`], { type: "text/html;charset=utf-8" });
}

// ---------- Word (.docx) ----------
export function toDocx(pages: PageText[]) {
  const para = (b: Block) => `<w:p>${b.kind === "p" ? "" : `<w:pPr><w:pStyle w:val="${b.kind === "h1" ? "Heading1" : "Heading2"}"/></w:pPr>`}<w:r><w:t xml:space="preserve">${esc(b.text)}</w:t></w:r></w:p>`;
  const brk = `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
  const body = pages.map((p) => p.blocks.map(para).join("")).join(brk);
  const W = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
  const R = `xmlns="http://schemas.openxmlformats.org/package/2006/relationships"`;
  const OD = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const heading = (id: string, name: string, sz: number, before: number) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="120"/><w:outlineLvl w:val="${id === "Heading1" ? 0 : 1}"/></w:pPr><w:rPr><w:rFonts w:ascii="Cambria" w:hAnsi="Cambria" w:cs="Cambria"/><w:b/><w:sz w:val="${sz}"/></w:rPr></w:style>`;
  return zip([
    { name: "[Content_Types].xml", data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>` },
    { name: "_rels/.rels", data: `${XML}<Relationships ${R}><Relationship Id="rId1" Type="${OD}/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: "word/_rels/document.xml.rels", data: `${XML}<Relationships ${R}><Relationship Id="rId1" Type="${OD}/styles" Target="styles.xml"/></Relationships>` },
    { name: "word/styles.xml", data: `${XML}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Calibri"/><w:sz w:val="22"/><w:lang w:val="ru-RU"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${heading("Heading1", "heading 1", 32, 360)}${heading("Heading2", "heading 2", 26, 240)}</w:styles>` },
    { name: "word/document.xml", data: `${XML}<w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="850" w:bottom="1134" w:left="1701" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr></w:body></w:document>` },
  ], "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
}

// ---------- OpenDocument (.odt) — LibreOffice, «Р7-Офис», МойОфис ----------
export function toOdt(pages: PageText[]) {
  const NS = `xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"`;
  const el = (b: Block, first: boolean) => {
    const style = (name: string) => (first ? `${name}_break` : name);
    if (b.kind === "p") return `<text:p text:style-name="${style("Body")}">${esc(b.text)}</text:p>`;
    const lvl = b.kind === "h1" ? 1 : 2;
    return `<text:h text:style-name="${style(`H${lvl}`)}" text:outline-level="${lvl}">${esc(b.text)}</text:h>`;
  };
  // первый абзац каждой страницы, кроме первой, — с новой страницы
  const body = pages.map((p, i) => p.blocks.map((b, k) => el(b, i > 0 && k === 0)).join("")).join("");
  const para = (name: string, extra: string, text: string) => `<style:style style:name="${name}" style:family="paragraph"><style:paragraph-properties fo:margin-bottom="0.2cm" ${extra}/><style:text-properties ${text}/></style:style>`;
  const font = `style:font-name="Liberation Sans" fo:font-family="Calibri, 'Liberation Sans', Arial"`;
  const kinds = [["Body", `${font} fo:font-size="11pt"`], ["H1", `${font} fo:font-size="16pt" fo:font-weight="bold"`], ["H2", `${font} fo:font-size="13pt" fo:font-weight="bold"`]];
  const auto = kinds.map(([n, t]) => para(`${n}_break`, `fo:break-before="page"`, t) + para(n, "", t)).join("");
  return zip([
    { name: "mimetype", data: "application/vnd.oasis.opendocument.text" }, // первым и без сжатия — так требует формат
    { name: "META-INF/manifest.xml", data: `${XML}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>` },
    { name: "content.xml", data: `${XML}<office:document-content ${NS} office:version="1.2"><office:automatic-styles>${auto}</office:automatic-styles><office:body><office:text>${body}</office:text></office:body></office:document-content>` },
  ], "application/vnd.oasis.opendocument.text");
}

// ---------- RTF — открывается в WordPad и любом редакторе ----------
export function toRtf(pages: PageText[]) {
  // ASCII как есть, служебные \ { } экранируем, остальное — \uN? (знаковое 16-битное число)
  const enc = (s: string) => {
    let out = "";
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 0x5c || c === 0x7b || c === 0x7d) out += "\\" + s[i];
      else if (c >= 0x20 && c < 0x80) out += s[i];
      else if (c >= 0x80) out += `\\u${c > 0x7fff ? c - 0x10000 : c}?`;
    }
    return out;
  };
  const par = (b: Block) =>
    b.kind === "p" ? `{\\pard\\sa120\\fs22 ${enc(b.text)}\\par}` : `{\\pard\\keepn\\sb240\\sa120\\b\\fs${b.kind === "h1" ? 32 : 26} ${enc(b.text)}\\par}`;
  const body = pages.map((p) => p.blocks.map(par).join("\n")).join("\n\\page\n");
  return new Blob([`{\\rtf1\\ansi\\ansicpg1251\\deff0\\uc1{\\fonttbl{\\f0\\fswiss\\fcharset204 Calibri;}}\\paperw11906\\paperh16838\\margl1701\\margr850\\margt1134\\margb1134\\f0\\lang1049\n${body}\n}`], { type: "application/rtf" });
}

// ---------- Таблицы: Excel (.xlsx) и CSV ----------
// «1 250 000», «3,14» — числа (Excel сможет считать); «007», ИНН и длинные номера оставляем текстом.
export function asNumber(s: string): number | null {
  const t = s.replace(/[\s ]/g, "").replace("−", "-");
  if (!/^-?\d+([.,]\d+)?$/.test(t) || /^-?0\d/.test(t) || t.replace(/\D/g, "").length > 11) return null;
  if (/\s/.test(s.trim()) && !/^-?\d{1,3}([\s ]\d{3})+([.,]\d+)?$/.test(s.trim())) return null; // «15 3» — не число
  return Number(t.replace(",", "."));
}
const colName = (i: number) => { let s = ""; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };

export function toXlsx(pages: PageText[]) {
  // каждая страница — свой лист; если страниц очень много — всё на одном листе, между страницами пустая строка
  const sheets = pages.length <= 100 ? pages.map((p, i) => ({ name: `Стр. ${i + 1}`, rows: p.rows })) : [{ name: "Документ", rows: pages.flatMap((p) => [...p.rows, []]) }];
  const sheetXml = (rows: string[][]) => {
    const widths = new Map<number, number>();
    const data = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
      widths.set(ci, Math.max(widths.get(ci) ?? 8, Math.min(60, v.length + 2)));
      const ref = `${colName(ci)}${ri + 1}`;
      const num = asNumber(v);
      return num !== null ? `<c r="${ref}"><v>${num}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
    }).join("")}</row>`).join("");
    const cols = widths.size ? `<cols>${[...widths].sort((a, b) => a[0] - b[0]).map(([i, w]) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>` : "";
    return `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${cols}<sheetData>${data}</sheetData></worksheet>`;
  };
  const OD = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const R = `xmlns="http://schemas.openxmlformats.org/package/2006/relationships"`;
  return zip([
    { name: "[Content_Types].xml", data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>` },
    { name: "_rels/.rels", data: `${XML}<Relationships ${R}><Relationship Id="rId1" Type="${OD}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", data: `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${OD}"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `${XML}<Relationships ${R}>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${OD}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rIdS" Type="${OD}/styles" Target="styles.xml"/></Relationships>` },
    { name: "xl/styles.xml", data: `${XML}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>` },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.rows) })),
  ], "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
}

/** CSV для русского Excel: разделитель «;», UTF-8 с BOM (иначе кириллица превращается в кракозябры). */
export function toCsv(pages: PageText[]) {
  const cell = (v: string) => (/[;"\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return new Blob(["﻿" + pages.flatMap((p) => p.rows).map((r) => r.map(cell).join(";")).join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" });
}

// ---------- Картинки ----------
export type ImageKind = "png" | "jpg" | "webp";
const MIME: Record<ImageKind, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

/** Страницы картинками. Одна страница — сам файл, несколько — zip. */
export async function toImages(doc: PDFDocumentProxy, pages: number[], base: string, kind: ImageKind, dpi: number, onProgress: Progress) {
  const files: { name: string; data: Uint8Array }[] = [];
  const pad = String(doc.numPages).length;
  for (const [i, n] of pages.entries()) {
    const canvas = await renderPage(doc, n, dpi);
    const blob = await toBlob(canvas, MIME[kind]);
    canvas.width = canvas.height = 0;
    files.push({ name: `${base}-${String(n).padStart(pad, "0")}.${kind}`, data: new Uint8Array(await blob.arrayBuffer()) });
    onProgress(i + 1, pages.length);
  }
  if (files.length === 1) return { blob: new Blob([files[0].data as BlobPart], { type: MIME[kind] }), name: files[0].name };
  return { blob: zip(files), name: `${base}-${kind}.zip` };
}

const deflate = async (data: Uint8Array) =>
  new Uint8Array(await new Response(new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());

/**
 * Многостраничный TIFF — для архивов, факсов и систем документооборота. RGB 8 бит, сжатие Deflate
 * с горизонтальным предсказанием (на страницах с текстом и белыми полями сжимается в разы).
 */
export async function toTiff(doc: PDFDocumentProxy, pages: number[], dpi: number, onProgress: Progress) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const push = (b: Uint8Array) => { chunks.push(b); size += b.length; };
  const header = new Uint8Array(8);
  new DataView(header.buffer).setUint32(0, 0x002a4949, true); // «II*\0», дальше — смещение первого каталога
  push(header);
  let prevNext = 4; // где записать смещение следующего каталога
  const patches: [number, number][] = [];
  for (const [i, n] of pages.entries()) {
    const canvas = await renderPage(doc, n, dpi);
    const { width: w, height: h } = canvas;
    const rgba = canvas.getContext("2d")!.getImageData(0, 0, w, h).data;
    canvas.width = canvas.height = 0;
    const rgb = new Uint8Array(w * h * 3);
    for (let p = 0, q = 0; p < rgba.length; p += 4, q += 3) { rgb[q] = rgba[p]; rgb[q + 1] = rgba[p + 1]; rgb[q + 2] = rgba[p + 2]; }
    for (let y = 0; y < h; y++) for (let x = w - 1; x > 0; x--) for (let c = 0; c < 3; c++) { const k = (y * w + x) * 3 + c; rgb[k] = (rgb[k] - rgb[k - 3]) & 0xff; }
    const strip = await deflate(rgb);
    const stripAt = size;
    push(strip);
    if (size % 2) push(new Uint8Array(1));
    // дополнительные значения: BitsPerSample [8,8,8] и разрешение (дробь dpi/1) по горизонтали и вертикали
    const extra = new Uint8Array(6 + 8 + 8);
    const ev = new DataView(extra.buffer);
    [8, 8, 8].forEach((v, k) => ev.setUint16(k * 2, v, true));
    ev.setUint32(6, dpi, true); ev.setUint32(10, 1, true); ev.setUint32(14, dpi, true); ev.setUint32(18, 1, true);
    const extraAt = size;
    push(extra);
    const entries: [number, number, number, number][] = [ // тег, тип (3 — SHORT, 4 — LONG, 5 — RATIONAL), количество, значение
      [256, 4, 1, w], [257, 4, 1, h], [258, 3, 3, extraAt], [259, 3, 1, 8], [262, 3, 1, 2], [273, 4, 1, stripAt],
      [277, 3, 1, 3], [278, 4, 1, h], [279, 4, 1, strip.length], [282, 5, 1, extraAt + 6], [283, 5, 1, extraAt + 14],
      [284, 3, 1, 1], [296, 3, 1, 2], [317, 3, 1, 2],
    ];
    const ifd = new Uint8Array(2 + entries.length * 12 + 4);
    const dv = new DataView(ifd.buffer);
    dv.setUint16(0, entries.length, true);
    entries.forEach(([tag, type, count, value], k) => {
      const o = 2 + k * 12;
      dv.setUint16(o, tag, true); dv.setUint16(o + 2, type, true); dv.setUint32(o + 4, count, true);
      if (type === 3 && count === 1) dv.setUint16(o + 8, value, true); else dv.setUint32(o + 8, value, true);
    });
    patches.push([prevNext, size]);
    prevNext = size + 2 + entries.length * 12;
    push(ifd);
    onProgress(i + 1, pages.length);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  const view = new DataView(out.buffer);
  for (const [where, value] of patches) view.setUint32(where, value, true);
  return new Blob([out], { type: "image/tiff" });
}
