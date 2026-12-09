// Миниатюры страниц: рисуются лениво при прокрутке, выбор (Ctrl — добавить, Shift — диапазон),
// перетаскивание для смены порядка и на другую вкладку (страницы добавятся в конец того документа). Перетаскивание — на событиях указателя, не HTML5: в программе файлы в окно
// принимает Tauri (так у них есть путь), а при этом HTML5-перетаскивание внутри страницы в WebView2 не работает.
import type { PDFDocumentProxy } from "pdfjs-dist";
import { lowMemory } from "./perf";

type Events = {
  go: (page: number) => void;
  select: (sel: number[]) => void;
  move: (order: number[]) => void;
  /** Страницы (индексы с 0) брошены на вкладку другого документа. */
  toTab: (pages: number[], tabKey: number) => void;
};

export class Thumbs {
  sel = new Set<number>(); // индексы с 0
  /** Сколько миниатюр рисуется прямо сейчас — пока рисуются, запасы pdf.js не чистим. */
  rendering = 0;
  private urls: string[] = [];
  private doc: PDFDocumentProxy | null = null;
  private anchor = 0;
  private io: IntersectionObserver;
  private dragFrom: number[] | null = null;
  private press: { x: number; y: number; i: number; id: number } | null = null;
  private justDragged = false;
  private scrollTimer = 0;

  constructor(private box: HTMLElement, private on: Events) {
    this.io = new IntersectionObserver((list) => {
      for (const e of list) if (e.isIntersecting) { this.io.unobserve(e.target); this.draw(e.target as HTMLElement); }
    }, { root: box, rootMargin: "400px 0px" });
    box.addEventListener("click", (e) => this.click(e));
    box.addEventListener("pointerdown", (e) => this.down(e));
    box.addEventListener("pointermove", (e) => this.move(e));
    box.addEventListener("pointerup", (e) => this.up(e));
    box.addEventListener("pointercancel", () => this.endDrag());
    box.addEventListener("dragstart", (e) => e.preventDefault()); // картинки миниатюр не тащим как файлы
  }

  async set(doc: PDFDocumentProxy | null) {
    this.doc = doc;
    this.io.disconnect();
    this.box.textContent = "";
    this.sel.clear();
    for (const u of this.urls) URL.revokeObjectURL(u);
    this.urls = [];
    if (!doc) return;
    // Пропорции первой страницы — для заглушек до отрисовки, чтобы список не прыгал.
    const vp = (await doc.getPage(1)).getViewport({ scale: 1 });
    const frag = document.createDocumentFragment();
    for (let i = 0; i < doc.numPages; i++) {
      const t = document.createElement("div");
      t.className = "thumb";
      t.dataset.i = String(i);
      t.innerHTML = `<div class="ph" style="aspect-ratio:${vp.width}/${vp.height}"></div><span>${i + 1}</span>`;
      frag.append(t);
      this.io.observe(t);
    }
    this.box.append(frag);
    this.emitSel();
  }

  /** Миниатюра хранится сжатой картинкой (десятки КБ), а не холстом (сотни КБ на каждую из сотен страниц). */
  private async draw(t: HTMLElement) {
    const doc = this.doc;
    if (!doc) return;
    this.rendering++;
    try {
      const page = await doc.getPage(+t.dataset.i! + 1).catch(() => null); // документ закрыли, пока ждали очереди
      if (!page || doc !== this.doc) return;
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: (168 * Math.min(devicePixelRatio, lowMemory ? 1 : 1.5)) / base.width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      try {
        await page.render({ canvas, viewport: vp }).promise;
      } catch {
        return; // документ сменился во время отрисовки
      }
      page.cleanup();
      const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/jpeg", 0.8));
      canvas.width = canvas.height = 0; // отдать память холста сразу
      if (!blob || doc !== this.doc) return;
      const img = new Image();
      img.alt = "";
      img.decoding = "async";
      img.src = URL.createObjectURL(blob);
      this.urls.push(img.src);
      t.querySelector(".ph, img")?.replaceWith(img);
    } finally {
      this.rendering--;
    }
  }

  /** Подсветка текущей страницы и прокрутка списка к ней. */
  current(n: number) {
    this.box.querySelector(".thumb.cur")?.classList.remove("cur");
    const t = this.box.children[n - 1] as HTMLElement | undefined;
    if (!t) return;
    t.classList.add("cur");
    const r = t.getBoundingClientRect(), b = this.box.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom) t.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  selectAll() {
    if (!this.doc) return;
    this.sel = new Set(Array.from({ length: this.doc.numPages }, (_, i) => i));
    this.emitSel();
  }

