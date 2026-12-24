// Состояние открытого документа. Читают его все части окна, а меняют только через setState.
import type { PDFDocumentProxy } from "pdfjs-dist";
import { UndoHistory } from "../undo";
import { settings } from "./core";

export let doc: PDFDocumentProxy | null = null;
export let fileName = "";
export let fileId: number | undefined; // в программе: открытый с диска файл, «Сохранить» пишет поверх него
export let dirty = false; // есть несохранённые изменения
export let rev = 0; // счётчик правок: автосохранение снимает «несохранено», только если за время записи правок не было
export let autoSavedAt = ""; // время последнего автосохранения текущего документа
export let selection: number[] = [];
// для отмены операций со страницами; у каждой вкладки своя. Хранит не копии, а общие куски байтов (undo.ts)
export let history = new UndoHistory();
export let loadedBytes: Uint8Array = new Uint8Array(); // с чего открыт текущий документ: без новых пометок его и храним во вкладке
export let editorUndo = false, editorRedo = false;

// ---------- Вкладки ----------
// Активная вкладка живёт в общих переменных (doc, fileName, history…); неактивные хранят байты документа
// (вместе с несохранёнными пометками), историю отмены, страницу и масштаб.
export type Tab = { key: number; name: string; fileId?: number; dirty: boolean; history: UndoHistory; bytes: Uint8Array; page: number; scale: string | number; draft: string };
export const tabs: Tab[] = [];
export let active: Tab | null = null;

export let lastScale: number | string = settings.zoom;

type State = {
  doc: PDFDocumentProxy | null; fileName: string; fileId: number | undefined; dirty: boolean; rev: number; autoSavedAt: string; selection: number[];
  history: UndoHistory; loadedBytes: Uint8Array; editorUndo: boolean; editorRedo: boolean; active: Tab | null; lastScale: number | string;
};
/** Единственный способ изменить состояние из других модулей. Меняется только перечисленное. */
export function setState(next: Partial<State>) {
  ({ doc, fileName, fileId, dirty, rev, autoSavedAt, selection, history, loadedBytes, editorUndo, editorRedo, active, lastScale } = { doc, fileName, fileId, dirty, rev, autoSavedAt, selection, history, loadedBytes, editorUndo, editorRedo, active, lastScale, ...next });
}
