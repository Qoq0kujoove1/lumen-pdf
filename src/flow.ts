// Word «удобно править»: не строки на своих местах, а настоящий документ — поля страницы, абзацы, которые
// сами переносятся, списки с нумерацией, колонтитулы с номером страницы, сноски, заголовки, ссылки, колонки.
// Выглядит почти как PDF, но переносы строк и страниц считает Word: текст можно свободно дописывать.
import { gutters } from "./columns";
import { LIST_MARK, natural, type PageLayout, type Picture, type Row, type Rule, type Run } from "./layout";
import { DOCX_MIME, NS, XML, blocks, border, docxFiles, drawingXml, esc, linkXml, resetLinks, splitTables, tinyPara, turnedXml, tw, type CellLine, type Media, type Part, type Placed } from "./rich";
import type { Cell } from "./tables";
import { zip } from "./zip";

export const toDocxFlow = (pages: PageLayout[]) => zip(flowFiles(pages), DOCX_MIME);

const median = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
const segsOf = (r: Row) => (r.mark ? [[r.mark], ...r.segs] : r.segs);
const runsOf = (r: Row) => segsOf(r).flat();
const textOf = (runs: Run[]) => runs.map((r) => r.text).join("");
const rowText = (r: Row) => segsOf(r).map((s) => textOf(s).trim()).join("\t");
const leftOf = (r: Row) => segsOf(r)[0][0].x0, rightOf = (r: Row) => r.segs.at(-1)!.at(-1)!.x1;

/** Самое частое значение по весу. */
function common<T>(items: [T, number][]): T | undefined {
  const m = new Map<T, number>();
  for (const [k, w] of items) m.set(k, (m.get(k) ?? 0) + w);
  return [...m].sort((a, b) => b[1] - a[1])[0]?.[0];
}

