// Шрифты для нового текста: надписи и правка текста. Файлы — системные шрифты Windows (Rust system_font,
// белый список) или macOS; в браузере их не прочитать — тогда Liberation Sans из pdf.js (или Golos для казахских букв).
// Отдельно от textedit.ts и freetext.ts, чтобы панель инструментов не тянула pdf-lib.

export type FontLoader = (file: string) => Promise<Uint8Array | null>;
export type TextStyle = { family: string; bold: boolean; italic: boolean };

/** Семейства на выбор: имя, CSS для показа на экране, файлы — обычный, жирный, курсив, жирный курсив. */
export const FAMILIES: { name: string; css: string; files: [string, string, string, string] }[] = [
  { name: "Arial", css: 'Arial, "Liberation Sans", sans-serif', files: ["arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf"] },
  { name: "Times New Roman", css: '"Times New Roman", Times, serif', files: ["times.ttf", "timesbd.ttf", "timesi.ttf", "timesbi.ttf"] },
  { name: "Calibri", css: "Calibri, Carlito, sans-serif", files: ["calibri.ttf", "calibrib.ttf", "calibrii.ttf", "calibriz.ttf"] },
  { name: "Verdana", css: "Verdana, sans-serif", files: ["verdana.ttf", "verdanab.ttf", "verdanai.ttf", "verdanaz.ttf"] },
  { name: "Tahoma", css: "Tahoma, sans-serif", files: ["tahoma.ttf", "tahomabd.ttf", "tahoma.ttf", "tahomabd.ttf"] },
  { name: "Segoe UI", css: '"Segoe UI", sans-serif', files: ["segoeui.ttf", "segoeuib.ttf", "segoeuii.ttf", "segoeuiz.ttf"] },
  { name: "Georgia", css: "Georgia, serif", files: ["georgia.ttf", "georgiab.ttf", "georgiai.ttf", "georgiaz.ttf"] },
  { name: "Courier New", css: '"Courier New", monospace', files: ["cour.ttf", "courbd.ttf", "couri.ttf", "courbi.ttf"] },
];

/** Семейство по имени шрифта из PDF («TimesNewRomanPS-BoldMT» → Times New Roman); не узнали — по засечкам. */
export function familyFor(pdfName: string, serif: boolean) {
  const RULES: [RegExp, string][] = [
    [/calibri/i, "Calibri"], [/verdana/i, "Verdana"], [/tahoma/i, "Tahoma"], [/segoe/i, "Segoe UI"], [/georgia/i, "Georgia"],
    [/cour|mono/i, "Courier New"], [/arial|helvet|liberationsans|sans/i, "Arial"], [/times|serif|cambria|garamond|book/i, "Times New Roman"],
  ];
  return RULES.find(([re]) => re.test(pdfName))?.[1] ?? (serif ? "Times New Roman" : "Arial");
}

/** CSS-шрифт для показа на экране. */
export const cssFamily = (family: string) => FAMILIES.find((f) => f.name === family)?.css ?? "sans-serif";

const LIBERATION = ["LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf", "LiberationSans-Italic.ttf", "LiberationSans-BoldItalic.ttf"];

/** Файл шрифта для встраивания в PDF. text — чтобы для казахских букв взять шрифт, где они есть. */
export async function fontBytes(s: TextStyle, load: FontLoader, text: string) {
  const style = (s.bold ? 1 : 0) + (s.italic ? 2 : 0);
  const fam = FAMILIES.find((f) => f.name === s.family) ?? FAMILIES[0];
  const sys = await load(fam.files[style]).catch(() => null);
  if (sys) return sys;
  // в Liberation Sans из pdf.js нет казахских (и других не русских) кириллических букв — тогда шрифт интерфейса Golos
  const url = /[Ѐ-ӿ]/.test(text.replace(/[А-яЁё]/g, ""))
    ? new URL("fonts/golos.ttf", document.baseURI).href
    : new URL(`pdfjs/standard_fonts/${LIBERATION[style]}`, document.baseURI).href;
  return new Uint8Array(await (await fetch(url)).arrayBuffer());
}
