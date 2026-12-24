// Замазывание (редактирование перед выдачей наружу). Чёрный прямоугольник поверх текста — не защита:
// текст под ним остаётся в файле и копируется. Поэтому страницы с замазыванием целиком заменяются
// картинкой с уже впечатанными прямоугольниками, текст на них при желании распознаётся заново (OCR),
// поля форм с этих страниц, метаданные файла, закладки и вложенные файлы удаляются. Закрывать можно чёрным или цветом фона вокруг
// (умная заливка, src/inpaint.ts) — защита одинаковая, текст под заливкой удаляется так же.
import { AnnotationMode, type PDFDocumentProxy } from "pdfjs-dist";
import type { PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, type PDFObject } from "pdf-lib";
import { measure } from "./textgeom";
import { cleanSave, wipePage } from "./clean";
import { inpaintCanvas } from "./inpaint";

/** Прямоугольник в координатах PDF (пункты), страница с 1. */
export type Box = { page: number; rect: [number, number, number, number]; fill?: Fill };
/** Чем закрывать: чёрным прямоугольником или цветом фона вокруг. */
export type Fill = "black" | "bg";

const DPI = 200; // картинка страницы: читается и печатается нормально, файл не раздувается

/** Готовые шаблоны «найти и замазать». */
export const PRESETS: Record<string, { name: string; re: RegExp }> = {
  phone: { name: "Телефоны", re: /(?:\+7|8)[\s(‑-]*\d{3}[\s)‑-]*\d{3}[\s‑-]*\d{2}[\s‑-]*\d{2}/g },
  email: { name: "Почта", re: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g },
  passport: { name: "Паспорт и ИНН", re: /\b\d{2}\s?\d{2}\s?\d{6}\b|\b\d{3}-\d{3}-\d{3}\s?\d{2}\b|\b\d{10}(?:\d{2})?\b/g },
  money: { name: "Суммы", re: /\d{1,3}(?:[\s ]\d{3})*(?:[.,]\d{1,2})?\s?(?:₽|руб\.?|рублей|рубля|RUB|\$|€)/gi },
};

