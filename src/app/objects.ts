// Инструменты «Картинки» и «Поля бланка».
import { BoxLayer } from "../boxes";
import type { Kind } from "../formdesign";
import { type Rect, measure } from "../textgeom";
import { baseName, saveFile, systemFont } from "../platform";
import { $, busy, container, openPdfJs, toast, viewer } from "./core";
import { doc, fileName, loadedBytes } from "./state";
import { linesOf } from "./text";
import { pageOp, pick } from "./document";
import { setTool } from "./tools";

// ---------- Картинки документа ----------
export const picLayer = new BoxLayer(viewer, container, {
  cls: "picture", ratio: true,
  items: async (page) => (await (await import("../pictures")).listPictures(loadedBytes, page - 1)).map((p, i) => ({ id: `${page}:${i}`, page, rect: p.rect, title: `Картинка ${p.width}×${p.height} точек. Перетащите, чтобы передвинуть, за угол — изменить размер` })),
  onSelect: (it) => {
    for (const id of ["picReplace", "picSave", "picDelete"]) $<HTMLButtonElement>(id).disabled = !it;
    $("picHint").textContent = it ? "Перетащите картинку или потяните за угол" : "Щёлкните картинку на странице";
  },
  onChange: (it, rect) => changePicture(it.id, "Картинка изменена", { rect }),
});
async function changePicture(id: string, label: string, edit: import("../pictures").PictureEdit) {
  const [page, i] = id.split(":").map(Number);
  await pageOp(label, async (b) => (await import("../pictures")).editPicture(b, page - 1, i, edit), page);
  setTool("picture");
}
$("picReplace").addEventListener("click", () => pick($("picInput") as HTMLInputElement));
$("picInput").addEventListener("change", async () => {
  const input = $("picInput") as HTMLInputElement, file = input.files?.[0], it = picLayer.selected;
  input.value = "";
  if (!file || !it) return;
  const image = new Uint8Array(await file.arrayBuffer());
  if (!(image[0] === 0x89 || (image[0] === 0xff && image[1] === 0xd8))) return toast("Подходят картинки PNG и JPG", true);
  await changePicture(it.id, "Картинка заменена", { image });
});
$("picDelete").addEventListener("click", () => { if (picLayer.selected) void changePicture(picLayer.selected.id, "Картинка удалена", { remove: true }); });
$("picSave").addEventListener("click", async () => {
  const it = picLayer.selected;
  if (!it) return;
  busy("Сохраняю картинку…");
  try {
    const [page, i] = it.id.split(":").map(Number), got = await (await import("../pictures")).takePicture(loadedBytes, page - 1, i);
    let blob: Blob;
    if ("jpg" in got) blob = new Blob([got.jpg as BlobPart], { type: "image/jpeg" });
    else {
      const task = openPdfJs(got.pdf), d = await task.promise, p = await d.getPage(1), vp = p.getViewport({ scale: 1 });
      const c = Object.assign(document.createElement("canvas"), { width: Math.round(vp.width), height: Math.round(vp.height) });
      await p.render({ canvas: c, canvasContext: c.getContext("2d")!, viewport: vp, background: "rgba(0,0,0,0)" }).promise;
      blob = await new Promise<Blob>((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error("картинка не получилась"))), "image/png"));
      c.width = c.height = 0;
      await task.destroy();
    }
    const saved = await saveFile(blob, `${baseName(fileName)} — картинка ${i + 1} (стр. ${page}).${"jpg" in got ? "jpg" : "png"}`);
    if (saved) toast("Картинка сохранена");
  } catch (e) {
    console.error(e);
    toast("Не получилось сохранить картинку", true);
  } finally {
    busy(null);
  }
});

