// Проверка электронных подписей и подписание.
import type { PDFDocumentProxy } from "pdfjs-dist";
import { baseName, desktop, readFileRef, saveFile, signCerts, signData, systemFont, verifySignature } from "../platform";
import { rewriteClean } from "../clean";
import { $, busy, esc, toast } from "./core";
import { currentBytes, save } from "./saving";
import { dirty, doc, fileId, fileName, loadedBytes } from "./state";

// ---------- Электронные подписи (sigcheck.ts) ----------
type SigCheck = import("../sigcheck").SigCheck;
let sigResults: SigCheck[] | null = null;
/** В файле есть подпись — проверяем в фоне и показываем плашку. Проверяем байты файла как он открыт. */
export async function checkSigsLater(d: PDFDocumentProxy) {
  sigResults = null;
  $("sigBanner").hidden = true;
  const bytes = loadedBytes;
  const sc = await import("../sigcheck");
  if (!sc.mayHaveSignature(bytes)) return;
  const res = await sc.checkSignatures(bytes, verifySignature).catch(() => [] as SigCheck[]);
  if (doc !== d || !res.length) return;
  sigResults = res;
  const bad = res.some((r) => r.integrity === "bad" || r.signature === "bad" || r.error);
  const who = [...new Set(res.map((r) => r.signer).filter(Boolean))].join(", ");
  $("sigBannerText").innerHTML = bad ? "<b>Подпись не сходится:</b> документ изменён после подписи или подпись повреждена"
    : res.every((r) => r.gost && r.signature !== "ok") ? `<b>Документ подписан по ГОСТ</b>${who ? ` · ${esc(who)}` : ""}`
    : `<b>Документ подписан</b>${who ? ` · ${esc(who)}` : ""}`;
  $("sigBanner").classList.toggle("bad", bad);
  $("sigBanner").hidden = false;
}
const dt = (d: Date | null) => (d ? d.toLocaleString("ru-RU", { dateStyle: "long", timeStyle: "short" }) : "время не указано");
export async function showSignatures(fromMenu = false) {
  if (!doc) return;
  if (!sigResults && fromMenu) {
    busy("Проверяю подписи…");
    try { sigResults = await (await import("../sigcheck")).checkSignatures(loadedBytes, verifySignature); } catch { sigResults = []; } finally { busy(null); }
  }
  if (!sigResults?.length) return toast("В документе нет электронных подписей");
  $("sigList").innerHTML = sigResults.map((r) => {
    const v: [string, string][] = [];
    if (r.error) v.push(["bad", `Подпись повреждена: ${r.error}`]);
    else if (r.gost && r.signature === "unknown") v.push(["warn", "Подпись по ГОСТ: для проверки на компьютере нужен криптопровайдер (КриптоПро CSP, ViPNet CSP). Подписант и время — из самой подписи."]);
    else if (r.integrity === "bad") v.push(["bad", "Документ изменён после подписи — подписанное содержимое не совпадает"]);
    else if (r.signature === "bad") v.push(["bad", "Подпись не сходится с сертификатом подписанта"]);
    else if (r.integrity === "ok" && r.signature === "ok") v.push(["ok", "Документ не изменён после подписи, подпись верна"]);
    else v.push(["warn", crypto.subtle ? `Проверить не удалось (${r.algorithm || "неизвестный алгоритм"})` : "Проверить не удалось: сайт открыт не по https, и браузер не даёт проверять подписи"]);
    if (!r.error && !r.wholeFile) v.push(["warn", "После подписи в файл вносились изменения: пометки, поля или ещё подписи. Подписанная часть — до них."]);
    if (r.certValid === false) v.push(["warn", "Сертификат не действовал в момент подписи"]);
    if (r.trust === "trusted") v.push(["ok", `Сертификату доверяет этот компьютер${r.revocationUnknown ? " (отзыв не проверен: нет списка отзыва)" : ""}`]);
    if (r.trust === "revoked") v.push(["bad", "Сертификат отозван удостоверяющим центром"]);
    if (r.trust === "bad") v.push(["bad", "Сертификат не проходит проверку Windows"]);
    if (r.trust === "partial" || (r.trust === "untrusted_root" && !r.selfSigned)) v.push(["warn", "Удостоверяющий центр не известен этому компьютеру: его сертификат не установлен"]);
    if (r.selfSigned) v.push(["warn", "Сертификат самоподписанный: подписант выпустил его сам, удостоверяющий центр его не заверял"]);
    const who = [r.org, r.email].filter(Boolean).join(" · ");
    const extra = [r.reason && `Причина: ${r.reason}`, r.location && `Место: ${r.location}`, r.issuer && `Сертификат выдал: ${r.issuer}`, r.timestamp && "Есть метка времени"].filter(Boolean).join(" · ");
    return `<div class="sig-card"><b>${esc(r.signer || "Подписант не указан")}</b>${who ? `<span class="muted">${esc(who)}</span>` : ""}<span>Подписано: ${esc(dt(r.signedAt))}${r.algorithm ? ` · ${esc(r.algorithm)}` : ""}</span>${extra ? `<span class="muted">${esc(extra)}</span>` : ""}${v.map(([k, t]) => `<div class="verdict ${k}">${esc(t)}</div>`).join("")}</div>`;
  }).join("");
  $<HTMLDialogElement>("sigDlg").showModal();
}
$("sigOpen").addEventListener("click", () => showSignatures());
$("sigClose").addEventListener("click", () => { $("sigBanner").hidden = true; });

