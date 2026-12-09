// Картинка для превью ссылки на репозиторий (Settings → Social preview): design/social-preview.html → docs/social-preview.png
import puppeteer from "puppeteer-core";
import { pathToFileURL, fileURLToPath } from "node:url";
const html = pathToFileURL(fileURLToPath(new URL("../social-preview.html", import.meta.url))).href;
const out = fileURLToPath(new URL("../../docs/social-preview.png", import.meta.url));
const b = await puppeteer.launch({ executablePath: process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true, args: ["--allow-file-access-from-files"] });
const pg = await b.newPage();
await pg.setViewport({ width: 1280, height: 640 });
await pg.goto(html, { waitUntil: "networkidle0" });
await pg.evaluate(() => document.fonts.ready);
await pg.screenshot({ path: out });
await b.close();
