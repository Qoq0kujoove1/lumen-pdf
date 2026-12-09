// Холст вне страницы. OffscreenCanvas есть не везде: в окне программы на Mac рисует движок Safari,
// а в его старых и некоторых сборках OffscreenCanvas нет — тогда обычный холст, которого нет на странице.
export const hasOffscreen = typeof OffscreenCanvas !== "undefined";

export type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;

export function makeCanvas(w: number, h: number): AnyCanvas {
  if (hasOffscreen) return new OffscreenCanvas(w, h);
  return Object.assign(document.createElement("canvas"), { width: w, height: h });
}

export const ctx2d = (c: AnyCanvas) => c.getContext("2d") as CanvasRenderingContext2D;

export function canvasBlob(c: AnyCanvas, type: string, quality?: number): Promise<Blob> {
  if (!(c instanceof HTMLCanvasElement)) return c.convertToBlob({ type, quality });
  return new Promise((ok, bad) => c.toBlob((b) => (b ? ok(b) : bad(new Error("canvas"))), type, quality));
}
