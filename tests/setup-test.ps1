# Проверка своего установщика целиком: обновление со старой NSIS-версии, файлы, ярлыки, реестр,
# запуск программы, удаление без данных и с данными. Данные пользователя (настройки, подпись)
# сохраняются в резервную копию и возвращаются; в конце программа снова установлена.
# Запуск: powershell -File tests\setup-test.ps1 [путь к установщику] [путь к старому NSIS-установщику]
param(
  [string]$Setup = "$PSScriptRoot\..\dist-setup\Lumen PDF Setup 0.1.0.exe",
  [string]$Legacy = "$PSScriptRoot\..\src-tauri\target\release\bundle\nsis\Lumen PDF_0.1.0_x64-setup.exe"
)
$dir = "$env:LOCALAPPDATA\Programs\Lumen PDF"
$legacyDir = "$env:LOCALAPPDATA\Lumen PDF"
$key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Lumen PDF"
$startLnk = Join-Path ([Environment]::GetFolderPath("Programs")) "Lumen PDF.lnk"
$deskLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "Lumen PDF.lnk"
$data = @("$env:APPDATA\app.lumen.pdf", "$env:LOCALAPPDATA\app.lumen.pdf")
$fail = 0
function Check($name, $ok) { if ($ok) { "  ok   $name" } else { "  FAIL $name"; $script:fail++ } }
function Run($exe, $argList) { (Start-Process $exe -ArgumentList $argList -Wait -PassThru).ExitCode }
function QuietUninstall($extra) {
  $q = (Get-ItemProperty $key).QuietUninstallString
  $exe = $q.Substring(1, $q.IndexOf('"', 1) - 1)
  Run $exe (@("--uninstall", "--quiet") + $extra)
}

Get-Process "Lumen PDF" -ErrorAction SilentlyContinue | Stop-Process -Force
$backup = Join-Path $env:TEMP "lumen-pdf-data-backup"
Remove-Item $backup -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $backup | Out-Null
if (Test-Path $data[0]) { Copy-Item $data[0] "$backup\roaming" -Recurse -Force }
if (Test-Path $data[1]) { Copy-Item $data[1] "$backup\local" -Recurse -Force }
if ((Test-Path $data[0]) -ne (Test-Path "$backup\roaming")) { "Не удалось сделать резервную копию данных — прерываю, чтобы ничего не потерять"; exit 1 }

"1. Обновление со старой NSIS-версии"
if (Test-Path $key) { QuietUninstall @() | Out-Null }
if (Test-Path $Legacy) {
  Run $Legacy @("/S") | Out-Null
  Check "старая версия поставлена" (Test-Path "$legacyDir\uninstall.exe")
  Check "старая назначила .pdf → PDF" ((Get-ItemProperty "HKCU:\Software\Classes\.pdf" -ErrorAction SilentlyContinue).'(default)' -eq "PDF")
}
Check "установка завершилась без ошибки" ((Run $Setup @("--quiet", "--desktop")) -eq 0)
Start-Sleep 2
Check "старая версия удалена" (-not (Test-Path $legacyDir))
Check "висячая ссылка .pdf → PDF убрана" ((Get-ItemProperty "HKCU:\Software\Classes\.pdf" -ErrorAction SilentlyContinue).'(default)' -ne "PDF")
Check "программа на месте" (Test-Path "$dir\Lumen PDF.exe")
Check "программа удаления на месте" (Test-Path "$dir\uninstall.exe")
Check "программа совпадает с собранной (SHA-256)" ((Get-FileHash "$dir\Lumen PDF.exe").Hash -eq (Get-FileHash "$PSScriptRoot\..\src-tauri\target\release\Lumen PDF.exe").Hash)
Check "ярлык в «Пуске»" (Test-Path $startLnk)
Check "ярлык на рабочем столе" (Test-Path $deskLnk)
Check "ярлык ведёт на программу" ((New-Object -ComObject WScript.Shell).CreateShortcut($startLnk).TargetPath -eq "$dir\Lumen PDF.exe")
$k = Get-ItemProperty $key -ErrorAction SilentlyContinue
Check "запись в «Установленных приложениях»" ($k -and $k.DisplayName -eq "Lumen PDF" -and $k.UninstallString -like "*Programs\Lumen PDF\uninstall.exe*")
Check "PDF: «Открыть с помощью»" ((Get-Item "HKCU:\Software\Classes\.pdf\OpenWithProgids").Property -contains "Lumen.PDF.Document")
Check "PDF: команда открытия" ((Get-ItemProperty "HKCU:\Software\Classes\Lumen.PDF.Document\shell\open\command").'(default)' -eq "`"$dir\Lumen PDF.exe`" `"%1`"")
Check "PDF: «Приложения по умолчанию»" ((Get-ItemProperty "HKCU:\Software\RegisteredApplications").'Lumen PDF' -eq "Software\Lumen PDF\Capabilities")

"2. Установленная программа открывает PDF"
node "$PSScriptRoot\app-smoke.mjs"
Check "программа работает" ($LASTEXITCODE -eq 0)
Get-Process "Lumen PDF" -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 1

"3. Удаление без данных"
New-Item -ItemType Directory -Force $data[0] | Out-Null
Check "удаление завершилось без ошибки" ((QuietUninstall @()) -eq 0)
Start-Sleep 3 # папку с программой удаления временная копия убирает после её закрытия
Check "папка программы удалена" (-not (Test-Path $dir))
Check "ярлыки удалены" (-not (Test-Path $startLnk) -and -not (Test-Path $deskLnk))
Check "запись в «Установленных приложениях» удалена" (-not (Test-Path $key))
Check "связь с PDF удалена" (-not (Test-Path "HKCU:\Software\Classes\Lumen.PDF.Document") -and -not ((Get-Item "HKCU:\Software\Classes\.pdf\OpenWithProgids" -ErrorAction SilentlyContinue).Property -contains "Lumen.PDF.Document"))
Check "данные пользователя остались" (Test-Path $data[0])

"4. Удаление вместе с данными"
Check "повторная установка" ((Run $Setup @("--quiet")) -eq 0)
Check "без галочки ярлыка на рабочем столе нет" (-not (Test-Path $deskLnk))
Check "удаление с данными" ((QuietUninstall @("--remove-data")) -eq 0)
Start-Sleep 3
Check "данные удалены" (-not (Test-Path $data[0]) -and -not (Test-Path $data[1]))

"5. Возвращаю всё как было"
if (Test-Path "$backup\roaming") { Copy-Item "$backup\roaming" $data[0] -Recurse -Force }
if (Test-Path "$backup\local") { Copy-Item "$backup\local" $data[1] -Recurse -Force }
Check "данные возвращены" ((Test-Path "$backup\roaming") -eq (Test-Path $data[0]))
Check "установка обратно" ((Run $Setup @("--quiet", "--desktop")) -eq 0)
""
if ($fail) { "Ошибок: $fail"; exit 1 } else { "Всё прошло" }
