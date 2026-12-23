// Картинки внутри PDF: найти, заменить, передвинуть, растянуть, удалить, сохранить отдельно.
// Картинка в PDF — команда «нарисуй рисунок /Im1 при такой-то матрице» в потоке страницы или вложенной формы.
// Меняем только эту команду, остальной поток остаётся байт в байт.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObjectCopier, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, type PDFPage } from "pdf-lib";
import { cleanSave } from "./clean";
import type { Rect } from "./textgeom";
import { I, mul, parseOps, pt, type M } from "./textedit";

type Level = { s: number; ctm: M; clip: Rect | null };
type Found = { m: M; name: string | null; stream?: PDFRawStream; s: number; e: number; levels: Level[]; form: PDFRef | null; res?: PDFDict; data: Uint8Array };
export type PictureInfo = { rect: Rect; width: number; height: number };

const inv = (m: M): M => {
  const d = m[0] * m[3] - m[1] * m[2] || 1e-9;
  return [m[3] / d, -m[1] / d, -m[2] / d, m[0] / d, (m[2] * m[5] - m[3] * m[4]) / d, (m[1] * m[4] - m[0] * m[5]) / d];
};
const box = (m: M, [x0, y0, x1, y1]: Rect = [0, 0, 1, 1]): Rect => {
  const ps = [pt(m, x0, y0), pt(m, x1, y0), pt(m, x0, y1), pt(m, x1, y1)];
  return [Math.min(...ps.map((p) => p[0])), Math.min(...ps.map((p) => p[1])), Math.max(...ps.map((p) => p[0])), Math.max(...ps.map((p) => p[1]))];
};
const num = (o: unknown) => (o instanceof PDFNumber ? o.asNumber() : 0);
const f = (n: number) => String(+n.toFixed(5));

function pageData(pdf: PDFDocument, page: PDFPage) {
  const c = page.node.Contents(), list = c instanceof PDFArray ? c.asArray().map((r) => pdf.context.lookup(r)) : c ? [c] : [];
  const parts = list.map((s) => (s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s instanceof PDFStream ? s.getContents() : new Uint8Array()));
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length + 1, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; out[o++] = 10; }
  return out;
}

function walk(pdf: PDFDocument, data: Uint8Array, res: PDFDict | undefined, ctm: M, clip: Rect | null, form: PDFRef | null, depth: number, out: Found[]) {
  const ops = parseOps(data);
  let gs: Level = { s: 0, ctm, clip };
  const stack: Level[] = [];
  let path: [number, number][] = [], clipping = false;
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  const add = (name: string | null, s: number, e: number, stream?: PDFRawStream) => out.push({ m: gs.ctm, name, stream, s, e, levels: [...stack.slice(1), ...(stack.length ? [gs] : [])].map((l, i) => ({ s: l.s, ctm: stack[i].ctm, clip: stack[i].clip })).concat({ s, ctm: gs.ctm, clip: gs.clip }), form, res, data });
  for (const [i, o] of ops.entries()) {
    const a = o.args;
    switch (o.op) {
      case "q": stack.push(gs); gs = { ...gs, s: o.s }; break;
      case "Q": gs = stack.pop() ?? gs; break;
      case "cm": gs = { ...gs, ctm: mul(a.map(n) as M, gs.ctm) }; break;
      case "re": { const [x, y, w, h] = a.map(n); path.push(pt(gs.ctm, x, y), pt(gs.ctm, x + w, y), pt(gs.ctm, x, y + h), pt(gs.ctm, x + w, y + h)); break; }
      case "m": case "l": path.push(pt(gs.ctm, n(a[0]), n(a[1]))); break;
      case "c": path.push(pt(gs.ctm, n(a[4]), n(a[5]))); break;
      case "v": case "y": path.push(pt(gs.ctm, n(a[2]), n(a[3]))); break;
      case "W": case "W*": clipping = true; break;
      case "n": case "f": case "F": case "f*": case "S": case "s": case "B": case "B*": case "b": case "b*":
        if (clipping && path.length) {
          const r: Rect = [Math.min(...path.map((p) => p[0])), Math.min(...path.map((p) => p[1])), Math.max(...path.map((p) => p[0])), Math.max(...path.map((p) => p[1]))];
          gs = { ...gs, clip: gs.clip ? [Math.max(r[0], gs.clip[0]), Math.max(r[1], gs.clip[1]), Math.min(r[2], gs.clip[2]), Math.min(r[3], gs.clip[3])] : r };
        }
        path = []; clipping = false;
        break;
      case "ID": if (ops[i - 1]?.op === "BI") add(null, ops[i - 1].s, o.e); break;
      case "Do": {
        const xo = res?.lookup(PDFName.of("XObject")), ref = xo instanceof PDFDict ? xo.get(PDFName.of(String(a[0]))) : undefined;
        const s = ref ? pdf.context.lookup(ref) : undefined;
        if (!(s instanceof PDFRawStream)) break;
        const kind = String(s.dict.get(PDFName.of("Subtype")));
        if (kind === "/Image") add(String(a[0]), o.s, o.e, s);
        else if (kind === "/Form" && depth < 4 && ref instanceof PDFRef) {
          const mtx = s.dict.lookup(PDFName.of("Matrix")), fres = s.dict.lookup(PDFName.of("Resources"));
          const m = mul(mtx instanceof PDFArray ? (mtx.asArray().map(num) as M) : I, gs.ctm);
          const bb = s.dict.lookup(PDFName.of("BBox"));
          walk(pdf, decodePDFRawStream(s).decode(), fres instanceof PDFDict ? fres : res, m, bb instanceof PDFArray ? box(m, bb.asArray().map(num) as Rect) : gs.clip, ref, depth + 1, out);
        }
        break;
      }
    }
  }
}

