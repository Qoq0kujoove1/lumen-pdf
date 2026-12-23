// OpenDocument (.odt) с вёрсткой: переводим в него уже собранный документ Word (rich.ts, flow.ts), поэтому оба
// режима — «точно как в PDF» и «удобно править» — работают и здесь. Понимаем ровно то, что сами пишем в Word:
// абзацы, текст, таблицы, рисунки, повёрнутые надписи, списки, сноски, колонтитулы, колонки, разделы.
import { esc } from "./rich";
import { zip, type ZipEntry } from "./zip";

const NS = ["office:office", "style:style", "text:text", "table:table", "draw:drawing", "manifest:manifest"]
  .map((n) => { const [p, u] = n.split(":"); return `xmlns:${p}="urn:oasis:names:tc:opendocument:xmlns:${u}:1.0"`; }).join(" ")
  + ` xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"`;
const XML = `<?xml version="1.0" encoding="UTF-8"?>`;
const MIME = "application/vnd.oasis.opendocument.text";

const kids = (e: Element | null | undefined, name?: string) => [...(e?.children ?? [])].filter((c) => !name || c.tagName === name);
const kid = (e: Element | null | undefined, name: string) => kids(e, name)[0] ?? null;
const at = (e: Element | null | undefined, name: string) => e?.getAttribute(name) ?? null;
const num = (e: Element | null | undefined, name: string) => Number(at(e, name) ?? 0);
const pt = (twips: number) => `${Math.round(twips * 5) / 100}pt`;
const ept = (emu: number) => `${Math.round((emu / 12700) * 100) / 100}pt`;

type Sect = { el: Element; type: string; cols: { w: number; space: number }[]; master: string };

