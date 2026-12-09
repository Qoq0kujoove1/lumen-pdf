// Своё окно печати (Ctrl+P): предпросмотр, принтер, страницы, копии, цвет, две стороны.
// В программе печать уходит на принтер без системного окна Windows (WebView2 Print через Rust),
// в браузере — после нашего окна открывается окно печати браузера.
import type { PDFDocumentProxy } from "pdfjs-dist";
import * as exp from "./export";
import { printers, printSilent } from "./platform";

type Deps = {
  doc: () => PDFDocumentProxy | null;
  current: () => number; // текущая страница, с 1
  selection: () => number[]; // выбранные миниатюры, с 0
  busy: (text: string | null) => void;
  progress: (what: string) => (done: number, total: number) => void;
  toast: (text: string, bad?: boolean) => void;
};

const KEY = "as-pdf.print";
type Saved = { printer?: string; color?: boolean; duplex?: boolean };
const load = (): Saved => { try { return JSON.parse(localStorage.getItem(KEY) ?? "{}"); } catch { return {}; } };
const store = (s: Saved) => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* без памяти — не страшно */ } };

/** «1-3, 5, 8-» → номера страниц по порядку без повторов; null — если в строке ошибка. */
export function parseRange(text: string, total: number): number[] | null {
  const out: number[] = [];
  for (const part of text.split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(\d*)\s*[-–—]\s*(\d*)$/.exec(part) ?? /^(\d+)$/.exec(part);
    if (!m) return null;
    const a = +(m[1] || 1), b = m[2] === undefined ? a : +(m[2] || total);
    if (a < 1 || b > total || a > b) return null;
    for (let n = a; n <= b; n++) if (!out.includes(n)) out.push(n);
  }
  return out.length ? out : null;
}

const plural = (n: number, one: string, few: string, many: string) =>
  `${n} ${n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many}`;

