<p align="center">
  <img src="docs/logo.png" width="112" alt="">
</p>

<h1 align="center">Lumen PDF</h1>

<p align="center">
  Просмотр и редактирование PDF для Windows и macOS.<br>
  Без интернета: документы не покидают компьютер. Текст копируется без «стрелочек» и квадратов вместо букв.
</p>

<p align="center">
  <a href="https://github.com/Qoq0kujoove1/lumen-pdf/releases/latest"><img src="https://img.shields.io/github/v/release/Qoq0kujoove1/lumen-pdf?label=%D0%B2%D0%B5%D1%80%D1%81%D0%B8%D1%8F&color=3550C8" alt="Версия"></a>
  <a href="https://github.com/Qoq0kujoove1/lumen-pdf/releases"><img src="https://img.shields.io/github/downloads/Qoq0kujoove1/lumen-pdf/total?label=%D1%81%D0%BA%D0%B0%D1%87%D0%B8%D0%B2%D0%B0%D0%BD%D0%B8%D0%B9&color=3550C8" alt="Скачиваний"></a>
  <a href="https://github.com/Qoq0kujoove1/lumen-pdf/actions/workflows/ci.yml"><img src="https://github.com/Qoq0kujoove1/lumen-pdf/actions/workflows/ci.yml/badge.svg" alt="Тесты"></a>
  <img src="https://img.shields.io/badge/Windows%20%7C%20macOS-555?logo=windows&logoColor=white" alt="Windows и macOS">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Qoq0kujoove1/lumen-pdf?color=555" alt="Лицензия MIT"></a>
</p>

<p align="center">
  <a href="https://github.com/Qoq0kujoove1/lumen-pdf/releases/latest"><b>Скачать для Windows и macOS</b></a>
  &nbsp;·&nbsp; <a href="#возможности">Возможности</a>
  &nbsp;·&nbsp; <a href="#сборка">Сборка</a>
  &nbsp;·&nbsp; <a href="CHANGELOG.md">Что нового</a>
  &nbsp;·&nbsp; <a href="README.en.md">English</a>
</p>

## Скачать

