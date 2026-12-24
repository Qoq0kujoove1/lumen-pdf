// Поиск по PDF в папке, перевод Word и Excel в PDF.
import type { PDFDocumentProxy } from "pdfjs-dist";
import { convertOffice, desktop, folderPdfs, readFileRef } from "../platform";
import { $, busy, esc, openPdfJs, toast, viewer } from "./core";
import { find, findInput, findbar } from "./reading";
import { openInTab } from "./tabs";
import { openOpened } from "./document";
import { word } from "./batch";

// ---------- Поиск по PDF в папке ----------
const searchDlg = $<HTMLDialogElement>("searchDlg");
type SearchSrc = { name: string; folder: string; read: () => Promise<Uint8Array>; id?: number; file?: File };
let searchSrc: SearchSrc[] = [];
let searchRun: AbortController | null = null;
export function openSearch() {
  searchDlg.showModal();
  $("searchQuery").focus();
}
$("searchPick").addEventListener("click", async () => {
  if (!desktop) return $<HTMLInputElement>("searchInput").click();
  const list = await folderPdfs().catch((e) => { toast(String(e), true); return null; });
  if (!list) return;
  searchSrc = list.files.map((f) => ({ name: f.name, folder: f.folder, id: f.id, read: () => readFileRef(f) }));
  $("searchWhere").textContent = `«${list.folder}»: ${searchSrc.length} PDF${list.more ? " (показаны первые)" : ""}`;
});
$("searchInput").addEventListener("change", (e) => {
  const files = [...((e.target as HTMLInputElement).files ?? [])].filter((f) => /\.pdf$/i.test(f.name));
  searchSrc = files.map((f) => ({ name: f.name, folder: f.webkitRelativePath.split("/").slice(1, -1).join("/"), file: f, read: async () => new Uint8Array(await f.arrayBuffer()) }));
  $("searchWhere").textContent = `${searchSrc.length} PDF`;
});
const fold = (t: string) => t.toLowerCase().replace(/ё/g, "е").replace(/­/g, "");
async function runSearch() {
  const q = $<HTMLInputElement>("searchQuery").value.replace(/\s+/g, " ").trim();
  if (q.length < 2) return toast("Введите хотя бы два знака", true);
  if (!searchSrc.length) return toast("Сначала выберите папку", true);
  searchRun?.abort();
  const run = (searchRun = new AbortController());
  const out = $("searchResults");
  out.innerHTML = "";
  const needle = fold(q);
  let found = 0;
  for (const [i, src] of searchSrc.entries()) {
    if (run.signal.aborted) return;
    $("searchState").textContent = `Просмотрено ${i} из ${searchSrc.length}, найдено в ${found}`;
    let d: PDFDocumentProxy | null = null;
    try {
      d = await openPdfJs(await src.read()).promise;
      const hits: { page: number; snip: string }[] = [];
      let total = 0;
      for (let n = 1; n <= d.numPages && !run.signal.aborted; n++) {
        const p = await d.getPage(n);
        const text = (await p.getTextContent()).items.map((it) => ("str" in it ? it.str : "")).join(" ").replace(/\s+/g, " ");
        p.cleanup();
        const hay = fold(text);
        for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
          total++;
          if (hits.length < 3 && !hits.some((h) => h.page === n)) {
            const a = Math.max(0, at - 50), b = Math.min(text.length, at + needle.length + 50);
            hits.push({ page: n, snip: `${a ? "…" : ""}${esc(text.slice(a, at))}<mark>${esc(text.slice(at, at + needle.length))}</mark>${esc(text.slice(at + needle.length, b))}${b < text.length ? "…" : ""}` });
          }
        }
      }
      if (hits.length && !run.signal.aborted) {
        found++;
        const li = document.createElement("li");
        li.innerHTML = `<span class="name"><b>${esc(src.name)}</b>${src.folder ? ` <span class="muted">${esc(src.folder)}</span>` : ""}</span><span class="muted">${total} ${word(total, "совпадение", "совпадения", "совпадений")} · стр. ${hits.map((h) => h.page).join(", ")}${total > hits.length ? "…" : ""}</span>${hits.map((h) => `<span class="snip">${h.snip}</span>`).join("")}`;
        li.addEventListener("click", () => openFound(src, hits[0].page, q));
        out.append(li);
      }
    } catch {
      // зашифрованный или повреждённый файл — пропускаем
    } finally {
      await d?.loadingTask.destroy();
    }
  }
  $("searchState").textContent = found ? `Найдено в ${found} ${word(found, "файле", "файлах", "файлах")} из ${searchSrc.length}` : `Ничего не найдено в ${searchSrc.length} ${word(searchSrc.length, "файле", "файлах", "файлах")}`;
}
async function openFound(src: SearchSrc, page: number, q: string) {
  searchDlg.close();
  await openInTab(await src.read(), src.name, src.id);
  // страница и подсветка — когда документ показан
  setTimeout(() => {
    viewer.currentPageNumber = page;
    findInput.value = q;
    findbar.hidden = false;
    find("");
  }, 300);
}
$("searchGo").addEventListener("click", runSearch);
$("searchQuery").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); runSearch(); } });
searchDlg.addEventListener("close", () => { searchRun?.abort(); searchRun = null; });

// ---------- Word или Excel → PDF (convert.rs) ----------
export async function openOffice() {
  if (!desktop) return toast("Это есть только в программе для Windows и Mac", true);
  busy("Перевожу в PDF… (Word или Excel работают без окна, до минуты)");
  try {
    const o = await convertOffice();
    if (o) { await openOpened([o]); toast(`Сохранено рядом с исходным: ${o.file.name}`); }
  } catch (e) {
    toast(`Не получилось перевести в PDF: ${e}`, true);
  } finally {
    busy(null);
  }
}
$("emptyOffice").addEventListener("click", openOffice);
$("emptyFolder").addEventListener("click", openSearch);
$("emptyOffice").hidden = $("officeItem").hidden = $("windowItem").hidden = !desktop;
