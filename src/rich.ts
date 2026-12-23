// Документы с вёрсткой: Word (.docx) и веб-страница — из разбора страниц layout.ts.
// Word: каждая страница — свой раздел с тем же размером листа и нулевыми полями. Строки встают на свои места
// по высоте (интервал перед абзацем + точная высота строки), отступ слева — как в PDF, части строки — по табуляциям.
// Строки одного абзаца склеиваются в настоящий абзац (выделяется и оформляется целиком), строки в нём
// кончаются там же, где в PDF. Ширину текста подгоняем межбуквенным интервалом (шрифт Word может быть
// чуть шире или уже исходного). Картинки — отдельными рисунками на своих местах за текстом.
import { natural, type PageLayout, type PageTable, type Picture, type Row, type Run, type Turned } from "./layout";
import { cellAt, type Cell } from "./tables";
import { zip, type ZipEntry } from "./zip";

const XML_ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => XML_ESC[c]).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");
export const XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;

export const tw = (pt: number) => Math.round(pt * 20); // двадцатые доли пункта
const emu = (pt: number) => Math.round(pt * 12700);

// ---------- Ширина текста ----------
/**
 * Поправка, чтобы текст шрифтом Word занял ту же ширину, что в PDF (пт): word — к каждому пробелу
 * (строка выключена по ширине), letter — к каждой букве (шрифт Word чуть шире или уже исходного).
 */
function widthFix(r: Run) {
  const n = [...r.text].length;
  const spaces = r.text.match(/ /g)?.length ?? 0;
  const diff = r.x1 - r.x0 - natural(r.text, r.font, r.bold, r.italic, r.size);
  // шрифт заменён похожим — ширина букв другая, поправка к буквам; иначе
  // лишняя ширина: чуть-чуть — другой шрифт (к буквам), заметно — выключка по ширине (к пробелам)
  if (!r.sub && spaces && diff / spaces > r.size * 0.12) return { letter: 0, word: Math.min(diff / spaces, r.size) };
  if (n < 2) return { letter: 0, word: 0 };
  return { letter: Math.max(-r.size * 0.2, Math.min(r.size * 0.3, diff / n)), word: 0 };
}

/** Строка по ширине шире, чем в PDF (Word умеет сжимать пробелы, LibreOffice — нет): чуть сдвигаем буквы. */
function squeeze(r: Run) {
  const n = [...r.text].length, diff = r.x1 - r.x0 - natural(r.text.trimEnd(), r.font, r.bold, r.italic, r.size);
  return diff < -0.4 ? Math.max(-r.size * 0.05, Math.min(-0.05, diff / n)) : 0;
}

// ---------- Абзацы ----------
export type Block = { rows: Row[] };
const first = (r: Row) => r.segs[0][0];
const right = (r: Row) => r.segs.at(-1)!.at(-1)!.x1;
const left = (r: Row) => first(r).x0;

