# Архитектура Lumen PDF

Как устроена программа и где что искать. Что она обязана делать, описано в спецификациях [`openspec/specs`](../openspec/specs); правила, которые нельзя нарушать, — в [`architecture`](../openspec/specs/architecture/spec.md).

## Общая схема

Вся работа с PDF — в одной веб-части. Вокруг неё две оболочки: программа для Windows и macOS (Tauri) и сайт во внутренней сети (nginx).

```mermaid
flowchart TB
  user([Пользователь]) --> ui
  subgraph web["Веб-часть · TypeScript · src/"]
    ui["main.ts и app/<br/>окно, вкладки, инструменты"]
    ui --> view["Просмотр<br/>pdf.js"]
    ui --> edit["Правка файла<br/>pdf-lib"]
    ui --> ocr["Распознавание<br/>Tesseract"]
    ui --> exp["Экспорт<br/>Word, Excel, ODT…"]
    ui --> plat["platform.ts<br/>единственный выход к системе"]
  end
  plat -->|команды Tauri| rust["Rust · src-tauri/<br/>файлы, печать, подпись, обновления"]
  plat -->|в браузере| br["Окно сохранения<br/>и загрузка файла"]
  rust --> os[("Диск, принтеры,<br/>сертификаты Windows")]
  nginx["nginx · docker/"] -.->|раздаёт только файлы программы| web
```

## Главные решения

| Решение | Почему |
|---|---|
| Просмотр — pdf.js, запись — pdf-lib | pdf.js правильно показывает и копирует текст, pdf-lib меняет сам файл |
| Документ между операциями — массив байтов | Любая функция берёт байты и отдаёт новые: её легко отменить и проверить отдельно |
| Веб-часть знает номер файла, а не путь | Даже при ошибке в веб-части она не прочитает файл, который пользователь не открывал |
| Удалённое вычищается из файла (`clean.ts`) | Иначе замазанный текст и удалённые страницы остались бы внутри |
| Тяжёлые части загружаются по требованию | Программа быстрее открывается и бережёт память на компьютерах с 4 ГБ |

## Путь правки

```mermaid
sequenceDiagram
  participant U as Пользователь
  participant M as Окно (src/app/)
  participant F as Модуль функции
  participant H as undo.ts
  participant R as Rust
  U->>M: действие, например «Удалить страницу»
  M->>M: currentBytes() — документ с пометками
  M->>F: байты
  F-->>M: новые байты
  M->>H: прежняя версия кусками
  M->>M: открыть новые байты
  Note over M: через 4 с без правок — автосохранение
  M->>R: save_file(номер файла, байты)
  R->>R: резервная копия, запись рядом, подмена
```

## Путь экспорта

```mermaid
flowchart LR
  pdf[PDF] --> layout["layout.ts<br/>текст, картинки, линии"]
  scan["Скан: ocr.ts<br/>deskew.ts, scanstyle.ts"] --> layout
  layout --> tables["tables.ts<br/>таблицы"]
  tables --> rich["rich.ts<br/>точно как в PDF"] --> docx[Word]
  rich --> html["Веб-страница"]
  tables --> flow["flow.ts<br/>удобно править"] --> docx
  tables --> excel["excel.ts"] --> xlsx[Excel]
  rich --> csv[CSV]
  rich --> odt["odt.ts"]
  flow --> odt --> odf[OpenDocument]
  pdf --> formats["formats.ts"] --> txt[RTF, Markdown, текст]
  pdf --> image["export.ts"] --> img[PNG, JPG, WebP, TIFF]
```

## Модули веб-части (`src/`)