Готовые установщики — на странице [релизов](https://github.com/Qoq0kujoove1/lumen-pdf/releases/latest). Их собирает GitHub из этого кода, отпечатки SHA-256 — там же.

| Система | Файл |
|---|---|
| Windows 10 и 11 | `Lumen-PDF-Setup-<версия>.exe` — ставится без прав администратора |
| Windows, для IT | `Lumen-PDF-<версия>.msi` — для групповых политик и Intune |
| macOS 13.3+ (Apple Silicon и Intel) | `Lumen-PDF-<версия>.dmg` |

Подписи кода у сборок пока нет. Поэтому при первом запуске Windows может предупредить: «Подробнее» → «Выполнить в любом случае».

### Mac: установка одной командой

Откройте «Терминал» (Программы → Утилиты) и вставьте:

```bash
curl -fsSL https://raw.githubusercontent.com/Qoq0kujoove1/lumen-pdf/main/scripts/install-mac.sh | bash
```

Команда скачает последнюю версию, сверит её отпечаток SHA-256 с опубликованным, поставит в «Программы» и откроет. Так программа открывается сразу.

Если скачать `.dmg` браузером, macOS не откроет программу: «Не удаётся открыть программу „Lumen PDF“». Причина — у программы нет подписи Apple Developer. Открыть всё же можно:
1. Перетащите программу в «Программы» и один раз попробуйте её открыть.
2. Откройте «Системные настройки» → «Конфиденциальность и безопасность».
3. Внизу, в разделе «Безопасность», нажмите «Всё равно открыть» и введите пароль Mac.


![Распознанный скан двуязычной этикетки: выделена только левая колонка](docs/screenshots/ocr-columns.png)

## Возможности

- **Просмотр:** поиск, масштаб, вкладки, закладки (оглавление), листание лентой, по странице или разворотом, светлая и тёмная тема.
- **Копирование текста** тем же движком, что в Firefox (pdf.js). На страницах в две колонки выделяется одна колонка.
- **Распознавание сканов (OCR)** на русском, казахском и английском, в фоне. Криво положенный лист выравнивается, пропущенные ячейки таблиц перечитываются. Работает без интернета (Tesseract).
- **Пометки:** маркер, надпись (шрифт, жирный, курсив), рисунок, комментарии с автором и датой, подпись и штампы («Утверждаю», «Копия верна», печать отдела…).
- **Правка текста** прямо в PDF: абзац целиком с переносом строк или одна строка.
- **Картинки в документе:** заменить, передвинуть, растянуть, удалить, сохранить.
- **Формы:** заполнение и создание полей (в том числе автоматически по подчёркиваниям и пустым ячейкам); бланк и таблица Excel — готовый документ на каждую строку.
- **Страницы:** повернуть, удалить, переставить, извлечь, добавить; объединить файлы, разделить по N страниц или по оглавлению.
- **Замазать:** текст под прямоугольником удаляется из файла, а не просто закрывается. Закрыть можно чёрным или цветом фона — умная заливка продолжает фон вокруг (цвет, градиент, зерно скана), и место правки не видно.
- **Оформление страниц:** нумерация («Стр. 3 из 10»), колонтитулы, водяной знак; правка закладок; страницы перетаскиваются на вкладку другого документа.
- **Обновления по кнопке:** проверка в фоне, «Доступна версия…» → «Обновить»; источник — сетевая папка или релизы GitHub, файл обновлений подписан Ed25519.
- **Самопроверка:** программа в фоне сверяет свой файл с отпечатком, вписанным при сборке; если файл изменён — работа с документами блокируется.
- **Сохранение:** автосохранение, прежние версии файла за 14 дней, восстановление после сбоя.
- **Экспорт:** Word и веб-страница с вёрсткой (шрифты, цвет, каждая картинка отдельно, таблицы — таблицами) — «точно как в PDF» или «удобно править», OpenDocument тоже с вёрсткой, RTF, Markdown, TXT, Excel с оформлением, CSV, PNG, JPG, WebP, многостраничный TIFF.
- **Электронная подпись:** подписать сертификатом из Windows (внутри PDF или отдельным .sig) и проверить: кто и когда подписал, не изменён ли документ; ГОСТ — если на компьютере есть криптопровайдер.
- **Архив:** сохранение в PDF/A-2b, результат сверен с валидатором veraPDF.
- **Сайт во внутренней сети:** `docker build -t lumen-pdf . && docker run -p 8080:8080 lumen-pdf` — документы не покидают браузер.
- **Для IT:** политики в реестре, тихая установка, MSI.
- **Ещё:** Word и Excel → PDF (через установленный Office или LibreOffice), поиск по PDF в папке, вкладка в отдельном окне, сравнение версий, сжатие, пакетная обработка (распознать, сжать, напечатать много файлов), своё окно печати.

| | |
|---|---|
| ![Сравнение двух версий договора](docs/screenshots/compare.png) | ![Экспорт в 12 форматов](docs/screenshots/export.png) |
| Сравнение версий: что удалено и добавлено | Экспорт в Word, Excel, TIFF и другие форматы |

## Как устроено

Схемы, модули и главные решения — в [docs/architecture.md](docs/architecture.md), требования к поведению — в [openspec/specs](openspec/specs).

Одно веб-приложение (Vite + TypeScript, без фреймворка) в оболочке [Tauri 2](https://tauri.app): WebView2 в Windows, WKWebView в macOS.

| Задача | Библиотека |
|---|---|
| Отображение и текстовый слой | pdf.js (legacy-сборка — работает и в движке Safari) |
| Правки файла | pdf-lib |
| Распознавание | tesseract.js с моделями rus, kaz, eng |

Оболочка на Rust (`src-tauri/`) открывает и сохраняет файлы, печатает, ведёт недавние файлы и резервные копии. Веб-часть получает не пути к файлам, а только их номера.

При сборке `scripts/seal.mjs` вписывает в программу её отпечаток SHA-256 (до упаковки в MSI и до подписи кода — подпись отпечаток не меняет). Сразу при запуске (в фоне) и потом раз в час программа сверяет свой файл с ним (`src-tauri/src/seal.rs`); не совпало — чтение и запись файлов запрещены, окно закрыто плашкой «Проверка подлинности не прошла». В macOS это делает система по подписи приложения.

## Сборка

Нужны Node.js 20+, Rust (stable) и инструменты платформы.

**Windows.** Нужны Visual Studio Build Tools с C++. Запуск из PowerShell:

```powershell
npm ci
powershell -ExecutionPolicy Bypass -File scripts\build-setup.ps1
```

Результат — `dist-setup\Lumen PDF Setup <версия>.exe` (свой установщик, без прав администратора) и `Lumen PDF <версия>.msi` (для групповых политик). Подпись кода сертификатом компании — `docs/wiki.md` (раздел «Для IT» → «Подпись кода»).

**macOS** (13.3 и новее, Apple Silicon и Intel). Нужны Xcode Command Line Tools:

```bash
bash scripts/build-mac.sh
```

Результат — `dist-mac/Lumen PDF <версия>.dmg`. Без Mac: GitHub → Actions → **macOS** → Run workflow, готовый `.dmg` — в Artifacts.

**Релиз** собирается сам по метке версии: `git tag v0.3.0 && git push origin v0.3.0`. GitHub соберёт установщики для Windows и macOS и выложит их на страницу релиза вместе с отпечатками SHA-256.

Без сертификата Apple Developer ID macOS не откроет скачанную браузером программу (см. «Mac: установка одной командой»). Чтобы этого не было, нужна подпись Apple. Оформите Apple Developer Program (99 $ в год) и добавьте в Settings → Secrets → Actions репозитория шесть секретов:

| Секрет | Что это |
|---|---|
| `APPLE_CERTIFICATE` | сертификат Developer ID Application в формате .p12, закодированный в base64 |
| `APPLE_CERTIFICATE_PASSWORD` | пароль от .p12 |
| `APPLE_SIGNING_IDENTITY` | имя сертификата, например «Developer ID Application: Имя (TEAMID)» |
| `APPLE_ID` | Apple ID |
| `APPLE_PASSWORD` | пароль приложения для этого Apple ID |
| `APPLE_TEAM_ID` | идентификатор команды |

Сборка сама подпишет программу и отправит её на проверку в Apple (нотаризацию).

## Разработка и тесты

```bash
npm install
npm run dev                  # http://localhost:5180
node tests/e2e.mjs           # сквозные тесты в Chrome (нужен запущенный dev-сервер)
npm run build && npx vite preview --port 5181
node tests/webkit-smoke.mjs  # то же главное — в движке Safari (Playwright WebKit)
node tests/screenshots.mjs   # скриншоты для README (docs/screenshots)
node tests/inpaint.test.ts    # умная заливка без браузера
cd src-tauri && cargo test --lib
```

Один шаг сквозных тестов: `ONLY="цветом фона" node tests/e2e.mjs`.

Тестовые PDF создаёт `node tests/make-fixtures.mjs`.

## Отчёты об ошибках

Кнопка «Сообщить об ошибке» отправляет отчёт на PHP-приёмник `server/report.php`, а он пишет письмо в IT. Как настроить:

1. Скопируйте `server/report-config.example.php` в `report-config.php`, впишите адрес IT и ключ.
2. Тот же ключ положите в `scripts/report-key.txt` перед сборкой программы.
3. Адрес приёмника положите в `scripts/report-url.txt` (или передайте переменной `LUMEN_REPORT_URL`).

Без адреса и ключа программа собирается, но отчёты не отправляет.

## Обновления

Рядом с установщиком лежат `latest.json` (версия, дата, что нового, файл/SHA-256/размер для Windows и macOS) и `latest.json.sig` — подпись Ed25519 над байтами `latest.json` в HEX. Программа проверяет подпись вшитым при сборке ключом (`LUMEN_UPDATE_PUBKEY`), скачанный установщик — по размеру и SHA-256, затем запускает его с `--update` (тихая установка с прежними ярлыками, затем запуск программы).

1. Ключ подписи: `node scripts/update-manifest.mjs newkey` → `scripts/update-key.txt` (не в git; храните — без него новые версии не подписать). Для релизов на GitHub — секрет `UPDATE_SIGNING_KEY` (PEM).
2. Источник — сетевая папка или адрес: `scripts/update-source.txt`; без него программа берёт папку, из которой запускали установщик с сетевого диска (`HKCU\Software\Lumen PDF\UpdateDir`). Релизы GitHub: `https://github.com/<репозиторий>/releases/latest/download`.
3. `scripts\build-setup.ps1` сам пишет `dist-setup\latest.json` и подпись; `release.yml` прикладывает их к релизу.

Проверка в настоящей программе: `node tests/app-update.mjs`.

## Лицензия

Код распространяется по лицензии [MIT](LICENSE), © 2026 Alexey Komaritsky.

Знак Lumen PDF (`design/brand/lumen-logo.svg`) распространяется на тех же условиях, что и код.
