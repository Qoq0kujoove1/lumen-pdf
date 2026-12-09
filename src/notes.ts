// Комментарии с автором и датой и список всех пометок документа.
// Комментарий — стандартная PDF-заметка (Text annotation): /T автор, /M дата, /Contents текст.
// Её видят и Acrobat, и браузеры, и другие программы.
import { PDFDateString, type PDFDocumentProxy } from "pdfjs-dist";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from "pdf-lib";
import { cleanSave } from "./clean";

export type Note = {
  id: string; // ссылка pdf.js вида «12R»
  page: number;
  kind: string;
  author: string;
  date: Date | null;
  text: string;
  rect: number[];
};

const KINDS: Record<string, string> = {
  Text: "Комментарий", FreeText: "Надпись", Highlight: "Выделение", Underline: "Подчёркивание",
  StrikeOut: "Зачёркивание", Squiggly: "Волнистая линия", Ink: "Рисунок", Stamp: "Картинка или штамп",
  Square: "Прямоугольник", Circle: "Овал", Line: "Линия", Polygon: "Многоугольник", PolyLine: "Ломаная",
  Caret: "Вставка", FileAttachment: "Вложенный файл", Sound: "Звук",
};

type RawAnnot = {
  id: string; subtype: string; rect: number[];
  titleObj?: { str: string }; contentsObj?: { str: string }; modificationDate?: string | null; creationDate?: string | null;
};

/** Все пометки документа по страницам (ссылки, поля форм и всплывающие окна — не пометки). */
export async function listNotes(doc: PDFDocumentProxy): Promise<Note[]> {
  const out: Note[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    for (const a of (await page.getAnnotations({ intent: "display" })) as RawAnnot[]) {
      if (!KINDS[a.subtype]) continue;
      out.push({
        id: a.id, page: n, kind: KINDS[a.subtype], rect: a.rect,
        author: a.titleObj?.str?.trim() ?? "",
        text: a.contentsObj?.str?.trim() ?? "",
        date: a.modificationDate || a.creationDate ? PDFDateString.toDateObject((a.modificationDate || a.creationDate)!) : null,
      });
    }
  }
  return out;
}

/** Добавляет комментарий на страницу (index с 0) в точку x, y (координаты PDF — левый верхний угол значка). */
export async function addComment(bytes: Uint8Array, index: number, x: number, y: number, text: string, author: string) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const page = pdf.getPage(index);
  const now = new Date();
  const annot = pdf.context.obj({
    Type: "Annot",
    Subtype: "Text",
    Rect: [x, y - 22, x + 22, y],
    Contents: PDFHexString.fromText(text),
    T: PDFHexString.fromText(author),
    M: PDFString.fromDate(now),
    CreationDate: PDFString.fromDate(now),
    NM: PDFHexString.fromText(`lumen-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`),
    Name: "Comment",
    C: [1, 0.78, 0.2], // жёлтый значок, как у стикеров
    F: 4, // печатать вместе со страницей
    Open: false,
  });
  page.node.addAnnot(pdf.context.register(annot));
  return cleanSave(pdf);
}

/** Удаляет пометку по ссылке pdf.js («12R»), вместе с её всплывающим окном. */
export async function removeNote(bytes: Uint8Array, index: number, id: string) {
  const m = /^(\d+)R$/.exec(id);
  if (!m) throw new Error("эту пометку нельзя удалить: нет ссылки на объект");
  const num = +m[1];
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const page = pdf.getPage(index);
  const annots = page.node.Annots();
  if (!annots) return cleanSave(pdf);
  const refs = annots.asArray();
  const target = refs.findIndex((r) => r instanceof PDFRef && r.objectNumber === num);
  if (target >= 0) {
    const dict = pdf.context.lookup(refs[target]);
    const popup = dict instanceof PDFDict ? dict.get(PDFName.of("Popup")) : undefined;
    annots.remove(target);
    if (popup instanceof PDFRef) {
      const i = annots.asArray().findIndex((r) => r instanceof PDFRef && r.objectNumber === popup.objectNumber);
      if (i >= 0) annots.remove(i);
    }
  }
  if (annots instanceof PDFArray && annots.size() === 0) page.node.delete(PDFName.of("Annots"));
  return cleanSave(pdf);
}
