// Чистая запись PDF. pdf-lib при удалении страницы убирает её только из списка страниц — сам объект
// со старым содержимым остаётся в файле «сиротой»; pdf.js при сохранении дописывает изменения в конец,
// и прежние версии (удалённые комментарии, старые значения полей) тоже остаются внутри. Обычный просмотр
// их не покажет, а инструменты для разбора PDF достанут. Поэтому перед записью убираем всё, до чего
// нельзя добраться от корня документа.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, PDFSignature, PDFStream, type PDFObject, type PDFPage } from "pdf-lib";

/** Удаляет недостижимые объекты; возвращает, сколько удалено. */
export function dropUnreachable(pdf: PDFDocument) {
  const ctx = pdf.context;
  const seen = new Set<string>();
  const t = ctx.trailerInfo;
  const stack: (PDFObject | undefined)[] = [t.Root, t.Info, t.Encrypt, t.ID];
  while (stack.length) {
    const o = stack.pop();
    if (!o) continue;
    if (o instanceof PDFRef) {
      const key = o.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      stack.push(ctx.lookup(o));
    } else if (o instanceof PDFDict) {
      for (const [, v] of o.entries()) stack.push(v);
    } else if (o instanceof PDFArray) {
      stack.push(...o.asArray());
    } else if (o instanceof PDFStream) {
      stack.push(o.dict);
    }
  }
  let removed = 0;
  for (const [ref] of ctx.enumerateIndirectObjects()) {
    if (!seen.has(ref.toString())) {
      ctx.delete(ref);
      removed++;
    }
  }
  return removed;
}

/** Сохранение без «сирот». */
export function cleanSave(pdf: PDFDocument) {
  dropUnreachable(pdf);
  return pdf.save({ useObjectStreams: true });
}

/** Есть ли в документе подписанные поля электронной подписи (их ломает полная перезапись файла). */
export function hasDigitalSignature(pdf: PDFDocument) {
  try {
    if (!pdf.catalog.has(PDFName.of("AcroForm"))) return false; // getForm() создал бы пустую форму
    // подписанное поле — то, у которого есть значение /V (сама подпись)
    return pdf.getForm().getFields().some((f) => f instanceof PDFSignature && f.acroField.dict.has(PDFName.of("V")));
  } catch {
    return false;
  }
}

/**
 * Переписывает файл целиком без прежних версий и «сирот». Документ с электронной подписью оставляем как есть:
 * перезапись сделала бы подпись недействительной. При ошибке разбора тоже отдаём исходные байты.
 */
export async function rewriteClean(bytes: Uint8Array): Promise<{ bytes: Uint8Array; cleaned: boolean }> {
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    if (pdf.isEncrypted || hasDigitalSignature(pdf)) return { bytes, cleaned: false };
    return { bytes: await cleanSave(pdf), cleaned: true };
  } catch (e) {
    console.warn("чистая перезапись не удалась, сохраняю как есть", e);
    return { bytes, cleaned: false };
  }
}

/**
 * Стирает содержимое страницы на месте. Саму страницу оставляем: на неё могут ссылаться оглавление,
 * структура документа и ссылки — тогда «удалённая» страница осталась бы достижимой вместе с текстом.
 * Старое содержимое становится ничьим и уходит при чистой записи. size — новый размер (уже без поворота).
 */
export function wipePage(page: PDFPage, size?: [number, number]) {
  const node = page.node, ctx = page.doc.context;
  for (const k of ["Contents", "Annots", "Thumb", "Metadata", "PieceInfo", "StructParents", "Group", "AA", "B", "CropBox", "TrimBox", "BleedBox", "ArtBox"]) node.delete(PDFName.of(k));
  node.set(PDFName.of("Resources"), ctx.obj({})); // явно пустые — иначе страница унаследовала бы ресурсы родителя
  if (size) {
    node.set(PDFName.of("MediaBox"), ctx.obj([0, 0, size[0], size[1]]));
    node.set(PDFName.of("Rotate"), ctx.obj(0));
  }
}
