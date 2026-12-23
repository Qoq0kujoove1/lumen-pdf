// Excel с оформлением: таблица ячейка в ячейку, шрифты, заливка, рамки, ширина столбцов и числа как в PDF.
// Таблица, которая продолжается на следующей странице, собирается на одном листе, повторы шапки убираются.
import type { PageLayout, Run } from "./layout";
import { esc, splitTables, XML, type Placed } from "./rich";
import { asNumber } from "./formats";
import { zip } from "./zip";

type Align = "" | "center" | "right";
type Style = { font: string; size: number; bold: boolean; italic: boolean; color: string; fill: string; border: string; align: Align; top: boolean; wrap: boolean; fmt: string };
type Cell = { text: string; style: Style };
type Sheet = { name: string; rows: (Cell | null)[][]; heights: (number | null)[]; merges: [number, number, number, number][]; widths: number[]; wide: boolean; head: [number, number] | null };
type Item = { top: number; bottom: number; segs?: Run[][]; mark?: Run; placed?: Placed };

const text = (runs: Run[]) => [...runs].sort((a, b) => a.x0 - b.x0).map((x) => x.text).join(" ").replace(/\s+/g, " ").trim();
const plain: Style = { font: "Calibri", size: 11, bold: false, italic: false, color: "000000", fill: "", border: "", align: "", top: false, wrap: false, fmt: "" };
/** Оформление ячейки — по куску, в котором больше всего букв. */
function lookOf(runs: Run[]): Style {
  const r = [...runs].sort((a, b) => b.text.length - a.text.length)[0];
  return r ? { ...plain, font: r.font, size: Math.round(r.size * 2) / 2, bold: r.bold, italic: r.italic, color: r.color } : plain;
}

/** Текст → значение и формат: числа с разрядами, проценты, даты. */
function valueOf(s: string): { v: number; fmt: string } | null {
  const t = s.trim(), digits = (x: string) => (/[.,](\d+)$/.exec(x)?.[1].length ?? 0);
  const n = asNumber(t);
  if (n !== null) {
    const d = digits(t.replace(/\s/g, "")), zeros = d ? "." + "0".repeat(d) : "";
    return { v: n, fmt: /\d\s\d/.test(t) ? `#,##0${zeros}` : d ? `0${zeros}` : "" };
  }
  const p = /^(-?\d{1,3}(?:[.,]\d+)?)\s?%$/.exec(t);
  if (p) { const d = digits(p[1]); return { v: +(Number(p[1].replace(",", ".")) / 100).toFixed(d + 4), fmt: `0${d ? "." + "0".repeat(d) : ""}%` }; }
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(t);
  if (m && +m[3] >= 1901 && +m[3] < 2200) {
    const at = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
    if (at.getUTCDate() === +m[1] && at.getUTCMonth() === +m[2] - 1) return { v: at.getTime() / 86400000 + 25569, fmt: "dd.mm.yyyy" };
  }
  return null;
}

const itemsOf = (page: PageLayout): Item[] => {
  const { flow, placed } = splitTables(page.rows, page.tables ?? []);
  return [
    ...flow.map((r) => ({ top: r.y - r.size, bottom: r.y, segs: r.segs, mark: r.mark })),
    ...placed.map((p) => ({ top: p.t.ys[0], bottom: p.t.ys.at(-1)!, placed: p })),
    ...(page.turned ?? []).map((t) => ({ top: page.height, bottom: page.height, segs: [[t.run]] })),
  ].sort((a, b) => a.top - b.top);
};
const rowText = (p: Placed, r: number) => p.t.rows[r].map((c) => (p.cells.get(c) ?? []).map((l) => text(l.runs)).join(" ")).join("|");

