// Сжатие: пережимаем картинки в JPEG и уменьшаем слишком крупные. Текст, пометки и поля форм не трогаем.
// Разбираем только то, что умеем надёжно: JPEG (RGB/серый) и несжатые без потерь RGB/серые 8 бит без предиктора.
import { canvasBlob, ctx2d, makeCanvas } from "./canvas";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, type PDFContext, type PDFObject } from "pdf-lib";
import { cleanSave } from "./clean";

export type Level = "medium" | "strong";
export const LEVELS: Record<Level, { name: string; hint: string; maxPx: number; q: number }> = {
  medium: { name: "Среднее", hint: "Картинки до 2200 точек по длинной стороне — читается и печатается как раньше", maxPx: 2200, q: 0.75 },
  strong: { name: "Сильное", hint: "До 1500 точек и заметнее сжатие — для отправки по почте", maxPx: 1500, q: 0.6 },
};

const N = (s: string) => PDFName.of(s);
const num = (o: PDFObject | undefined) => (o instanceof PDFNumber ? o.asNumber() : 0);

/** Сколько цветовых каналов у пространства (1 — серый, 3 — RGB), 0 — не берёмся (CMYK, Indexed, Lab…). */
function channels(ctx: PDFContext, cs: PDFObject | undefined): number {
  const o = cs instanceof PDFRef ? ctx.lookup(cs) : cs;
  if (o === N("DeviceGray")) return 1;
  if (o === N("DeviceRGB")) return 3;
  if (o instanceof PDFArray && o.get(0) === N("ICCBased")) {
    const s = ctx.lookup(o.get(1));
    const n = s instanceof PDFRawStream ? num(s.dict.get(N("N"))) : 0;
    return n === 1 || n === 3 ? n : 0;
  }
  return 0;
}

async function inflate(data: Uint8Array) {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function decode(ctx: PDFContext, s: PDFRawStream): Promise<ImageBitmap | ImageData | null> {
  const d = s.dict;
  if (d.has(N("ImageMask")) || d.has(N("Mask")) || d.has(N("Decode"))) return null; // маски по цвету и инверсия — не трогаем
  let filter = d.get(N("Filter"));
  if (filter instanceof PDFArray) filter = filter.size() === 1 ? filter.get(0) : undefined;
  const ch = channels(ctx, d.get(N("ColorSpace")));
  const w = num(d.get(N("Width"))), h = num(d.get(N("Height")));
  if (!ch || !w || !h) return null;
  if (filter === N("DCTDecode")) return createImageBitmap(new Blob([s.contents as BlobPart], { type: "image/jpeg" }));
  if (filter === N("FlateDecode") && !d.has(N("DecodeParms")) && num(d.get(N("BitsPerComponent"))) === 8) {
    const raw = await inflate(s.contents);
    if (raw.length < w * h * ch) return null;
    const img = new ImageData(w, h);
    for (let i = 0, j = 0; i < w * h; i++, j += ch) {
      img.data[i * 4] = raw[j];
      img.data[i * 4 + 1] = raw[j + (ch === 3 ? 1 : 0)];
      img.data[i * 4 + 2] = raw[j + (ch === 3 ? 2 : 0)];
      img.data[i * 4 + 3] = 255;
    }
    return img;
  }
  return null;
}

export async function compress(bytes: Uint8Array, level: Level, onProgress: (done: number, total: number) => void) {
  const { maxPx, q } = LEVELS[level];
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = pdf.context;
  const images = ctx.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFRawStream && o.dict.get(N("Subtype")) === N("Image")) as [PDFRef, PDFRawStream][];
  let changed = 0;
  for (const [i, [ref, s]] of images.entries()) {
    onProgress(i, images.length);
    const w = num(s.dict.get(N("Width"))), h = num(s.dict.get(N("Height")));
    if (w * h < 200 * 200) continue; // значки и линии — выигрыша нет
    const src = await decode(ctx, s).catch(() => null);
    if (!src) continue;
    const k = Math.min(1, maxPx / Math.max(w, h));
    const nw = Math.max(1, Math.round(w * k)), nh = Math.max(1, Math.round(h * k));
    const canvas = makeCanvas(nw, nh);
    const c2 = ctx2d(canvas);
    c2.imageSmoothingQuality = "high";
    if (src instanceof ImageData) {
      const full = makeCanvas(w, h);
      ctx2d(full).putImageData(src, 0, 0);
      c2.drawImage(full, 0, 0, nw, nh);
    } else {
      c2.drawImage(src, 0, 0, nw, nh);
      src.close();
    }
    const jpg = new Uint8Array(await (await canvasBlob(canvas, "image/jpeg", q)).arrayBuffer());
    if (jpg.length > s.contents.length * 0.9) continue; // заметно не уменьшилось — оставляем как было
    const dict = ctx.obj({ Type: "XObject", Subtype: "Image", Width: nw, Height: nh, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "DCTDecode" }) as PDFDict;
    // прозрачность (мягкая маска) накладывается на единичный квадрат — её размер может отличаться от картинки
    for (const key of ["SMask", "Interpolate", "Intent", "OC", "Metadata"]) {
      const v = s.dict.get(N(key));
      if (v) dict.set(N(key), v);
    }
    ctx.assign(ref, PDFRawStream.of(dict, jpg));
    changed++;
  }
  onProgress(images.length, images.length);
  return { bytes: await cleanSave(pdf), changed, total: images.length };
}