| Область | Модули | Спецификация |
|---|---|---|
| Окно, вкладки, инструменты | `main`, папка `app/`, `settings`, `icons`, `thumbs`, `outline`, `perf` | [viewing](../openspec/specs/viewing/spec.md) |
| Порядок текста и колонки | `columns`, `textgeom`, `lines` | [viewing](../openspec/specs/viewing/spec.md) |
| Сохранение и черновики | `platform`, `clean`, `drafts`, `secure` | [saving](../openspec/specs/saving/spec.md) |
| Правка | `textedit`, `pictures`, `boxes`, `pages`, `undo`, `fonts` | [editing](../openspec/specs/editing/spec.md) |
| Пометки | `freetext`, `notes`, `stamps`, `signature` (картинка подписи) | [editing](../openspec/specs/editing/spec.md) |
| Бланки | `formdesign` (создание), `fill` (из таблицы) | [forms](../openspec/specs/forms/spec.md) |
| Распознавание | `scan`, `ocr`, `deskew` | [ocr](../openspec/specs/ocr/spec.md) |
| Экспорт | `layout`, `tables`, `rich`, `flow`, `odt`, `excel`, `scanstyle`, `formats`, `export`, `zip` | [export](../openspec/specs/export/spec.md) |
| Замазывание | `redact`, `inpaint` | [redaction](../openspec/specs/redaction/spec.md) |
| Электронная подпись | `sign`, `sigcheck` | [signatures](../openspec/specs/signatures/spec.md) |
| Архив | `pdfa` | [archive](../openspec/specs/archive/spec.md) |
| Прочее | `compare`, `compress`, `decorate`, `batch`, `printdlg` | пока без спецификации |

### Части окна (`src/app/`)

`main.ts` загружает их по порядку и назначает горячие клавиши.

| Модуль | Что в нём |
|---|---|
| `core` | доступ к разметке, настройки, подсказки, просмотрщик pdf.js |
| `state` | состояние открытого документа; менять — только через `setState` |
| `policy` | политики IT |
| `document`, `tabs`, `saving` | открытие, страницы и отмена; вкладки; сохранение и черновики |
| `tools`, `text`, `objects`, `notes`, `redaction` | инструменты: пометки и штампы, правка текста, картинки и поля, комментарии, замазывание |
| `reading`, `bookmarks` | колонки, масштаб, поиск; закладки |
| `recognition`, `exporting`, `signing`, `fill` | распознавание; экспорт, PDF/A и печать; электронная подпись; бланк из Excel |
| `batch`, `decor`, `versions`, `folder` | несколько файлов и сжатие; нумерация и водяной знак; версии и сравнение; поиск в папке |
| `trust`, `preferences` | самопроверка и обновления; окно настроек и отчёт об ошибке |

При загрузке модуля можно обращаться только к `core`, `state` и `policy`. Остальные части связаны по кругу, поэтому их функции вызывайте только из обработчиков.

## Rust-часть (`src-tauri/src/`)

| Модуль | Что делает |
|---|---|
| `lib` | окна, файлы, резервные копии, недавние, печать, отчёты |
| `seal` | самопроверка программы |
| `update` | проверка и загрузка обновлений |
| `sigsign`, `sigverify` | подпись и её проверка средствами Windows |
| `convert` | Word и Excel → PDF через Office или LibreOffice |
| `secure` | шифрование ключом учётной записи (DPAPI) |
| `policy` | политики организации |
| `macos` | замены для macOS |

Установщик для Windows — отдельная программа в `installer/`: внутри неё сжатый файл Lumen PDF, отпечаток которого сверяется после распаковки.

## Слабые места

- Части окна в `src/app/` вызывают друг друга по кругу. Это работает, но новые связи лучше не добавлять без нужды.
- Правка текста не работает на сканах и со шрифтами Type3.
- Подпись по ГОСТ зависит от криптопровайдера на компьютере и на КриптоПро ещё не проверена.

## Как менять программу

1. Крупное изменение начинается с предложения в `openspec/changes/<имя>`: зачем, что изменится в поведении, какие шаги.
2. После согласования — код и проверки (`tests/e2e.mjs`, `cargo test --lib`).
3. Готовое изменение уходит в архив командой `openspec archive <имя>`, и спецификации обновляются.

Мелкие исправления, которые не меняют описанное поведение, предложения не требуют. Посмотреть спецификации: `openspec list --specs`, проверить: `openspec validate --specs --strict`.