/** Продолжается ли таблица last (конец страницы a) таблицей first (начало страницы b): те же столбцы, между ними только колонтитулы. */
function continues(a: Item[], pa: PageLayout, b: Item[], pb: PageLayout) {
  const i = a.findLastIndex((x) => x.placed), j = b.findIndex((x) => x.placed);
  if (i < 0 || j < 0) return null;
  const [last, first] = [a[i].placed!, b[j].placed!];
  if (a.slice(i + 1).some((x) => x.top < pa.height * 0.9) || b.slice(0, j).some((x) => x.bottom > pb.height * 0.11)) return null;
  const [p, q] = [last.t.xs, first.t.xs];
  if (p.length !== q.length || p.length < 3 || p.some((x, k) => Math.abs(x - p[0] - (q[k] - q[0])) > 4)) return null;
  return { i, j };
}

export function buildSheets(pages: PageLayout[], numbers = pages.map((_, i) => i + 1)): Sheet[] {
  const all = pages.map(itemsOf);
  // страницы, связанные продолжением таблицы, — один лист
  const groups: { from: number; to: number; items: { it: Item; page: number; skip: number; glued: boolean }[] }[] = [];
  all.forEach((items, n) => {
    const g = groups.at(-1);
    const prev = n ? all[n - 1] : null, link = prev && continues(prev, pages[n - 1], items, pages[n]);
    if (g && link) {
      // колонтитулы между частями таблицы не нужны
      const cutAt = g.items.findLastIndex((x) => x.page === n - 1 && x.it.placed);
      g.items.length = cutAt + 1;
      // шапка, повторённая на новой странице
      let first = cutAt;
      while (g.items[first].glued) first--;
      const head = g.items[first].it.placed!, next = items[link.j].placed!;
      let skip = 0;
      while (skip < 4 && skip < next.t.rows.length - 1 && skip < head.t.rows.length && rowText(next, skip).replace(/\|/g, "") && rowText(next, skip) === rowText(head, skip)) skip++;
      items.slice(link.j).forEach((it, k) => g.items.push({ it, page: n, skip: k ? 0 : skip, glued: !k }));
      g.to = n;
    } else groups.push({ from: n, to: n, items: items.map((it) => ({ it, page: n, skip: 0, glued: false })) });
  });
  return groups.map((g) => {
    const s: Sheet = { name: g.from === g.to ? `Стр. ${numbers[g.from]}` : `Стр. ${numbers[g.from]}–${numbers[g.to]}`, rows: [], heights: [], merges: [], widths: [], wide: pages[g.from].width > pages[g.from].height, head: null };
    // ширину столбцов задаёт самая широкая таблица, остальные — только если их текст не помещается
    const main = g.items.flatMap((x) => x.it.placed ?? []).sort((a, b) => b.t.xs.length - a.t.xs.length || b.t.ys.length - a.t.ys.length)[0];
    const table = g.items.some((x) => x.it.placed);
    let end = 0, page = -1;
    for (const { it, skip, glued, page: pn } of g.items) {
      // заметный просвет между частями страницы — пустая строка
      if (s.rows.length && !glued && pn === page && it.top - end > 26) { s.rows.push([]); s.heights.push(null); }
      [end, page] = [it.bottom, pn];
      if (!it.placed) {
        const segs = it.segs!.map((r) => ({ text: text(r), style: lookOf(r) }));
        if (it.mark) segs[0].text = `${it.mark.text} ${segs[0].text}`;
        s.rows.push(segs);
        s.heights.push(null);
        if (!table) segs.forEach((c, i) => { s.widths[i] = Math.max(s.widths[i] ?? 8, Math.min(segs.length > 1 || i ? 60 : 90, c.text.length * (c.style.size / 11) + 2)); });
        continue;
      }
      const { t, cells } = it.placed, base = s.rows.length - skip;
      const same = t.xs.length === main.t.xs.length;
      if (same) t.xs.slice(1).forEach((x, i) => { s.widths[i] = Math.max(s.widths[i] ?? 0, (x - t.xs[i]) / 5.3); });
      if (skip) s.head = s.head ?? [s.rows.findIndex((r) => r.length > 1), skip];
      const lines = t.segs.filter((v) => v.w > 0), upright = lines.some((v) => v.x0 === v.x1), flat = lines.some((v) => v.y0 === v.y1);
      const border = lines.length ? `${upright ? "v" : ""}${flat ? "h" : ""}${t.color}` : "";
      t.rows.forEach((row, ri) => {
        if (ri < skip) return;
        const out: (Cell | null)[] = new Array(t.xs.length - 1).fill(null);
        for (const cell of row) {
          const l = [...(cells.get(cell) ?? [])].sort((a, b) => a.y - b.y), runs = l.flatMap((x) => x.runs);
          let r1 = cell.r;
          if (cell.vmerge === "restart") while (r1 + 1 < t.rows.length && t.rows[r1 + 1].find((x) => x.c === cell.c)?.vmerge === "continue") r1++;
          const st: Style = { ...lookOf(runs), border, fill: cell.fill ?? "", wrap: l.length > 1 };
          if (runs.length) {
            const [x0, x1] = [t.xs[cell.c], t.xs[cell.c + cell.span]];
            const [a, b] = [Math.min(...runs.map((r) => r.x0)) - x0, x1 - Math.max(...runs.map((r) => r.x1))];
            st.align = Math.abs(a - b) < Math.max(4, (x1 - x0) * 0.06) && a > 4 ? "center" : b < a - 6 && b < 14 ? "right" : "";
            const [up, down] = [l[0].y - l[0].size - t.ys[cell.r], t.ys[r1 + 1] - l.at(-1)!.y];
            st.top = down > up + 8;
          }
          const value = l.length === 1 ? valueOf(text(runs)) : null;
          if (!lines.length && value && st.align === "center") st.align = "right"; // числа без рамок — по правому краю
          const c: Cell = { text: l.map((x) => text(x.runs)).join("\n"), style: st };
          for (let k = 0; k < cell.span; k++) out[cell.c + k] = k ? { text: "", style: st } : c;
          if (!same && cell.span === 1) s.widths[cell.c] = Math.max(s.widths[cell.c] ?? 0, Math.min(40, Math.max(0, ...l.map((x) => text(x.runs).length)) * (st.size / 11) + 1));
          if (cell.vmerge !== "continue" && (cell.span > 1 || r1 > cell.r)) s.merges.push([base + cell.r, cell.c, base + r1, cell.c + cell.span - 1]);
        }
        s.rows.push(out);
        s.heights.push(Math.max(12.75, Math.min(400, t.ys[ri + 1] - t.ys[ri])));
      });
    }
    return s;
  });
}

