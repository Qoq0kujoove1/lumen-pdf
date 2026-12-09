// design/app-icon.html → design/app-icon-1024.png, потом: npx tauri icon design/app-icon-1024.png
import puppeteer from "puppeteer-core";
import { pathToFileURL } from "node:url";
const b = await puppeteer.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true, args: ["--allow-file-access-from-files"] });
const p = await b.newPage();
await p.setViewport({ width: 1024, height: 1024 });
await p.goto(pathToFileURL("design/app-icon.html").href);
await p.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
await p.screenshot({ path: "design/app-icon-1024.png", omitBackground: true });
await b.close();