/** Строки одного абзаца: одна часть, тот же размер, ровный шаг, тот же левый край, предыдущая строка — полная. */
function canJoin(b: Block, r: Row) {
  const prev = b.rows.at(-1)!;
  if (r.segs.length !== 1 || prev.segs.length !== 1 || r.mark) return false;
  if (Math.abs(prev.size - r.size) > prev.size * 0.08) return false;
  // прежняя строка целиком одним оформлением, эта — целиком другим (жирный заголовок и обычный текст под ним)
  const [a, z] = [prev.segs[0], r.segs[0]];
  const mono = (s: Run[]) => s.every((x) => x.bold === s[0].bold && x.italic === s[0].italic && x.font === s[0].font && x.color === s[0].color);
  if (mono(a) && mono(z) && b.rows.every((x) => mono(x.segs[0])) && (a[0].bold !== z[0].bold || a[0].italic !== z[0].italic || a[0].color !== z[0].color) && !z[0].link && !a[0].link) return false;
  const step = r.y - prev.y;
  if (step < prev.size * 0.95 || step > prev.size * 1.9) return false;
  if (b.rows.length >= 2) {
    const s0 = b.rows[1].y - b.rows[0].y;
    if (Math.abs(step - s0) > s0 * 0.12) return false;
    if (Math.abs(left(r) - left(b.rows[1])) > 2) return false;
  } else {
    const indent = left(b.rows[0]) - left(r);
    if (b.rows[0].mark && Math.abs(indent) > prev.size * 0.5 && Math.abs(b.rows[0].mark.x0 - left(r)) > 2) return false;
    if (indent < -prev.size * 0.5 || indent > prev.size * 6) return false; // висячая строка или красная строка
  }
  const maxRight = Math.max(...b.rows.map(right), right(r));
  // первое слово этой строки на прежней не поместилось бы — значит, её перенесли, а не начали новый абзац
  const f = first(r), word = r.segs[0].map((x) => x.text).join("").trim().split(/\s/)[0];
  if (b.rows.length > 1 && natural(` ${word}`, f.font, f.bold, f.italic, f.size) > maxRight - right(prev) + 1 && r.segs[0][0].bold === prev.segs[0].at(-1)!.bold) return true;
  // абзац по ширине: остальные строки кончаются у одного края — тогда строка короче края — конец абзаца
  const others = [...b.rows.slice(0, -1), r].map(right);
  const justified = others.length >= 2 && Math.max(...others) - Math.min(...others) < prev.size * 0.5;
  // предыдущая строка дошла до правого края — значит, абзац продолжается
  return b.rows.every((x) => right(x) >= maxRight - prev.size * (justified ? 0.5 : 2.5));
}

export function blocks(rows: Row[]): Block[] {
  const out: Block[] = [];
  for (const r of rows) {
    const cur = out.at(-1);
    if (cur && canJoin(cur, r)) cur.rows.push(r);
    else out.push({ rows: [r] });
  }
  return out;
}

/** Где Word ставит линию букв в строке точной высоты: доля высоты строки сверху (подобрано по Word). */
const BASE = 0.8;
const lineHeight = (size: number) => Math.max(1, size * 1.18);

// ---------- Таблицы ----------
/** Строка текста внутри ячейки таблицы. */
export type CellLine = { y: number; size: number; runs: Run[] };
export type Placed = { t: PageTable; cells: Map<Cell, CellLine[]> };

/** Куски строк, попавшие в ячейки таблиц, уходят в ячейки; остальное — обычным текстом страницы. */
export function splitTables(rows: Row[], tables: PageTable[]) {
  const placed: Placed[] = tables.map((t) => ({ t, cells: new Map() }));
  const flow: Row[] = [];
  for (const r of rows) {
    const keep: Run[][] = [];
    for (const seg of r.mark ? [[r.mark], ...r.segs] : r.segs) {
      const rest: Run[] = [];
      for (const run of seg) {
        const at = placed.map((p) => ({ p, cell: cellAt(p.t, run.x0 + Math.min(1, (run.x1 - run.x0) / 2), run.y - run.size * 0.3) })).find((x) => x.cell);
        if (!at) { rest.push(run); continue; }
        const list = at.p.cells.get(at.cell!) ?? [];
        // высота — своя у каждой ячейки: в соседних строки стоят вразнобой (текст по центру), в строке y один
        const line = list.find((l) => Math.abs(l.y - run.y) < Math.max(l.size, run.size) * 0.45);
        if (line) { line.runs.push(run); if (run.size > line.size) { line.size = run.size; line.y = run.y; } }
        else list.push({ y: run.y, size: run.size, runs: [run] });
        at.p.cells.set(at.cell!, list);
      }
      if (rest.length) keep.push(rest);
    }
    // маркер остался снаружи вместе с текстом — строка прежняя; ушёл в ячейку — его здесь больше нет
    if (r.mark && keep.length === 1 + r.segs.length) flow.push(r);
    else if (keep.length) flow.push({ y: r.y, size: r.size, segs: keep });
  }
  return { flow, placed };
}