/** Картинки страницы; совсем мелкие (точки, полоски) не показываем. */
function find(pdf: PDFDocument, index: number) {
  const page = pdf.getPage(index), out: Found[] = [];
  walk(pdf, pageData(pdf, page), page.node.Resources(), I, null, null, 0, out);
  return out.filter((x) => { const r = box(x.m); return r[2] - r[0] > 5 && r[3] - r[1] > 5; });
}
const load = (bytes: Uint8Array) => PDFDocument.load(bytes, { updateMetadata: false });

export async function listPictures(bytes: Uint8Array, index: number): Promise<PictureInfo[]> {
  return find(await load(bytes), index).map((x) => ({
    rect: box(x.m),
    width: num(x.stream?.dict.lookup(PDFName.of("Width"))) || Math.round(Math.hypot(x.m[0], x.m[1])),
    height: num(x.stream?.dict.lookup(PDFName.of("Height"))) || Math.round(Math.hypot(x.m[2], x.m[3])),
  }));
}

export type PictureEdit = { remove: true } | { rect: Rect } | { image: Uint8Array };

/** Меняет картинку номер i (с 0) на странице index. */
export async function editPicture(bytes: Uint8Array, index: number, i: number, edit: PictureEdit) {
  const pdf = await load(bytes), page = pdf.getPage(index), p = find(pdf, index)[i];
  if (!p) throw new Error("картинка не найдена");
  const enc = (s: string) => new TextEncoder().encode(s);
  // свои ресурсы этому потоку: словарь бывает общим с другими страницами
  const holder = p.form ? (pdf.context.lookup(p.form) as PDFRawStream).dict : page.node;
  const res = (p.res ?? pdf.context.obj({})).clone(pdf.context);
  const xo = res.lookup(PDFName.of("XObject"));
  const names = xo instanceof PDFDict ? xo.clone(pdf.context) : pdf.context.obj({});
  res.set(PDFName.of("XObject"), names);
  holder.set(PDFName.of("Resources"), res);

  const patches: { s: number; e: number; b: Uint8Array }[] = [];
  const old = p.data.slice(p.s, p.e);
  const draw = (m: M, ctm: M, what: Uint8Array) => {
    const head = enc(` q ${mul(m, inv(ctm)).map(f).join(" ")} cm `), out = new Uint8Array(head.length + what.length + 3);
    out.set(head); out.set(what, head.length); out.set(enc(" Q "), head.length + what.length);
    return out;
  };
  if ("remove" in edit) patches.push({ s: p.s, e: p.e, b: enc(" ") });
  else if ("image" in edit) {
    const png = edit.image[0] === 0x89, img = png ? await pdf.embedPng(edit.image) : await pdf.embedJpg(edit.image);
    let k = 1;
    while (names.has(PDFName.of(`LumenIm${k}`))) k++;
    names.set(PDFName.of(`LumenIm${k}`), img.ref);
    // вписываем в место прежней с сохранением пропорций
    const w = Math.hypot(p.m[0], p.m[1]), h = Math.hypot(p.m[2], p.m[3]), s = Math.min(w / img.width, h / img.height);
    const [sx, sy] = [(img.width * s) / w, (img.height * s) / h];
    patches.push({ s: p.s, e: p.e, b: draw(mul([sx, 0, 0, sy, (1 - sx) / 2, (1 - sy) / 2], p.m), p.m, enc(`/LumenIm${k} Do`)) });
  } else {
    const a = box(p.m), r = edit.rect, sx = (r[2] - r[0]) / (a[2] - a[0]), sy = (r[3] - r[1]) / (a[3] - a[1]);
    const m = mul(p.m, [sx, 0, 0, sy, r[0] - a[0] * sx, r[1] - a[1] * sy]);
    // обрезка вокруг картинки (Word её всегда ставит) закрыла бы её на новом месте — рисуем до начала этой обрезки
    const free = (l: Level) => !l.clip || (l.clip[0] <= r[0] + 0.5 && l.clip[1] <= r[1] + 0.5 && l.clip[2] >= r[2] - 0.5 && l.clip[3] >= r[3] - 0.5);
    const at = p.levels.findLast(free) ?? p.levels[0];
    if (at.s === p.s) patches.push({ s: p.s, e: p.e, b: draw(m, at.ctm, old) });
    else patches.push({ s: at.s, e: at.s, b: draw(m, at.ctm, old) }, { s: p.s, e: p.e, b: enc(" ") });
  }
  const parts: Uint8Array[] = [];
  let pos = 0;
  for (const x of patches.sort((a, b) => a.s - b.s)) { parts.push(p.data.subarray(pos, x.s), x.b); pos = x.e; }
  parts.push(p.data.subarray(pos));
  const data = new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer());
  // удалённая и заменённая картинка не должна остаться в файле
  if (p.name && !parseOps(data).some((o) => o.op === "Do" && o.args[0] === p.name)) names.delete(PDFName.of(p.name));
  if (p.form) {
    const dict = holder as PDFDict;
    dict.delete(PDFName.of("Filter")); dict.delete(PDFName.of("DecodeParms"));
    pdf.context.assign(p.form, pdf.context.flateStream(data, Object.fromEntries(dict.entries().map(([k, v]) => [k.asString().slice(1), v]))));
  } else page.node.set(PDFName.of("Contents"), pdf.context.register(pdf.context.flateStream(data)));
  return cleanSave(pdf);
}

