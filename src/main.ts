// Точка входа: загружает части окна в нужном порядке и назначает горячие клавиши.
import "pdfjs-dist/web/pdf_viewer.css";
import "./styles.css";
import "./app/core";
import "./app/state";
import "./app/policy";
import "./app/document";
import "./app/tabs";
import "./app/saving";
import "./app/tools";
import "./app/reading";
import "./app/text";
import "./app/objects";
import "./app/notes";
import "./app/bookmarks";
import "./app/redaction";
import "./app/recognition";
import "./app/decor";
import "./app/exporting";
import "./app/batch";
import "./app/versions";
import "./app/trust";
import "./app/signing";
import "./app/fill";
import "./app/folder";
import "./app/preferences";
import { $, settings, viewer } from "./app/core";
import { AnnotationEditorType as E } from "pdfjs-dist";
import { active, doc, selection } from "./app/state";
import { closeTab, cycleTab } from "./app/tabs";
import { menu, openFind } from "./app/reading";
import { openExport } from "./app/exporting";
import { openPdf, redo, undo } from "./app/document";
import { save } from "./app/saving";
import { setTool, tool } from "./app/tools";
import { toggleSetMenu } from "./app/trust";

// ---------- Клавиши ----------
// Escape закрывает открытое окно раньше всех: pdf.js перехватывает Escape, когда на странице выделена
// пометка, и без этого окно настроек или подписи не закрывалось.
addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  // открытое меню («Файл», настройки) — закрыть его, а не сбрасывать инструмент
  const openMenu = [...document.querySelectorAll<HTMLElement>(".menu")].filter((m) => !m.hidden);
  if (openMenu.length) { for (const m of openMenu) m.hidden = true; e.preventDefault(); e.stopImmediatePropagation(); return; }
  const open = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (!open) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  open.close("cancel");
}, true);
addEventListener("keydown", (e) => {
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && (e.key === "," || e.key === "б")) { e.preventDefault(); toggleSetMenu(); return; }
  const typing = (e.target as HTMLElement).closest("input, textarea, [contenteditable=true], dialog");
  const k = e.key.toLowerCase();
  if (ctrl && (k === "o" || k === "щ")) { e.preventDefault(); openPdf(); return; }
  if (!doc) return;
  if (ctrl && (k === "s" || k === "ы")) { e.preventDefault(); save(e.shiftKey); return; }
  if (ctrl && (k === "w" || k === "ц")) { e.preventDefault(); if (active) closeTab(active); return; }
  if (ctrl && (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp")) { e.preventDefault(); cycleTab(e.shiftKey || e.key === "PageUp" ? -1 : 1); return; }
  if (ctrl && (k === "f" || k === "а")) { e.preventDefault(); openFind(); return; }
  if (ctrl && (k === "p" || k === "з")) { e.preventDefault(); menu.querySelector<HTMLElement>('[data-export="print"]')!.click(); return; }
  if (ctrl && (k === "e" || k === "у")) { e.preventDefault(); if (doc) openExport(); return; }
  if (typing) return;
  if (ctrl && (k === "z" || k === "я") && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (ctrl && ((k === "y" || k === "н") || ((k === "z" || k === "я") && e.shiftKey))) { e.preventDefault(); redo(); return; }
  if (ctrl && (e.key === "=" || e.key === "+")) { e.preventDefault(); viewer.increaseScale(); return; }
  if (ctrl && e.key === "-") { e.preventDefault(); viewer.decreaseScale(); return; }
  if (ctrl && e.key === "0") { e.preventDefault(); viewer.currentScaleValue = settings.zoom; return; }
  if (ctrl) return;
  // Del на выбранных миниатюрах — удалить страницы
  if (e.key === "Delete" && (e.target as HTMLElement).closest?.(".side") && selection.length) { $("pgDelete").click(); return; }
  if (e.key === "Escape" && tool !== "none") { setTool("none"); return; }
  const hot: Record<string, string> = { e: "edittext", у: "edittext", c: "comment", с: "comment", v: "none", м: "none", h: "highlight", р: "highlight", t: "freetext", е: "freetext", d: "ink", в: "ink", i: "stamp", ш: "stamp", r: "redact", к: "redact" };
  if (hot[k] && viewer.annotationEditorMode.mode !== E.FREETEXT) setTool(hot[k]);
});

// ---------- Сообщить об ошибке ----------
setTool("none");
document.querySelector(".body")!.classList.add("no-doc");