type Viewport = { convertToViewportPoint(x: number, y: number): number[] };
/** Прямоугольник PDF → прямоугольник на картинке страницы (в pdf.js 6 готового метода больше нет). */
const toView = (vp: Viewport, [x0, y0, x1, y1]: Box["rect"]) => {
  const [ax, ay] = vp.convertToViewportPoint(x0, y0), [bx, by] = vp.convertToViewportPoint(x1, y1);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Ищет совпадения в текстовом слое и возвращает прямоугольники вокруг них (только горизонтальный текст). */
export async function findBoxes(doc: PDFDocumentProxy, query: string | RegExp): Promise<Box[]> {
  const re = typeof query === "string" ? new RegExp(escapeRe(query.trim()), "gi") : new RegExp(query.source, query.flags.includes("g") ? query.flags : query.flags + "g");
  const out: Box[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    for (const m of measure(await page.getTextContent())) {
      const pad = (m.y1 - m.y0) * 0.1; // с запасом по краям — лучше закрыть лишнее, чем оставить букву
      for (const hit of m.item.str.matchAll(re)) {
        if (!hit[0].trim()) continue;
        out.push({ page: n, rect: [m.x(hit.index!) - pad, m.y0 - pad / 2, m.x(hit.index! + hit[0].length) + pad, m.y1 + pad / 2] });
      }
    }
    page.cleanup();
  }
  return out;
}

/** Слой с прямоугольниками поверх страниц просмотрщика; в режиме замазывания их рисуют мышью. */
export class RedactLayer {
  boxes: Box[] = [];
  private on = false;
  private mode: Fill = "black";

  constructor(private viewer: PDFViewer, private container: HTMLElement, private onChange: () => void) {
    container.addEventListener("pointerdown", (e) => this.start(e));
  }

  set active(v: boolean) {
    this.on = v;
    this.container.classList.toggle("redacting", v);
  }
  get active() { return this.on; }

  /** Режим действует на новые и на уже отмеченные прямоугольники. */
  set fill(f: Fill) { this.mode = f; this.set(this.boxes.map((b) => ({ ...b, fill: f }))); }
  get fill() { return this.mode; }

  set(boxes: Box[]) { this.boxes = boxes; this.renderAll(); this.onChange(); }
  add(boxes: Box[]) { this.set([...this.boxes, ...boxes.map((b) => ({ ...b, fill: this.mode }))]); }
  clear() { this.set([]); }

  /** Проценты от размера страницы — от масштаба не зависят, пересчитывать при увеличении не нужно. */
  private place(el: HTMLElement, n: number, rect: Box["rect"]) {
    const vp = this.viewer.getPageView(n - 1)?.viewport;
    if (!vp) return;
    const [x0, y0, x1, y1] = toView(vp, rect);
    el.style.left = (x0 / vp.width) * 100 + "%";
    el.style.top = (y0 / vp.height) * 100 + "%";
    el.style.width = ((x1 - x0) / vp.width) * 100 + "%";
    el.style.height = ((y1 - y0) / vp.height) * 100 + "%";
  }

  renderPage(n: number) {
    const pageDiv = this.container.querySelector<HTMLElement>(`.page[data-page-number="${n}"]`);
    if (!pageDiv) return;
    let layer = pageDiv.querySelector<HTMLElement>(".redactLayer");
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "redactLayer";
      pageDiv.append(layer);
    }
    layer.textContent = "";
    this.boxes.forEach((b, i) => {
      if (b.page !== n) return;
      const el = document.createElement("div");
      el.className = "redactBox" + (b.fill === "bg" ? " bg" : "");
      el.title = b.fill === "bg" ? "Будет закрашено цветом фона. Щёлкните, чтобы убрать" : "Будет замазано. Щёлкните, чтобы убрать";
      el.dataset.i = String(i);
      this.place(el, n, b.rect);
      if (b.fill === "bg") this.preview(el, pageDiv, n, b.rect);
      layer!.append(el);
    });
  }

  /** Как будет выглядеть заливка цветом фона — та же заливка по картинке страницы на экране. */
  private preview(el: HTMLElement, pageDiv: HTMLElement, n: number, rect: Box["rect"]) {
    const src = pageDiv.querySelector<HTMLCanvasElement>(".canvasWrapper canvas");
    const vp = this.viewer.getPageView(n - 1)?.viewport;
    if (!src || !vp || !src.width) return;
    try {
      const k = src.width / vp.width;
      const [x0, y0, x1, y1] = toView(vp, rect).map((v) => v * k);
      const pad = 16;
      const ax = Math.max(0, Math.floor(x0) - pad), ay = Math.max(0, Math.floor(y0) - pad);
      const bx = Math.min(src.width, Math.ceil(x1) + pad), by = Math.min(src.height, Math.ceil(y1) + pad);
      const c = document.createElement("canvas");
      c.width = bx - ax;
      c.height = by - ay;
      const ctx = c.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(src, ax, ay, c.width, c.height, 0, 0, c.width, c.height);
      inpaintCanvas(ctx, x0 - ax, y0 - ay, x1 - ax, y1 - ay);
      const out = document.createElement("canvas");
      out.width = Math.max(1, Math.round(x1 - x0));
      out.height = Math.max(1, Math.round(y1 - y0));
      out.getContext("2d")!.drawImage(c, x0 - ax, y0 - ay, out.width, out.height, 0, 0, out.width, out.height);
      el.style.backgroundImage = `url(${out.toDataURL()})`;
    } catch {
      // картинка страницы недоступна (ещё рисуется) — останется штриховка, при следующей отрисовке обновится
    }
  }

  renderAll() {
    for (const p of this.container.querySelectorAll<HTMLElement>(".page[data-page-number]")) this.renderPage(+p.dataset.pageNumber!);
  }

  private start(e: PointerEvent) {
    if (!this.on || e.button !== 0) return;
    const target = e.target as HTMLElement;
    // щелчок по готовому прямоугольнику — убрать его
    if (target.classList.contains("redactBox")) {
      e.preventDefault();
      this.boxes.splice(+target.dataset.i!, 1);
      this.renderAll();
      this.onChange();
      return;
    }
    const pageDiv = target.closest<HTMLElement>(".page[data-page-number]");
    if (!pageDiv) return;
    e.preventDefault();
    const n = +pageDiv.dataset.pageNumber!;
    const vp = this.viewer.getPageView(n - 1).viewport;
    const r = pageDiv.getBoundingClientRect();
    const at = (ev: PointerEvent) => [Math.min(Math.max(ev.clientX - r.left, 0), r.width) * (vp.width / r.width), Math.min(Math.max(ev.clientY - r.top, 0), r.height) * (vp.height / r.height)];
    const [sx, sy] = at(e);
    this.renderPage(n);
    const ghost = document.createElement("div");
    ghost.className = "redactBox drawing" + (this.mode === "bg" ? " bg" : "");
    pageDiv.querySelector(".redactLayer")!.append(ghost);
    let rect: Box["rect"] = [0, 0, 0, 0];
    const move = (ev: PointerEvent) => {
      const [x, y] = at(ev);
      const [ax, ay] = vp.convertToPdfPoint(sx, sy), [bx, by] = vp.convertToPdfPoint(x, y);
      rect = [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
      this.place(ghost, n, rect);
    };
    const up = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      ghost.remove();
      if (rect[2] - rect[0] > 2 && rect[3] - rect[1] > 2) this.boxes.push({ page: n, rect, fill: this.mode });
      this.renderPage(n);
      this.onChange();
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  }
}

/**
 * Применяет замазывание: страницы с прямоугольниками становятся картинками. doc и bytes — один документ
 * (doc нужен, чтобы нарисовать страницы вместе с несохранёнными пометками).
 */
/**
 * Данные вне страниц: закладки, вложенные файлы, скрипты, XFA и имена меток, на которые ведут ссылки. Прямоугольник
 * их не закрывает, а замазанное слово там часто повторяется (закладка «Договор с Ивановым»). Ссылки внутри
 * документа остаются рабочими: имя метки заменяем самим местом.
 */
export function dropHidden(pdf: PDFDocument) {
  const N = PDFName.of, cat = pdf.catalog, ctx = pdf.context;
  const names = cat.lookup(N("Names")), old = cat.lookup(N("Dests"));
  const dests = new Map<string, PDFObject>(), seen = new Set<PDFObject>();
  const text = (o: PDFObject | undefined) => (o instanceof PDFString || o instanceof PDFHexString || o instanceof PDFName ? o.decodeText() : null);
  const place = (o: PDFObject | undefined) => (o instanceof PDFDict ? o.lookup(N("D")) : o);
  const walk = (node: PDFObject | undefined) => {
    if (!(node instanceof PDFDict) || seen.has(node)) return;
    seen.add(node);
    const list = node.lookup(N("Names")), kids = node.lookup(N("Kids"));
    if (list instanceof PDFArray) for (let i = 0; i + 1 < list.size(); i += 2) {
      const key = text(list.lookup(i)), to = place(list.lookup(i + 1));
      if (key !== null && to instanceof PDFArray) dests.set(key, to);
    }
    if (kids instanceof PDFArray) for (let i = 0; i < kids.size(); i++) walk(kids.lookup(i));
  };
  if (names instanceof PDFDict) walk(names.lookup(N("Dests")));
  if (old instanceof PDFDict) for (const [k] of old.entries()) { const to = place(old.lookup(k)); if (to instanceof PDFArray) dests.set(k.decodeText(), to); }
  const direct = (d: PDFDict, key: string) => {
    const name = text(d.lookup(N(key)));
    if (name === null) return;
    const to = dests.get(name);
    if (to) d.set(N(key), to); else d.delete(N(key));
  };
  for (const page of pdf.getPages()) {
    page.node.delete(N("AF"));
    const annots = page.node.Annots();
    if (!annots) continue;
    page.node.set(N("Annots"), ctx.obj(annots.asArray().filter((r) => {
      const a = ctx.lookup(r);
      if (!(a instanceof PDFDict)) return true;
      if (a.lookup(N("Subtype")) === N("FileAttachment")) return false;
      a.delete(N("AF"));
      direct(a, "Dest");
      const act = a.lookup(N("A"));
      if (act instanceof PDFDict && act.lookup(N("S")) === N("GoTo")) direct(act, "D");
      return true;
    })));
  }
  for (const k of ["Outlines", "Names", "Dests", "AF", "Threads", "PieceInfo", "OpenAction", "AA", "Collection"]) cat.delete(N(k));
  if (cat.lookup(N("PageMode")) !== N("FullScreen")) cat.delete(N("PageMode")); // «показать закладки» — показывать уже нечего
  const form = cat.lookup(N("AcroForm"));
  if (form instanceof PDFDict) form.delete(N("XFA"));
}

/** scrub — убрать и данные вне страниц; без него (перевод в PDF/A) закладки остаются. */
export async function applyRedactions(doc: PDFDocumentProxy, bytes: Uint8Array, boxes: Box[], onProgress: (done: number, total: number) => void, scrub = true) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const pages = [...new Set(boxes.map((b) => b.page))].sort((a, b) => a - b);
  for (const [i, n] of pages.entries()) {
    onProgress(i, pages.length);
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: DPI / 72 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    const ctx = canvas.getContext("2d", { willReadFrequently: boxes.some((b) => b.fill === "bg") })!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport: vp, annotationMode: AnnotationMode.ENABLE_STORAGE }).promise;
    ctx.fillStyle = "#000";
    for (const b of boxes) {
      if (b.page !== n) continue;
      const [x0, y0, x1, y1] = toView(vp, b.rect);
      if (b.fill === "bg") inpaintCanvas(ctx, x0, y0, x1, y1);
      else ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    }
    const jpg = await new Promise<Blob>((ok) => canvas.toBlob((bl) => ok(bl!), "image/jpeg", 0.9));
    const img = await pdf.embedJpg(new Uint8Array(await jpg.arrayBuffer()));
    const size = page.getViewport({ scale: 1 }); // с учётом поворота — новая страница уже «прямая»
    page.cleanup();

    // Поля форм на этой странице хранят значения отдельно от страницы — убираем их, иначе данные останутся в файле.
    const old = pdf.getPage(n - 1);
    const form = pdf.getForm();
    for (const field of form.getFields()) {
      if (field.acroField.getWidgets().some((w) => w.P() === old.ref || old.node.Annots()?.asArray().some((a) => a === w.dict || pdf.context.lookup(a) === w.dict))) {
        form.removeField(field);
      }
    }
    // страницу не заменяем новой, а стираем на месте: ссылки на неё (структура, оглавление) держали бы
    // старый объект со всем текстом внутри файла
    wipePage(old, [size.width, size.height]);
    old.drawImage(img, { x: 0, y: 0, width: size.width, height: size.height });
  }
  // Автор, программа, заголовок и XMP могут выдать лишнее — очищаем.
  pdf.setTitle("");
  pdf.setAuthor("");
  pdf.setSubject("");
  pdf.setKeywords([]);
  pdf.setCreator("Lumen PDF");
  pdf.setProducer("Lumen PDF");
  pdf.catalog.delete(PDFName.of("Metadata"));
  // Структура для специальных возможностей хранит текст (ActualText, Alt) отдельно от страниц — в замазанном
  // документе её не оставляем.
  pdf.catalog.delete(PDFName.of("StructTreeRoot"));
  pdf.catalog.delete(PDFName.of("MarkInfo"));
  if (scrub) dropHidden(pdf);
  onProgress(pages.length, pages.length);
  // без этого исходные страницы с незамазанным текстом остаются в файле «сиротами»
  return { bytes: await cleanSave(pdf), pages };
}
