# Тестовые документы, сделанные настоящим Word: html из этой папки -> tests\fixtures\office-*.pdf
# (в договор — колонтитулы с номером страницы и сноска; бюллетень набирается здесь: две колонки и картинка).
# Нужен Word; готовые PDF лежат в git. Запуск: powershell -File tests\samples\make.ps1 <contract|invoice|letter|newsletter|list>
# По одному документу за запуск: в одном сеансе Word на экспорте зависал.
param([Parameter(Mandatory)][string]$name)
$here = $PSScriptRoot
[string]$pdf = "$(Split-Path $here)\fixtures\office-$name.pdf"
[string]$tmp = "$env:TEMP\lumen-sample-$name"
$w = New-Object -ComObject Word.Application; $w.Visible = $false; $w.DisplayAlerts = 0
try {
  if ($name -eq "newsletter") {
  $d = $w.Documents.Add(); $sel = $w.Selection
  $d.PageSetup.LeftMargin = 50; $d.PageSetup.RightMargin = 50
  $sel.Font.Name = "Georgia"; $sel.Font.Size = 22; $sel.Font.Bold = 1; $sel.TypeText("Бюллетень отдела"); $sel.TypeParagraph()
  $sel.InsertBreak(3); $d.Sections.Item(2).PageSetup.TextColumns.SetCount(2)
  $sel.Font.Size = 11; $sel.Font.Bold = 0; $sel.ParagraphFormat.Alignment = 3; $sel.ParagraphFormat.SpaceAfter = 8
  $t = "В ноябре отдел перешёл на новый порядок согласования документов. Теперь договор проходит три этапа вместо пяти, а средний срок сократился с девяти рабочих дней до четырёх."
  for ($i = 0; $i -lt 5; $i++) { $sel.TypeText($t); $sel.TypeParagraph(); if ($i -eq 1) { $sel.ParagraphFormat.Alignment = 1; [void]$sel.InlineShapes.AddPicture((Join-Path (Split-Path (Split-Path $here)) "docs\logo.png")); $s1 = $d.InlineShapes.Item(1); $s1.LockAspectRatio = -1; $s1.Width = 90; $sel.TypeParagraph(); $sel.ParagraphFormat.Alignment = 3 } }
  } else {
    $src = @{ contract = "договор"; invoice = "счёт"; letter = "письмо"; list = "ведомость" }[$name]
    Copy-Item -LiteralPath "$here\$src.html" "$tmp.html"
    $d = $w.Documents.Open("$tmp.html", $false, $true); $d.SaveAs([ref]"$tmp.docx", [ref]16); $d.Close([ref]0)
    $d = $w.Documents.Open("$tmp.docx")
    if ($name -eq "contract") {
      $s = $d.Sections.Item(1)
      $h = $s.Headers.Item(1).Range; $h.Text = "ООО «Пример» · Договор № 15/2026"; $h.Font.Size = 9; $h.Font.Color = 8421504; $h.ParagraphFormat.Alignment = 2
      $r = $s.Footers.Item(1).Range; $r.Text = "Страница "; $r.Font.Size = 9; $r.ParagraphFormat.Alignment = 1; $r.Collapse(0); [void]$d.Fields.Add($r, 33)
      $q = $d.Content; [void]$q.Find.Execute("нижеследующем"); $q.Collapse(0); $n = $d.Footnotes.Add($q); $n.Range.Text = "Стороны подтверждают полномочия представителей."
    }
  }
  $d.ExportAsFixedFormat($pdf, 17)
  $d.Close([ref]0)
  "ok $name"
} finally { $w.Quit(); Remove-Item "$tmp.*" -ErrorAction SilentlyContinue }
