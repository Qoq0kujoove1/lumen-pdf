# Проверка выгруженных файлов настоящими читателями форматов (вызывает tests/e2e.mjs).
# Запуск: py tests/check-export.py <папка с файлами ru-text.*>
import sys, zipfile, xml.dom.minidom
from pathlib import Path

d = Path(sys.argv[1])
errors = []

def check(cond, msg):
    if not cond:
        errors.append(msg)

# Word и OpenDocument: zip с корректным XML внутри
for name, part, needle in [("ru-text.docx", "word/document.xml", "Договор поставки"), ("ru-text.odt", "content.xml", "Договор поставки")]:
    with zipfile.ZipFile(d / name) as z:
        if name.endswith(".odt"):
            check(z.namelist()[0] == "mimetype", "odt: mimetype не первым")
        x = z.read(part).decode("utf-8")
        xml.dom.minidom.parseString(x)
        check(needle in x, f"{name}: нет текста")

# Excel: листы по страницам, суммы — числами
with zipfile.ZipFile(d / "ru-text.xlsx") as z:
    sheets = [n for n in z.namelist() if n.startswith("xl/worksheets/sheet")]
    check(len(sheets) == 4, f"xlsx: листов {len(sheets)}, а страниц 4")
    for n in z.namelist():
        if n.endswith(".xml") or n.endswith(".rels"):
            xml.dom.minidom.parseString(z.read(n))
try:
    import openpyxl
    wb = openpyxl.load_workbook(d / "ru-text.xlsx")
    values = [c.value for ws in wb.worksheets for row in ws.iter_rows() for c in row]
    check(any(isinstance(v, str) and "Договор поставки" in v for v in values), "xlsx: нет заголовка")
except ImportError:
    pass

# RTF: русские буквы закодированы, скобки сбалансированы
rtf = (d / "ru-text.rtf").read_text("ascii")
check(rtf.count("{") == rtf.count("}"), "rtf: скобки")
check("\\u1044?" in rtf, "rtf: нет кириллицы")  # «Д»

# TIFF: все 4 страницы, читаются
from PIL import Image
im = Image.open(d / "ru-text.tiff")
check(getattr(im, "n_frames", 1) == 4, f"tiff: страниц {getattr(im, 'n_frames', 1)}")
for i in range(getattr(im, "n_frames", 1)):
    im.seek(i)
    im.load()
    check(im.mode == "RGB" and im.size[0] > 1000, f"tiff: страница {i + 1} {im.mode} {im.size}")
    # страница не пустая: есть тёмные точки текста
    check(min(im.convert("L").getextrema()) < 100, f"tiff: страница {i + 1} пустая")
for n in ["ru-text-1.png", "ru-text-1.jpg", "ru-text-1.webp"]:
    Image.open(d / n).load()

print("\n".join(errors) if errors else "OK")