// ---------- Поля бланка ----------
let fldKind: Kind = "text";
const FIELD_NAMES: Record<string, string> = { text: "строка", area: "много строк", check: "галочка", list: "список", other: "поле" };
const fldInfo = new Map<string, import("../formdesign").FieldBox>();
export const fldLayer: BoxLayer = new BoxLayer(viewer, container, {
  cls: "field", ratio: false,
  items: async (page) => (await (await import("../formdesign")).pageFields(loadedBytes, page - 1)).map((f) => {
    const id = `${f.widget}:${f.name}`;
    fldInfo.set(id, f);
    return { id, page, rect: f.rect, title: `${f.name} — ${FIELD_NAMES[f.kind]}`, label: f.kind === "check" ? "" : f.name };
  }),
  onSelect: (it) => {
    const f = it && fldInfo.get(it.id);
    $("fldEdit").hidden = !f;
    $("fldHint").hidden = !!f;
    if (!f) return;
    $<HTMLInputElement>("fldName").value = f.name;
    $<HTMLInputElement>("fldRequired").checked = f.required;
    $("fldOptions").hidden = f.kind !== "list";
    $<HTMLInputElement>("fldOptions").value = f.options.join("; ");
  },
  onChange: (it, rect) => changeFld("Поле изменено", { rect }, it),
  onDraw: async (page, r, click) => {
    if (fldKind === "check") { if (click) r = [r[0] - 6, r[1] - 6, r[0] + 6, r[1] + 6]; }
    else if (click) return fldLayer.select(null);
    await addFlds([{ page, rect: r, kind: fldKind, name: await fldLabel(page, r) }]);
  },
});
/** Имя поля — по подписи слева на той же строке или над полем. */
async function fldLabel(page: number, r: Rect) {
  const mid = (r[1] + r[3]) / 2, ls = await linesOf(page);
  const clean = (s: string) => s.replace(/[_.…]{2,}/g, " ").replace(/[\s:;,–—-]+$/, "").replace(/^[\s:;,.)–—-]+/, "").trim();
  const row = ls.filter((l) => l.rect[1] - 3 < mid && l.rect[3] + 3 > mid);
  const words = row.flatMap((l) => l.words).filter((w) => w.x < r[0] - 1).sort((a, b) => a.x - b.x);
  const after = words.slice(words.findLastIndex((w) => /_{3,}/.test(w.text)) + 1).map((w) => w.text).join(" ");
  const right = clean(row.flatMap((l) => l.words).filter((w) => w.x >= r[2] - 1).sort((a, b) => a.x - b.x).slice(0, 5).map((w) => w.text).join(" "));
  const above = ls.filter((l) => l.rect[1] >= r[3] - 2 && l.rect[1] < r[3] + 22 && l.rect[0] < r[2] && l.rect[2] > r[0]).sort((a, b) => a.rect[1] - b.rect[1])[0];
  return (r[2] - r[0] < 25 && right) || clean(after) || (above && clean(above.text)) || "Поле";
}
async function addFlds(list: import("../formdesign").NewField[]) {
  let names: string[] = [];
  await pageOp(list.length > 1 ? `Добавлено полей: ${list.length}` : "Поле добавлено", async (b) => { const out = await (await import("../formdesign")).addFields(b, list); names = out.names; return out.bytes; }, list[0].page);
  setTool("fields");
  if (names.length === 1) await selectFld(list[0].page, names[0]);
}
async function selectFld(page: number, name: string) {
  const it = (await fldLayer.list(page)).find((x) => fldInfo.get(x.id)?.name === name);
  if (it) fldLayer.select(it);
}
async function changeFld(label: string, patch: import("../formdesign").FieldPatch, it = fldLayer.selected) {
  if (!it) return;
  const f = fldInfo.get(it.id)!;
  let name = f.name;
  await pageOp(label, async (b) => { const out = await (await import("../formdesign")).changeField(b, f.name, f.widget, patch, systemFont); name = out.name; return out.bytes; }, it.page);
  setTool("fields");
  if (!patch.remove) await selectFld(it.page, name);
}
for (const b of $("fldKind").querySelectorAll<HTMLElement>("button")) b.addEventListener("click", () => {
  fldKind = b.dataset.v as Kind;
  for (const x of $("fldKind").querySelectorAll("button")) x.classList.toggle("on", x === b);
});
$("fldName").addEventListener("change", () => { const v = $<HTMLInputElement>("fldName").value.trim(); if (v) void changeFld("Поле переименовано", { name: v }); });
$("fldRequired").addEventListener("change", () => changeFld("Поле изменено", { required: $<HTMLInputElement>("fldRequired").checked }));
$("fldOptions").addEventListener("change", () => { const options = $<HTMLInputElement>("fldOptions").value.split(";").map((s) => s.trim()).filter(Boolean); if (options.length) void changeFld("Список изменён", { options }); });
$("fldDelete").addEventListener("click", () => changeFld("Поле удалено", { remove: true }));
$("fldFind").addEventListener("click", async () => {
  if (!doc) return;
  const n = viewer.currentPageNumber, found: { rect: Rect; kind: Kind; name?: string }[] = [];
  busy("Ищу места для полей…");
  try {
    for (const m of measure(await (await doc.getPage(n)).getTextContent())) for (const hit of m.item.str.matchAll(/_{4,}|[☐□]/g)) {
      const rect: Rect = [m.x(hit.index), m.y0, m.x(hit.index + hit[0].length), m.y1], p = found.at(-1), box = hit[0][0] !== "_";
      if (p && !box && p.kind === "text" && Math.abs(p.rect[1] - rect[1]) < 1 && rect[0] - p.rect[2] < 2) p.rect[2] = rect[2]; // черта из нескольких кусков
      else found.push({ rect, kind: box ? "check" : "text" });
    }
    // пустые ячейки таблиц, у которых слева или сверху есть подпись
    const task = openPdfJs(loadedBytes, true), { readLayout } = await import("../layout"), { splitTables } = await import("../rich");
    const [lay] = await readLayout(await task.promise, [n], () => {}, false);
    for (const { t, cells } of splitTables(lay.rows, lay.tables ?? []).placed) for (const row of t.rows) for (const c of row) {
      const textOf = (x: typeof c | undefined) => (x ? (cells.get(x) ?? []).map((l) => l.runs.map((r) => r.text).join(" ")).join(" ").trim() : "");
      const w = t.xs[c.c + c.span] - t.xs[c.c], h = t.ys[c.r + 1] - t.ys[c.r];
      if (c.vmerge === "continue" || textOf(c) || w < 30 || h < 9 || h > 90) continue;
      const left = textOf(row.filter((x) => x.c < c.c && textOf(x)).at(-1)), head = textOf(t.rows[0].find((x) => x.c <= c.c && x.c + x.span > c.c));
      if (!left && !head) continue;
      const name = left && head && head !== left && t.xs.length > 3 ? `${head} — ${left}` : left || head;
      const [x0, y1] = [t.xs[c.c] + 1.5, lay.height - t.ys[c.r] - 1.5];
      found.push({ rect: [x0, y1 - h + 3, x0 + w - 3, y1], kind: h > 34 ? "area" : "text", name });
    }
    await task.destroy();
  } catch (e) {
    console.error(e);
  } finally {
    busy(null);
  }
  const have = await fldLayer.list(n);
  const fresh = found.filter((f) => !have.some((h) => h.rect[0] < f.rect[2] && h.rect[2] > f.rect[0] && h.rect[1] < f.rect[3] && h.rect[3] > f.rect[1]));
  if (!fresh.length) return toast("Подчёркиваний, пустых ячеек и квадратиков не нашлось — обведите места мышью");
  const list = [];
  for (const f of fresh) list.push({ page: n, rect: f.rect, kind: f.kind, name: f.name ?? await fldLabel(n, f.rect) });
  await addFlds(list);
});
addEventListener("keydown", (e) => {
  const layer = picLayer.active ? picLayer : fldLayer.active ? fldLayer : null, it = layer?.selected;
  if (!it || (e.target as HTMLElement).closest("input, textarea, select, dialog, .side")) return;
  const step = e.shiftKey ? 10 : 1, d: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
  if (e.key === "Delete") { e.preventDefault(); $(layer === picLayer ? "picDelete" : "fldDelete").click(); }
  else if (d[e.key]) {
    e.preventDefault();
    const [dx, dy] = d[e.key], r: Rect = [it.rect[0] + dx, it.rect[1] + dy, it.rect[2] + dx, it.rect[3] + dy];
    if (layer === picLayer) void changePicture(it.id, "Картинка изменена", { rect: r }); else void changeFld("Поле изменено", { rect: r });
  }
});
