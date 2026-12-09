// Оглавление PDF (закладки): чтение дерева и номера страниц пунктов — для боковой панели и «Разделить по оглавлению».
import type { PDFDocumentProxy } from "pdfjs-dist";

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
