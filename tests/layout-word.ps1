# Открывает .docx настоящим Word (без окна) и сохраняет в PDF рядом — так видно, как документ выглядит в Word.
# Запуск: powershell -File tests\layout-word.ps1 <файл.docx> [ещё файлы]
param([Parameter(Mandatory, ValueFromRemainingArguments)][string[]]$Docx)
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
  foreach ($f in $Docx) {
    $path = (Resolve-Path -LiteralPath $f).Path
    $pdf = [IO.Path]::ChangeExtension($path, ".word.pdf")
    $doc = $word.Documents.Open($path, $false, $true)
    "pages in Word: " + $doc.ComputeStatistics(2)
    $doc.SaveAs([ref]$pdf, [ref]17)
    $doc.Close([ref]$false)
    "PDF: $pdf"
  }
} finally {
  $word.Quit()
  [void][Runtime.InteropServices.Marshal]::ReleaseComObject($word)
}
