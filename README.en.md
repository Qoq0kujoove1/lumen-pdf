<p align="center">
  <img src="docs/logo.png" width="112" alt="">
</p>

<h1 align="center">Lumen PDF</h1>

<p align="center">
  A PDF viewer and editor for Windows and macOS that works fully offline.<br>
  Documents never leave the computer, and copied text keeps its Cyrillic characters intact.
</p>

<p align="center">
  <a href="https://github.com/Qoq0kujoove1/lumen-pdf/releases/latest"><b>Download for Windows and macOS</b></a>
  &nbsp;·&nbsp; <a href="README.md">Русский</a>
</p>

![A recognized scan of a bilingual label: only the left column is selected](docs/screenshots/ocr-columns.png)

The interface and documentation are in Russian. The app was built for an office that handles Russian and Kazakh documents.

## Features

- **Viewing:** search, zoom, tabs, bookmarks (outline), and light and dark themes. Text is copied correctly, using the same engine as Firefox (pdf.js). Two-column pages are selected one column at a time.
- **OCR for scans** in Russian, Kazakh and English. It runs in the background and works offline (Tesseract).
- **Annotations:** highlights, text boxes (font, bold, italic), drawings, comments with author and date, signatures and stamps.
- **Editing:**
  - change text directly in the PDF, a whole paragraph with line wrapping or a single line;
  - replace, move, resize, remove and extract images;
  - fill in forms and create form fields (blanks and empty cells can be detected automatically);
  - rotate, delete, reorder, extract and insert pages;
  - merge files, or split them by N pages or by bookmarks.
- **Redaction:** text under a box is removed from the file, not just covered. Cover it in black or with the background: a smart fill continues the surrounding colour, gradient and scan grain.
- **Self-check:** the app verifies its own file against a fingerprint sealed at build time, in the background; if the file was modified, document access is blocked.
- **Saving:** autosave, previous versions for 14 days, and crash recovery.
- **Export to 12 formats:** Word, OpenDocument and HTML with the original layout (fonts, colours, every image separately, real tables) — either an exact copy or an easy-to-edit document with real paragraphs, lists and headers; RTF, Markdown, TXT, Excel, CSV, PNG, JPG, WebP and multi-page TIFF.
- **Digital signatures:** sign with a Windows certificate (inside the PDF or as a separate .sig), and check who signed and when, and whether the document changed afterwards (RSA, ECDSA; GOST if a crypto provider is installed).
- **Archiving:** save as PDF/A-2b, checked with the veraPDF validator.
- **Intranet site:** `docker build -t lumen-pdf . && docker run -p 8080:8080 lumen-pdf`; documents never leave the browser.
- **Also:** Word and Excel to PDF (using the installed Office or LibreOffice), form filling from an Excel sheet, search across PDFs in a folder, tabs in separate windows, group policies, version comparison, compression, batch processing and a custom print dialog.

## Install

| System | File on the [releases page](https://github.com/Qoq0kujoove1/lumen-pdf/releases/latest) |
|---|---|
| Windows 10/11 | `Lumen-PDF-Setup-<version>.exe` (no admin rights needed) |
| Windows, for IT | `Lumen-PDF-<version>.msi` |
| macOS 13.3+ (Apple Silicon and Intel) | `Lumen-PDF-<version>.dmg` |

The builds are not code-signed yet:
- **Windows** may warn on first launch: «More info» → «Run anyway».
- **macOS** blocks an unsigned app that was downloaded in a browser. The simplest way around this is to install from Terminal. The command checks the SHA-256 checksum, installs the app and opens it:

  ```bash
  curl -fsSL https://raw.githubusercontent.com/Qoq0kujoove1/lumen-pdf/main/scripts/install-mac.sh | bash
  ```

## Under the hood

The app is a single web app (Vite + TypeScript, no framework) inside a [Tauri 2](https://tauri.app) shell.

| Task | Library |
|---|---|
| Rendering and text layer | pdf.js (legacy build, so it also runs in Safari's engine) |
| Editing the file | pdf-lib |
| OCR | tesseract.js with rus, kaz and eng models |

Build instructions and tests are in the [Russian README](README.md).

## License

The code is released under the [MIT](LICENSE) license, © 2026 Alexey Komaritsky. The Lumen PDF logo (`design/brand/lumen-logo.svg`) is covered by the same license.