const colName = (i: number) => { let s = ""; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };

export function toXlsxStyled(pages: PageLayout[], numbers?: number[]): Blob {
  const sheets = buildSheets(pages, numbers);
  // одинаковые шрифты, заливки и рамки — по одному разу
  const list = (first: string[]) => { const m = new Map(first.map((x, i) => [x, i])); return { id: (x: string) => { if (!m.has(x)) m.set(x, m.size); return m.get(x)!; }, xml: () => [...m.keys()].join(""), size: () => m.size }; };
  const fonts = list([`<font><sz val="11"/><name val="Calibri"/></font>`]);
  const fills = list([`<fill><patternFill patternType="none"/></fill>`, `<fill><patternFill patternType="gray125"/></fill>`]);
  const borders = list([`<border><left/><right/><top/><bottom/><diagonal/></border>`]);
  const formats = new Map<string, number>([["", 0], ["#,##0", 3], ["#,##0.00", 4], ["0.00", 2], ["0%", 9], ["0.00%", 10]]);
  const xfs = list([`<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`]);
  const styleId = (s: Style) => {
    const font = fonts.id(`<font>${s.bold ? "<b/>" : ""}${s.italic ? "<i/>" : ""}<sz val="${s.size}"/>${s.color !== "000000" ? `<color rgb="FF${s.color.toUpperCase()}"/>` : ""}<name val="${esc(s.font)}"/></font>`);
    const fill = s.fill ? fills.id(`<fill><patternFill patternType="solid"><fgColor rgb="FF${s.fill}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
    const [, v, h, color] = /^(v?)(h?)([0-9a-f]{6})$/i.exec(s.border) ?? [];
    const side = (n: string, on: unknown) => (on ? `<${n} style="thin"><color rgb="FF${color.toUpperCase()}"/></${n}>` : `<${n}/>`);
    const border = color ? borders.id(`<border>${side("left", v)}${side("right", v)}${side("top", h)}${side("bottom", h)}<diagonal/></border>`) : 0;
    if (!formats.has(s.fmt)) formats.set(s.fmt, 164 + formats.size);
    const align = [s.align && `horizontal="${s.align}"`, `vertical="${s.top ? "top" : s.border || s.wrap ? "center" : "bottom"}"`, s.wrap && `wrapText="1"`].filter(Boolean).join(" ");
    return xfs.id(`<xf numFmtId="${formats.get(s.fmt)}" fontId="${font}" fillId="${fill}" borderId="${border}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment ${align}/></xf>`);
  };
  const sheetXml = (s: Sheet) => {
    const data = s.rows.map((r, ri) => `<row r="${ri + 1}"${s.heights[ri] ? ` ht="${s.heights[ri]!.toFixed(1)}" customHeight="1"` : ""}>${r.map((c, ci) => {
      if (!c) return "";
      const ref = `${colName(ci)}${ri + 1}`, val = valueOf(c.text);
      if (val) return `<c r="${ref}" s="${styleId({ ...c.style, fmt: val.fmt })}"><v>${val.v}</v></c>`;
      return `<c r="${ref}" s="${styleId(c.style)}"${c.text ? ` t="inlineStr"><is><t xml:space="preserve">${esc(c.text)}</t></is></c>` : "/>"}`;
    }).join("")}</row>`).join("");
    const cols = s.widths.length ? `<cols>${Array.from(s.widths, (w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.max(3, Math.min(120, w ?? 9)).toFixed(1)}" customWidth="1"/>`).join("")}</cols>` : "";
    const merged = s.merges.length ? `<mergeCells count="${s.merges.length}">${s.merges.map(([a, b, c, d]) => `<mergeCell ref="${colName(b)}${a + 1}:${colName(d)}${c + 1}"/>`).join("")}</mergeCells>` : "";
    return `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>${cols}<sheetData>${data}</sheetData>${merged}<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/><pageSetup paperSize="9" orientation="${s.wide ? "landscape" : "portrait"}" fitToWidth="1" fitToHeight="0"/></worksheet>`;
  };
  const xml = sheets.map(sheetXml); // сначала листы: они набирают стили
  // шапка длинной таблицы печатается на каждом листе бумаги
  const titles = sheets.map((s, i) => (s.head ? `<definedName name="_xlnm.Print_Titles" localSheetId="${i}">'${esc(s.name)}'!$${s.head[0] + 1}:$${s.head[0] + s.head[1]}</definedName>` : "")).join("");
  const custom = [...formats].filter(([, id]) => id >= 164);
  const OD = "http://schemas.openxmlformats.org/officeDocument/2006/relationships", R = `xmlns="http://schemas.openxmlformats.org/package/2006/relationships"`;
  const CT = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  return zip([
    { name: "[Content_Types].xml", data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${CT}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${CT}.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${CT}.worksheet+xml"/>`).join("")}</Types>` },
    { name: "_rels/.rels", data: `${XML}<Relationships ${R}><Relationship Id="rId1" Type="${OD}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", data: `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${OD}"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>${titles ? `<definedNames>${titles}</definedNames>` : ""}</workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `${XML}<Relationships ${R}>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${OD}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rIdS" Type="${OD}/styles" Target="styles.xml"/></Relationships>` },
    { name: "xl/styles.xml", data: `${XML}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${custom.length ? `<numFmts count="${custom.length}">${custom.map(([f, id]) => `<numFmt numFmtId="${id}" formatCode="${esc(f)}"/>`).join("")}</numFmts>` : ""}<fonts count="${fonts.size()}">${fonts.xml()}</fonts><fills count="${fills.size()}">${fills.xml()}</fills><borders count="${borders.size()}">${borders.xml()}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.size()}">${xfs.xml()}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>` },
    ...xml.map((data, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data })),
  ], `${CT}.sheet`);
}
