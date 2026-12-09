// Настройки программы. Хранятся на этом компьютере (localStorage окна программы), на документы не влияют.

export type Settings = {
  theme: "system" | "light" | "dark";
  accent: keyof typeof ACCENTS;
  zoom: "auto" | "page-width" | "page-fit";
  scroll: "vertical" | "page" | "spread";
  nightPages: boolean; // тёмные страницы для чтения в темноте
  thumbs: boolean; // панель страниц слева
  author: string; // имя в комментариях и штампах
  dept: string; // название на круглой печати
  eco: boolean; // без размытия и анимаций — для слабых компьютеров
  autosave: boolean; // в программе: сохранять поверх открытого файла через несколько секунд после правки
};

/** Акценты как у иконок MSLU_app: [светлая, тёмная] × [акцент, тёмный оттенок, мягкий фон]. */
export const ACCENTS = {
  lumen: { name: "Люмен", c: [["#3550C8", "#1F2E80", "#E3E8FA"], ["#7F97F5", "#D3DCFD", "#1A2250"]], primaryDark: "#4462DA" },
  classic: { name: "Классика", c: [["#3A5BC0", "#233C86", "#E2E7F5"], ["#6E93FF", "#BCD0FF", "#17264F"]], primaryDark: "#2F57D6" },
  china: { name: "Киноварь", c: [["#B8321F", "#6E1A0F", "#FBE7E2"], ["#E8553C", "#FFC9BE", "#3D1712"]], primaryDark: "#C8432D" },
  gzhel: { name: "Гжель", c: [["#1E4DB7", "#0F2A75", "#E3EBFB"], ["#5F86F0", "#C6D6FF", "#15254D"]], primaryDark: "#2856C8" },
  night: { name: "Ночь", c: [["#2E3F86", "#141E47", "#E4E8F5"], ["#7C8BE0", "#D6DCFA", "#1C2347"]], primaryDark: "#4A5BB8" },
  neon: { name: "Фуксия", c: [["#C0266D", "#6D0F3C", "#FCE4EF"], ["#E0479A", "#FFC2E0", "#3A1129"]], primaryDark: "#B8306F" },
  mono: { name: "Графит", c: [["#3F4A5C", "#1B2230", "#E7EAF0"], ["#8A94A6", "#E6EAF0", "#262C37"]], primaryDark: "#4F5A6E" },
} as const;

import { lowMemory } from "./perf";

const KEY = "as-pdf.settings";
const DEFAULTS: Settings = { theme: "system", accent: "lumen", zoom: "auto", scroll: "vertical", nightPages: false, thumbs: true, author: "", dept: "", eco: lowMemory, autosave: true };

export function loadSettings(): Settings {
  try {
    const s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") } as Settings;
    // тема из первой версии хранилась отдельно
    const old = localStorage.getItem("as-pdf.theme");
    if (old && !localStorage.getItem(KEY)) s.theme = old as Settings["theme"];
    if (!(s.accent in ACCENTS)) s.accent = "lumen";
    return s;
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s: Settings) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* не запомним — не страшно */ }
}

const sysDark = matchMedia("(prefers-color-scheme: dark)");

/** Тема, акцент и тёмные страницы — всё, что делается одним CSS. */
export function applyLook(s: Settings) {
  const root = document.documentElement;
  const dark = s.theme === "dark" || (s.theme === "system" && sysDark.matches);
  root.dataset.theme = dark ? "dark" : "light";
  const a = ACCENTS[s.accent];
  const [blue, blueInk, blueSoft] = a.c[dark ? 1 : 0];
  root.style.setProperty("--blue", blue);
  root.style.setProperty("--blue-ink", blueInk);
  root.style.setProperty("--blue-soft", blueSoft);
  root.style.setProperty("--primary", dark ? a.primaryDark : blue);
  document.body.classList.toggle("night-pages", s.nightPages);
  document.body.classList.toggle("eco", s.eco);
}

export const onSystemTheme = (fn: () => void) => sysDark.addEventListener("change", fn);
