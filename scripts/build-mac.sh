#!/bin/bash
# Сборка Lumen PDF для macOS — запускать на Mac (Apple Silicon или Intel), в папке проекта:
#   bash scripts/build-mac.sh
# Результат: dist-mac/Lumen PDF <версия>.dmg — одна программа для обоих видов Mac (universal) — и SHA256.txt.
# Подпись — «своя» (ad-hoc): без сертификата Apple Developer при первом запуске macOS спросит разрешения
# (Системные настройки → Конфиденциальность и безопасность → «Всё равно открыть»).
set -euo pipefail
cd "$(dirname "$0")/.."

xcode-select -p >/dev/null 2>&1 || { echo "Нет инструментов разработчика Apple. Выполните: xcode-select --install"; exit 1; }
command -v node >/dev/null || { echo "Нет Node.js 20 или новее: https://nodejs.org"; exit 1; }
if ! command -v cargo >/dev/null; then
  echo "Нет Rust. Выполните: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh   и откройте новый терминал"
  exit 1
fi

# ключ приёма отчётов об ошибках (как в Windows): scripts/report-key.txt или переменная LUMEN_REPORT_KEY
if [ -z "${LUMEN_REPORT_KEY:-}" ] && [ -f scripts/report-key.txt ]; then export LUMEN_REPORT_KEY="$(head -n1 scripts/report-key.txt)"; fi
[ -n "${LUMEN_REPORT_KEY:-}" ] || echo "Внимание: нет scripts/report-key.txt — «Сообщить об ошибке» в этой сборке не будет отправлять отчёты"

# обновления (как в Windows): проверочный ключ — из ключа подписи UPDATE_SIGNING_KEY или scripts/update-key.txt
if pub="$(node scripts/update-manifest.mjs pubkey 2>/dev/null)" && [ -n "${pub}" ]; then export LUMEN_UPDATE_PUBKEY="${pub}"; else echo "Внимание: нет ключа подписи обновлений — в этой сборке проверки обновлений не будет"; fi

rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm ci
# Подпись Apple Developer ID и нотаризация — если заданы переменные (секреты в GitHub, см. README):
# APPLE_CERTIFICATE (p12 в base64), APPLE_CERTIFICATE_PASSWORD, APPLE_SIGNING_IDENTITY, APPLE_ID, APPLE_PASSWORD
# (пароль приложения), APPLE_TEAM_ID — Tauri подпишет и отправит на проверку в Apple сам. Без них — подпись ad-hoc,
# и скачанную браузером программу macOS не откроет без разрешения (поэтому есть scripts/install-mac.sh).
# Несуществующий секрет GitHub приходит пустой переменной, а Tauri пробует импортировать и пустой сертификат —
# пустые убираем совсем
for v in APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID; do
  [ -n "${!v:-}" ] || unset "${v}"
done
sign=()
if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
  printf '{"bundle":{"macOS":{"signingIdentity":"%s"}}}' "${APPLE_SIGNING_IDENTITY}" > /tmp/lumen-sign.json
  sign=(--config /tmp/lumen-sign.json)
  echo "Подпись: ${APPLE_SIGNING_IDENTITY}, нотаризация: ${APPLE_ID:+да}"
fi
npx tauri build --target universal-apple-darwin --bundles dmg ${sign[@]+"${sign[@]}"}

version=$(node -p "require('./src-tauri/tauri.conf.json').version")
dmg=$(ls src-tauri/target/universal-apple-darwin/release/bundle/dmg/*.dmg | head -1)
mkdir -p dist-mac
cp "${dmg}" "dist-mac/Lumen PDF ${version}.dmg"
(cd dist-mac && shasum -a 256 "Lumen PDF ${version}.dmg" | tr a-f A-F | tee SHA256.txt)
echo "Готово: dist-mac/Lumen PDF ${version}.dmg"
