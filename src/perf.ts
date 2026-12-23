// Слабые компьютеры. Многие сотрудники работают на машинах с 4 ГБ памяти — там всё бережнее:
// меньше пикселей на страницу, меньше истории отмены, без размытия и анимаций.
// navigator.deviceMemory (WebView2/Chromium) — объём памяти в ГБ, округлённый, не больше 8.
const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
export const lowMemory = mem <= 4;

/** Предел пикселей одной отрисованной страницы: дальше pdf.js растягивает картинку и дорисовывает видимый кусок. */
export const maxCanvasPixels = lowMemory ? 8 * 1024 * 1024 : 2 ** 25;
/** Сколько байт истории отмены хранить (общие куски всех шагов и вкладок, undo.ts). */
export const historyBudget = (lowMemory ? 60 : 150) * 1024 * 1024;
/** Разрешение снимков страниц для распознавания и печати. */
export const ocrDpi = lowMemory ? 250 : 300;
/** Сколько страниц распознавать одновременно: каждая — ещё ~300 МБ. */
export const ocrWorkers = lowMemory || (navigator.hardwareConcurrency ?? 2) < 4 ? 1 : 2;
export const printDpi = lowMemory ? 150 : 200;