// ---------- Подписать электронной подписью (sign.ts, sigsign.rs) ----------
const esignDlg = $<HTMLDialogElement>("esignDlg");
let esCerts: import("../sign").Cert[] = [], esHow = "pdf";
$("esignItem").hidden = !desktop || !/Windows/.test(navigator.userAgent);
const esPicked = () => esCerts.find((c) => c.id === $<HTMLSelectElement>("esCert").value);
function renderSign() {
  const c = esPicked(), day = (t: number) => new Date(t).toLocaleDateString("ru-RU");
  $("esNote").textContent = c
    ? [c.org !== c.name && c.org, `выдал: ${c.issuer}`, `действует до ${day(c.to)}`, c.gost ? "ГОСТ" : ""].filter(Boolean).join(" · ")
    : "Сертификатов с закрытым ключом не нашлось. Вставьте токен и проверьте, что сертификат установлен в хранилище «Личное» (в КриптоПро CSP: Сервис → Просмотреть сертификаты в контейнере → Установить).";
  $<HTMLButtonElement>("esGo").disabled = !c;
  $("esReasonRow").hidden = $("esMarkRow").hidden = esHow !== "pdf";
}
export async function openSign() {
  if (!doc) return;
  try { esCerts = await signCerts(); } catch (e) { console.error(e); esCerts = []; }
  const last = localStorage.getItem("as-pdf.esCert");
  $("esCert").innerHTML = esCerts.map((c) => `<option value="${esc(c.id)}"${c.id === last ? " selected" : ""}>${esc(c.name)}${c.org && c.org !== c.name ? ` — ${esc(c.org)}` : ""}</option>`).join("");
  renderSign();
  esignDlg.showModal();
}
$("esCert").addEventListener("change", renderSign);
for (const b of $("esHow").querySelectorAll<HTMLElement>("button")) b.addEventListener("click", () => {
  esHow = b.dataset.v!;
  for (const x of $("esHow").querySelectorAll("button")) x.classList.toggle("on", x === b);
  renderSign();
});
$("esGo").addEventListener("click", async () => {
  const cert = esPicked();
  if (!cert || !doc) return;
  esignDlg.close();
  localStorage.setItem("as-pdf.esCert", cert.id);
  busy("Подписываю…");
  try {
    const signer = (data: Uint8Array) => signData(cert.id, data);
    if (esHow === "sig") {
      // подписываем ровно тот файл, что лежит на диске: несохранённые правки сначала записать
      if (dirty) { busy(null); await save(); if (dirty) return; busy("Подписываю…"); }
      const file = fileId !== undefined ? await readFileRef({ id: fileId, name: fileName }) : (await rewriteClean(await currentBytes())).bytes;
      const sig = await signer(file);
      busy(null);
      if (await saveFile(new Blob([sig as BlobPart], { type: "application/pkcs7-signature" }), `${/\.pdf$/i.test(fileName) ? fileName : `${fileName}.pdf`}.sig`)) toast("Подпись сохранена. Храните её вместе с документом");
      return;
    }
    const { signPdf, freeSpot } = await import("../sign");
    const { bytes } = await rewriteClean(await currentBytes());
    let mark: import("../sign").Mark | undefined;
    if ($<HTMLInputElement>("esMark").checked) {
      const n = doc.numPages, p = await doc.getPage(n), k = 0.6, vp = p.getViewport({ scale: k, rotation: 0 });
      const c = Object.assign(document.createElement("canvas"), { width: Math.floor(vp.width), height: Math.floor(vp.height) });
      await p.render({ canvas: c, canvasContext: c.getContext("2d", { willReadFrequently: true })!, viewport: vp }).promise;
      const [w, h] = [226, 72], [x, y] = freeSpot(c, w, h, k);
      const [px, py] = vp.convertToPdfPoint(x * k, (y + h) * k);
      mark = { page: n - 1, rect: [px, py, px + w, py + h] };
    }
    const out = await signPdf(bytes, cert, signer, { reason: $<HTMLInputElement>("esReason").value.trim() || undefined, mark, load: systemFont });
    // сразу проверяем то, что получилось
    const check = (await (await import("../sigcheck")).checkSignatures(out, verifySignature)).at(-1);
    if (!check || check.integrity === "bad" || check.signature === "bad") throw new Error("проверка новой подписи не прошла");
    busy(null);
    const saved = await saveFile(new Blob([out as BlobPart], { type: "application/pdf" }), `${baseName(fileName)} (подписан).pdf`);
    if (saved) toast(`Документ подписан: ${saved.name}`);
  } catch (e) {
    console.error(e);
    const why = String((e as Error)?.message ?? e);
    toast(why === "отменено" ? "Подписание отменено" : `Не получилось подписать: ${why}`, why !== "отменено");
  } finally {
    busy(null);
  }
});
