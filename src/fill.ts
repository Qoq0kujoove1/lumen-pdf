// Заполнение бланков из таблицы: открытый PDF с полями формы + Excel (.xlsx) или CSV. Первая строка таблицы —
// заголовки; столбец, чей заголовок совпадает с именем поля, заполняет это поле. Каждая строка — готовый PDF.
// Поля по-русски: pdf-lib рисует их видом шрифтом Helvetica, а кириллицу им не закодировать — поэтому вид полей
// перестраиваем встроенным шрифтом (тот же выбор шрифтов, что у надписей).
import { PDFCheckBox, PDFDocument, PDFDropdown, PDFOptionList, PDFRadioGroup, PDFTextField } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { fontBytes, type FontLoader } from "./fonts";

export type Table = { headers: string[]; rows: string[][] };

// ---------- Чтение таблицы ----------
const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е").replace(/[\s_.:-]+/g, " ").trim();

/** CSV: разделитель — «;» (русский Excel) или «,»; кавычки и переводы строк внутри кавычек. */
export function parseCsv(text: string): Table {
  const src = text.replace(/^﻿/, "");
  const first = src.split(/\r?\n/, 1)[0];
  const sep = (first.match(/;/g)?.length ?? 0) >= (first.match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return table(rows);
}

function table(rows: string[][]): Table {
  const data = rows.filter((r) => r.some((c) => c.trim()));
  const headers = (data.shift() ?? []).map((h) => h.trim());
  return { headers, rows: data.map((r) => headers.map((_, i) => (r[i] ?? "").trim())) };
}

/** Файлы zip: только нужные записи, сжатые (deflate) распаковываем средствами браузера. */
async function unzip(bytes: Uint8Array, want: (name: string) => boolean) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // оглавление zip — в конце файла
  let end = bytes.length - 22;
  while (end >= 0 && dv.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("это не файл Excel");
  const count = dv.getUint16(end + 10, true);
  let p = dv.getUint32(end + 16, true);
  const out = new Map<string, string>();
  for (let k = 0; k < count; k++) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), local = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (!want(name)) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const raw = bytes.subarray(start, start + size);
    const data = method === 8 ? new Uint8Array(await new Response(new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer()) : raw;
    out.set(name, new TextDecoder().decode(data));
  }
  return out;
}