/** Картинка отдельно: JPEG — исходными байтами, остальное — страницей PDF в размер картинки (её рисует pdf.js). */
export async function takePicture(bytes: Uint8Array, index: number, i: number): Promise<{ jpg: Uint8Array } | { pdf: Uint8Array }> {
  const pdf = await load(bytes), p = find(pdf, index)[i];
  if (!p) throw new Error("картинка не найдена");
  const d = p.stream?.dict, get = (k: string) => d?.lookup(PDFName.of(k));
  const filter = get("Filter"), one = filter instanceof PDFArray ? (filter.size() === 1 ? String(filter.get(0)) : "") : String(filter);
  const cs = get("ColorSpace"), icc = cs instanceof PDFArray && String(cs.get(0)) === "/ICCBased" ? num((cs.lookup(1) as PDFStream).dict.lookup(PDFName.of("N"))) : 0;
  if (p.stream && one === "/DCTDecode" && !get("SMask") && !get("Mask") && !get("Decode") && (/^\/Device(RGB|Gray)$/.test(String(cs)) || icc === 1 || icc === 3)) return { jpg: p.stream.getContents() };
  const out = await PDFDocument.create();
  let w = num(get("Width")) || Math.hypot(p.m[0], p.m[1]) * 3, h = num(get("Height")) || Math.hypot(p.m[2], p.m[3]) * 3;
  const k = Math.min(1, Math.sqrt(40e6 / (w * h)), 14000 / w, 14000 / h); // 40 Мп — предел холста
  [w, h] = [w * k, h * k];
  const page = out.addPage([w, h]), copier = PDFObjectCopier.for(pdf.context, out.context);
  if (p.stream) page.node.set(PDFName.of("Resources"), out.context.obj({ XObject: { P: out.context.register(copier.copy(p.stream)) } }));
  else if (p.res) page.node.set(PDFName.of("Resources"), copier.copy(p.res));
  const body = p.stream ? new TextEncoder().encode("/P Do") : p.data.slice(p.s, p.e);
  const head = new TextEncoder().encode(`${f(w)} 0 0 ${f(h)} 0 0 cm `), data = new Uint8Array(head.length + body.length);
  data.set(head); data.set(body, head.length);
  page.node.set(PDFName.of("Contents"), out.context.register(out.context.flateStream(data)));
  return { pdf: await out.save() };
}