  private click(e: MouseEvent) {
    if (this.justDragged) return void (this.justDragged = false); // отпускание после перетаскивания — не щелчок
    const t = (e.target as HTMLElement).closest<HTMLElement>(".thumb");
    if (!t) return;
    const i = +t.dataset.i!;
    if (e.shiftKey) {
      const [a, b] = [Math.min(this.anchor, i), Math.max(this.anchor, i)];
      if (!(e.ctrlKey || e.metaKey)) this.sel.clear();
      for (let k = a; k <= b; k++) this.sel.add(k);
    } else if (e.ctrlKey || e.metaKey) {
      this.sel.has(i) ? this.sel.delete(i) : this.sel.add(i);
      this.anchor = i;
    } else {
      this.sel = new Set([i]);
      this.anchor = i;
      this.on.go(i + 1);
    }
    this.emitSel();
  }

  private emitSel() {
    for (const t of this.box.children as HTMLCollectionOf<HTMLElement>) t.classList.toggle("sel", this.sel.has(+t.dataset.i!));
    this.on.select([...this.sel].sort((a, b) => a - b));
  }

  private down(e: PointerEvent) {
    const t = (e.target as HTMLElement).closest<HTMLElement>(".thumb");
    if (!t || e.button !== 0) return;
    this.press = { x: e.clientX, y: e.clientY, i: +t.dataset.i!, id: e.pointerId };
  }

  private move(e: PointerEvent) {
    if (!this.press || e.pointerId !== this.press.id) return;
    if (!this.dragFrom) {
      if (Math.hypot(e.clientX - this.press.x, e.clientY - this.press.y) < 6) return;
      // Тянем выбранные, если схватили одну из них; иначе — только эту.
      const i = this.press.i;
      this.dragFrom = this.sel.has(i) ? [...this.sel].sort((a, b) => a - b) : [i];
      for (const k of this.dragFrom) this.box.children[k]?.classList.add("dragging");
      this.box.setPointerCapture(e.pointerId);
      this.box.classList.add("reordering");
    }
    const x = this.target(e);
    this.clearMarks();
    x?.t.classList.add(x.after ? "drop-after" : "drop-before");
    this.tabUnder(e)?.classList.add("drop-tab");
    // у края списка — прокручиваем
    const b = this.box.getBoundingClientRect();
    const dy = e.clientY < b.top + 40 ? -12 : e.clientY > b.bottom - 40 ? 12 : 0;
    clearInterval(this.scrollTimer);
    if (dy) this.scrollTimer = window.setInterval(() => { this.box.scrollTop += dy; }, 16);
  }

  private up(e: PointerEvent) {
    if (!this.dragFrom || !this.doc) return this.endDrag();
    const x = this.target(e);
    const tab = this.tabUnder(e);
    const moving = this.dragFrom;
    this.endDrag();
    this.justDragged = true;
    setTimeout(() => { this.justDragged = false; }, 0);
    if (tab) return this.on.toTab(moving, +tab.dataset.key!);
    if (!x) return;
    const rest = Array.from({ length: this.doc.numPages }, (_, i) => i).filter((i) => !moving.includes(i));
    const at = rest.filter((i) => i < x.at).length;
    const order = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
    if (order.every((v, i) => v === i)) return;
    this.on.move(order);
  }

  private endDrag() {
    clearInterval(this.scrollTimer);
    this.press = null;
    this.dragFrom = null;
    this.clearMarks();
    this.box.classList.remove("reordering");
    this.box.querySelectorAll(".dragging").forEach((t) => t.classList.remove("dragging"));
  }

  /** Миниатюра под указателем (при захвате указателя e.target — сам список, поэтому ищем по точке). */
  private target(e: PointerEvent) {
    const t = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>(".thumb");
    if (!t || !this.box.contains(t)) return null;
    const r = t.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    return { t, at: +t.dataset.i! + (after ? 1 : 0), after };
  }

  /** Вкладка другого документа под указателем. */
  private tabUnder(e: PointerEvent) {
    return document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>(".tab[data-key]:not(.on)") ?? null;
  }

  private clearMarks() {
    this.box.querySelectorAll(".drop-before,.drop-after").forEach((t) => t.classList.remove("drop-before", "drop-after"));
    document.querySelectorAll(".drop-tab").forEach((t) => t.classList.remove("drop-tab"));
  }
}