/** Первый лист Excel: общие строки, числа, даты (по формату ячейки), текст в ячейке. */
export async function parseXlsx(bytes: Uint8Array): Promise<Table> {
  const files = await unzip(bytes, (n) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(n));
  const dom = (s: string | undefined) => new DOMParser().parseFromString(s ?? "<x/>", "application/xml");
  const wb = dom(files.get("xl/workbook.xml"));
  const rid = wb.getElementsByTagName("sheet")[0]?.getAttribute("r:id");
  const rels = dom(files.get("xl/_rels/workbook.xml.rels"));
  const target = [...rels.getElementsByTagName("Relationship")].find((r) => r.getAttribute("Id") === rid)?.getAttribute("Target") ?? "worksheets/sheet1.xml";
  const sheet = dom(files.get("xl/" + target.replace(/^\/?xl\//, "").replace(/^\//, "")));
  const shared = [...dom(files.get("xl/sharedStrings.xml")).getElementsByTagName("si")].map((si) => [...si.getElementsByTagName("t")].map((t) => t.textContent).join(""));
  // стили-даты: встроенные форматы 14–22 и свои с d/m/y
  const styles = dom(files.get("xl/styles.xml"));
  const custom = new Map([...styles.getElementsByTagName("numFmt")].map((f) => [+f.getAttribute("numFmtId")!, f.getAttribute("formatCode") ?? ""]));
  const xfs = [...(styles.getElementsByTagName("cellXfs")[0]?.getElementsByTagName("xf") ?? [])].map((xf) => {
    const id = +(xf.getAttribute("numFmtId") ?? 0);
    return (id >= 14 && id <= 22) || /[dmy]/i.test((custom.get(id) ?? "").replace(/"[^"]*"|\[[^\]]*\]/g, ""));
  });
  const col = (ref: string) => [...ref.replace(/\d+/g, "")].reduce((s, c) => s * 26 + c.charCodeAt(0) - 64, 0) - 1;
  const rows: string[][] = [];
  for (const r of sheet.getElementsByTagName("row")) {
    const out: string[] = [];
    for (const c of r.getElementsByTagName("c")) {
      const t = c.getAttribute("t"), v = c.getElementsByTagName("v")[0]?.textContent ?? "";
      let val = t === "s" ? shared[+v] ?? "" : t === "inlineStr" ? [...c.getElementsByTagName("t")].map((x) => x.textContent).join("") : t === "b" ? (v === "1" ? "да" : "нет") : v;
      if (!t && v && xfs[+(c.getAttribute("s") ?? 0)]) {
        const d = new Date(Date.UTC(1899, 11, 30) + Math.round(+v * 86400000)); // дата Excel — дни с 30.12.1899
        val = `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
      } else if (!t && /^-?\d+\.\d{6,}$/.test(v)) val = String(+(+v).toFixed(6)); // 0.1+0.2 из Excel
      out[col(c.getAttribute("r") ?? "A1")] = val;
    }
    rows.push(Array.from(out, (x) => x ?? ""));
  }
  return table(rows);
}

export const readTable = async (file: File) =>
  /\.csv$|\.txt$/i.test(file.name) ? parseCsv(await file.text()) : parseXlsx(new Uint8Array(await file.arrayBuffer()));

// ---------- Поля бланка ----------
export type FieldInfo = { name: string; kind: "text" | "check" | "choice" | "radio" | "other" };

export async function formFields(bytes: Uint8Array): Promise<FieldInfo[]> {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  return pdf.getForm().getFields().map((f) => ({
    name: f.getName(),
    kind: f instanceof PDFTextField ? "text" : f instanceof PDFCheckBox ? "check" : f instanceof PDFDropdown || f instanceof PDFOptionList ? "choice" : f instanceof PDFRadioGroup ? "radio" : "other",
  }));
}

/** Какой столбец заполняет какое поле: по совпадению имени (без регистра, пробелов и «ё»). */
export function match(fields: FieldInfo[], headers: string[]) {
  const map = new Map<string, number>();
  for (const f of fields) {
    const i = headers.findIndex((h) => norm(h) === norm(f.name) || norm(h) === norm(f.name.split(".").at(-1)!));
    if (i >= 0) map.set(f.name, i);
  }
  return map;
}

const YES = /^(1|да|yes|true|x|х|v|✓|✔|\+|истина)$/i;

/** Один заполненный бланк. flatten — поля «запечь» в страницу (их уже не изменить). */
export async function fillOne(template: Uint8Array, map: Map<string, number>, row: string[], load: FontLoader, flatten: boolean) {
  const pdf = await PDFDocument.load(template, { updateMetadata: false });
  pdf.registerFontkit(fontkit);
  const form = pdf.getForm();
  const values = [...map].map(([, i]) => row[i] ?? "").join("");
  for (const [name, i] of map) {
    const f = form.getFieldMaybe(name);
    const v = (row[i] ?? "").trim();
    if (f instanceof PDFTextField) {
      const max = f.getMaxLength();
      f.setText(max ? v.slice(0, max) : v);
    } else if (f instanceof PDFCheckBox) { if (YES.test(v)) f.check(); else f.uncheck(); }
    else if (f instanceof PDFDropdown || f instanceof PDFOptionList) {
      const opt = f.getOptions().find((o) => norm(o) === norm(v));
      if (opt) f.select(opt); else if (f instanceof PDFDropdown && f.isEditable() && v) f.select(v);
    } else if (f instanceof PDFRadioGroup) {
      const opt = f.getOptions().find((o) => norm(o) === norm(v));
      if (opt) f.select(opt);
    }
  }
  // кириллица (и вообще не латиница) — вид полей встроенным шрифтом
  const font = await pdf.embedFont(await fontBytes({ family: "Arial", bold: false, italic: false }, load, values), { subset: true });
  form.updateFieldAppearances(font);
  if (flatten) form.flatten();
  return pdf.save({ useObjectStreams: true });
}

/** Имя файла по строке: значение выбранного столбца (или номер строки). */
export const fileName = (base: string, row: string[], col: number, n: number) => {
  const v = (col >= 0 ? row[col] : "")?.replace(/[\\/:*?"<>|\r\n]+/g, " ").trim();
  return `${base} — ${v || n}.pdf`;
};

/** Все бланки одним файлом (страницы бланков подряд). */
export async function joinAll(files: Uint8Array[]) {
  const out = await PDFDocument.create();
  for (const b of files) {
    const src = await PDFDocument.load(b, { updateMetadata: false });
    // поля разных копий называются одинаково — в одном файле их «запекаем», иначе значения смешаются
    src.getForm().flatten();
    for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(p);
  }
  return out.save({ useObjectStreams: true });
}
