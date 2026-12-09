# Сборка установщиков Lumen PDF:
#   1) программа и MSI (для раздачи через IT, групповые политики);
#   2) свой установщик installer/ — программа зашита внутрь, проверяется SHA-256.
# Результат: dist-setup\Lumen PDF Setup <версия>.exe и dist-setup\Lumen PDF <версия>.msi
# Запуск из PowerShell (не из Git Bash: там /usr/bin/link перекрывает компоновщик MSVC).
# Ошибки — по кодам возврата: в PowerShell 5.1 обычный вывод сборщиков в stderr выглядит как ошибка
#
# Подпись кода (docs/wiki.md, «Для IT» → «Подпись кода»): отпечаток сертификата подписи кода из хранилища «Личное» текущего
# пользователя — в переменной LUMEN_SIGN_THUMBPRINT или первой строкой файла scripts\signing.txt (не в git).
# Подписываются программа, MSI и установщик, с меткой времени (LUMEN_SIGN_TIMESTAMP, по умолчанию DigiCert;
# без интернета подпись ставится без метки — тогда она перестанет считаться действительной вместе с
# окончанием срока сертификата). Без отпечатка сборка идёт без подписи, как раньше.
$root = Split-Path $PSScriptRoot -Parent
$env:PATH = "$env:USERPROFILE\.cargo\bin;" + $env:PATH
$version = (Get-Content "$root\src-tauri\tauri.conf.json" -Raw | ConvertFrom-Json).version

# ключ приёма отчётов об ошибках (server/report-config.php) — в программу при сборке, в git его нет
if (-not $env:LUMEN_REPORT_KEY -and (Test-Path "$PSScriptRoot\report-key.txt")) { $env:LUMEN_REPORT_KEY = (Get-Content "$PSScriptRoot\report-key.txt" -TotalCount 1).Trim() }
if (-not $env:LUMEN_REPORT_URL -and (Test-Path "$PSScriptRoot\report-url.txt")) { $env:LUMEN_REPORT_URL = (Get-Content "$PSScriptRoot\report-url.txt" -TotalCount 1).Trim() }
if (-not $env:LUMEN_REPORT_KEY -or -not $env:LUMEN_REPORT_URL) { Write-Warning "нет scripts\report-url.txt или scripts\report-key.txt — в этой сборке «Сообщить об ошибке» не будет отправлять отчёты" }

# Обновления: проверочный ключ — из ключа подписи (UPDATE_SIGNING_KEY или scripts\update-key.txt, не в git; создать —
# node scripts\update-manifest.mjs newkey); источник — scripts\update-source.txt (папка или адрес, не в git). Без
# источника программа берёт папку, из которой запускали установщик с сетевого диска. Без ключа — проверки нет.
$pub = node "$PSScriptRoot\update-manifest.mjs" pubkey
if ($LASTEXITCODE -eq 0 -and $pub) { $env:LUMEN_UPDATE_PUBKEY = $pub } else { Write-Warning "нет ключа подписи обновлений — в этой сборке проверки обновлений не будет" }
if (-not $env:LUMEN_UPDATE_SOURCE -and (Test-Path "$PSScriptRoot\update-source.txt")) { $env:LUMEN_UPDATE_SOURCE = (Get-Content "$PSScriptRoot\update-source.txt" -TotalCount 1 -Encoding UTF8).Trim() }

# Прежнее название программы (если её ставили под другим именем): строки ИМЯ=значение в scripts\legacy.env
# (не в git) — LUMEN_LEGACY_APP, LUMEN_LEGACY_IDENT, LUMEN_LEGACY_PROGID, LUMEN_LEGACY_REGKEY. С ними программа
# при первом запуске переносит прежние настройки, а установщик убирает старую установку
if (Test-Path "$PSScriptRoot\legacy.env") {
  foreach ($line in [IO.File]::ReadAllLines("$PSScriptRoot\legacy.env", [Text.Encoding]::UTF8)) {
    if ($line -match '^\s*(LUMEN_LEGACY_\w+)\s*=\s*(.+?)\s*$') { Set-Item "env:$($Matches[1])" $Matches[2] }
  }
}

