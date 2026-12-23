// Рамки поверх страниц: выбрать, передвинуть, растянуть за угол, нарисовать новую.
// Общий слой для картинок документа и полей бланка.
import type { PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import type { Rect } from "./textgeom";

export type Item = { id: string; page: number; rect: Rect; title: string; label?: string };
type Opts = {
  cls: string;
  /** Рамки страницы (номер с 1). */
  items: (page: number) => Promise<Item[]>;
  /** Сохранять пропорции при растягивании (картинки); с Shift — наоборот. */
  ratio: boolean;
  onChange: (item: Item, rect: Rect) => void;
  onSelect: (item: Item | null) => void;
  /** Нарисовали новую рамку; click — просто щёлкнули по пустому месту. */
  onDraw?: (page: number, rect: Rect, click: boolean) => void;
};
type Px = { l: number; t: number; w: number; h: number };

export class BoxLayer {
  selected: Item | null = null;
  private on = false;
  private cache = new Map<number, Promise<Item[]>>();

  constructor(private viewer: PDFViewer, private container: HTMLElement, private o: Opts) {
    container.addEventListener("pointerdown", (e) => this.start(e));
  }

  get active() { return this.on; }
  set active(v: boolean) {
    if (v === this.on) return;
    this.on = v;
    this.container.classList.toggle(`${this.o.cls}ing`, v);
    if (v) this.renderAll();
    else { this.select(null); for (const l of this.container.querySelectorAll(`.${this.o.cls}Layer`)) l.remove(); }
  }

  /** Документ изменился — рамки прочитать заново. */
  reset() { this.cache.clear(); this.select(null); if (this.on) this.renderAll(); }
  renderAll() { for (const p of this.container.querySelectorAll<HTMLElement>(".page[data-page-number]")) if (p.querySelector("canvas")) void this.renderPage(+p.dataset.pageNumber!); }
  list(n: number) { if (!this.cache.has(n)) this.cache.set(n, this.o.items(n)); return this.cache.get(n)!; }

  select(item: Item | null) {
    this.selected = item;
    for (const b of this.container.querySelectorAll<HTMLElement>(`.${this.o.cls}Layer .objBox`)) b.classList.toggle("sel", b.dataset.id === item?.id);
    this.o.onSelect(item);
  }

  async renderPage(n: number) {
    if (!this.on) return;
    const items = await this.list(n);
    const page = this.container.querySelector<HTMLElement>(`.page[data-page-number="${n}"]`);
    if (!this.on || !page) return;
    page.querySelector(`.${this.o.cls}Layer`)?.remove();
    const layer = Object.assign(document.createElement("div"), { className: `objLayer ${this.o.cls}Layer` });
    for (const it of items) {
      const el = Object.assign(document.createElement("div"), { className: "objBox", title: it.title });
      el.dataset.id = it.id;
      if (it.label) el.append(Object.assign(document.createElement("span"), { textContent: it.label }));
      for (const c of ["nw", "ne", "sw", "se"]) el.append(Object.assign(document.createElement("i"), { className: c }));
      el.classList.toggle("sel", it.id === this.selected?.id);
      this.place(el, page, this.toPx(n, it.rect));
      layer.append(el);
    }
    page.append(layer);
  }

  private scale(page: HTMLElement, n: number) { const vp = this.viewer.getPageView(n - 1).viewport; return vp.width / page.querySelector("canvas")!.getBoundingClientRect().width; }
  private toPx(n: number, r: Rect): Px {
    const vp = this.viewer.getPageView(n - 1).viewport;
    const [ax, ay] = vp.convertToViewportPoint(r[0], r[1]), [bx, by] = vp.convertToViewportPoint(r[2], r[3]);
    return { l: Math.min(ax, bx), t: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
  }
  private toRect(n: number, p: Px): Rect {
    const vp = this.viewer.getPageView(n - 1).viewport;
    const [ax, ay] = vp.convertToPdfPoint(p.l, p.t), [bx, by] = vp.convertToPdfPoint(p.l + p.w, p.t + p.h);
    return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
  }
  private place(el: HTMLElement, page: HTMLElement, p: Px) {
    const vp = this.viewer.getPageView(+page.dataset.pageNumber! - 1).viewport;
    Object.assign(el.style, { left: `${(p.l / vp.width) * 100}%`, top: `${(p.t / vp.height) * 100}%`, width: `${(p.w / vp.width) * 100}%`, height: `${(p.h / vp.height) * 100}%` });
  }

  private start(e: PointerEvent) {
    if (!this.on || e.button) return;
    const target = e.target as HTMLElement, layer = target.closest<HTMLElement>(`.${this.o.cls}Layer`);
    const page = layer?.closest<HTMLElement>(".page[data-page-number]");
    if (!layer || !page) return;
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.(); // дописанное в поле панели применяется раньше
    const n = +page.dataset.pageNumber!, k = this.scale(page, n), area = layer.getBoundingClientRect();
    let el = target.closest<HTMLElement>(".objBox");
    const grip = target.tagName === "I" ? target.className : "";
    const from = { x: (e.clientX - area.left) * k, y: (e.clientY - area.top) * k };
    let item: Item | undefined, base: Px = { l: from.x, t: from.y, w: 0, h: 0 }, now = base;
    if (el) {
      const id = el.dataset.id;
      void this.list(n).then((items) => { item = items.find((x) => x.id === id); if (item) this.select(item); });
      const b = el.getBoundingClientRect();
      base = now = { l: (b.left - area.left) * k, t: (b.top - area.top) * k, w: b.width * k, h: b.height * k };
    } else {
      this.select(null);
      if (!this.o.onDraw) return;
    }
    const fresh = !el;
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - area.left) * k - from.x, dy = (ev.clientY - area.top) * k - from.y;
      if (Math.hypot(dx, dy) < 3 && now === base) return;
      if (fresh) {
        if (!el) { el = Object.assign(document.createElement("div"), { className: "objBox sel" }); layer.append(el); }
        now = { l: from.x + Math.min(0, dx), t: from.y + Math.min(0, dy), w: Math.abs(dx), h: Math.abs(dy) };
      } else if (grip) {
        const w0 = base.w + (grip.includes("e") ? dx : -dx), h0 = base.h + (grip.includes("s") ? dy : -dy);
        let w = Math.max(6, w0), h = Math.max(6, h0);
        if (this.o.ratio !== ev.shiftKey) { const s = Math.max(w / base.w, h / base.h); w = base.w * s; h = base.h * s; }
        now = { l: grip.includes("e") ? base.l : base.l + base.w - w, t: grip.includes("s") ? base.t : base.t + base.h - h, w, h };
      } else now = { ...base, l: base.l + dx, t: base.t + dy };
      this.place(el!, page, now);
    };
    const end = (ev: PointerEvent) => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", end);
      removeEventListener("pointercancel", end);
      if (ev.type === "pointercancel") { void this.renderPage(n); return; }
      if (fresh) {
        el?.remove();
        const click = now === base || now.w < 6 || now.h < 4;
        this.o.onDraw!(n, this.toRect(n, click ? base : now), click);
      } else if (now !== base && item) this.o.onChange(item, this.toRect(n, now));
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", end);
    addEventListener("pointercancel", end);
  }
}
