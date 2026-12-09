// Оформление страниц: номера, колонтитулы и водяной знак. Пишутся в файл текстом (шрифт Golos — есть кириллица
// и казахские буквы), поэтому видны при печати и в любой программе, а текст находится поиском.
// Положение считается так, как страница видна на экране: у повёрнутых страниц (/Rotate) надпись тоже ровная.
import { PDFDocument, degrees, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";

export type NumberOpts = {
  format: string; // «{n}», «Стр. {n}», «Стр. {n} из {N}», "" — без номера
  pos: "bc" | "br" | "tr";
  start: number; // номер первой страницы
  skipFirst: boolean; // без номера на первой (титульной) странице
  header: string; // вверху слева
  footer: string; // внизу слева
};
export type MarkOpts = { text: string; diagonal: boolean; color: "gray" | "red" | "blue"; opacity: number };

const COLORS = { gray: rgb(0.45, 0.47, 0.52), red: rgb(0.78, 0.16, 0.16), blue: rgb(0.16, 0.27, 0.72) };
const MARGIN = 28; // пт от края
const SIZE = 9.5;

async function font(pdf: PDFDocument) {
  pdf.registerFontkit(fontkit);
  const bytes = new Uint8Array(await (await fetch(new URL("fonts/golos.ttf", document.baseURI).href)).arrayBuffer());
  return pdf.embedFont(bytes, { subset: true });
}

/** Видимые размеры страницы и перевод видимой точки (от левого нижнего угла) в координаты страницы. */
function view(page: PDFPage) {
  const r = ((page.getRotation().angle % 360) + 360) % 360;
  const { x: x0, y: y0, width: W, height: H } = page.getCropBox();
  const side = r === 90 || r === 270;
  const vw = side ? H : W, vh = side ? W : H;
  const at = (vx: number, vy: number) => {
    if (r === 90) return { x: x0 + W - vy, y: y0 + vx };
    if (r === 180) return { x: x0 + W - vx, y: y0 + H - vy };
    if (r === 270) return { x: x0 + vy, y: y0 + H - vx };
    return { x: x0 + vx, y: y0 + vy };
  };
  return { vw, vh, at, rot: r };
}

/** Надпись в видимых координатах: левый край базовой линии в (vx, vy), наклон angle (градусы, против часовой). */
function put(page: PDFPage, f: PDFFont, text: string, vx: number, vy: number, size: number, o: { angle?: number; color?: ReturnType<typeof rgb>; opacity?: number } = {}) {
  const v = view(page);
  const { x, y } = v.at(vx, vy);
  page.drawText(text, { x, y, size, font: f, color: o.color ?? rgb(0.2, 0.22, 0.27), opacity: o.opacity ?? 1, rotate: degrees(v.rot + (o.angle ?? 0)) });
}

/** «Стр. {n} из {N}» → «Стр. 3 из 10». */
export const pageLabel = (format: string, n: number, total: number) => format.replaceAll("{n}", String(n)).replaceAll("{N}", String(total));

export async function addNumbers(bytes: Uint8Array, o: NumberOpts) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const f = await font(pdf);
  const pages = pdf.getPages();
  const counted = pages.length - (o.skipFirst ? 1 : 0);
  const last = o.start + counted - 1;
  pages.forEach((page, i) => {
    if (o.skipFirst && i === 0) return;
    const { vw, vh } = view(page);
    const n = o.start + i - (o.skipFirst ? 1 : 0);
    if (o.format) {
      const label = pageLabel(o.format, n, last);
      const w = f.widthOfTextAtSize(label, SIZE);
      const vx = o.pos === "bc" ? (vw - w) / 2 : vw - MARGIN - w;
      const vy = o.pos === "tr" ? vh - MARGIN : MARGIN - SIZE / 2;
      put(page, f, label, vx, vy, SIZE);
    }
    if (o.header.trim()) put(page, f, o.header.trim(), MARGIN, vh - MARGIN, SIZE);
    if (o.footer.trim()) put(page, f, o.footer.trim(), MARGIN, MARGIN - SIZE / 2, SIZE);
  });
  return pdf.save();
}

export async function addWatermark(bytes: Uint8Array, o: MarkOpts) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const f = await font(pdf);
  const text = o.text.trim();
  for (const page of pdf.getPages()) {
    const { vw, vh } = view(page);
    const angle = o.diagonal ? (Math.atan2(vh, vw) * 180) / Math.PI : 0;
    const a = (angle * Math.PI) / 180;
    // по диагонали — на ~75 % её длины, прямо — на 70 % ширины; не крупнее 160 пт
    const room = o.diagonal ? Math.hypot(vw, vh) * 0.75 : vw * 0.7;
    const size = Math.min(160, room / Math.max(1, f.widthOfTextAtSize(text, 1)));
    const w = f.widthOfTextAtSize(text, size), h = f.heightAtSize(size, { descender: false });
    // центр надписи — в центре страницы
    const vx = vw / 2 - (Math.cos(a) * w) / 2 + (Math.sin(a) * h) / 2;
    const vy = vh / 2 - (Math.sin(a) * w) / 2 - (Math.cos(a) * h) / 2;
    put(page, f, text, vx, vy, size, { angle, color: COLORS[o.color], opacity: o.opacity });
  }
  return pdf.save();
}