$thumb = $env:LUMEN_SIGN_THUMBPRINT
if (-not $thumb -and (Test-Path "$PSScriptRoot\signing.txt")) { $thumb = (Get-Content "$PSScriptRoot\signing.txt" -TotalCount 1) }
if ($thumb) { $thumb = ($thumb -replace '[^0-9A-Fa-f]', '').ToUpper() }
$ts = if ($env:LUMEN_SIGN_TIMESTAMP) { $env:LUMEN_SIGN_TIMESTAMP } else { "http://timestamp.digicert.com" }
$tauriSign = @()
$signtool = $null
if ($thumb) {
  $cert = Get-ChildItem "Cert:\CurrentUser\My\$thumb" -ErrorAction SilentlyContinue
  if (-not $cert) { throw "сертификат $thumb не найден в хранилище «Личное» текущего пользователя" }
  if (-not $cert.HasPrivateKey) { throw "у сертификата $thumb нет закрытого ключа — подписывать им нельзя" }
  $signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -Last 1 -ExpandProperty FullName
  if (-not $signtool) { throw "нет signtool.exe — поставьте Windows SDK (входит в VS Build Tools)" }
  # метка времени нужна сети: нет связи с сервером — подписываем без неё (Tauri иначе прервал бы сборку)
  $tsOk = $true
  try { Invoke-WebRequest $ts -Method Head -TimeoutSec 10 -UseBasicParsing | Out-Null } catch { if (-not $_.Exception.Response) { $tsOk = $false } }
  if (-not $tsOk) { Write-Warning "сервер меток времени $ts недоступен — подпись без метки времени" }
  $win = @{ certificateThumbprint = $thumb; digestAlgorithm = "sha256" }
  if ($tsOk) { $win.timestampUrl = $ts }
  $conf = "$env:TEMP\lumen-pdf-sign.json"
  @{ bundle = @{ windows = $win } } | ConvertTo-Json -Depth 5 | Set-Content $conf -Encoding ASCII
  $tauriSign = @("--config", $conf)
  Write-Host "Подпись: $($cert.Subject), действует до $($cert.NotAfter.ToString('dd.MM.yyyy'))"
}

function Sign-File($path) {
  $a = @("sign", "/sha1", $thumb, "/fd", "sha256", "/d", "Lumen PDF")
  if ($tsOk) { $a += @("/tr", $ts, "/td", "sha256") }
  & $signtool @a $path | Out-Null
  if ($LASTEXITCODE) { throw "не удалось подписать $path" }
}

$app = "$root\src-tauri\target\release\Lumen PDF.exe"
Push-Location $root
try {
  # Tauri подписывает программу до упаковки в MSI и сам MSI, но потом возвращает в папку сборки
  # неподписанную программу — а её встраивает наш установщик, поэтому подписываем её ещё раз сами
  npx tauri build @tauriSign
  if ($LASTEXITCODE) { throw "сборка программы не удалась" }
  if ($thumb -and (Get-AuthenticodeSignature $app).SignerCertificate.Thumbprint -ne $thumb) { Sign-File $app }
  Push-Location "$root\installer"
  $env:LUMEN_PAYLOAD = $app
  npx tauri build --no-bundle
  if ($LASTEXITCODE) { throw "сборка установщика не удалась" }
  Pop-Location
  $out = New-Item -ItemType Directory -Force "$root\dist-setup"
  Copy-Item "$root\installer\target\release\Lumen PDF Setup.exe" "$out\Lumen PDF Setup $version.exe" -Force
  Copy-Item "$root\src-tauri\target\release\bundle\msi\Lumen PDF_${version}_x64_ru-RU.msi" "$out\Lumen PDF $version.msi" -Force
  if ($thumb) {
    Sign-File "$out\Lumen PDF Setup $version.exe"
    foreach ($f in @($app, "$out\Lumen PDF Setup $version.exe", "$out\Lumen PDF $version.msi")) {
      $s = Get-AuthenticodeSignature $f
      if (-not $s.SignerCertificate -or $s.SignerCertificate.Thumbprint -ne $thumb) { throw "файл не подписан нашим сертификатом: $f" }
      "{0}: подписан «{1}»{2}" -f (Split-Path $f -Leaf), $s.SignerCertificate.GetNameInfo("SimpleName", $false), $(if ($s.TimeStamperCertificate) { ", с меткой времени" } else { "" })
    }
  }
  # Отпечатки для вики (эталон публикуется там, а не рядом с файлами на общем диске)
  $lines = @(Get-ChildItem $out -Filter "Lumen PDF*" | ForEach-Object { "{0}  {1}" -f (Get-FileHash $_.FullName -Algorithm SHA256).Hash, $_.Name })
  $lines += "{0}  Lumen PDF.exe (установленная программа, версия $version)" -f (Get-FileHash $app -Algorithm SHA256).Hash
  $lines | Set-Content "$out\SHA256.txt" -Encoding UTF8
  # Файл обновлений: IT кладёт в папку обновлений установщик, latest.json и latest.json.sig
  if ($env:LUMEN_UPDATE_PUBKEY) {
    node "$PSScriptRoot\update-manifest.mjs" write $out --windows "Lumen PDF Setup $version.exe"
    if ($LASTEXITCODE) { throw "не удалось подписать файл обновлений" }
  }
  Get-ChildItem $out -Filter "Lumen PDF*" | ForEach-Object { "{0}  {1:N1} МБ" -f $_.Name, ($_.Length / 1MB) }
  $lines
} finally {
  Pop-Location
}
