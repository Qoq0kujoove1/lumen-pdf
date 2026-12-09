// Экраны установщика. Вся работа — в Rust (src/main.rs), здесь только показ и кнопки.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const win = window.__TAURI__.window.getCurrentWindow();
const $ = (id) => document.getElementById(id);

let info = null;
let lastAction = null;

function show(id) {
  for (const s of document.querySelectorAll(".screen")) s.hidden = s.id !== id;
}

function fail(e, retry) {
  $("errText").textContent = String(e).replace(/^Error: /, "");
  lastAction = retry;
  show("error");
}

// Сравнение версий вида 1.2.3
const cmp = (a, b) => {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};

async function refresh() {
  info = await invoke("info");
  $("ver").textContent = `Версия ${info.version}`;
  $("dir").textContent = info.dir;
  $("running").hidden = $("running2").hidden = !info.running;
  if (info.mode === "uninstall") {
    $("caption").textContent = "Удаление";
    show("remove");
    return;
  }
  if (info.installed) {
    const c = cmp(info.version, info.installed);
    $("wTitle").textContent = c > 0 ? `Обновление Lumen PDF до ${info.version}` : c === 0 ? "Переустановка Lumen PDF" : "Установлена более новая версия";
    $("wLead").textContent = c >= 0
      ? `Установлена версия ${info.installed}. Настройки сохранятся.`
      : `Сейчас установлена версия ${info.installed}, а этот установщик ставит более старую ${info.version}. Продолжайте, только если вас об этом попросил IT.`;
    $("go").textContent = c > 0 ? "Обновить" : "Установить";
  }
  show("welcome");
}

async function doInstall() {
  $("pTitle").textContent = "Устанавливаю…";
  $("pBar").style.width = "0";
  show("progress");
  try {
    await invoke("install", { opts: { desktop: $("optDesktop").checked, associate: $("optAssoc").checked } });
    $("defaults").hidden = !$("optAssoc").checked;
    show("done");
  } catch (e) {
    fail(e, doInstall);
  }
}

async function doRemove() {
  $("pTitle").textContent = "Удаляю…";
  $("pText").textContent = "Минутку";
  $("pBar").style.width = "60%";
  show("progress");
  try {
    await invoke("uninstall", { removeData: $("optData").checked });
    $("removedText").textContent = $("optData").checked ? "" : "Настройки и подпись сохранены.";
    show("removed");
  } catch (e) {
    fail(e, doRemove);
  }
}

listen("progress", ({ payload }) => {
  $("pText").textContent = payload.text;
  $("pBar").style.width = `${Math.round(payload.part * 100)}%`;
});

$("go").addEventListener("click", async () => {
  await refresh(); // программу могли закрыть за это время
  if (info.running) return;
  doInstall();
});
$("goRemove").addEventListener("click", async () => {
  info = await invoke("info");
  $("running2").hidden = !info.running;
  if (!info.running) doRemove();
});
$("retry").addEventListener("click", () => lastAction?.());
$("defaults").addEventListener("click", () => invoke("open_default_apps"));
$("finish").addEventListener("click", async () => {
  if ($("optLaunch").checked) await invoke("launch").catch((e) => fail(e, null));
  win.close();
});
for (const b of document.querySelectorAll("[data-close]")) b.addEventListener("click", () => win.close());
$("close").addEventListener("click", () => win.close());
$("min").addEventListener("click", () => win.minimize());
addEventListener("keydown", (e) => { if (e.key === "Escape" && $("progress").hidden) win.close(); }); // во время установки не закрываем
addEventListener("contextmenu", (e) => e.preventDefault());

refresh().catch((e) => fail(e, refresh));
