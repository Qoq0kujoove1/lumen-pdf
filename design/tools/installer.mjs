// design/installer.html → картинки установщика src-tauri/installer/*.bmp (NSIS и WiX понимают только BMP, 24 бита).
// Запуск: node design/tools/installer.mjs
import puppeteer from "puppeteer-core";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** 24-битный BMP снизу вверх, строки выровнены по 4 байта. */
function bmp(w, h, rgba) {
  const row = Math.ceil((w * 3) / 4) * 4, size = 54 + row * h;
  const b = Buffer.alloc(size);
  b.write("BM", 0); b.writeUInt32LE(size, 2); b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14); b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28);
  b.writeUInt32LE(row * h, 34); b.writeInt32LE(3780, 38); b.writeInt32LE(3780, 42); // 96 dpi
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const s = ((h - 1 - y) * w + x) * 4, d = 54 + y * row + x * 3;
      b[d] = rgba[s + 2]; b[d + 1] = rgba[s + 1]; b[d + 2] = rgba[s];
    }
  return b;
}

const browser = await puppeteer.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true, args: ["--allow-file-access-from-files"] });
const page = await browser.newPage();
await page.setViewport({ width: 800, height: 1200, deviceScaleFactor: 1 });
await page.goto(pathToFileURL("design/installer.html").href);
await page.evaluate(() => Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode())]));
for (const [id, file] of [["sidebar", "sidebar"], ["header", "header"], ["banner", "wix-banner"], ["dialog", "wix-dialog"]]) {
  const el = await page.$("#" + id);
  const png = await el.screenshot({ type: "png" });
  const { w, h, px } = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = "data:image/png;base64," + b64;
    await img.decode();
    const c = new OffscreenCanvas(img.width, img.height), x = c.getContext("2d");
    x.drawImage(img, 0, 0);
    return { w: img.width, h: img.height, px: Array.from(x.getImageData(0, 0, img.width, img.height).data) };
  }, Buffer.from(png).toString("base64"));
  writeFileSync(`src-tauri/installer/${file}.bmp`, bmp(w, h, px));
  writeFileSync(`design/installer-${file}.png`, png); // для просмотра
  console.log(file, w + "×" + h);
}
await browser.close();
