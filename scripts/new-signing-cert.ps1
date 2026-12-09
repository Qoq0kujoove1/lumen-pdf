# Свой сертификат подписи кода Lumen PDF — для компании без корпоративного центра сертификации (AD CS).
# Если AD CS есть, лучше выпустить сертификат по шаблону «Подписывание кода» (docs/wiki.md, «Для IT» → «Подпись кода»).
#
# Запуск на компьютере, где собирается программа (из PowerShell):
#   powershell -ExecutionPolicy Bypass -File scripts\new-signing-cert.ps1
# Делает:
#   1) сертификат «Lumen PDF» в хранилище «Личное» текущего пользователя (ключ RSA 3072, SHA-256, 5 лет);
#   2) dist-signing\lumen-pdf-code-signing.cer — открытая часть, её IT раскатывает групповой политикой;
#   3) dist-signing\lumen-pdf-code-signing.pfx — резервная копия с закрытым ключом под паролем (хранить у IT, не на общем диске);
#   4) scripts\signing.txt — отпечаток для scripts\build-setup.ps1 (файл не в git).
param([string]$Name = "Lumen PDF", [int]$Years = 5)
$root = Split-Path $PSScriptRoot -Parent
$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=$Name, O=$Name" -FriendlyName "$Name — подпись Lumen PDF" `
  -CertStoreLocation Cert:\CurrentUser\My -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 `
  -KeyExportPolicy Exportable -NotAfter (Get-Date).AddYears($Years)
$out = New-Item -ItemType Directory -Force "$root\dist-signing"
Export-Certificate -Cert $cert -FilePath "$out\lumen-pdf-code-signing.cer" | Out-Null
$pwd1 = Read-Host "Пароль для резервной копии с закрытым ключом (.pfx)" -AsSecureString
Export-PfxCertificate -Cert $cert -FilePath "$out\lumen-pdf-code-signing.pfx" -Password $pwd1 | Out-Null
$cert.Thumbprint | Set-Content "$PSScriptRoot\signing.txt" -Encoding ASCII
""
"Готово. Отпечаток: $($cert.Thumbprint), действует до $($cert.NotAfter.ToString('dd.MM.yyyy'))"
"Для IT (групповая политика): $out\lumen-pdf-code-signing.cer"
"Резервная копия ключа (спрятать): $out\lumen-pdf-code-signing.pfx"
"Следующая сборка scripts\build-setup.ps1 будет подписана этим сертификатом."