const mctx = document.createElement("canvas").getContext("2d")!;
const metrics = new Map<string, { h: number; d: number }>();
/** Высота строки шрифта и часть ниже линии букв — в долях размера. */
function lineOf(font: string) {
  let m = metrics.get(font);
  if (!m) {
    mctx.font = `100px "${font}", sans-serif`;
    const t = mctx.measureText("x");
    // высота обычной строки — вместе с просветом шрифта (lineGap): его холст не сообщает, а Word добавляет
    const probe = document.createElement("div");
    probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;line-height:normal;font:100px "${font}", sans-serif`;
    probe.textContent = "x";
    document.body.append(probe);
    const h = probe.getBoundingClientRect().height / 100;
    probe.remove();
    metrics.set(font, (m = { h: h || 1.15, d: t.fontBoundingBoxDescent / 100 || 0.22 }));
  }
  return m;
}

const TYPED = /^\s*([•▪–—-]|\(?\d{1,3}[.)]|[a-zа-я]\))\s+(?=\S)/i;
/**
 * Абзацы для правки: строка, которую кончили раньше времени (следующее слово в неё помещалось), — отдельный
 * абзац. Номер или маркер, набранный просто текстом перед висячими строками, — пункт списка.
 */
function paragraphs(rows: Row[], R: number): Row[][] {
  const out: Row[][] = [];
  for (const { rows: rs } of blocks(rows)) {
    const maxR = Math.max(...rs.map(rightOf));
    const even = rs.length > 2 && rs.slice(0, -1).every((r) => rightOf(r) >= maxR - r.size * 0.6);
    const limit = even || rs.length > 3 ? maxR : R;
    let cur: Row[] = [];
    rs.forEach((r, i) => {
      const f = r.segs[0][0], word = textOf(r.segs[0]).trim().split(/\s/)[0];
      if (i && natural(` ${word}`, f.font, f.bold, f.italic, f.size) < limit - rightOf(rs[i - 1]) - 2) { out.push(cur); cur = []; }
      cur.push(r);
    });
    out.push(cur);
  }
  let hang: { x: number; text: number } | null = null; // где стоят номер и текст последнего такого пункта
  for (const rs of out) {
    const r = rs[0], f = r.segs[0][0], m = !r.mark && r.segs.length === 1 && f.text.match(TYPED);
    if (!m) { if (rs.length > 1 && !r.mark) hang = null; continue; }
    const own: number = rs.length > 1 ? leftOf(rs[1]) - leftOf(r) : 0;
    const x: number = own > r.size * 0.6 && own < r.size * 4 ? leftOf(rs[1]) : rs.length === 1 && hang && Math.abs(hang.x - leftOf(r)) < 2 ? hang.text : 0;
    if (!x) continue;
    hang = { x: leftOf(r), text: x };
    const mark = { ...f, text: m[1], x1: f.x0 + natural(m[1], f.font, f.bold, f.italic, f.size) };
    rs[0] = { ...r, mark, segs: [[{ ...f, text: f.text.slice(m[0].length), x0: x }, ...r.segs[0].slice(1)]] };
  }
  return out;
}

type Box = { L: number; R: number }; // границы текста: полоса страницы, колонка или ячейка
type Pic = Picture & { rid: string };
type Item = { top: number; bottom: number } & ({ k: "p"; rows: Row[] } | { k: "t"; p: Placed } | { k: "i"; pic: Pic } | { k: "r"; rule: Rule });
type Band = { cols: Item[][]; box: Box[] };

export function flowFiles(source: PageLayout[]) {
  resetLinks();
  const pages = source.map((p) => ({ ...p, rows: p.rows.map((r) => ({ ...r })) }));
  // ---------- основной шрифт и размер ----------
  const all = pages.flatMap((p) => p.rows.flatMap(runsOf));
  const half = (v: number) => Math.round(v * 2) / 2;
  const baseSize = common(all.map((r) => [half(r.size), r.text.length])) ?? 11;
  const baseFont = common(all.map((r) => [r.font, r.text.length])) ?? "Arial";
  const sizeOf = (v: number) => (Math.abs(v - baseSize) < baseSize * 0.06 ? baseSize : half(v)); // дробные размеры — от пересчёта PDF и сканов

  // ---------- колонтитулы: строка на том же месте с тем же текстом (кроме цифр) на большинстве страниц ----------
  const n = pages.length;
  type Edge = { zone: "header" | "footer"; key: string; page: number; row: Row };
  const edges: Edge[] = n < 2 ? [] : pages.flatMap((p, page) => {
    const pick = (rows: Row[], zone: Edge["zone"]) => rows.map((row) => ({ zone, page, row, key: `${zone}|${rowText(row).replace(/\d+/g, "#")}` }));
    return [...pick(p.rows.slice(0, 4).filter((r) => r.y < p.height * 0.14), "header"), ...pick(p.rows.slice(-4).filter((r) => r.y > p.height * 0.87), "footer")];
  });
  const groups = new Map<string, Edge[]>();
  for (const e of edges) groups.set(e.key, [...(groups.get(e.key) ?? []), e]);
  const repeated = [...groups.values()].filter((g) => {
    const y = median(g.map((e) => e.row.y));
    // та же строка встречается и посреди страниц — это текст, а не колонтитул
    const key = g[0].key.slice(g[0].key.indexOf("|") + 1);
    if (pages.some((p) => p.rows.some((r) => Math.abs(r.y - y) > 4 && rowText(r).replace(/\d+/g, "#") === key))) return false;
    return new Set(g.filter((e) => Math.abs(e.row.y - y) < 4).map((e) => e.page)).size >= Math.max(2, Math.ceil((n - 1) * 0.7)) && g[0].row.size <= baseSize * 1.1;
  });
  const taken = new Set(repeated.flat().map((e) => e.row));
  let pageStart = 1;
  /** Номер страницы в колонтитуле — полем: цифра, которая растёт вместе со страницей. */
  const fieldAt = (g: Edge[]) => {
    const nums = g.map((e) => (rowText(e.row).match(/\d+/g) ?? []).map(Number));
    const at = (nums[0] ?? []).findIndex((v, j) => g.length > 1 && nums.every((x, i) => x[j] - g[i].page === v - g[0].page));
    if (at >= 0) pageStart = nums[0][at] - g[0].page;
    return at;
  };

  // ---------- поля страницы ----------
  const body = pages.map((p) => {
    const { flow, placed } = splitTables(p.rows.filter((r) => !taken.has(r)), p.tables);
    return { page: p, flow, placed };
  });
  const lefts = body.flatMap((b) => [...b.flow.map(leftOf), ...b.placed.map((p) => p.t.xs[0])]);
  const rights = body.flatMap((b) => [...b.flow.map(rightOf), ...b.placed.map((p) => p.t.xs.at(-1)!)]);
  // самое левое место, где начинаются хотя бы 3 % строк (одинокая метка на поле не в счёт)
  const edge = (v: number[], dir: 1 | -1) => { const s = [...v].sort((a, b) => dir * (a - b)); return s[Math.min(s.length - 1, Math.floor(s.length * 0.03))] ?? 57; };
  const W0 = pages[0]?.width ?? 595.3, H0 = pages[0]?.height ?? 841.9;
  const L = Math.max(0, lefts.length ? edge(lefts, 1) : 57);
  const farRight = rights.length ? edge(rights, -1) : W0 - 57;
  // текст коротких строк до правого поля не достаёт — тогда поле как слева
  const multi = body.some((b) => blocks(b.flow).some((x) => x.rows.length > 2)) || body.some((b) => b.placed.length);
  const R0 = multi ? farRight : Math.max(farRight, W0 - Math.max(36, Math.min(L, 85)));
  const tops = body.flatMap((b) => [...b.flow.slice(0, 1).map((r) => r.y - lineOf(r.segs[0][0].font).h * r.size + lineOf(r.segs[0][0].font).d * r.size), ...b.placed.slice(0, 1).map((p) => p.t.ys[0]), ...b.page.pictures.filter((q) => !q.graphics).map((q) => q.y)]);
  const bottoms = body.flatMap((b) => [...b.flow.slice(-1).map((r) => r.y + r.size * 0.25), ...b.placed.slice(-1).map((p) => p.t.ys.at(-1)!)]);
  const top = Math.max(0, Math.min(...tops, H0 * 0.25));
  // страницы кончаются там же, где в PDF; маленький запас — чтобы последняя строка не уехала из-за долей пункта
  const gap = H0 - Math.max(...bottoms, H0 * 0.3) - baseSize * 0.4;
  const bottom = Math.max(14, n > 1 ? gap : Math.min(gap, 57));

  // ---------- оформление ----------
  const runXml = (r: Run, text: string, row: { y: number; size: number }) => {
    const small = r.size < row.size * 0.85, up = row.y - r.y;
    const vert = small && up > row.size * 0.12 ? "superscript" : small && up < -row.size * 0.05 ? "subscript" : "";
    const f = esc(r.font), size = sizeOf(vert ? row.size : r.size);
    const pr = `${r.font !== baseFont ? `<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}" w:eastAsia="${f}"/>` : ""}${r.bold ? "<w:b/><w:bCs/>" : ""}${r.italic ? "<w:i/><w:iCs/>" : ""}${r.strike ? "<w:strike/>" : ""}${r.color !== "000000" ? `<w:color w:val="${r.color}"/>` : ""}${size !== baseSize ? `<w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/>` : ""}${r.u ? `<w:u w:val="single"/>` : ""}${vert ? `<w:vertAlign w:val="${vert}"/>` : ""}`;
    return linkXml(r.link, `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ""}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`);
  };
  const same = (a: Run, b: Run) => a.font === b.font && a.bold === b.bold && a.italic === b.italic && a.color === b.color && a.u === b.u && a.strike === b.strike && a.link === b.link && sizeOf(a.size) === sizeOf(b.size);

  // сноски: номер мельче и выше строки, а внизу страницы под чертой — строка с тем же номером
  const notes: { rows: { y: number; size: number; runs: Run[] }[] }[] = [];
  const noteRef = new Map<Run, number>();
  const raised = (r: Run, row: { y: number; size: number }) => r.size < row.size * 0.85 && row.y - r.y > row.size * 0.12;

  /** Строки абзаца одним текстом: перенос строки — пробел, «приня-/тие» склеивается. */
  const joined = (lines: { y: number; size: number; runs: Run[] }[]) => {
    const out: { r: Run; text: string; row: { y: number; size: number } }[] = [];
    for (const [i, l] of lines.entries()) {
      for (const [k, r] of l.runs.entries()) {
        let text = r.text;
        const last = out.at(-1);
        if (!k) text = text.trimStart();
        if (!k && i && last) {
          if (/\p{Ll}-$/u.test(last.text) && /^\p{Ll}/u.test(text)) last.text = last.text.slice(0, -1);
          else if (!/\s$/.test(last.text)) last.text += " ";
        } else if (k && last && r.x0 - l.runs[k - 1].x1 > r.size * 0.15 && !/\s$/.test(last.text) && !/^\s/.test(text)) last.text += " ";
        const flat = (x: Run, row: { y: number; size: number }) => !noteRef.has(x) && !raised(x, row);
        if (last && same(last.r, r) && flat(last.r, last.row) && flat(r, l) && Math.abs(r.y - l.y) < 0.6) last.text += text;
        else out.push({ r, text, row: l });
      }
    }
    return out.map(({ r, text, row }) => (noteRef.has(r) ? `<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="${noteRef.get(r)}"/></w:r>` : runXml(r, text, row))).join("");
  };
  const asLines = (rows: Row[]) => rows.map((r) => ({ y: r.y, size: r.size, runs: r.segs[0] }));

  // межстрочный интервал — множителем к обычной высоте строки шрифта
  const ratioOf = (rows: { y: number; size: number }[], font: string) => median(rows.slice(1).map((r, i) => r.y - rows[i].y)) / (rows[0].size * lineOf(font).h);
  const snap = (v: number) => [1, 1.15, 1.5, 2].find((x) => Math.abs(x - v) < 0.045) ?? Math.max(0.7, Math.min(3, Math.round(v * 50) / 50));
  const ratios = body.flatMap((b) => blocks(b.flow).filter((x) => x.rows.length > 1).map((x) => [snap(ratioOf(x.rows, x.rows[0].segs[0][0].font)), x.rows.length] as [number, number]));
  const baseRatio = common(ratios) ?? 1;
  // красная строка документа: одиночная строка с таким же отступом — тоже абзац с красной строкой
  const redLine = common(body.flatMap((b) => blocks(b.flow).filter((x) => x.rows.length > 1 && !x.rows[0].mark).map((x) => [Math.round(leftOf(x.rows[0]) - leftOf(x.rows[1])), 1] as [number, number]).filter(([v]) => v > 8)));

  // ---------- списки ----------
  type Num = { id: number; key: string; last: number; xml: string };
  const nums: Num[] = [];
  const RU = "абвгдежзиклмнопрстуфхцчшщэюя";
  function listOf(mark: Run, indent: number, hang: number): number | null {
    const t = mark.text.trim();
    const m = t.match(/^(\(?)(\d{1,3}|[a-zа-я])([.)])$/i);
    let fmt = "bullet", value = 1, text = t;
    if (m) {
      const ru = RU.indexOf(m[2].toLowerCase());
      const upper = m[2] !== m[2].toLowerCase();
      if (/\d/.test(m[2])) [fmt, value] = ["decimal", +m[2]];
      else if (ru >= 0) [fmt, value] = [upper ? "russianUpper" : "russianLower", ru + 1];
      else [fmt, value] = [upper ? "upperLetter" : "lowerLetter", m[2].toLowerCase().charCodeAt(0) - 96];
      text = `${m[1]}%1${m[3]}`;
    } else if (t.length > 1) return null; // «1.2.» — номером внутри текста
    const key = `${fmt}|${text}|${Math.round(indent / 3)}`;
    const old = nums.findLast((x) => x.key === key && (fmt === "bullet" || x.last === value - 1));
    if (old) { old.last = value; return old.id; }
    const id = nums.length + 1, f = fmt === "bullet" ? "Arial" : esc(mark.font);
    nums.push({ id, key, last: value, xml: `<w:lvl w:ilvl="0"><w:start w:val="${value}"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${esc(text)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${tw(indent)}" w:hanging="${tw(hang)}"/></w:pPr><w:rPr><w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}"/>${mark.bold ? "<w:b/>" : ""}</w:rPr></w:lvl>` });
    return id;
  }

  // ---------- абзац ----------
  /** prev — где кончилось предыдущее (null — начало страницы); breakBefore — с новой страницы. */
  function paraXml(rows: Row[], { L, R }: Box, prev: number | null, breakBefore = "", extra = "", field = -1) {
    const r0 = rows[0], many = rows.length > 1;
    const lead = r0.segs[0][0], font = lead.font, m = lineOf(font);
    const ratio = many ? snap(ratioOf(rows, font)) : baseRatio;
    const pitch = ratio * m.h * r0.size;
    const before = prev === null ? 0 : Math.max(0, Math.min(200, r0.y + m.d * r0.size - pitch - prev));
    const x0 = Math.min(...rows.map(leftOf)), x1 = Math.max(...rows.map(rightOf)), mid = (L + R) / 2;
    const text = rows.map(rowText).join(" ");
    let jc = "", ind = "", tabs = "", num = "", runs = "";
    const near = (v: number) => (Math.abs(v) < 1.5 ? 0 : v);
    if (r0.segs.length > 1 || (r0.mark && LIST_MARK.test(r0.mark.text.trim()) && r0.mark.text.trim().length > 1 && listFormat(r0.mark) === null)) {
      // части строки — по табуляциям; последняя у правого края — правой табуляцией
      const all = segsOf(r0);
      tabs = all.slice(1).map((s, i) => (i === all.length - 2 && !r0.mark && Math.abs(s.at(-1)!.x1 - R) < r0.size * 0.6 ? `<w:tab w:val="right" w:pos="${tw(R - L)}"/>` : `<w:tab w:val="left" w:pos="${tw(s[0].x0 - L)}"/>`)).join("");
      runs = all.map((s, i) => (i ? "<w:r><w:tab/></w:r>" : "") + joined([{ y: r0.y, size: r0.size, runs: s }])).join("");
      if (many) {
        runs += `<w:r><w:t xml:space="preserve"> </w:t></w:r>` + joined(asLines(rows.slice(1)));
        const rest = leftOf(rows[1]);
        ind = `<w:ind w:left="${tw(near(rest - L))}" ${leftOf(r0) < rest ? `w:hanging="${tw(rest - leftOf(r0))}"` : `w:firstLine="${tw(leftOf(r0) - rest)}"`}/>`;
      } else ind = near(leftOf(r0) - L) ? `<w:ind w:left="${tw(leftOf(r0) - L)}"/>` : "";
    } else {
      const lines = asLines(rows);
      runs = joined(lines);
      const centered = rows.every((r) => Math.abs((leftOf(r) + rightOf(r)) / 2 - mid) < 3) && x0 > L + 8 && !r0.mark;
      const toRight = !centered && !r0.mark && rows.every((r) => Math.abs(rightOf(r) - R) < 3) && x0 > L + (R - L) * 0.3;
      if (centered) jc = "center";
      else if (toRight) jc = "right";
      else {
        const rest = many ? leftOf(rows[1]) : r0.mark ? r0.segs[0][0].x0 : x0;
        const justify = many && rows.slice(0, -1).every((r) => rightOf(r) >= x1 - r.size * 0.6) && (rows.length > 2 || x1 > R - 3);
        if (justify) jc = "both";
        let left = near(rest - L), first = many ? near(leftOf(r0) - rest) : 0;
        if (!many && !r0.mark && redLine && Math.abs(left - redLine) < 2) { first = left; left = 0; }
        // абзац уже полосы (рядом рисунок, узкая колонка) — отступ справа, чтобы строки переносились там же
        const slack = R - x1, right = many && slack > r0.size * (justify ? 0.6 : 5) ? slack - (justify ? 0 : r0.size * 2) : 0;
        if (r0.mark) {
          left = r0.segs[0][0].x0 - L;
          const hang = r0.segs[0][0].x0 - r0.mark.x0, id = listOf(r0.mark, left, hang);
          num = `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id}"/></w:numPr>`;
          ind = `<w:ind w:left="${tw(left)}"${right ? ` w:right="${tw(right)}"` : ""} w:hanging="${tw(hang)}"/>`;
        } else if (left || first || right) ind = `<w:ind w:left="${tw(left)}"${right ? ` w:right="${tw(right)}"` : ""}${first > 0 ? ` w:firstLine="${tw(first)}"` : first < 0 ? ` w:hanging="${tw(-first)}"` : ""}/>`;
      }
    }
    if (field >= 0) {
      // цифру с номером страницы заменяем полем
      let k = -1;
      runs = runs.replace(/(<w:r>(?:<w:rPr>(?:(?!<\/w:rPr>).)*<\/w:rPr>)?)<w:t xml:space="preserve">([^<]*)<\/w:t><\/w:r>/g, (whole, open: string, t: string) => {
        for (const d of t.matchAll(/\d+/g)) if (++k === field) {
          const piece = (s: string) => (s ? `${open}<w:t xml:space="preserve">${s}</w:t></w:r>` : "");
          const ch = (type: string) => `${open}<w:fldChar w:fldCharType="${type}"/></w:r>`;
          return `${piece(t.slice(0, d.index))}${ch("begin")}${open}<w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>${ch("separate")}${open}<w:t>${d[0]}</w:t></w:r>${ch("end")}${piece(t.slice(d.index + d[0].length))}`;
        }
        return whole;
      });
    }
    // заголовок: крупнее текста или короткая жирная строка
    const allBold = rows.every((r) => r.segs.flat().every((x) => x.bold || !x.text.trim()));
    const k = r0.size / baseSize;
    const head = field < 0 && !extra && !r0.mark && r0.segs.length === 1 && rows.length <= 3 && text.length < 140 && /\p{L}{2}/u.test(text) && !/[.:;,]$/.test(text.trim())
      ? k >= 1.4 ? 1 : k >= 1.15 ? 2 : allBold && (jc === "center" || !many) && !/\t/.test(text) ? 3 : 0 : 0;
    // порядок внутри w:pPr задан схемой Word: стиль, разрыв, список, табуляции, интервалы, отступы, выравнивание
    const spacing = `<w:spacing w:before="${tw(before)}" w:after="0" w:line="${Math.round(240 * ratio)}" w:lineRule="auto"/>`;
    const pPr = `${head ? `<w:pStyle w:val="Heading${head}"/>` : ""}${breakBefore}${num}${extra}${tabs ? `<w:tabs>${tabs}</w:tabs>` : ""}${spacing}${ind}${jc ? `<w:jc w:val="${jc}"/>` : ""}`;
    return { xml: `<w:p><w:pPr>${pPr}</w:pPr>${runs}</w:p>`, bottom: rows.at(-1)!.y + m.d * r0.size };
  }
  const listFormat = (mark: Run) => (/^(\(?)(\d{1,3}|[a-zа-я])([.)])$/i.test(mark.text.trim()) ? "num" : null);

  // ---------- таблица ----------
  function tableXml({ t, cells }: Placed, box: Box) {
    const { xs, ys } = t;
    const lineX = (l: CellLine) => [Math.min(...l.runs.map((r) => r.x0)), Math.max(...l.runs.map((r) => r.x1))];
    const pads = [...cells].flatMap(([c, ls]) => ls.map((l) => { const [a, b] = lineX(l); return [a - xs[c.c], xs[c.c + c.span] - b]; }));
    const pad = Math.max(0, Math.min(6, ...pads.flat()));
    // столбец выровнен влево или вправо, если так стоят хотя бы половина его ячеек
    const side = (c: number, k: 0 | 1) => {
      const v = [...cells].filter(([x, ls]) => x.c === c && x.span === 1 && ls.length).flatMap(([, ls]) => ls.map((l) => Math.round(lineX(l)[k])));
      const best = common(v.map((x) => [x, 1] as [number, number]));
      const hits = v.filter((x) => Math.abs(x - best!) <= 1).length;
      return hits >= 2 && hits >= v.length * 0.5 ? best! : null;
    };
    const cols = xs.slice(1).map((_, c) => [side(c, 0), side(c, 1)]);
    const grid = xs.slice(1).map((x, i) => `<w:gridCol w:w="${tw(x - xs[i])}"/>`).join("");
    const rows = t.rows.map((row, r) => {
      const tcs = row.map((cell: Cell) => {
        const x0 = xs[cell.c], x1 = xs[cell.c + cell.span];
        const lines = [...(cells.get(cell) ?? [])].sort((a, b) => a.y - b.y);
        for (const l of lines) l.runs.sort((a, b) => a.x0 - b.x0);
        let rEnd = cell.r;
        while (cell.vmerge === "restart" && t.rows[rEnd + 1]?.find((c) => c.c === cell.c)?.vmerge === "continue") rEnd++;
        const m = lineOf(lines[0]?.runs[0].font ?? baseFont);
        const gapTop = lines.length ? lines[0].y - (m.h - m.d) * lines[0].size - ys[cell.r] : 0, gapBottom = lines.length ? ys[rEnd + 1] - lines.at(-1)!.y - m.d * lines.at(-1)!.size : 0;
        const middle = lines.length > 0 && gapTop > 4 && Math.abs(gapTop - gapBottom) < 2;
        // строка перенесена, только если следующее слово в неё не помещалось — иначе это новый абзац
        const paras: CellLine[][] = [];
        for (const l of lines) {
          const prev = paras.at(-1)?.at(-1);
          const word = l.runs[0].text.trim().split(/\s/)[0], lr = l.runs[0];
          const room = prev ? x1 - x0 - 2 * pad - (lineX(prev)[1] - lineX(prev)[0]) : 0;
          if (prev && l.y - prev.y < prev.size * 1.9 && Math.abs(l.size - prev.size) < 1 && natural(` ${word}`, lr.font, lr.bold, lr.italic, lr.size) > room - 1) paras.at(-1)!.push(l);
          else paras.push([l]);
        }
        const [cl, cr] = cols[cell.c];
        let prevBottom = middle ? null : ys[cell.r];
        const ps = paras.map((p) => {
          const a = Math.min(...p.map((l) => lineX(l)[0])), b = Math.max(...p.map((l) => lineX(l)[1]));
          const isL = cell.span === 1 && cl !== null && Math.abs(a - cl) <= 1.5, isR = cell.span === 1 && cr !== null && Math.abs(b - cr) <= 1.5;
          const centered = p.every((l) => Math.abs((lineX(l)[0] + lineX(l)[1]) / 2 - (x0 + x1) / 2) < 2.5) && a - x0 > pad + 1.5;
          const digits = /^[\d\s.,%–-]+$/.test(textOf(p[0].runs));
          const jc = isR && (!isL || digits) ? "right" : isL ? "" : centered ? "center" : x1 - b < pad + 1.5 && a - x0 > pad + 6 ? "right" : "";
          const li = jc === "" ? a - x0 - pad : 0, ri = jc === "right" ? x1 - b - pad : 0;
          const f = lineOf(p[0].runs[0].font), size = p[0].size;
          const ratio = p.length > 1 ? snap(ratioOf(p, p[0].runs[0].font)) : 1;
          const before = prevBottom === null ? 0 : Math.max(0, p[0].y + f.d * size - ratio * f.h * size - prevBottom);
          prevBottom = p.at(-1)!.y + f.d * size;
          return `<w:p><w:pPr><w:spacing w:before="${tw(before)}" w:after="0" w:line="${Math.round(240 * ratio)}" w:lineRule="auto"/>${li > 1 || ri > 1 ? `<w:ind w:left="${tw(li > 1 ? li : 0)}" w:right="${tw(ri > 1 ? ri : 0)}"/>` : ""}${jc ? `<w:jc w:val="${jc}"/>` : ""}</w:pPr>${joined(p)}</w:p>`;
        });
        const pr = `<w:tcW w:w="${tw(x1 - x0)}" w:type="dxa"/>${cell.span > 1 ? `<w:gridSpan w:val="${cell.span}"/>` : ""}${cell.vmerge === "restart" ? `<w:vMerge w:val="restart"/>` : cell.vmerge === "continue" ? "<w:vMerge/>" : ""}<w:tcBorders><w:top ${border(cell.top, t.color)}/><w:left ${border(cell.left, t.color)}/><w:bottom ${border(cell.bottom, t.color)}/><w:right ${border(cell.right, t.color)}/></w:tcBorders>${cell.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${cell.fill}"/>` : ""}${middle ? `<w:vAlign w:val="center"/>` : ""}`;
        return `<w:tc><w:tcPr>${pr}</w:tcPr>${ps.join("") || "<w:p/>"}</w:tc>`;
      }).join("");
      return `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${tw(ys[r + 1] - ys[r] - Math.max(0, ...row.map((c) => c.top)))}" w:hRule="atLeast"/></w:trPr>${tcs}</w:tr>`;
    }).join("");
    const mar = `<w:top w:w="0" w:type="dxa"/><w:left w:w="${tw(pad)}" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="${tw(pad)}" w:type="dxa"/>`;
    return `<w:tbl><w:tblPr><w:tblW w:w="${tw(xs.at(-1)! - xs[0])}" w:type="dxa"/><w:tblInd w:w="${tw(xs[0] - box.L)}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblCellMar>${mar}</w:tblCellMar><w:tblLook w:val="0000"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows}</w:tbl>`;
  }

  // ---------- содержимое страниц: полосы во всю ширину и колонки ----------
  const media: Media[] = [];
  let drawId = 0, z = 1;
  const prepared = body.map(({ page, flow, placed }) => {
    const box = { L, R: Math.max(L + 50, page.width === W0 ? R0 : page.width - (W0 - R0)) };
    let rows = flow, rules = page.rules ?? [];
    // сноски под короткой чертой внизу
    const rule = rules.find((r) => r.y > page.height * 0.4 && r.x1 - r.x0 > 90 && r.x1 - r.x0 < 220 && Math.abs(r.x0 - L) < 12 && rows.some((x) => x.y > r.y));
    if (rule) {
      const under = rows.filter((r) => r.y > rule.y), above = rows.filter((r) => r.y <= rule.y);
      const list: { mark: string; rows: { y: number; size: number; runs: Run[] }[] }[] = [];
      for (const r of under) {
        const rs = runsOf(r), f = rs[0];
        if (/^\s*(\d{1,3}|\*{1,3})\s*$/.test(f.text) && raised(f, r) && rs.length > 1) list.push({ mark: f.text.trim(), rows: [{ y: r.y, size: r.size, runs: rs.slice(1) }] });
        else list.at(-1)?.rows.push({ y: r.y, size: r.size, runs: rs });
      }
      const refs = list.map((x) => {
        for (const r of above) { const hit = r.segs.flat().find((q) => q.text.trim() === x.mark && raised(q, r) && !noteRef.has(q)); if (hit) return hit; }
        for (const p of placed) for (const ls of p.cells.values()) for (const l of ls) { const hit = l.runs.find((q) => q.text.trim() === x.mark && raised(q, l) && !noteRef.has(q)); if (hit) return hit; }
        return null;
      });
      if (list.length && refs.every(Boolean)) {
        list.forEach((x, i) => { notes.push({ rows: x.rows }); noteRef.set(refs[i]!, notes.length); });
        rows = above;
        rules = rules.filter((r) => r !== rule);
      }
    }
    // рисунки: с текстом поверх — подложкой, остальные — в тексте на своём месте
    const behind: Picture[] = [], inline: Item[] = [];
    for (const pic of page.pictures) {
      const over = pic.graphics || pic.free || page.pictures.some((q) => q !== pic && !q.graphics && !q.free && q.y < pic.y + pic.h - 2 && q.y + q.h > pic.y + 2 && q.w * q.h > pic.w * pic.h) || page.rows.some((r) => r.y > pic.y + 2 && r.y - r.size * 0.5 < pic.y + pic.h - 2 && r.segs.some((s) => s[0].x0 < pic.x + pic.w - 2 && s.at(-1)!.x1 > pic.x + 2)) || pic.w * pic.h > page.width * page.height * 0.8;
      if (over) behind.push(pic);
      else {
        const rid = `rIdImg${media.length + 1}`;
        media.push({ name: `image${media.length + 1}.${pic.type === "jpeg" ? "jpg" : "png"}`, data: pic.data, rid });
        inline.push({ k: "i", pic: { ...pic, rid }, top: pic.y, bottom: pic.y + pic.h });
      }
    }
    const anchors = behind.sort((a, b) => Number(!!b.graphics) - Number(!!a.graphics)).map((p) => {
      const rid = `rIdImg${media.length + 1}`;
      media.push({ name: `image${media.length + 1}.${p.type === "jpeg" ? "jpg" : "png"}`, data: p.data, rid });
      return drawingXml(p, rid, ++drawId, z++);
    }).join("") + page.turned.map((t) => turnedXml(t, ++drawId, z++)).join("");

    const asItems = (rs: Row[], R: number): Item[] => paragraphs(rs, R).map((b) => ({ k: "p", rows: b, top: b[0].y - b[0].size, bottom: b.at(-1)!.y + b[0].size * 0.25 }));
    const others: Item[] = [
      ...placed.map((p): Item => ({ k: "t", p, top: p.t.ys[0], bottom: p.t.ys.at(-1)! })), ...inline,
      ...rules.map((rule): Item => ({ k: "r", rule, top: rule.y - 0.5, bottom: rule.y })),
    ];
    const byTop = (a: Item, b: Item) => a.top - b.top;
    const walls = gutters(rows.flatMap((r) => r.segs.flat().map((x) => ({ x0: x.x0, x1: x.x1, y0: r.y - x.size, y1: r.y, text: x.text }))));
    const bands: Band[] = [];
    if (!walls.length) bands.push({ cols: [[...asItems(rows, box.R), ...others].sort(byTop)], box: [box] });
    else {
      const col = (x: number) => walls.filter((w) => w < x).length;
      const parts: { wide: boolean; rows: Row[] }[] = [];
      for (const r of rows) {
        const wide = segsOf(r).some((s) => col(s[0].x0) !== col(s.at(-1)!.x1));
        if (parts.at(-1)?.wide === wide) parts.at(-1)!.rows.push(r); else parts.push({ wide, rows: [r] });
      }
      const starts = parts.map((p) => p.rows[0].y - p.rows[0].size);
      parts.forEach((p, i) => {
        const mine = others.filter((o) => (i === 0 || o.top >= starts[i]) && (i === parts.length - 1 || o.top < starts[i + 1]));
        if (p.wide) { bands.push({ cols: [[...asItems(p.rows, box.R), ...mine].sort(byTop)], box: [box] }); return; }
        const cols = [...walls, 0].map((_, c) => {
          const rs = p.rows.flatMap((r): Row[] => {
            const segs = r.segs.filter((s) => col(s[0].x0) === c), mark = r.mark && col(r.mark.x0) === c ? r.mark : undefined;
            return segs.length ? [{ y: r.y, size: Math.max(...segs.flat().map((x) => x.size)), segs, ...(mark && { mark }) }] : [];
          });
          const x = (o: Item) => (o.k === "i" ? o.pic.x + o.pic.w / 2 : o.k === "t" ? (o.p.t.xs[0] + o.p.t.xs.at(-1)!) / 2 : o.k === "r" ? (o.rule.x0 + o.rule.x1) / 2 : 0);
          return { rs, items: [...asItems(rs, rs.length ? Math.max(...rs.map(rightOf)) : 0), ...mine.filter((o) => col(x(o)) === c)].sort(byTop) };
        });
        bands.push({
          cols: cols.map((c) => c.items),
          box: cols.map((c, i) => ({ L: c.rs.length ? Math.min(...c.rs.map(leftOf)) : i ? walls[i - 1] : box.L, R: c.rs.length ? Math.max(...c.rs.map(rightOf)) : walls[i] ?? box.R })),
        });
      });
    }
    return { page, bands, anchors, box };
  });

  // ---------- сборка ----------
  type Sect = { xml: string[]; page: PageLayout; box: Box[]; type: "nextPage" | "continuous" };
  const sects: Sect[] = [];
  let prevEnd: { rows: Row[]; bottom: number; box: Box } | null = null; // чем кончилась прошлая страница
  const canContinue = (a: Row[], b: Row[], box: Box) => {
    const x = a.at(-1)!, y = b[0];
    return x.segs.length === 1 && y.segs.length === 1 && !y.mark && Math.abs(x.size - y.size) < 0.6 && rightOf(x) > box.R - x.size * 4 && !/[.!?:;]\s*$/.test(rowText(x)) && Math.abs(leftOf(y) - (a.length > 1 ? leftOf(x) : box.L)) < 3;
  };
  const usual = new Map<number, string>(); // размер шрифта → последний промежуток перед абзацем
  prepared.forEach(({ page, bands, anchors, box }, pi) => {
    // продолжение абзаца с прошлой страницы — тем же абзацем, иначе решаем, нужен ли разрыв страницы
    let pending = anchors;
    bands.forEach((band, bi) => {
      const items0 = band.cols[0];
      const firstItem = items0[0];
      let fresh = !bi && pi > 0; // начало новой страницы PDF
      let cont: Row[] | null = null;
      if (fresh && prevEnd && band.cols.length === 1 && firstItem?.k === "p" && sects.at(-1)!.box.length === 1 && canContinue(prevEnd.rows, firstItem.rows, prevEnd.box)) cont = prevEnd.rows;
      const cur = sects.at(-1);
      const sameShape = cur && cur.box.length === band.cols.length && band.cols.length === 1 && Math.abs(cur.page.width - page.width) < 1 && Math.abs(cur.page.height - page.height) < 1;
      let sect = cur!;
      if (!sameShape) sects.push((sect = { xml: [], page, box: band.box, type: bi ? "continuous" : "nextPage" }));
      // прошлая страница кончилась раньше края — там был разрыв; иначе текст просто дошёл до конца
      const early = !prevEnd || prevEnd.bottom < H0 - bottom - baseSize * 6;
      const breakXml = fresh && sameShape && early && !cont ? "<w:pageBreakBefore/>" : "";
      // колонки начинаются на одной высоте: от неё и считаем отступ первых абзацев
      const topOf = (it: Item) => (it.k === "p" ? it.rows[0].y - lineOf(it.rows[0].segs[0][0].font).h * it.rows[0].size * baseRatio + lineOf(it.rows[0].segs[0][0].font).d * it.rows[0].size : it.top);
      const bandTop = bi ? prevEnd?.bottom ?? null : band.cols.length > 1 ? Math.min(...band.cols.filter((c) => c.length).map((c) => topOf(c[0]))) : null;
      band.cols.forEach((items, ci) => {
        const b = band.box[ci];
        let bottomAt = bandTop, start = bandTop === null;
        if (ci) sect.xml.push(`<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr><w:r><w:br w:type="column"/></w:r></w:p>`);
        items.forEach((it, i) => {
          const brk = fresh && breakXml && !i ? breakXml : "";
          // текст просто перетёк на новую страницу — обычный промежуток между абзацами
          const from = start && fresh && !breakXml && sameShape && it.k === "p" ? it.rows[0].y - (it.rows.length > 1 ? it.rows[1].y - it.rows[0].y : it.rows[0].size * 1.2)
            // страница начинается ниже верхнего поля (на других текст выше) — отступ настоящий
            : start ? (topOf(it) > top + 1 ? top : null) : bottomAt;
          const flowed = start && fresh && !breakXml && sameShape;
          let xml = "";
          if (it.k === "p") {
            if (!i && cont) {
              // дописываем в последний абзац прошлой страницы
              const last = sect.xml.at(-1)!;
              sect.xml[sect.xml.length - 1] = last.replace(/<\/w:p>$/, `<w:r><w:t xml:space="preserve"> </w:t></w:r>${joined(asLines(it.rows))}</w:p>`);
              bottomAt = it.bottom;
              start = false;
              return;
            }
            const p = paraXml(it.rows, b, from, brk);
            // выше сбоку стоял рисунок: отступ сверху Word считает частью строки и отодвигал бы её от рисунка —
            // поэтому отступ отдаём предыдущему абзацу
            // у края страницы промежуток не виден — берём такой же, как у прошлых абзацев этого размера
            const mine = p.xml.match(/w:before="(\d+)"/), size = Math.round(it.rows[0].size * 2);
            if (mine && flowed && usual.has(size)) p.xml = p.xml.replace(mine[0], `w:before="${usual.get(size)}"`);
            else if (mine && !start) usual.set(size, mine[1]);
            const up = p.xml.match(/w:before="(\d+)"/), last = sect.xml.at(-1);
            const top = it.rows[0].y - it.rows[0].size;
            if (up && +up[1] && last?.endsWith("</w:p>") && items.some((o) => o.k === "i" && o.top < top - 5 && o.bottom <= top + 1 && o.bottom > (from ?? 0))) {
              sect.xml[sect.xml.length - 1] = last.replace(/w:after="0"/, `w:after="${up[1]}"`);
              p.xml = p.xml.replace(up[0], 'w:before="0"');
            }
            [xml, bottomAt] = [p.xml, p.bottom];
          } else if (it.k === "t") {
            const gap = Math.max(1, from === null ? 1 : it.top - from);
            xml = `<w:p><w:pPr>${brk}<w:spacing w:before="0" w:after="0" w:line="${tw(gap)}" w:lineRule="exact"/></w:pPr></w:p>${tableXml(it.p, b)}`;
            bottomAt = it.bottom;
          } else if (it.k === "i") {
            const { pic } = it, gap = from === null ? 0 : Math.max(0, it.top - from);
            const mid = pic.x + pic.w / 2;
            const beside = items.some((o) => o !== it && o.k === "p" && o.top < it.bottom - 2 && o.bottom > it.top + 2);
            const draw = drawingXml(pic, pic.rid, ++drawId, z++);
            if (beside) {
              // текст рядом: рисунок стоит на своём месте страницы, текст его обтекает
              pending += draw.replace('behindDoc="1"', 'behindDoc="0"').replace("<wp:wrapNone/>", `<wp:wrapSquare wrapText="bothSides"/>`);
              return;
            }
            const jc = Math.abs(mid - (b.L + b.R) / 2) < 4 ? "center" : Math.abs(pic.x + pic.w - b.R) < 4 && pic.x > b.L + 20 ? "right" : "";
            const inlineXml = draw.replace(/<wp:anchor[^>]*>/, `<wp:inline distT="0" distB="0" distL="0" distR="0">`).replace(/<wp:simplePos[\s\S]*?<\/wp:positionV>/, "").replace("<wp:wrapNone/>", "").replace("</wp:anchor>", "</wp:inline>");
            xml = `<w:p><w:pPr>${brk}<w:spacing w:before="${tw(gap)}" w:after="0"/>${!jc && pic.x > b.L + 1.5 ? `<w:ind w:left="${tw(pic.x - b.L)}"/>` : ""}${jc ? `<w:jc w:val="${jc}"/>` : ""}</w:pPr>${inlineXml}</w:p>`;
            bottomAt = it.bottom;
          } else {
            const { rule } = it, gap = Math.max(1, from === null ? 1 : it.top - from);
            xml = `<w:p><w:pPr>${brk}<w:pBdr><w:bottom ${border(rule.w, "808080")}/></w:pBdr><w:spacing w:before="0" w:after="0" w:line="${tw(gap)}" w:lineRule="exact"/><w:ind w:left="${tw(rule.x0 - b.L)}" w:right="${tw(b.R - rule.x1)}"/></w:pPr></w:p>`;
            bottomAt = it.bottom;
          }
          if (pending) { xml = xml.replace("</w:pPr>", `</w:pPr>${pending}`); pending = ""; }
          sect.xml.push(xml);
          start = false;
        });
        const lastP = items.at(-1);
        prevEnd = { rows: lastP?.k === "p" ? lastP.rows : [{ y: 0, size: 0, segs: [[], []] }], bottom: bottomAt ?? 0, box: b };
        fresh = false;
      });
    });
    if (pending || !bands.some((b) => b.cols.some((c) => c.length))) {
      const sect = sects.at(-1) ?? (sects.push({ xml: [], page, box: [box], type: "nextPage" }), sects.at(-1)!);
      sect.xml.push(`<w:p><w:pPr>${pi && !bands.some((b) => b.cols.some((c) => c.length)) ? "<w:pageBreakBefore/>" : ""}<w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr>${pending}</w:p>`);
    }
  });
  if (!sects.length) sects.push({ xml: [tinyPara()], page: pages[0], box: [{ L, R: R0 }], type: "nextPage" });

  // ---------- колонтитулы, сноски, стили ----------
  const parts: Part[] = [];
  let refs = "", titlePg = "", headAt = Math.min(top, 35), footAt = Math.min(bottom, 25);
  for (const zone of ["header", "footer"] as const) {
    const gs = repeated.filter((g) => g[0].zone === zone).sort((a, b) => a[0].row.y - b[0].row.y);
    if (!gs.length) continue;
    const box = { L, R: R0 };
    let prev: number | null = null;
    const xml = gs.map((g) => { const p = paraXml([g[0].row], box, prev, "", "", fieldAt(g)); prev = p.bottom; return p.xml; }).join("");
    const el = zone === "header" ? "hdr" : "ftr", rid = `rId${zone}1`;
    parts.push({ file: `${zone}1.xml`, kind: zone, rid, xml: `${XML}<w:${el} ${NS}>${xml}</w:${el}>` });
    refs += `<w:${zone}Reference w:type="default" r:id="${rid}"/>`;
    const r0 = gs[0][0].row, m = lineOf(r0.segs[0][0].font);
    if (zone === "header") headAt = Math.max(5, r0.y - (m.h - m.d) * r0.size);
    else footAt = Math.max(5, H0 - gs.at(-1)![0].row.y - m.d * r0.size);
    if (!gs.some((g) => g.some((e) => e.page === 0))) titlePg = "<w:titlePg/>"; // на первой странице его нет
  }
  const sectXml = (s: Sect, i: number) => {
    const { page } = s, cols = s.box.length;
    const right = Math.max(0, page.width - (cols > 1 ? s.box.at(-1)!.R : page.width === W0 ? R0 : page.width - (W0 - R0)));
    const left = cols > 1 ? s.box[0].L : L;
    const colXml = cols > 1 ? `<w:cols w:num="${cols}" w:equalWidth="0">${s.box.map((b, k) => `<w:col w:w="${tw(b.R - b.L)}"${k < cols - 1 ? ` w:space="${tw(Math.max(4, s.box[k + 1].L - b.R))}"` : ""}/>`).join("")}</w:cols>` : "";
    return `<w:sectPr>${i ? "" : refs}<w:type w:val="${s.type}"/><w:pgSz w:w="${tw(page.width)}" w:h="${tw(page.height)}"${page.width > page.height ? ' w:orient="landscape"' : ""}/><w:pgMar w:top="${tw(top)}" w:right="${tw(right)}" w:bottom="${tw(bottom)}" w:left="${tw(left)}" w:header="${tw(headAt)}" w:footer="${tw(footAt)}" w:gutter="0"/>${!i && pageStart !== 1 ? `<w:pgNumType w:start="${pageStart}"/>` : ""}${colXml}${i ? "" : titlePg}</w:sectPr>`;
  };
  const bodyXml = sects.map((s, i) => {
    if (i === sects.length - 1) return (s.xml.join("") || tinyPara()).replace(/<\/w:tbl>$/, `</w:tbl>${tinyPara()}`) + sectXml(s, i);
    // настройки раздела — в последнем абзаце; после таблицы нужен свой пустой абзац
    return s.xml.join("") + tinyPara(sectXml(s, i));
  }).join("");

  if (notes.length) {
    const sep = (id: number, type: string, el: string) => `<w:footnote w:type="${type}" w:id="${id}"><w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr><w:r><w:${el}/></w:r></w:p></w:footnote>`;
    const list = notes.map((x, i) => `<w:footnote w:id="${i + 1}"><w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> </w:t></w:r>${joined(x.rows)}</w:p></w:footnote>`).join("");
    parts.push({ file: "footnotes.xml", kind: "footnotes", rid: "rIdNotes", xml: `${XML}<w:footnotes ${NS}>${sep(-1, "separator", "separator")}${sep(0, "continuationSeparator", "continuationSeparator")}${list}</w:footnotes>` });
  }
  if (nums.length) parts.push({
    file: "numbering.xml", kind: "numbering", rid: "rIdNum",
    xml: `${XML}<w:numbering ${NS}>${nums.map((x) => `<w:abstractNum w:abstractNumId="${x.id}"><w:multiLevelType w:val="singleLevel"/>${x.xml}</w:abstractNum>`).join("")}${nums.map((x) => `<w:num w:numId="${x.id}"><w:abstractNumId w:val="${x.id}"/></w:num>`).join("")}</w:numbering>`,
  });
  const f = esc(baseFont);
  return docxFiles(bodyXml, media, {
    parts,
    defaults: `<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}" w:eastAsia="${f}"/><w:sz w:val="${baseSize * 2}"/><w:szCs w:val="${baseSize * 2}"/>`,
    styles: [1, 2, 3].map((h) => `<w:style w:type="paragraph" w:styleId="Heading${h}"><w:name w:val="heading ${h}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="${h - 1}"/></w:pPr></w:style>`).join(""),
    widow: true,
    settings: notes.length ? `<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>` : "",
  });
}
