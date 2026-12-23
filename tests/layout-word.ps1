# Открывает .docx настоящим Word (без окна) и сохраняет в PDF рядом — так видно, как документ выглядит в Word.
# Запуск: powershell -File tests\layout-word.ps1 <файл.docx>
param([Parameter(Mandatory)][string]$Docx)
$path = (Resolve-Path $Docx).Path
$pdf = [IO.Path]::ChangeExtension($path, ".word.pdf")
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
  $doc = $word.Documents.Open($path, $false, $true)
  "страниц в Word: " + $doc.ComputeStatistics(2)
  $doc.SaveAs([ref]$pdf, [ref]17)
  $doc.Close([ref]$false)
  "PDF: $pdf"
} finally {
  $word.Quit()
  [void][Runtime.InteropServices.Marshal]::ReleaseComObject($word)
}
