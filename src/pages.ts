// Операции со страницами на pdf-lib. Работаем с самим документом, а не копируем страницы в новый,
// чтобы не терять поля форм, закладки и метаданные.
import { PDFDocument, degrees } from "pdf-lib";
import { isImage, isPdf, readBytes } from "./platform";
import { cleanSave, wipePage } from "./clean";

const open = (bytes: Uint8Array) => PDFDocument.load(bytes, { updateMetadata: false });
// cleanSave — без «сирот»: удалённые страницы не остаются внутри файла
const out = (doc: PDFDocument) => cleanSave(doc);

export async function rotate(bytes: Uint8Array, idx: number[], delta: number) {
  const doc = await open(bytes);
  for (const i of idx) {
    const p = doc.getPage(i);
    p.setRotation(degrees((((p.getRotation().angle + delta) % 360) + 360) % 360));
  }
  return out(doc);
}

export async function remove(bytes: Uint8Array, idx: number[]) {
  const doc = await open(bytes);
  for (const i of [...idx].sort((a, b) => b - a)) {
    wipePage(doc.getPage(i)); // на страницу могут ссылаться оглавление и структура — без этого её текст остался бы в файле
    doc.removePage(i);
  }
  return out(doc);
}

/** order[k] — какой старый номер страницы встаёт на место k. */
export async function reorder(bytes: Uint8Array, order: number[]) {
  const doc = await open(bytes);
  const pages = doc.getPages();
  for (let i = pages.length - 1; i >= 0; i--) doc.removePage(i);
  order.forEach((from, to) => doc.insertPage(to, pages[from]));
  return out(doc);
}

/** Новый файл из выбранных страниц. */
export async function extract(bytes: Uint8Array, idx: number[]) {
  const src = await open(bytes);
  const doc = await PDFDocument.create();
  for (const p of await doc.copyPages(src, idx)) doc.addPage(p);
  return out(doc);
}

/** Вставляет страницы из PDF и картинок после страницы at (−1 — в начало). */
export async function insertFiles(bytes: Uint8Array | null, files: File[], at: number) {
  const doc = bytes ? await open(bytes) : await PDFDocument.create();
  let pos = at + 1;
  for (const f of files) {
    const data = await readBytes(f);
    if (isPdf(f)) {
      const src = await PDFDocument.load(data, { ignoreEncryption: true });
      for (const p of await doc.copyPages(src, src.getPageIndices())) doc.insertPage(pos++, p);
    } else if (isImage(f)) {
      const png = data[0] === 0x89 && data[1] === 0x50;
      const img = png ? await doc.embedPng(data) : await doc.embedJpg(data);
      // Картинка на лист A4 нужной ориентации с полями 24 pt.
      const land = img.width > img.height;
      const [W, H] = land ? [842, 595] : [595, 842];
      const k = Math.min((W - 48) / img.width, (H - 48) / img.height, 1);
      const w = img.width * k, h = img.height * k;
      const page = doc.insertPage(pos++, [W, H]);
      page.drawImage(img, { x: (W - w) / 2, y: (H - h) / 2, width: w, height: h });
    }
  }
  return out(doc);
}
