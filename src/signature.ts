// Подпись: нарисовать мышью/пером или взять картинку (подпись, печать). Результат — PNG с прозрачным фоном,
// дальше он ставится на страницу как обычная картинка (редактор «stamp» pdf.js) — её можно двигать и растягивать.
import { canProtect, isSealed, openText, sealText } from "./secure";

export const SIGN_KEY = "as-pdf.signature";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function setupSignature(onReady: (png: File) => void) {
  const dlg = $<HTMLDialogElement>("signDlg");
  const pad = $<HTMLCanvasElement>("signPad");
  const ctx = pad.getContext("2d")!;
  const preview = $<HTMLImageElement>("signPreview");
  const savedBtn = $<HTMLButtonElement>("signSaved");
  let mode: "draw" | "image" = "draw";
  let drawn = false;
  let image: HTMLCanvasElement | null = null;

  const clear = () => {
    ctx.clearRect(0, 0, pad.width, pad.height);
    drawn = false;
    image = null;
    preview.removeAttribute("src");
  };

  // Рисование: сглаживаем по средним точкам, толщина слегка зависит от скорости — похоже на ручку.
  let last: { x: number; y: number; t: number; w: number } | null = null;
  let mid: { x: number; y: number } | null = null;
  const pos = (e: PointerEvent) => {
    const r = pad.getBoundingClientRect();
    return { x: ((e.clientX - r.left) * pad.width) / r.width, y: ((e.clientY - r.top) * pad.height) / r.height, t: e.timeStamp };
  };
  pad.addEventListener("pointerdown", (e) => {
    pad.setPointerCapture(e.pointerId);
    const p = pos(e);
    last = { ...p, w: 4 };
    mid = p;
    ctx.fillStyle = ctx.strokeStyle = "#13235B";
    ctx.beginPath();
    ctx.arc(p.x, p.y, 2, 0, Math.PI * 2);
    ctx.fill();
    drawn = true;
  });
  pad.addEventListener("pointermove", (e) => {
    if (!last || !mid) return;
    for (const ev of e.getCoalescedEvents?.() ?? [e]) {
      const p = pos(ev);
      const v = Math.hypot(p.x - last.x, p.y - last.y) / Math.max(1, p.t - last.t);
      const w: number = last.w * 0.7 + Math.max(2, 6 - v * 1.6) * 0.3;
      const m = { x: (p.x + last.x) / 2, y: (p.y + last.y) / 2 };
      ctx.lineWidth = w;
      ctx.lineCap = ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(mid.x, mid.y);
      ctx.quadraticCurveTo(last.x, last.y, m.x, m.y);
      ctx.stroke();
      last = { ...p, w };
      mid = m;
    }
  });
  const up = () => { last = mid = null; };
  pad.addEventListener("pointerup", up);
  pad.addEventListener("pointercancel", up);

  // Картинка: белый и почти белый фон делаем прозрачным, чтобы подпись не закрывала текст под собой.
  $<HTMLInputElement>("signFile").addEventListener("change", async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    (e.target as HTMLInputElement).value = "";
    if (!f) return;
    const bmp = await createImageBitmap(f);
    const k = Math.min(1, 1200 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    const cx = c.getContext("2d")!;
    cx.drawImage(bmp, 0, 0, c.width, c.height);
    const d = cx.getImageData(0, 0, c.width, c.height);
    for (let i = 0; i < d.data.length; i += 4) {
      const lum = Math.min(d.data[i], d.data[i + 1], d.data[i + 2]);
      if (lum > 235) d.data[i + 3] = 0;
      else if (lum > 200) d.data[i + 3] = Math.round((d.data[i + 3] * (235 - lum)) / 35);
    }
    cx.putImageData(d, 0, 0);
    image = c;
    preview.src = c.toDataURL("image/png");
  });

  const setMode = (m: typeof mode) => {
    mode = m;
    for (const b of $("signMode").querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", b.dataset.mode === m);
    $("signPadWrap").hidden = m !== "draw";
    $("signImgWrap").hidden = m !== "image";
  };
  $("signMode").addEventListener("click", (e) => {
    const m = (e.target as HTMLElement).closest<HTMLButtonElement>("button")?.dataset.mode;
    if (m) setMode(m as typeof mode);
  });
  $("signClear").addEventListener("click", clear);

  /** Обрезает прозрачные поля вокруг подписи. */
  const trim = (src: HTMLCanvasElement) => {
    const d = src.getContext("2d")!.getImageData(0, 0, src.width, src.height).data;
    let x0 = src.width, y0 = src.height, x1 = -1, y1 = -1;
    for (let y = 0; y < src.height; y++)
      for (let x = 0; x < src.width; x++)
        if (d[(y * src.width + x) * 4 + 3] > 8) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    if (x1 < 0) return null;
    const m = 8;
    const out = document.createElement("canvas");
    out.width = x1 - x0 + 1 + m * 2;
    out.height = y1 - y0 + 1 + m * 2;
    out.getContext("2d")!.drawImage(src, x0, y0, x1 - x0 + 1, y1 - y0 + 1, m, m, x1 - x0 + 1, y1 - y0 + 1);
    return out;
  };

  const emit = async (c: HTMLCanvasElement) => {
    const blob = await new Promise<Blob>((ok) => c.toBlob((b) => ok(b!), "image/png"));
    onReady(new File([blob], "Подпись.png", { type: "image/png" }));
  };

  const saved = () => { try { return localStorage.getItem(SIGN_KEY); } catch { return null; } };
  savedBtn.addEventListener("click", async () => {
    const stored = saved();
    if (!stored) return;
    let url: string;
    try { url = await openText(stored); } catch { savedBtn.hidden = true; return; } // с другого компьютера — не прочесть
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    c.getContext("2d")!.drawImage(img, 0, 0);
    dlg.close("saved");
    emit(c);
  });

  dlg.addEventListener("close", () => {
    if (dlg.returnValue !== "ok") return;
    const c = trim(mode === "draw" ? (drawn ? pad : document.createElement("canvas")) : image ?? document.createElement("canvas"));
    if (!c) return;
    if (($("signRemember") as HTMLInputElement).checked) {
      // ключом учётной записи Windows: скопированная на другой компьютер подпись не расшифруется
      sealText(c.toDataURL("image/png")).then((v) => localStorage.setItem(SIGN_KEY, v)).catch(() => { /* не запоминаем */ });
    }
    emit(c);
  });

  return () => {
    clear();
    setMode("draw");
    savedBtn.hidden = !saved();
    dlg.returnValue = "";
    dlg.showModal();
  };
}

/** Подпись, запомненная до шифрования, — зашифровать на месте (при запуске программы). */
export async function sealStoredSignature() {
  let v: string | null = null;
  try { v = localStorage.getItem(SIGN_KEY); } catch { return; }
  if (!v || isSealed(v) || !(await canProtect())) return;
  try { localStorage.setItem(SIGN_KEY, await sealText(v)); } catch { /* оставим как было */ }
}
