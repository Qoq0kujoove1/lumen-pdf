// Штампы в один клик: рисуем на canvas в PNG с прозрачным фоном и ставим на страницу как картинку
// (редактор «stamp» pdf.js — дальше штамп двигают и растягивают мышью).

export type StampDef = { id: string; name: string; text?: string; color: string };

const BLUE = "#1F3A93", RED = "#B8321F", GREEN = "#1F7A4D";

export const STAMPS: StampDef[] = [
  { id: "approve", name: "Утверждаю", text: "УТВЕРЖДАЮ", color: BLUE },
  { id: "agreed", name: "Согласовано", text: "СОГЛАСОВАНО", color: BLUE },
  { id: "copy", name: "Копия верна", text: "КОПИЯ ВЕРНА", color: BLUE },
  { id: "paid", name: "Оплачено", text: "ОПЛАЧЕНО", color: RED },
  { id: "received", name: "Получено", text: "ПОЛУЧЕНО", color: GREEN },
  { id: "date", name: "Дата", color: BLUE },
  { id: "seal", name: "Печать отдела", color: BLUE },
  { id: "custom", name: "Свой текст…", color: BLUE },
];

const K = 3; // рисуем крупно — штамп остаётся чётким при увеличении и печати
const today = () => new Date().toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });

function canvas(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w * K;
  c.height = h * K;
  const x = c.getContext("2d")!;
  x.scale(K, K);
  return { c, x };
}

/** Прямоугольный штамп: двойная рамка, крупная надпись, ниже — дата и, если есть, кто поставил. */
function rect(text: string, color: string, sub: string) {
  const font = `700 26px "Golos", "Segoe UI", sans-serif`;
  const probe = document.createElement("canvas").getContext("2d")!;
  probe.font = font;
  const w = Math.max(200, Math.ceil(probe.measureText(text).width) + 56);
  const h = sub ? 92 : 64;
  const { c, x } = canvas(w, h);
  x.strokeStyle = x.fillStyle = color;
  x.globalAlpha = 0.9;
  x.lineWidth = 3;
  x.beginPath(); x.roundRect(3, 3, w - 6, h - 6, 10); x.stroke();
  x.lineWidth = 1.2;
  x.beginPath(); x.roundRect(9, 9, w - 18, h - 18, 6); x.stroke();
  x.textAlign = "center";
  x.textBaseline = "middle";
  x.font = font;
  x.fillText(text, w / 2, sub ? 36 : h / 2 + 1, w - 30);
  if (sub) {
    x.font = `500 15px "Golos", "Segoe UI", sans-serif`;
    x.fillText(sub, w / 2, 66, w - 30);
  }
  return c;
}

/** Круглая печать: две окружности, название по кругу, в центре дата. */
function seal(title: string, color: string) {
  const size = 220, r = size / 2;
  const { c, x } = canvas(size, size);
  x.strokeStyle = x.fillStyle = color;
  x.globalAlpha = 0.88;
  x.translate(r, r);
  x.lineWidth = 3.5;
  x.beginPath(); x.arc(0, 0, r - 4, 0, Math.PI * 2); x.stroke();
  x.lineWidth = 1.5;
  x.beginPath(); x.arc(0, 0, r - 38, 0, Math.PI * 2); x.stroke();
  // Название по кругу, как на настоящей печати: равномерно на всю окружность. Короткое повторяем дважды,
  // кегль подбираем так, чтобы буквы не налезали друг на друга и не стояли слишком редко.
  x.textAlign = "center";
  x.textBaseline = "middle";
  const radius = r - 21;
  const circle = Math.PI * 2 * radius;
  const unit = `${title.toUpperCase()} • `;
  const measure = (t: string, px: number) => { x.font = `700 ${px}px "Golos", "Segoe UI", sans-serif`; return x.measureText(t).width; };
  const text = measure(unit, 17) * 2 < circle * 0.9 ? unit.repeat(2) : unit;
  const px = Math.max(9, Math.min(19, 17 * (circle * 0.9) / measure(text, 17)));
  x.font = `700 ${px}px "Golos", "Segoe UI", sans-serif`;
  const widths = [...text].map((ch) => x.measureText(ch).width);
  const k = (Math.PI * 2) / widths.reduce((a, w) => a + w, 0); // радиан на единицу ширины
  let angle = -Math.PI / 2;
  [...text].forEach((ch, i) => {
    const cw = widths[i] * k;
    angle += cw / 2;
    x.save();
    x.rotate(angle + Math.PI / 2);
    x.fillText(ch, 0, -radius);
    x.restore();
    angle += cw / 2;
  });
  x.font = `700 20px "Golos", "Segoe UI", sans-serif`;
  x.fillText("ДЛЯ", 0, -14);
  x.fillText("ДОКУМЕНТОВ", 0, 10, 2 * (r - 46));
  x.font = `500 14px "Golos", "Segoe UI", sans-serif`;
  x.fillText(today(), 0, 36);
  return c;
}

/**
 * Готовый PNG штампа и его размер на странице в пунктах (картинка втрое крупнее — для чёткости).
 * dept — название для печати, author — кто ставит (в подпись под надписью).
 */
export async function stampFile(def: StampDef, opts: { dept: string; author: string; text?: string }) {
  const sub = [today(), opts.author].filter(Boolean).join(" · ");
  const c =
    def.id === "seal" ? seal(opts.dept || "Организация", def.color)
    : def.id === "date" ? rect(today(), def.color, opts.author)
    : rect((def.id === "custom" ? opts.text ?? "" : def.text!).toUpperCase(), def.color, sub);
  const blob = await new Promise<Blob>((ok) => c.toBlob((b) => ok(b!), "image/png"));
  const pt = def.id === "seal" ? 0.55 : 0.7; // круглая печать ≈ 43 мм, штамп ≈ 6–7 см
  return { file: new File([blob], `Штамп ${def.name}.png`, { type: "image/png" }), size: [(c.width / K) * pt, (c.height / K) * pt] as [number, number] };
}