export function initPrint(d: Deps) {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const dlg = $<HTMLDialogElement>("printDlg");
  const sel = $<HTMLSelectElement>("printer");
  const range = $<HTMLInputElement>("printRange");
  const canvas = $<HTMLCanvasElement>("printPreview");
  let mode = "all", copies = 1, color = true, page = 0, landscape = false;
  let list: number[] = [];
  let desktop = false; // своё окно выбирает принтер и печатает без системного (Windows)
  let systemDialog = false; // macOS: принтер, копии и две стороны — в окне печати macOS

  const seg = (id: string, v: string) => { for (const b of $(id).querySelectorAll<HTMLElement>("button")) b.classList.toggle("on", b.dataset.v === v); };

  function pages(): number[] | null {
    const doc = d.doc()!;
    if (mode === "current") return [d.current()];
    if (mode === "range") return parseRange(range.value, doc.numPages);
    return Array.from({ length: doc.numPages }, (_, i) => i + 1);
  }

  let drawing = Promise.resolve();
  function refresh() {
    const p = pages();
    range.classList.toggle("bad", mode === "range" && !p && range.value.trim() !== "");
    range.hidden = mode !== "range";
    $("printGo").toggleAttribute("disabled", !p);
    list = p ?? [];
    page = Math.min(page, Math.max(0, list.length - 1));
    $("printCount").textContent = p ? `${plural(list.length, "страница", "страницы", "страниц")}${copies > 1 ? ` × ${copies}` : ""}` : "Укажите страницы";
    $("copies").textContent = String(copies);
    $("printPrev").toggleAttribute("disabled", page <= 0);
    $("printNext").toggleAttribute("disabled", page >= list.length - 1);
    $("printAt").textContent = list.length ? `${page + 1} / ${list.length}` : "";
    canvas.classList.toggle("gray", !color);
    const n = list[page], doc = d.doc();
    if (!n || !doc) return;
    // предпросмотр рисуется по очереди, чтобы быстрые щелчки не накладывали отрисовки друг на друга
    drawing = drawing.then(() => list[page] === n ? exp.preview(doc, n, canvas, 220).then((l) => { if (page === 0) landscape = l; }) : undefined).catch(() => {});
  }

  async function open() {
    const doc = d.doc();
    if (!doc) return;
    const saved = load();
    const p = await printers().catch(() => null);
    systemDialog = !!p?.system_dialog;
    desktop = !!p && !systemDialog;
    $("printerRow").hidden = $("copiesRow").hidden = $("duplexRow").hidden = !desktop;
    if (p) {
      sel.innerHTML = "";
      for (const name of p.list) sel.add(new Option(name, name));
      sel.value = p.list.includes(saved.printer ?? "") ? saved.printer! : p.default ?? p.list[0] ?? "";
      if (!p.list.length) sel.add(new Option("Принтеров нет", ""));
    }
    color = saved.color ?? true;
    $<HTMLInputElement>("printDuplex").checked = saved.duplex ?? false;
    seg("printColor", color ? "color" : "gray");
    copies = 1;
    page = 0;
    // выбраны миниатюры — печатаем их, иначе весь документ
    const chosen = d.selection();
    if (chosen.length > 1) {
      mode = "range";
      range.value = chosen.map((i) => i + 1).join(", ");
    } else {
      mode = "all";
      range.value = "";
    }
    seg("printPages", mode);
    $("printGo").textContent = desktop ? "Печать" : "Дальше";
    dlg.returnValue = "";
    dlg.showModal();
    refresh();
  }

  $("printPages").addEventListener("click", (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>("[data-v]")?.dataset.v;
    if (!v) return;
    mode = v;
    seg("printPages", v);
    page = 0;
    refresh();
    if (v === "range") range.focus();
  });
  $("printColor").addEventListener("click", (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>("[data-v]")?.dataset.v;
    if (!v) return;
    color = v === "color";
    seg("printColor", v);
    refresh();
  });
  range.addEventListener("input", () => { page = 0; refresh(); });
  $("copiesRow").addEventListener("click", (e) => {
    const step = +((e.target as HTMLElement).closest<HTMLElement>("[data-d]")?.dataset.d ?? 0);
    if (!step) return;
    copies = Math.min(99, Math.max(1, copies + step));
    refresh();
  });
  $("printPrev").addEventListener("click", () => { page--; refresh(); });
  $("printNext").addEventListener("click", () => { page++; refresh(); });

  dlg.addEventListener("close", async () => {
    const doc = d.doc();
    if (dlg.returnValue !== "ok" || !doc || !list.length) return;
    const duplex = $<HTMLInputElement>("printDuplex").checked;
    store({ printer: sel.value, color, duplex });
    const job = { printer: sel.value, copies, color, duplex, landscape };
    try {
      if (desktop && !job.printer) return d.toast("Нет принтера: подключите его в параметрах Windows", true);
      await exp.print(doc, list, d.progress("Готовлю к печати"), desktop ? async () => {
        d.busy(`Отправляю на «${job.printer}»…`);
        await printSilent(job);
      } : systemDialog ? async () => {
        // окно печати macOS открывается «шторкой» и сразу возвращает управление — страницы для печати
        // держим, пока человек не закончит с ним и не вернётся в программу
        await printSilent(job);
        d.busy("Идёт печать в окне macOS. Когда закончите, щёлкните здесь");
        await nextInteraction();
      } : undefined, !color);
      d.busy(null);
      if (desktop) d.toast(`Отправлено на «${job.printer}»: ${plural(list.length * copies, "страница", "страницы", "страниц")}`);
    } catch (e) {
      console.error(e);
      d.toast(typeof e === "string" ? e : "Не получилось напечатать", true);
    } finally {
      d.busy(null);
    }
  });

  return open;
}

/** Первое нажатие мыши или клавиши в программе (не раньше чем через секунду) — человек вернулся из окна печати. */
function nextInteraction() {
  return new Promise<void>((ok) => {
    const since = Date.now() + 1000;
    const done = () => {
      if (Date.now() < since) return;
      for (const ev of ["pointerdown", "keydown"]) removeEventListener(ev, done, true);
      ok();
    };
    for (const ev of ["pointerdown", "keydown"]) addEventListener(ev, done, true);
  });
}
