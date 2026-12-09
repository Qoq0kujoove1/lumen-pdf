// Оглавление PDF (закладки): чтение дерева и номера страниц пунктов — для боковой панели и «Разделить по оглавлению»,
// и правка: добавить, переименовать, удалить (оглавление записывается заново целиком).
import type { PDFDocumentProxy } from "pdfjs-dist";
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFNull, PDFNumber, type PDFRef } from "pdf-lib";

export type Dest = string | unknown[] | null;
export type OutlineItem = { title: string; dest: Dest; items: OutlineItem[] };

export const readOutline = async (d: PDFDocumentProxy) => ((await d.getOutline().catch(() => null)) ?? []) as OutlineItem[];

/** Номер страницы (с 1), куда ведёт пункт, или null (ссылка наружу, битая закладка). */
export async function destPage(d: PDFDocumentProxy, dest: Dest) {
  try {
    const arr = typeof dest === "string" ? await d.getDestination(dest) : dest;
    const ref = arr?.[0];
    if (ref == null) return null;
    return (typeof ref === "number" ? ref : await d.getPageIndex(ref as never)) + 1;
  } catch {
    return null;
  }
}

/** Пункты верхнего уровня с номерами страниц, по возрастанию страниц, без повторов. */
export async function chapters(d: PDFDocumentProxy) {
  const out: { title: string; page: number }[] = [];
  for (const it of await readOutline(d)) {
    const page = await destPage(d, it.dest);
    if (page && !out.some((c) => c.page === page)) out.push({ title: it.title, page });
  }
  return out.sort((a, b) => a.page - b.page);
}

// ---------- Правка оглавления ----------

/** Закладка для правки: страница с 1 и высота на странице (из назначения XYZ), вложенные. */
export type Mark = { title: string; page: number; top: number | null; items: Mark[] };

/** Дерево pdf.js → закладки с номерами страниц; битые (без страницы) отбрасываются. */
export async function toMarks(d: PDFDocumentProxy, list?: OutlineItem[]): Promise<Mark[]> {
  const out: Mark[] = [];
  for (const it of list ?? (await readOutline(d))) {
    const page = await destPage(d, it.dest);
    const items = await toMarks(d, it.items ?? []);
    if (!page) { out.push(...items); continue; }
    const arr = typeof it.dest === "string" ? await d.getDestination(it.dest).catch(() => null) : it.dest;
    const top = Array.isArray(arr) && (arr[1] as { name?: string })?.name === "XYZ" && typeof arr[3] === "number" ? arr[3] : null;
    out.push({ title: it.title, page, top, items });
  }
  return out;
}

/** Записывает оглавление целиком (старое уходит; осиротевшие объекты убирает чистое сохранение). */
export async function writeOutline(bytes: Uint8Array, marks: Mark[]) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = pdf.context;
  const pages = pdf.getPages();
  pdf.catalog.delete(PDFName.of("Outlines"));
  if (!marks.length) return pdf.save();
  const build = (list: Mark[], parent: PDFRef): { first: PDFRef; last: PDFRef; count: number } => {
    const refs = list.map(() => ctx.nextRef());
    let count = list.length;
    list.forEach((m, i) => {
      const page = pages[Math.min(Math.max(m.page, 1), pages.length) - 1];
      const dict = ctx.obj({}) as PDFDict;
      dict.set(PDFName.of("Title"), PDFHexString.fromText(m.title));
      dict.set(PDFName.of("Parent"), parent);
      dict.set(PDFName.of("Dest"), ctx.obj([page.ref, PDFName.of("XYZ"), PDFNull, m.top == null ? PDFNull : PDFNumber.of(m.top), PDFNull]));
      if (i > 0) dict.set(PDFName.of("Prev"), refs[i - 1]);
      if (i < list.length - 1) dict.set(PDFName.of("Next"), refs[i + 1]);
      if (m.items.length) {
        const sub = build(m.items, refs[i]);
        dict.set(PDFName.of("First"), sub.first);
        dict.set(PDFName.of("Last"), sub.last);
        dict.set(PDFName.of("Count"), PDFNumber.of(-m.items.length)); // вложенные свёрнуты
      }
      ctx.assign(refs[i], dict);
    });
    return { first: refs[0], last: refs[refs.length - 1], count };
  };
  const root = ctx.nextRef();
  const top = build(marks, root);
  ctx.assign(root, ctx.obj({ Type: "Outlines", First: top.first, Last: top.last, Count: top.count }));
  pdf.catalog.set(PDFName.of("Outlines"), root);
  return pdf.save();
}

/** Закладка по пути индексов («0.2.1» → [0, 2, 1]): список, где она лежит, и её номер в нём. */
export function locate(marks: Mark[], path: number[]) {
  let list = marks;
  for (const i of path.slice(0, -1)) list = list[i].items;
  return { list, i: path[path.length - 1] };
}