export function toOdt(files: ZipEntry[]): Blob {
  const text = new Map(files.flatMap((f) => (typeof f.data === "string" ? [[f.name, f.data] as const] : [])));
  const parse = (name: string) => { const t = text.get(name); return t ? new DOMParser().parseFromString(t, "application/xml").documentElement : null; };
  const rels = new Map(kids(parse("word/_rels/document.xml.rels")).map((r) => [at(r, "Id")!, at(r, "Target")!]));
  const docEl = parse("word/document.xml")!, body = kid(docEl, "w:body")!;
  const defaults = kid(kid(kid(parse("word/styles.xml"), "w:docDefaults"), "w:rPrDefault"), "w:rPr");
  const baseFont = at(kid(defaults, "w:rFonts"), "w:ascii") ?? "Arial", baseSize = num(kid(defaults, "w:sz"), "w:val") / 2 || 11;
  const notes = new Map(kids(parse("word/footnotes.xml")).map((f) => [at(f, "w:id")!, f]));
  const fonts = new Set([baseFont]);

  // ---------- стили: одинаковое оформление — один стиль ----------
  const styles = new Map<string, string>();
  const styleOf = (family: string, props: string, attrs = "") => {
    const key = `${family}|${attrs}|${props}`;
    let name = styles.get(key)?.match(/style:name="([^"]+)"/)?.[1];
    if (!name) {
      name = `${family[0].toUpperCase()}${styles.size + 1}`;
      styles.set(key, `<style:style style:name="${name}" style:family="${family}"${attrs}>${props}</style:style>`);
    }
    return name;
  };

  // ---------- списки ----------
  const numbering = parse("word/numbering.xml");
  const FMT: Record<string, string> = { decimal: "1", lowerLetter: "a", upperLetter: "A", russianLower: "а, б, .., аа, аб, ...", russianUpper: "А, Б, .., АА, АБ, ..." };
  const listStyles = kids(numbering, "w:abstractNum").map((a) => {
    const lvl = kid(a, "w:lvl"), fmt = at(kid(lvl, "w:numFmt"), "w:val")!, t = at(kid(lvl, "w:lvlText"), "w:val")!, ind = kid(kid(lvl, "w:pPr"), "w:ind");
    const label = `<style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" text:list-tab-stop-position="${pt(num(ind, "w:left"))}" fo:text-indent="${pt(-num(ind, "w:hanging"))}" fo:margin-left="${pt(num(ind, "w:left"))}"/></style:list-level-properties>`;
    const [pre, post] = t.split("%1");
    return `<text:list-style style:name="L${at(a, "w:abstractNumId")}">${fmt === "bullet"
      ? `<text:list-level-style-bullet text:level="1" text:bullet-char="${esc(t)}">${label}<style:text-properties style:font-name="Arial"/></text:list-level-style-bullet>`
      : `<text:list-level-style-number text:level="1" style:num-format="${FMT[fmt] ?? "1"}" style:num-prefix="${esc(pre ?? "")}" style:num-suffix="${esc(post ?? "")}" text:start-value="${at(kid(lvl, "w:start"), "w:val") ?? 1}">${label}</text:list-level-style-number>`}</text:list-style>`;
  }).join("");

  // ---------- текст ----------
  const plain = (s: string) => esc(s).replace(/ {2,}/g, (m) => ` <text:s text:c="${m.length - 1}"/>`).replace(/^ | $/g, "<text:s/>");
  let tight = 0; // поправка к буквам в строках с готовыми переносами (двадцатые доли пункта)
  function textProps(pr: Element | null) {
    const font = at(kid(pr, "w:rFonts"), "w:ascii"), size = num(kid(pr, "w:sz"), "w:val") / 2;
    if (font) fonts.add(font);
    const vert = at(kid(pr, "w:vertAlign"), "w:val"), pos = num(kid(pr, "w:position"), "w:val") / 2;
    const color = at(kid(pr, "w:color"), "w:val"), gap = num(kid(pr, "w:spacing"), "w:val") - tight;
    const o = [
      font && `style:font-name="${esc(font)}" style:font-name-complex="${esc(font)}"`,
      size && `fo:font-size="${size}pt" style:font-size-complex="${size}pt"`,
      kid(pr, "w:b") && `fo:font-weight="bold"`, kid(pr, "w:i") && `fo:font-style="italic"`,
      color && `fo:color="#${color}"`, gap && `fo:letter-spacing="${pt(gap)}"`,
      kid(pr, "w:u") && `style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color"`,
      kid(pr, "w:strike") && `style:text-line-through-style="solid"`,
      vert === "superscript" ? `style:text-position="super 58%"` : vert === "subscript" ? `style:text-position="sub 58%"` : pos && `style:text-position="${Math.round((pos / (size || baseSize)) * 100)}% 100%"`,
    ].filter(Boolean).join(" ");
    return o && `<style:text-properties ${o}/>`;
  }
  const span = (pr: Element | null, inner: string) => { const p = textProps(pr); return p && inner ? `<text:span text:style-name="${styleOf("text", p)}">${inner}</text:span>` : inner; };

  /** Содержимое абзаца или ссылки. fields — внутри поля PAGE показанное число пропускаем. */
  function inline(parent: Element): string {
    let out = "", field = false;
    for (const c of kids(parent)) {
      if (c.tagName === "w:hyperlink") { out += `<text:a xlink:type="simple" xlink:href="${esc(rels.get(at(c, "r:id") ?? "") ?? "")}">${inline(c)}</text:a>`; continue; }
      if (c.tagName !== "w:r") continue;
      const pr = kid(c, "w:rPr");
      let s = "";
      for (const x of kids(c)) {
        if (x.tagName === "w:t") { if (!field) s += plain(x.textContent ?? ""); }
        else if (x.tagName === "w:tab") s += "<text:tab/>";
        else if (x.tagName === "w:br") { if (at(x, "w:type") !== "column") s += "<text:line-break/>"; }
        else if (x.tagName === "w:fldChar") field = at(x, "w:fldCharType") !== "end";
        else if (x.tagName === "w:instrText") s += `<text:page-number text:select-page="current">1</text:page-number>`;
        else if (x.tagName === "w:footnoteReference") {
          const f = notes.get(at(x, "w:id")!), id = at(x, "w:id");
          const inside = kids(f, "w:p").map((p) => `<text:p>${inline(p).replace(/^<text:s\/>/, "")}</text:p>`).join("");
          s += `<text:note text:id="ftn${id}" text:note-class="footnote"><text:note-citation>${id}</text:note-citation><text:note-body>${inside}</text:note-body></text:note>`;
        } else if (x.tagName === "w:drawing") out += drawing(x);
        else if (x.tagName === "mc:AlternateContent") { const d = x.getElementsByTagName("w:drawing")[0]; if (d) out += drawing(d); }
      }
      out += s.startsWith("<text:note") ? s : span(pr, s);
    }
    return out;
  }

  // ---------- рисунки и повёрнутые надписи ----------
  let drawId = 0;
  function drawing(d: Element): string {
    const box = d.firstElementChild!, floating = box.tagName === "wp:anchor";
    const ext = kid(box, "wp:extent"), w = num(ext, "cx"), h = num(ext, "cy"), id = ++drawId;
    const off = (n: string) => Number(kid(kid(box, n), "wp:posOffset")?.textContent ?? 0);
    const x = off("wp:positionH"), y = off("wp:positionV");
    const wrap = kid(box, "wp:wrapSquare") ? `style:wrap="parallel"` : `style:wrap="run-through" style:run-through="${at(box, "behindDoc") === "1" ? "background" : "foreground"}"`;
    const place = `style:horizontal-pos="from-left" style:horizontal-rel="page" style:vertical-pos="from-top" style:vertical-rel="page" ${wrap}`;
    const wsp = d.getElementsByTagName("wps:wsp")[0];
    if (wsp) {
      const rot = (num(d.getElementsByTagName("a:xfrm")[0], "rot") / 60000) * (Math.PI / 180);
      const name = styleOf("graphic", `<style:graphic-properties draw:stroke="none" draw:fill="none" fo:padding="0pt" draw:auto-grow-height="false" draw:auto-grow-width="false" fo:wrap-option="no-wrap" draw:textarea-horizontal-align="left" draw:textarea-vertical-align="top" style:flow-with-text="false" ${place}/>`);
      // поворот в ODF — вокруг левого верхнего угла, у нас — вокруг середины: пересчитываем угол рамки
      const [cx, cy] = [x + w / 2, y + h / 2], [c, s] = [Math.cos(rot), Math.sin(rot)];
      const tx = cx - (c * w) / 2 + (s * h) / 2, ty = cy - (s * w) / 2 - (c * h) / 2;
      const inner = [...wsp.getElementsByTagName("w:p")].map((p) => paragraph(p)).join("");
      return `<draw:custom-shape text:anchor-type="paragraph" draw:z-index="${id}" draw:name="Надпись ${id}" draw:style-name="${name}" svg:width="${ept(w)}" svg:height="${ept(h)}" draw:transform="rotate (${-rot}) translate (${ept(tx)} ${ept(ty)})">${inner}<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle" draw:enhanced-path="M 0 0 L 21600 0 21600 21600 0 21600 0 0 Z N"/></draw:custom-shape>`;
    }
    const href = rels.get(at(d.getElementsByTagName("a:blip")[0], "r:embed") ?? "") ?? "";
    const name = styleOf("graphic", `<style:graphic-properties fo:padding="0pt" fo:border="none" style:flow-with-text="false" ${floating ? place : `style:vertical-pos="top" style:vertical-rel="baseline"`}/>`);
    return `<draw:frame draw:style-name="${name}" draw:name="Рисунок ${id}" draw:z-index="${id}" text:anchor-type="${floating ? "paragraph" : "as-char"}"${floating ? ` svg:x="${ept(x)}" svg:y="${ept(y)}"` : ""} svg:width="${ept(w)}" svg:height="${ept(h)}"><draw:image xlink:href="${href.replace("media/", "Pictures/")}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>`;
  }

  // ---------- абзац ----------
  const lineOf = (b: Element | null) => (b && at(b, "w:val") === "single" ? `${num(b, "w:sz") / 8}pt solid #${at(b, "w:color")}` : "none");
  /** less — на сколько меньше отступ сверху (у абзаца, который открывает новую колонку). */
  function paragraph(p: Element, master = "", colBreak = false, less = 0): string {
    const pr = kid(p, "w:pPr"), sp = kid(pr, "w:spacing"), ind = kid(pr, "w:ind"), jc = at(kid(pr, "w:jc"), "w:val");
    const exact = at(sp, "w:lineRule") === "exact", line = num(sp, "w:line");
    const indent = num(ind, "w:firstLine") - num(ind, "w:hanging"), left = num(ind, "w:left");
    const tabs = kids(kid(pr, "w:tabs"), "w:tab").map((t) => `<style:tab-stop style:position="${pt(num(t, "w:pos") - left)}"${at(t, "w:val") === "right" ? ` style:type="right"` : ""}/>`).join("");
    const bottom = kid(kid(pr, "w:pBdr"), "w:bottom");
    // строки с готовыми переносами: LibreOffice перенёс бы последнее слово из-за сотых долей пункта — даём запас
    const fixed = exact && [...p.getElementsByTagName("w:br")].length ? (jc === "both" ? 30 : 240) : 0;
    const props = [
      `fo:margin-top="${pt(Math.max(0, num(sp, "w:before") - less))}" fo:margin-bottom="${pt(num(sp, "w:after"))}" fo:margin-left="${pt(left)}" fo:margin-right="${pt(num(ind, "w:right") - fixed)}" fo:text-indent="${pt(indent)}"`,
      line && `fo:line-height="${exact ? pt(line) : `${Math.round((line / 240) * 100)}%`}"`,
      jc && `fo:text-align="${{ both: "justify", center: "center", right: "end" }[jc] ?? "start"}"`,
      kid(pr, "w:pageBreakBefore") && `fo:break-before="page"`, colBreak && `fo:break-before="column"`,
      (at(kid(pr, "w:pStyle"), "w:val") ?? "").startsWith("Heading") && `fo:keep-with-next="always"`,
      bottom && `fo:padding="0pt" fo:border-bottom="${lineOf(bottom)}"`,
    ].filter(Boolean).join(" ");
    // пустой абзац-прокладка: высоту строки задаёт и размер шрифта
    const tiny = exact && line < 240 && !p.getElementsByTagName("w:t").length ? `<style:text-properties fo:font-size="${Math.max(1, Math.min(baseSize, line / 20))}pt"/>` : "";
    const name = styleOf("paragraph", `<style:paragraph-properties ${props}>${tabs ? `<style:tab-stops>${tabs}</style:tab-stops>` : ""}</style:paragraph-properties>${tiny}`, ` style:parent-style-name="Standard"${master ? ` style:master-page-name="${master}"` : ""}`);
    const head = at(kid(pr, "w:pStyle"), "w:val")?.match(/^Heading(\d)/)?.[1];
    const el = head ? "text:h" : "text:p";
    // в абзаце по ширине LibreOffice не сжимает пробелы, как Word: буквы чуть ближе — и строка остаётся одной
    tight = fixed && jc === "both" ? 1 : 0;
    const inner = inline(p);
    tight = 0;
    const xml = `<${el} text:style-name="${name}"${head ? ` text:outline-level="${head}"` : ""}>${inner}</${el}>`;
    const list = at(kid(kid(pr, "w:numPr"), "w:numId"), "w:val");
    return list ? `<text:list text:style-name="L${list}" text:continue-numbering="true"><text:list-item>${xml}</text:list-item></text:list>` : xml;
  }

  // ---------- таблица ----------
  let tableId = 0;
  function table(t: Element): string {
    const pr = kid(t, "w:tblPr"), widths = kids(kid(t, "w:tblGrid")).map((c) => num(c, "w:w"));
    const mar = kid(pr, "w:tblCellMar"), padL = num(kid(mar, "w:left"), "w:w"), padR = num(kid(mar, "w:right"), "w:w");
    const name = styleOf("table", `<style:table-properties style:width="${pt(widths.reduce((a, b) => a + b, 0))}" fo:margin-left="${pt(num(kid(pr, "w:tblInd"), "w:w"))}" fo:margin-top="0pt" fo:margin-bottom="0pt" table:align="left" table:border-model="collapsing"/>`);
    const rows = kids(t, "w:tr").map((tr) => {
      let c = 0;
      return { tr, cells: kids(tr, "w:tc").map((tc) => { const p = kid(tc, "w:tcPr"), span = num(kid(p, "w:gridSpan"), "w:val") || 1, v = kid(p, "w:vMerge"); const cell = { tc, p, c, span, merge: v ? at(v, "w:val") ?? "continue" : "" }; c += span; return cell; }) };
    });
    const body = rows.map(({ tr, cells }, r) => {
      const hgt = kid(kid(tr, "w:trPr"), "w:trHeight"), h = num(hgt, "w:val");
      const rs = styleOf("table-row", `<style:table-row-properties ${at(hgt, "w:hRule") === "exact" ? "style:row-height" : "style:min-row-height"}="${pt(h)}" fo:keep-together="always"/>`);
      const tcs = cells.map(({ tc, p, c, span, merge }) => {
        const covered = `<table:covered-table-cell/>`.repeat(span - 1);
        if (merge === "continue") return `<table:covered-table-cell/>${covered}`;
        let down = 1;
        while (merge === "restart" && rows[r + down]?.cells.find((x) => x.c === c)?.merge === "continue") down++;
        const b = kid(p, "w:tcBorders"), fill = at(kid(p, "w:shd"), "w:fill");
        const side = (k: string) => `fo:border-${k}="${lineOf(kid(b, `w:${k}`))}"`;
        const cs = styleOf("table-cell", `<style:table-cell-properties fo:padding-top="0pt" fo:padding-bottom="0pt" fo:padding-left="${pt(padL)}" fo:padding-right="${pt(padR)}" ${["top", "left", "bottom", "right"].map(side).join(" ")}${fill ? ` fo:background-color="#${fill}"` : ""}${kid(p, "w:vAlign") ? ` style:vertical-align="middle"` : ""}/>`);
        return `<table:table-cell table:style-name="${cs}"${span > 1 ? ` table:number-columns-spanned="${span}"` : ""}${down > 1 ? ` table:number-rows-spanned="${down}"` : ""}>${kids(tc, "w:p").map((x) => paragraph(x)).join("")}</table:table-cell>${covered}`;
      }).join("");
      return `<table:table-row table:style-name="${rs}">${tcs}</table:table-row>`;
    }).join("");
    const cols = widths.map((w) => `<table:table-column table:style-name="${styleOf("table-column", `<style:table-column-properties style:column-width="${pt(w)}"/>`)}"/>`).join("");
    return `<table:table table:name="Таблица${++tableId}" table:style-name="${name}">${cols}${body}</table:table>`;
  }

  // ---------- разделы: лист, поля, колонтитулы ----------
  const layouts = new Map<string, { name: string; layout: string; first: Element }>();
  const sectOf = (el: Element): Sect => {
    const sz = kid(el, "w:pgSz"), mg = kid(el, "w:pgMar"), m = (k: string) => num(mg, `w:${k}`);
    const cols = kids(kid(el, "w:cols"), "w:col").map((c) => ({ w: num(c, "w:w"), space: num(c, "w:space") }));
    const start = at(kid(el, "w:pgNumType"), "w:start");
    // в Word верхнее поле — до текста, а колонтитул внутри него; в ODF колонтитул стоит между полем и текстом
    const zone = (file: string, at0: number, edge: number, k: "header" | "footer") =>
      text.has(`word/${file}`) && edge > at0 ? { margin: at0, xml: `<style:${k}-style><style:header-footer-properties fo:min-height="${pt(edge - at0)}" fo:margin="0pt" style:dynamic-spacing="false"/></style:${k}-style>` } : { margin: edge, xml: "" };
    const top = zone("header1.xml", m("header"), m("top"), "header"), bottom = zone("footer1.xml", m("footer"), m("bottom"), "footer");
    const layout = `<style:page-layout-properties fo:page-width="${pt(num(sz, "w:w"))}" fo:page-height="${pt(num(sz, "w:h"))}" style:print-orientation="${at(sz, "w:orient") ?? "portrait"}" fo:margin-top="${pt(top.margin)}" fo:margin-bottom="${pt(bottom.margin)}" fo:margin-left="${pt(m("left"))}" fo:margin-right="${pt(m("right"))}"${start ? ` style:first-page-number="${start}"` : ""}><style:footnote-sep style:width="0.5pt" style:rel-width="25%" style:color="#000000" style:distance-before-sep="4pt" style:distance-after-sep="4pt"/></style:page-layout-properties>${top.xml}${bottom.xml}`;
    let l = layouts.get(layout);
    if (!l) layouts.set(layout, (l = { name: `Page${layouts.size + 1}`, layout, first: el }));
    return { el, type: at(kid(el, "w:type"), "w:val") ?? "nextPage", cols, master: l.name };
  };

  // содержимое, разложенное по разделам Word: настройки раздела лежат в его последнем абзаце
  const sections: { items: Element[]; sect: Sect }[] = [];
  let items: Element[] = [];
  for (const el of kids(body)) {
    if (el.tagName === "w:sectPr") { sections.push({ items, sect: sectOf(el) }); break; }
    items.push(el);
    const s = el.tagName === "w:p" ? kid(kid(el, "w:pPr"), "w:sectPr") : null;
    if (s) { sections.push({ items, sect: sectOf(s) }); items = []; }
  }
  const content = sections.map(({ items, sect }, si) => {
    // раздел с новой страницы: стиль страницы — у его первого абзаца
    let master = si === 0 || sect.type === "nextPage" ? sect.master : "", col = false, xml = "", lead = -1; // lead — отступ сверху первого абзаца раздела
    for (const el of items) {
      if (el.tagName === "w:tbl") {
        if (master) { xml += `<text:p text:style-name="${styleOf("paragraph", `<style:paragraph-properties fo:line-height="1pt" fo:margin-top="0pt" fo:margin-bottom="0pt"/><style:text-properties fo:font-size="1pt"/>`, ` style:parent-style-name="Standard" style:master-page-name="${master}"`)}"/>`; master = ""; }
        xml += table(el);
      } else if (el.tagName === "w:p") {
        // разрыв колонки — у следующего абзаца, а его собственный пустой абзац не нужен
        if ([...el.getElementsByTagName("w:br")].some((b) => at(b, "w:type") === "column")) { col = true; continue; }
        const before = num(kid(kid(el, "w:pPr"), "w:spacing"), "w:before");
        if (lead < 0) lead = before;
        // отступ первого абзаца LibreOffice отдаёт всему разделу — у остальных колонок его надо вычесть
        xml += paragraph(el, master, col, col ? lead : 0);
        master = "";
        col = false;
      }
    }
    if (sect.cols.length < 2) return xml;
    const full = sect.cols.reduce((s, c) => s + c.w + c.space, 0);
    const cs = sect.cols.map((c, i) => `<style:column style:rel-width="${c.w + c.space / 2 + (sect.cols[i - 1]?.space ?? 0) / 2}*" fo:start-indent="${pt((sect.cols[i - 1]?.space ?? 0) / 2)}" fo:end-indent="${pt(c.space / 2)}"/>`).join("");
    const name = styleOf("section", `<style:section-properties text:dont-balance-text-columns="true" fo:margin-left="0pt" fo:margin-right="0pt"><style:columns fo:column-count="${sect.cols.length}" style:rel-width="${full}*">${cs}</style:columns></style:section-properties>`);
    return `<text:section text:style-name="${name}" text:name="Раздел${si + 1}">${xml}</text:section>`;
  }).join("");

  const zoneXml = (k: "header" | "footer", part: string) => { const el = parse(`word/${part}1.xml`); return el ? `<style:${k}>${kids(el, "w:p").map((p) => paragraph(p)).join("")}</style:${k}>` : ""; };
  const edges = zoneXml("header", "header"), feet = zoneXml("footer", "footer");
  const titled = [...layouts.values()].some((l) => kid(l.first, "w:titlePg"));
  const masters = [...layouts.values()].map((l) => `<style:master-page style:name="${l.name}" style:page-layout-name="${l.name}L">${edges}${edges && titled ? "<style:header-first/>" : ""}${feet}${feet && titled ? "<style:footer-first/>" : ""}</style:master-page>`).join("");
  const faces = `<office:font-face-decls>${[...fonts].map((f) => `<style:font-face style:name="${esc(f)}" svg:font-family="'${esc(f)}'"/>`).join("")}</office:font-face-decls>`;
  const auto = `<office:automatic-styles>${[...styles.values()].join("")}${listStyles}`;
  const standard = `<office:styles><style:default-style style:family="paragraph"><style:paragraph-properties fo:orphans="2" fo:widows="2" style:tab-stop-distance="35pt" style:writing-mode="page"/><style:text-properties style:font-name="${esc(baseFont)}" style:font-name-complex="${esc(baseFont)}" fo:font-size="${baseSize}pt" style:font-size-complex="${baseSize}pt" fo:language="ru" fo:country="RU" style:letter-kerning="false"/></style:default-style><style:style style:name="Standard" style:family="paragraph" style:class="text"/></office:styles>`;
  const pics = files.filter((f): f is { name: string; data: Uint8Array } => typeof f.data !== "string").map((f) => ({ name: f.name.replace("word/media/", "Pictures/"), data: f.data }));
  const manifest = [["/", MIME], ["content.xml", "text/xml"], ["styles.xml", "text/xml"], ...pics.map((p) => [p.name, p.name.endsWith("png") ? "image/png" : "image/jpeg"])]
    .map(([n, t]) => `<manifest:file-entry manifest:full-path="${n}" manifest:media-type="${t}"/>`).join("");
  return zip([
    { name: "mimetype", data: MIME },
    { name: "content.xml", data: `${XML}<office:document-content ${NS} office:version="1.3">${faces}${auto}</office:automatic-styles><office:body><office:text>${content}</office:text></office:body></office:document-content>` },
    { name: "styles.xml", data: `${XML}<office:document-styles ${NS} office:version="1.3">${faces}${standard}${auto}${[...layouts.values()].map((l) => `<style:page-layout style:name="${l.name}L">${l.layout}</style:page-layout>`).join("")}</office:automatic-styles><office:master-styles>${masters}</office:master-styles></office:document-styles>` },
    { name: "META-INF/manifest.xml", data: `${XML}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">${manifest}</manifest:manifest>` },
    ...pics,
  ], MIME);
}
