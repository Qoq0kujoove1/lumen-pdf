// Создание бланка: поля формы на готовой странице — текст, галочка, список. Готовый бланк заполняют
// в любой программе для PDF или из таблицы Excel («Заполнить бланк из Excel»).
import { PDFCheckBox, PDFDocument, PDFDropdown, PDFName, PDFOptionList, PDFRadioGroup, PDFSignature, PDFTextField, type PDFField, type PDFPage } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { cleanSave } from "./clean";
import { fontBytes, type FontLoader } from "./fonts";
import type { Rect } from "./textgeom";

export type Kind = "text" | "area" | "check" | "list";
export type FieldBox = { name: string; widget: number; kind: Kind | "other"; rect: Rect; required: boolean; options: string[] };
export type NewField = { page: number; rect: Rect; kind: Kind; name: string; options?: string[] };

const load = (bytes: Uint8Array) => PDFDocument.load(bytes, { updateMetadata: false });
const kindOf = (f: PDFField): FieldBox["kind"] =>
  f instanceof PDFTextField ? (f.isMultiline() ? "area" : "text") : f instanceof PDFCheckBox ? "check" : f instanceof PDFDropdown || f instanceof PDFOptionList ? "list" : "other";

/** Поля на странице index. */
export async function pageFields(bytes: Uint8Array, index: number): Promise<FieldBox[]> {
  const pdf = await load(bytes);
  if (!pdf.catalog.has(PDFName.of("AcroForm"))) return [];
  const annots = pdf.getPage(index).node.Annots(), here = new Set((annots?.asArray() ?? []).map((r) => pdf.context.lookup(r)));
  return pdf.getForm().getFields().flatMap((f) => f.acroField.getWidgets().flatMap((w, widget) => {
    if (!here.has(w.dict)) return [];
    const r = w.getRectangle();
    return { name: f.getName(), widget, kind: kindOf(f), required: f.isRequired(), rect: [r.x, r.y, r.x + r.width, r.y + r.height] as Rect, options: f instanceof PDFDropdown || f instanceof PDFOptionList ? f.getOptions() : [] };
  }));
}

/** Точка в имени поля PDF означает вложенность — заменяем; одинаковые имена получают номер. */
const cleanName = (s: string) => s.replace(/\./g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "Поле";
function freeName(pdf: PDFDocument, want: string) {
  const used = new Set(pdf.getForm().getFields().map((f) => f.getName())), base = cleanName(want);
  let name = base;
  for (let i = 2; used.has(name); i++) name = `${base} ${i}`;
  return name;
}
const sizeFor = (r: Rect, area: boolean) => (area ? 11 : Math.max(5, Math.min(12, Math.round((r[3] - r[1]) * 1.3) / 2)));

/** Вид полей с русским значением — встроенным шрифтом: в Helvetica из PDF кириллицы нет. */
async function redraw(pdf: PDFDocument, f: PDFField, fonts: FontLoader) {
  if (f instanceof PDFSignature || f instanceof PDFRadioGroup) return;
  const value = f instanceof PDFTextField ? f.getText() ?? "" : f instanceof PDFDropdown || f instanceof PDFOptionList ? f.getSelected().join("") : "";
  if (f instanceof PDFCheckBox) { f.updateAppearances(); return; }
  pdf.registerFontkit(fontkit);
  const font = /[^\x20-\x7e\n]/.test(value) ? await pdf.embedFont(await fontBytes({ family: "Arial", bold: false, italic: false }, fonts, value), { subset: true }) : pdf.getForm().getDefaultFont();
  if (f instanceof PDFTextField || f instanceof PDFDropdown || f instanceof PDFOptionList) f.updateAppearances(font);
}

function place(pdf: PDFDocument, page: PDFPage, a: NewField, name: string) {
  const form = pdf.getForm(), [x0, y0, x1, y1] = a.rect;
  const at = { x: x0, y: y0, width: x1 - x0, height: y1 - y0, borderWidth: 0, rotate: page.getRotation() };
  if (page.getRotation().angle % 180) Object.assign(at, { width: at.height, height: at.width }); // pdf-lib считает размеры до поворота
  if (a.kind === "check") { const c = form.createCheckBox(name); c.addToPage(page, { ...at, borderWidth: 1 }); return; }
  if (a.kind === "list") {
    const d = form.createDropdown(name);
    d.setOptions(a.options?.length ? a.options : ["Вариант 1", "Вариант 2"]);
    d.addToPage(page, at);
    d.setFontSize(sizeFor(a.rect, false));
    return;
  }
  const t = form.createTextField(name);
  if (a.kind === "area") t.enableMultiline();
  t.addToPage(page, at);
  t.setFontSize(sizeFor(a.rect, a.kind === "area"));
}

export async function addFields(bytes: Uint8Array, list: NewField[]): Promise<{ bytes: Uint8Array; names: string[] }> {
  const pdf = await load(bytes), names: string[] = [];
  for (const a of list) {
    const name = freeName(pdf, a.name);
    place(pdf, pdf.getPage(a.page - 1), a, name);
    names.push(name);
  }
  return { bytes: await cleanSave(pdf), names };
}

export type FieldPatch = { rect?: Rect; name?: string; required?: boolean; options?: string[]; remove?: true };
export async function changeField(bytes: Uint8Array, name: string, widget: number, p: FieldPatch, fonts: FontLoader): Promise<{ bytes: Uint8Array; name: string }> {
  const pdf = await load(bytes), form = pdf.getForm(), f = form.getField(name);
  if (p.remove) { form.removeField(f); return { bytes: await cleanSave(pdf), name }; }
  if (p.required !== undefined) { if (p.required) f.enableRequired(); else f.disableRequired(); }
  if (p.options && (f instanceof PDFDropdown || f instanceof PDFOptionList)) f.setOptions(p.options);
  if (p.rect) {
    const [x, y, x1, y1] = p.rect;
    f.acroField.getWidgets()[widget].setRectangle({ x, y, width: x1 - x, height: y1 - y });
    if (f instanceof PDFTextField || f instanceof PDFDropdown) f.setFontSize(sizeFor(p.rect, f instanceof PDFTextField && f.isMultiline()));
    await redraw(pdf, f, fonts);
  }
  if (p.name && cleanName(p.name) !== name) f.acroField.setPartialName(freeName(pdf, p.name));
  return { bytes: await cleanSave(pdf), name: f.getName() };
}
