import { defineConfig } from "vite";
import { fill } from "./src/icons";
import pkg from "./package.json";

// base "./" — одна и та же сборка открывается и из Tauri, и с nginx в Docker.
export default defineConfig({
  base: "./",
  // папки сборки Rust — десятки тысяч файлов: слежение за ними вешало дев-сервер
  server: { port: 5180, strictPort: true, watch: { ignored: ["**/target/**", "**/dist*/**", "**/versions/**", "**/tests/shots/**"] } },
  optimizeDeps: { entries: ["index.html", "tests/kit.ts"] },
  build: { target: "es2022", chunkSizeWarningLimit: 4000 },
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  plugins: [{ name: "icons", transformIndexHtml: fill }],
  // pdf.js — «legacy»-сборка: в ней замены для новых возможностей JavaScript (Map.getOrInsertComputed и др.),
  // которых нет в движке Safari, — им рисует окно программы на Mac. В Windows (WebView2) работает так же.
  resolve: {
    alias: [
      { find: /^pdfjs-dist$/, replacement: "pdfjs-dist/legacy/build/pdf.mjs" },
      { find: /^pdfjs-dist\/web\/pdf_viewer\.mjs$/, replacement: "pdfjs-dist/legacy/web/pdf_viewer.mjs" },
    ],
  },
});
