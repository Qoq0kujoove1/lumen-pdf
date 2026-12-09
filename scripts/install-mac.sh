#!/bin/bash
# Установка Lumen PDF на Mac одной командой (в Терминале):
#   curl -fsSL https://raw.githubusercontent.com/Qoq0kujoove1/lumen-pdf/main/scripts/install-mac.sh | bash
# Скачивает последнюю версию с GitHub, сверяет SHA-256 со списком из релиза и ставит в «Программы».
# Файл, скачанный curl, macOS не помечает как «из интернета», поэтому программа без подписи Apple
# открывается без окна «Не удаётся открыть программу».
set -euo pipefail
REPO="Qoq0kujoove1/lumen-pdf"

tag=$(curl -fsSI "https://github.com/${REPO}/releases/latest" | tr -d '\r' | sed -n 's#^[Ll]ocation: .*/tag/##p')
[ -n "${tag}" ] || { echo "Не удалось узнать последнюю версию — нет связи с github.com?"; exit 1; }
ver=${tag#v}
dmg="Lumen-PDF-${ver}.dmg"
tmp=$(mktemp -d)
trap 'hdiutil detach -quiet "${tmp}/mnt" 2>/dev/null || true; rm -rf "${tmp}"' EXIT

echo "Lumen PDF ${ver}: скачиваю…"
curl -fL --progress-bar -o "${tmp}/${dmg}" "https://github.com/${REPO}/releases/download/${tag}/${dmg}"
curl -fsSL -o "${tmp}/SHA256SUMS.txt" "https://github.com/${REPO}/releases/download/${tag}/SHA256SUMS.txt"
want=$(grep " ${dmg}\$" "${tmp}/SHA256SUMS.txt" | cut -d' ' -f1 | tr a-f A-F)
got=$(shasum -a 256 "${tmp}/${dmg}" | cut -d' ' -f1 | tr a-f A-F)
if [ -z "${want}" ] || [ "${want}" != "${got}" ]; then
  echo "Отпечаток SHA-256 не совпал с опубликованным — файл не ставлю."
  echo "  ожидался: ${want:-нет в списке}"
  echo "  получен:  ${got}"
  exit 1
fi
echo "Отпечаток совпал: ${got}"

dest=/Applications
[ -w "${dest}" ] || { dest="${HOME}/Applications"; mkdir -p "${dest}"; }
# открытую программу закрываем; спрашивать AppleScript о незапущенной нельзя — macOS начнёт её искать с окном «Где…?»
if pgrep -x "Lumen PDF" >/dev/null; then osascript -e 'tell application "Lumen PDF" to quit' >/dev/null 2>&1 || true; sleep 2; fi
hdiutil attach -quiet -nobrowse -mountpoint "${tmp}/mnt" "${tmp}/${dmg}"
rm -rf "${dest}/Lumen PDF.app"
cp -R "${tmp}/mnt/Lumen PDF.app" "${dest}/"
xattr -dr com.apple.quarantine "${dest}/Lumen PDF.app" 2>/dev/null || true
echo "Готово: Lumen PDF ${ver} в «${dest}». Открываю…"
open "${dest}/Lumen PDF.app"
