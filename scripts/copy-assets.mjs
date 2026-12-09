// Кладёт в public/ файлы, которые программа догружает сама (всё локально, без сети):
// pdfjs/ — CMap (без них «стрелочки» и квадраты вместо букв в PDF со встроенными CID-шрифтами),
//          стандартные шрифты, wasm-декодеры JPEG2000/JBIG2, ICC, значки заметок;
// ocr/   — Tesseract: worker, ядро (только LSTM-варианты) и модели русского, казахского и английского.
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const nm = root + "node_modules/";
const pub = root + "public/";

rmSync(pub + "pdfjs", { recursive: true, force: true });
for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs"]) cpSync(nm + "pdfjs-dist/" + dir, pub + "pdfjs/" + dir, { recursive: true });
cpSync(nm + "pdfjs-dist/web/images", pub + "pdfjs/images", { recursive: true }); // значки заметок (комментарий, вложение…)

rmSync(pub + "ocr", { recursive: true, force: true });
mkdirSync(pub + "ocr");
cpSync(nm + "tesseract.js/dist/worker.min.js", pub + "ocr/worker.min.js");
for (const f of readdirSync(nm + "tesseract.js-core")) if (/^tesseract-core.*lstm\.wasm\.js$/.test(f)) cpSync(nm + "tesseract.js-core/" + f, pub + "ocr/" + f);
for (const lang of ["rus", "kaz", "eng"]) cpSync(`${nm}@tesseract.js-data/${lang}/4.0.0_best_int/${lang}.traineddata.gz`, `${pub}ocr/${lang}.traineddata.gz`);

console.log("assets → public/pdfjs, public/ocr");