export const border = (w: number, color: string) => (w > 0 ? `w:val="single" w:sz="${Math.max(2, Math.min(96, Math.round(w * 8)))}" w:space="0" w:color="${color}"` : `w:val="nil"`);
export const tinyPara = (sect = "") => `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>${sect}</w:pPr></w:p>`;

/** Таблица Word: ширины столбцов и высоты строк как в PDF, поля ячеек нулевые, текст — на своём месте в ячейке. */
function tableXml({ t, cells }: Placed) {
  const { xs, ys } = t;
  const grid = xs.slice(1).map((x, i) => `<w:gridCol w:w="${tw(x - xs[i])}"/>`).join("");
  const zero = ["top", "left", "bottom", "right"].map((k) => `<w:${k} w:w="0" w:type="dxa"/>`).join("");
  const rows = t.rows.map((row, r) => {
    const tcs = row.map((cell) => {
      const x0 = xs[cell.c], x1 = xs[cell.c + cell.span];
      const pr = `<w:tcW w:w="${tw(x1 - x0)}" w:type="dxa"/>${cell.span > 1 ? `<w:gridSpan w:val="${cell.span}"/>` : ""}${cell.vmerge === "restart" ? `<w:vMerge w:val="restart"/>` : cell.vmerge === "continue" ? "<w:vMerge/>" : ""}<w:tcBorders><w:top ${border(cell.top, t.color)}/><w:left ${border(cell.left, t.color)}/><w:bottom ${border(cell.bottom, t.color)}/><w:right ${border(cell.right, t.color)}/></w:tcBorders>${cell.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${cell.fill}"/>` : ""}`;
      const lines = (cells.get(cell) ?? []).sort((a, b) => a.y - b.y);
      let cursor = ys[r];
      const paras = lines.map((l) => {
        const runs = l.runs.sort((a, b) => a.x0 - b.x0);
        const L = lineHeight(l.size);
        const before = Math.max(0, l.y - BASE * L - cursor);
        cursor += before + L;
        let xml = "";
        runs.forEach((run, k) => {
          const gap = k ? run.x0 - runs[k - 1].x1 : 0;
          xml += runXml(run, (k && gap > run.size * 0.15 && !/\s$/.test(runs[k - 1].text) ? " " : "") + run.text, widthFix(run), l.y);
        });
        return `<w:p><w:pPr><w:spacing w:before="${tw(before)}" w:after="0" w:line="${tw(L)}" w:lineRule="exact"/><w:ind w:left="${tw(Math.max(0, runs[0].x0 - x0))}" w:right="0"/></w:pPr>${xml}</w:p>`;
      });
      return `<w:tc><w:tcPr>${pr}</w:tcPr>${paras.join("") || tinyPara()}</w:tc>`;
    }).join("");
    return `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${tw(ys[r + 1] - ys[r])}" w:hRule="exact"/></w:trPr>${tcs}</w:tr>`;
  }).join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="${tw(xs.at(-1)! - xs[0])}" w:type="dxa"/><w:tblInd w:w="${tw(xs[0])}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblCellMar>${zero}</w:tblCellMar><w:tblLook w:val="0000"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows}</w:tbl>`;
}

/**
 * Строки листа Excel со страницы: таблица — ячейка в ячейку (текст ячейки в несколько строк — через перевод
 * строки), с объединениями; остальной текст — строка за строкой, части строки — по ячейкам.
 * merges — [строка, столбец, последняя строка, последний столбец] с 0.
 */
export function sheetRows(page: PageLayout) {
  const { flow, placed } = splitTables(page.rows, page.tables ?? []);
  // повёрнутый текст: в ячейке таблицы — в неё, остальной — отдельными строками внизу листа
  const loose: string[][] = [];
  for (const t of page.turned ?? []) {
    const b = turnedBox(t), x = b.x + b.w / 2, y = b.y + b.h / 2;
    const at = placed.map((p) => ({ p, cell: cellAt(p.t, x, y) })).find((v) => v.cell);
    if (at) at.p.cells.set(at.cell!, [...(at.p.cells.get(at.cell!) ?? []), { y, size: t.run.size, runs: [t.run] }]);
    else loose.push([t.run.text]);
  }
  const items = [
    ...flow.map((r) => ({ top: r.y - r.size, r })),
    ...placed.map((p) => ({ top: p.t.ys[0], p })),
  ].sort((a, b) => a.top - b.top);
  const rows: string[][] = [];
  const merges: [number, number, number, number][] = [];
  const text = (runs: Run[]) => runs.sort((a, b) => a.x0 - b.x0).map((x) => x.text).join(" ").replace(/\s+/g, " ").trim();
  for (const it of items) {
    if ("r" in it) { rows.push(it.r.mark ? [`${it.r.mark.text} ${text(it.r.segs[0])}`] : it.r.segs.map(text)); continue; }
    const { t, cells } = it.p;
    const base = rows.length;
    for (const row of t.rows) {
      const out: string[] = new Array(t.xs.length - 1).fill("");
      for (const cell of row) {
        out[cell.c] = (cells.get(cell) ?? []).sort((a, b) => a.y - b.y).map((l) => text(l.runs)).join("\n");
        let r1 = cell.r;
        if (cell.vmerge === "restart") while (r1 + 1 < t.rows.length && t.rows[r1 + 1].find((x) => x.c === cell.c)?.vmerge === "continue") r1++;
        if (cell.vmerge !== "continue" && (cell.span > 1 || r1 > cell.r)) merges.push([base + cell.r, cell.c, base + r1, cell.c + cell.span - 1]);
      }
      rows.push(out);
    }
  }
  return { rows: [...rows, ...loose], merges };
}

// ---------- Word ----------
export const NS = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"`;

/** Ссылки документа: адрес → номер связи; заводится заново на каждый экспорт. */
let links = new Map<string, string>();
export const resetLinks = () => { links = new Map(); };
export function linkXml(url: string | undefined, runs: string) {
  if (!url || !runs) return runs;
  if (!links.has(url)) links.set(url, `rIdLink${links.size + 1}`);
  return `<w:hyperlink r:id="${links.get(url)}" w:history="1">${runs}</w:hyperlink>`;
}

/** base — линия букв строки: кусок выше или ниже её (индекс, номер сноски) поднимаем так же, как в PDF. */
function runXml(r: Run, text: string, fix: number | ReturnType<typeof widthFix>, base = r.y): string {
  // строка выключена по ширине: растягиваем только пробелы
  if (typeof fix !== "number") {
    if (fix.word < 0.05) return runXml(r, text, fix.letter, base);
    return (text.match(/ +|[^ ]+/g) ?? []).map((s) => runXml(r, s, s[0] === " " ? fix.word : 0, base)).join("");
  }
  const f = esc(r.font);
  const sz = Math.max(2, Math.round(r.size * 2));
  const spacing = Math.abs(fix) >= 0.05 ? `<w:spacing w:val="${tw(fix)}"/>` : "";
  return linkXml(r.link, `<w:r><w:rPr><w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}" w:eastAsia="${f}"/>${r.bold ? "<w:b/><w:bCs/>" : ""}${r.italic ? "<w:i/><w:iCs/>" : ""}${r.strike ? "<w:strike/>" : ""}${r.color !== "000000" ? `<w:color w:val="${r.color}"/>` : ""}${spacing}${Math.abs(base - r.y) >= 0.5 ? `<w:position w:val="${Math.round((base - r.y) * 2)}"/>` : ""}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>${r.u ? `<w:u w:val="single"/>` : ""}</w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r>`);
}

export function drawingXml(p: Picture, rid: string, id: number, z: number) {
  const cx = emu(p.w), cy = emu(p.h);
  const name = p.graphics ? "Линии и заливки" : `Рисунок ${id}`;
  return `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${z}" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${emu(p.x)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${emu(p.y)}</wp:posOffset></wp:positionV><wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="${id}" name="${name}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;
}

/** Где лежит повёрнутая строка: рамка до поворота (Word и CSS крутят её вокруг середины). */
function turnedBox(t: Turned) {
  const a = (t.angle * Math.PI) / 180, h = t.run.size * 1.2, up = h * BASE;
  const w = t.width + t.run.size * 0.3; // запас: на долю пункта шире — и Word перенёс бы строку
  // середина рамки: полстроки вдоль и вверх от линии букв до середины высоты
  const cx = t.x + Math.cos(a) * (w / 2) + Math.sin(a) * (up - h / 2), cy = t.y + Math.sin(a) * (w / 2) - Math.cos(a) * (up - h / 2);
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** Повёрнутый текст — надпись Word (её можно править) на своём месте, под остальным текстом. */
export function turnedXml(t: Turned, id: number, z: number) {
  const b = turnedBox(t), cx = emu(b.w), cy = emu(b.h);
  const rot = Math.round((((t.angle % 360) + 360) % 360) * 60000);
  const text = `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${tw(b.h)}" w:lineRule="exact"/></w:pPr>${runXml(t.run, t.run.text, widthFix(t.run).letter)}</w:p>`;
  return `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${z}" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${emu(b.x)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${emu(b.y)}</wp:posOffset></wp:positionV><wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="${id}" name="Надпись ${id}"/><wp:cNvGraphicFramePr/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm rot="${rot}"><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr><wps:txbx><w:txbxContent>${text}</w:txbxContent></wps:txbx><wps:bodyPr rot="0" vert="horz" wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"><a:noAutofit/></wps:bodyPr></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice></mc:AlternateContent></w:r>`;
}

const sectXml = (p: PageLayout) =>
  `<w:sectPr><w:type w:val="nextPage"/><w:pgSz w:w="${tw(p.width)}" w:h="${tw(p.height)}"${p.width > p.height ? ' w:orient="landscape"' : ""}/><w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`;

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export type Media = { name: string; data: Uint8Array; rid: string };
/** Ещё одна часть документа Word (сноски, колонтитул…): файл в word/, вид связи и содержимое. */
export type Part = { file: string; kind: string; rid: string; xml: string };

/** Файлы .docx из готового текста документа. */
export function docxFiles(body: string, media: Media[], o: { parts?: Part[]; styles?: string; defaults?: string; settings?: string; widow?: boolean } = {}): ZipEntry[] {
  const parts = o.parts ?? [];
  const R = `xmlns="http://schemas.openxmlformats.org/package/2006/relationships"`;
  const OD = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const W = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`;
  const rels = [
    `<Relationship Id="rId1" Type="${OD}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${OD}/settings" Target="settings.xml"/>`,
    ...media.map((m) => `<Relationship Id="${m.rid}" Type="${OD}/image" Target="media/${m.name}"/>`),
    ...parts.map((p) => `<Relationship Id="${p.rid}" Type="${OD}/${p.kind}" Target="${p.file}"/>`),
  ];
  const hrefs = [...links].map(([url, id]) => `<Relationship Id="${id}" Type="${OD}/hyperlink" Target="${esc(url)}" TargetMode="External"/>`).join("");
  return [
    { name: "[Content_Types].xml", data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>${parts.map((p) => `<Override PartName="/word/${p.file}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${p.kind}+xml"/>`).join("")}</Types>` },
    { name: "_rels/.rels", data: `${XML}<Relationships ${R}><Relationship Id="rId1" Type="${OD}/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: "word/_rels/document.xml.rels", data: `${XML}<Relationships ${R}>${rels.join("")}${hrefs}</Relationships>` },
    // ссылки в сносках и колонтитулах ищутся в связях своей части
    ...(hrefs ? parts.filter((p) => p.kind !== "numbering").map((p) => ({ name: `word/_rels/${p.file}.rels`, data: `${XML}<Relationships ${R}>${hrefs}</Relationships>` })) : []),
    // режим совместимости Word 2013+: иначе Word включает старую раскладку и строки встают иначе
    { name: "word/settings.xml", data: `${XML}<w:settings ${W}><w:defaultTabStop w:val="709"/><w:characterSpacingControl w:val="doNotCompress"/>${o.settings ?? ""}<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>` },
    { name: "word/styles.xml", data: `${XML}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr>${o.defaults ?? `<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial" w:eastAsia="Arial"/><w:sz w:val="22"/>`}<w:lang w:val="ru-RU"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>${o.widow ? "" : `<w:widowControl w:val="0"/>`}<w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${o.styles ?? ""}</w:styles>` },
    { name: "word/document.xml", data: `${XML}<w:document ${NS}><w:body>${body}</w:body></w:document>` },
    ...parts.map((p) => ({ name: `word/${p.file}`, data: p.xml })),
    ...media.map((m) => ({ name: `word/media/${m.name}`, data: m.data })),
  ];
}

export const toDocxLayout = (pages: PageLayout[]) => zip(exactFiles(pages), DOCX_MIME);

/** «Точно как в PDF»: каждая строка на своём месте. */
export function exactFiles(pages: PageLayout[]) {
  resetLinks();
  const media: Media[] = [];
  let drawId = 0, z = 1;
  const body = pages.map((page, pi) => {
    const anchors = page.pictures
      .sort((a, b) => Number(!!b.graphics) - Number(!!a.graphics)) // линии и заливки — ниже всех
      .map((p) => {
        const rid = `rIdImg${media.length + 1}`;
        media.push({ name: `image${media.length + 1}.${p.type === "jpeg" ? "jpg" : "png"}`, data: p.data, rid });
        return drawingXml(p, rid, ++drawId, z++);
      }).join("") + (page.turned ?? []).map((t) => turnedXml(t, ++drawId, z++)).join("");
    // isPara: таблицу нельзя ставить первой (к первому абзацу привязаны рисунки) и последней (в последнем абзаце — размер листа)
    const paras: { xml: string; isPara: boolean }[] = [];
    let cursor = 0; // где по высоте (пт от верха листа) кончается уже выложенный текст
    const { flow, placed } = splitTables(page.rows, page.tables ?? []);
    // абзацы и таблицы — сверху вниз
    const items: ({ top: number; b: Block } | { top: number; p: Placed })[] = [
      ...blocks(flow).map((b) => ({ top: b.rows[0].y - b.rows[0].size, b })),
      ...placed.map((p) => ({ top: p.t.ys[0], p })),
    ].sort((a, b) => a.top - b.top);
    for (const item of items) {
      if ("p" in item) {
        const gap = item.p.t.ys[0] - cursor;
        // между таблицами и перед таблицей — абзац-прокладка нужной высоты (Word склеивает соседние таблицы)
        paras.push({ xml: `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${Math.max(20, tw(gap))}" w:lineRule="exact"/></w:pPr></w:p>`, isPara: true });
        cursor = Math.max(cursor + 1, item.p.t.ys[0]);
        paras.push({ xml: tableXml(item.p), isPara: false });
        cursor = item.p.t.ys.at(-1)!;
        continue;
      }
      const b = item.b;
      const r0 = b.rows[0];
      const many = b.rows.length > 1;
      const L = many ? b.rows[1].y - r0.y : lineHeight(r0.size);
      const top = r0.y - BASE * L;
      const before = Math.max(0, top - cursor);
      cursor += before + L * b.rows.length;
      let pPr = `<w:spacing w:before="${tw(before)}" w:after="0" w:line="${tw(L)}" w:lineRule="exact"/>`;
      let runs = "";
      if (many) {
        const rest = left(b.rows[1]);
        const maxRight = Math.max(...b.rows.map(right));
        const justify = b.rows.slice(0, -1).every((r) => right(r) >= maxRight - r.size * 0.6)
          // из двух строк первая почти всегда длиннее: по ширине — только если она доходит до правого края текста страницы
          && (b.rows.length > 2 || maxRight > Math.max(...page.rows.map(right)) - r0.size * 0.6);
        const fl = (r0.mark?.x0 ?? left(r0)) - rest;
        if (r0.mark) pPr = `<w:tabs><w:tab w:val="left" w:pos="${tw(left(r0))}"/></w:tabs>` + pPr;
        // по ширине — ровно до края строк PDF; иначе с запасом, чтобы Word не перенёс последнее слово
        pPr += `<w:ind w:left="${tw(rest)}" w:right="${tw(Math.max(0, page.width - maxRight - (justify ? 0 : r0.size * 2)))}" ${fl >= 0 ? `w:firstLine="${tw(fl)}"` : `w:hanging="${tw(-fl)}"`}/>`;
        if (justify) pPr += `<w:jc w:val="both"/>`;
        // строки кончаются там же, где в PDF: разрыв строки вместо переноса по словам Word
        // (у абзаца по ширине Word растягивает такие строки до края — как в PDF)
        b.rows.forEach((r, i) => {
          if (i) runs += `<w:r><w:br/></w:r>`;
          else if (r.mark) runs += runXml(r.mark, r.mark.text, 0) + `<w:r><w:tab/></w:r>`;
          for (const run of r.segs[0]) runs += runXml(run, run.text, justify ? squeeze(run) : widthFix(run), r.y);
        });
      } else {
        // одна строка: части — по табуляциям на своих местах; переносить её нечему
        const all = r0.mark ? [[r0.mark], ...r0.segs] : r0.segs;
        const tabs = all.slice(1).map((s) => `<w:tab w:val="left" w:pos="${tw(s[0].x0)}"/>`).join("");
        pPr = (tabs ? `<w:tabs>${tabs}</w:tabs>` : "") + pPr + `<w:ind w:left="${tw(all[0][0].x0)}" w:right="0"/>`;
        runs = all.map((s, k) => (k ? `<w:r><w:tab/></w:r>` : "") + s.map((run) => runXml(run, run.text, widthFix(run), r0.y)).join("")).join("");
      }
      paras.push({ xml: `<w:p><w:pPr>${pPr}</w:pPr>${runs}</w:p>`, isPara: true });
    }
    if (!paras.length || !paras.at(-1)!.isPara) paras.push({ xml: tinyPara(), isPara: true });
    // рисунки привязываем к первому абзацу страницы, раздел (размер листа) — к последнему
    paras[0].xml = paras[0].xml.replace("</w:pPr>", `</w:pPr>${anchors}`);
    if (pi < pages.length - 1) paras[paras.length - 1].xml = paras[paras.length - 1].xml.replace(/<\/w:pPr>(?![\s\S]*<\/w:pPr>)/, `${sectXml(page)}</w:pPr>`);
    return paras.map((p) => p.xml).join("");
  }).join("");
  const last = pages.at(-1) ?? { width: 595.3, height: 841.9, rows: [], pictures: [], tables: [], turned: [], rules: [] };
  return docxFiles(`${body}${sectXml(last)}`, media);
}

// ---------- Веб-страница ----------
const b64 = (d: Uint8Array) => {
  let s = "";
  for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode(...d.subarray(i, i + 0x8000));
  return btoa(s);
};
const pt = (n: number) => `${Math.round(n * 100) / 100}pt`;

export function toHtmlLayout(pages: PageLayout[], title: string) {
  const html = pages.map((page, i) => {
    const pics = page.pictures.map((p) => `<img alt="" src="data:image/${p.type};base64,${b64(p.data)}" style="left:${pt(p.x)};top:${pt(p.y)};width:${pt(p.w)};height:${pt(p.h)}${p.graphics ? ";z-index:0" : ""}">`).join("");
    const text = page.rows.flatMap((r) => (r.mark ? [[r.mark], ...r.segs] : r.segs).flatMap((s) => s.map((run) => {
      const fix = widthFix(run);
      // line-height 1: линия букв у обычных шрифтов — примерно на 0,84 размера от верха строки
      const style = `left:${pt(run.x0)};top:${pt(run.y - run.size * 0.84)};font:${run.italic ? "italic " : ""}${run.bold ? "bold " : ""}${pt(run.size)}/1 '${run.font.replace(/'/g, "")}',sans-serif${run.color !== "000000" ? `;color:#${run.color}` : ""}${Math.abs(fix.letter) >= 0.05 ? `;letter-spacing:${pt(fix.letter)}` : ""}${fix.word >= 0.05 ? `;word-spacing:${pt(fix.word)}` : ""}`;
      const deco = run.u || run.strike ? `;text-decoration:${run.u ? "underline" : "line-through"}` : "";
      return run.link ? `<a href="${esc(run.link)}" rel="noopener noreferrer" style="${style}${deco || ";text-decoration:none"}">${esc(run.text)}</a>` : `<span style="${style}${deco}">${esc(run.text)}</span>`;
    }))).join("\n");
    // линии таблиц в слой графики не попали — рисуем их здесь
    const turned = (page.turned ?? []).map((t) => {
      const b = turnedBox(t), r = t.run, fix = widthFix(r);
      return `<span style="left:${pt(b.x)};top:${pt(b.y)};width:${pt(b.w)};transform:rotate(${Math.round(t.angle * 100) / 100}deg);font:${r.italic ? "italic " : ""}${r.bold ? "bold " : ""}${pt(r.size)}/${pt(b.h)} '${r.font.replace(/'/g, "")}',sans-serif;color:#${r.color}${Math.abs(fix.letter) >= 0.05 ? `;letter-spacing:${pt(fix.letter)}` : ""};z-index:1">${esc(r.text)}</span>`;
    }).join("");
    const fills = (page.tables ?? []).flatMap((t) => t.rows.flat().filter((c) => c.fill).map((c) => `<i style="left:${pt(t.xs[c.c])};top:${pt(t.ys[c.r])};width:${pt(t.xs[c.c + c.span] - t.xs[c.c])};height:${pt(t.ys[c.r + 1] - t.ys[c.r])};background:#${c.fill}"></i>`)).join("");
    const lines = (page.tables ?? []).flatMap((t) => t.segs.filter((sg) => sg.w > 0).map((sg) => {
      const horiz = sg.y0 === sg.y1;
      return `<i style="left:${pt(horiz ? sg.x0 : sg.x0 - sg.w / 2)};top:${pt(horiz ? sg.y0 - sg.w / 2 : sg.y0)};width:${pt(horiz ? sg.x1 - sg.x0 : sg.w)};height:${pt(horiz ? sg.w : sg.y1 - sg.y0)};background:#${t.color}"></i>`;
    })).join("");
    return `<section class="page" aria-label="Страница ${i + 1}" style="width:${pt(page.width)};height:${pt(page.height)}">${pics}${fills}${lines}${turned}\n${text}</section>`;
  }).join("\n");
  return new Blob([`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;padding:24px 0;background:#e9ecf1}.page{position:relative;margin:0 auto 24px;background:#fff;box-shadow:0 2px 12px rgba(30,42,61,.18);overflow:hidden;color:#000}.page img{position:absolute;z-index:1}.page i{position:absolute;z-index:1}.page span,.page a{position:absolute;z-index:2;white-space:pre}.page a:not([style*=color]){color:#000}@media print{body{padding:0;background:none}.page{margin:0;box-shadow:none;break-after:page}}</style>
</head><body>
${html}
</body></html>
`], { type: "text/html;charset=utf-8" });
}
