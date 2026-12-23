// Оболочка Windows для веб-приложения Lumen PDF.
// Пути к файлам веб-части не показываем: она получает номер файла, а читает и пишет только то,
// что пользователь сам выбрал в системном окне, открыл двойным щелчком или сохранил.
use serde::Serialize;
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime},
};
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, State, WindowEvent,
    ipc::{InvokeBody, Request, Response},
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[cfg(target_os = "macos")]
mod macos;
mod convert;
mod policy;
mod seal;
mod secure;
mod sigsign;
mod sigverify;
mod update;

#[derive(Default)]
struct Files(Mutex<Vec<PathBuf>>);

#[derive(Serialize, Clone)]
struct FileRef {
    id: usize,
    name: String,
}

/// Недавние файлы: пути хранятся в папке данных программы (recent.json), веб-части отдаём только имя,
/// папку для подписи и номер в списке.
#[derive(Default)]
struct Recent(Mutex<Vec<PathBuf>>);

const RECENT_MAX: usize = 12;

#[derive(Serialize)]
struct RecentItem {
    index: usize,
    name: String,
    folder: String,
    exists: bool,
}

/// Новый файл — наверх списка; повтор (без учёта регистра, как в Windows) убираем; хвост обрезаем.
fn bump(list: &mut Vec<PathBuf>, path: PathBuf) {
    let key = path.to_string_lossy().to_lowercase();
    list.retain(|p| p.to_string_lossy().to_lowercase() != key);
    list.insert(0, path);
    list.truncate(RECENT_MAX);
}

fn recent_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("recent.json"))
}

fn remember(app: &AppHandle, path: &Path) {
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf")) {
        return; // экспорт в картинки, текст и Word в недавние не попадает
    }
    let recent = app.state::<Recent>();
    let mut list = recent.0.lock().unwrap();
    bump(&mut list, path.to_path_buf());
    if let Some(file) = recent_path(app) {
        let _ = fs::create_dir_all(file.parent().unwrap());
        let _ = fs::write(file, serde_json::to_vec(&*list).unwrap_or_default());
    }
}

#[tauri::command]
fn recent_files(recent: State<'_, Recent>) -> Vec<RecentItem> {
    recent.0.lock().unwrap().iter().enumerate().map(|(index, p)| RecentItem {
        index,
        name: p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        folder: p.parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default(),
        exists: p.is_file(),
    }).collect()
}

#[tauri::command]
fn open_recent(app: AppHandle, index: usize) -> Result<FileRef, String> {
    let path = app.state::<Recent>().0.lock().unwrap().get(index).cloned().ok_or("нет такого файла в списке")?;
    if !path.is_file() {
        return Err("файл переместили или удалили".into());
    }
    remember(&app, &path);
    Ok(app.state::<Files>().add(path))
}

#[tauri::command]
fn clear_recent(app: AppHandle) {
    app.state::<Recent>().0.lock().unwrap().clear();
    if let Some(file) = recent_path(&app) {
        let _ = fs::remove_file(file);
    }
}

impl Files {
    /// Тот же путь — тот же номер: автосохранение пишет часто, список не растёт.
    fn add(&self, path: PathBuf) -> FileRef {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let mut list = self.0.lock().unwrap();
        let id = list.iter().position(|p| *p == path).unwrap_or_else(|| {
            list.push(path);
            list.len() - 1
        });
        FileRef { id, name }
    }
    fn get(&self, id: usize) -> Result<PathBuf, String> {
        self.0.lock().unwrap().get(id).cloned().ok_or_else(|| "неизвестный файл".into())
    }
}

/// PDF, переданные при запуске (двойной щелчок в Проводнике, «Открыть с помощью»).
#[tauri::command]
fn initial_files(app: AppHandle) -> Vec<FileRef> {
    // в macOS файлы, с которыми открыли программу из Finder, пришли событием Opened до готовности окна
    let pending: Vec<PathBuf> = {
        let opened = app.state::<Opened>();
        let mut st = opened.0.lock().unwrap();
        st.0 = true;
        std::mem::take(&mut st.1)
    };
    pdf_args(&app, std::env::args_os().skip(1).map(PathBuf::from).chain(pending))
}

/// macOS: (окно уже спросило initial_files, файлы, пришедшие раньше).
#[derive(Default)]
struct Opened(Mutex<(bool, Vec<PathBuf>)>);

/// Файлы из Finder (двойной щелчок, «Открыть с помощью», перенос на значок в Dock).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn on_opened(app: &AppHandle, paths: Vec<PathBuf>) {
    let ready = {
        let opened = app.state::<Opened>();
        let mut st = opened.0.lock().unwrap();
        if !st.0 {
            st.1.extend(paths.iter().cloned());
        }
        st.0
    };
    if !ready {
        return;
    }
    let files = pdf_args(app, paths.into_iter());
    open_in_front(app, files);
}

/// Окно для открытия файлов извне: главное, а если его закрыли — любое из открытых.
fn front_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("main").or_else(|| app.webview_windows().into_values().next())
}

fn open_in_front(app: &AppHandle, files: Vec<FileRef>) {
    let Some(w) = front_window(app) else { return };
    let _ = w.unminimize();
    let _ = w.set_focus();
    if !files.is_empty() {
        let _ = app.emit_to(w.label(), "lumen://open", files);
    }
}

fn pdf_args(app: &AppHandle, args: impl Iterator<Item = PathBuf>) -> Vec<FileRef> {
    args.filter(|p| p.is_file() && p.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf")))
        .map(|p| {
            remember(app, &p);
            app.state::<Files>().add(p)
        })
        .collect()
}

/// Файлы, перетащенные в окно. Перетаскивание ловит Tauri (только так у файла есть путь и «Сохранить» пишет
/// поверх него); веб-части отдаём номера файлов и точку броска — над миниатюрами страницы добавляются.
#[derive(Serialize, Clone)]
struct Dropped {
    files: Vec<FileRef>,
    x: f64,
    y: f64,
}

fn on_drop(app: &AppHandle, label: &str, paths: &[PathBuf], x: f64, y: f64) {
    let ok = |p: &&PathBuf| p.is_file() && p.extension().is_some_and(|e| ["pdf", "png", "jpg", "jpeg"].iter().any(|x| e.eq_ignore_ascii_case(x)));
    let files: Vec<FileRef> = paths.iter().filter(ok).map(|p| app.state::<Files>().add(p.clone())).collect();
    let _ = app.emit_to(label, "lumen://dropped", Dropped { files, x, y });
}

#[tauri::command]
async fn open_pdf(app: AppHandle) -> Option<FileRef> {
    let path = app.dialog().file().set_title("Открыть PDF").add_filter("PDF", &["pdf"]).blocking_pick_file()?.into_path().ok()?;
    remember(&app, &path);
    Some(app.state::<Files>().add(path))
}

/// Несколько PDF (и картинок — для объединения) сразу.
#[tauri::command]
async fn open_pdfs(app: AppHandle) -> Vec<FileRef> {
    let picked = app
        .dialog()
        .file()
        .set_title("Выберите файлы")
        .add_filter("PDF и картинки", &["pdf", "png", "jpg", "jpeg"])
        .blocking_pick_files()
        .unwrap_or_default();
    picked.into_iter().filter_map(|f| f.into_path().ok()).map(|p| app.state::<Files>().add(p)).collect()
}

/// Папка для нескольких файлов (части документа, результаты пакетной обработки).
#[tauri::command]
async fn pick_folder(app: AppHandle) -> Option<FileRef> {
    let dir = app.dialog().file().set_title("Куда сохранить файлы").blocking_pick_folder()?.into_path().ok()?;
    Some(app.state::<Files>().add(dir))
}

/// Имя файла от веб-части: без папок и запрещённых в Windows знаков.
fn safe_name(name: &str) -> String {
    let clean: String = name.chars().map(|c| if c.is_control() || r#"\/:*?"<>|"#.contains(c) { ' ' } else { c }).collect();
    let clean = clean.trim().trim_matches('.').trim();
    if clean.is_empty() { "документ.pdf".into() } else { clean.chars().take(150).collect() }
}

/// Свободное имя в папке: «Отчёт.pdf», «Отчёт (2).pdf», …
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let p = dir.join(name);
    if !p.exists() {
        return p;
    }
    let (stem, ext) = name.rsplit_once('.').map_or((name, String::new()), |(s, e)| (s, format!(".{e}")));
    (2..).map(|k| dir.join(format!("{stem} ({k}){ext}"))).find(|p| !p.exists()).unwrap()
}

/// Новый файл рядом: x-id — папка (из pick_folder) или файл, рядом с которым кладём; x-name — имя.
/// Существующие файлы не перезаписывает. Возвращает имя, под которым сохранено.
#[tauri::command]
async fn save_near(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    seal::guard()?;
    let InvokeBody::Raw(bytes) = request.body() else { return Err("ожидались байты файла".into()) };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(url_decode);
    let id = header("x-id").and_then(|s| s.parse::<usize>().ok()).ok_or("не указано, куда сохранить")?;
    let base = app.state::<Files>().get(id)?;
    let dir = if base.is_dir() { base } else { base.parent().map(Path::to_path_buf).ok_or("нет папки")? };
    let path = free_path(&dir, &safe_name(&header("x-name").unwrap_or_default()));
    write_atomic(&path, bytes).map_err(|e| format!("не удалось сохранить файл: {e}"))?;
    Ok(path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

#[tauri::command]
async fn read_file(id: usize, files: State<'_, Files>) -> Result<Response, String> {
    seal::guard()?;
    let path = files.get(id)?;
    fs::read(&path).map(Response::new).map_err(|e| format!("не удалось прочитать файл: {e}"))
}

/// Тело запроса — байты файла. Заголовки: x-name (имя, в URL-кодировке) и x-id — записать поверх уже открытого файла.
/// Без x-id спрашиваем место в системном окне. None — пользователь отменил.
#[tauri::command]
async fn save_file(app: AppHandle, request: Request<'_>) -> Result<Option<FileRef>, String> {
    seal::guard()?;
    let InvokeBody::Raw(bytes) = request.body() else { return Err("ожидались байты файла".into()) };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(url_decode);
    let files = app.state::<Files>();
    let path = match header("x-id").and_then(|s| s.parse::<usize>().ok()) {
        Some(id) => files.get(id)?,
        None => {
            let name = header("x-name").unwrap_or_else(|| "документ.pdf".into());
            let ext = name.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default();
            let mut dlg = app.dialog().file().set_title("Сохранить").set_file_name(&name);
            if !ext.is_empty() {
                dlg = dlg.add_filter(ext.to_uppercase(), &[ext.as_str()]);
            }
            match dlg.blocking_save_file() {
                Some(p) => p.into_path().map_err(|e| e.to_string())?,
                None => return Ok(None),
            }
        }
    };
    if path.exists() {
        backup_once(&app, &path);
    }
    write_atomic(&path, bytes).map_err(|e| format!("не удалось сохранить файл: {e}"))?;
    remember(&app, &path);
    Ok(Some(files.add(path)))
}

/// Пишем во временный файл рядом и подменяем: при сбое посреди записи исходник не портится.
fn write_atomic(path: &PathBuf, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("lumen-pdf-tmp");
    let mut f = fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

// ---------- Прежние версии ----------
// Перед первой записью поверх файла за время работы программы (и потом не чаще раза в VERSION_EVERY — автосохранение
// пишет часто и молча) кладём его прежнее содержимое в папку данных «Резервные копии», хранится BACKUP_DAYS дней.
// index.json там же связывает копию с исходным путём — по нему окно «Версии файла» показывает копии открытого
// файла. Там могут оказаться и версии до замазывания — поэтому есть «Очистить», а замазывание удаляет копии своего файла (purge_versions).
const BACKUP_DAYS: u64 = 14;
const VERSION_EVERY: Duration = Duration::from_secs(30 * 60);
const INDEX: &str = "index.json";

#[derive(Default)]
struct Backed(Mutex<HashMap<PathBuf, SystemTime>>);

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct Version {
    file: String,  // имя копии в папке
    path: PathBuf, // исходный файл
    time: u64,     // когда сделана, секунды Unix
}

fn backups_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("Резервные копии"))
}

/// Список копий; записи, чьих файлов уже нет (удалены по сроку или вручную), отбрасываем.
fn read_index(dir: &Path) -> Vec<Version> {
    let list: Vec<Version> = fs::read(dir.join(INDEX)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    list.into_iter().filter(|v| dir.join(&v.file).is_file()).collect()
}

fn write_index(dir: &Path, list: &[Version]) {
    let _ = fs::write(dir.join(INDEX), serde_json::to_vec(list).unwrap_or_default());
}

/// «Договор.pdf» → «Договор (2026-12-02 14-05).pdf» — по местному времени, чтобы человек нашёл нужную.
fn backup_name(path: &Path) -> String {
    let (y, mo, d, h, mi) = local_now();
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "документ".into());
    let ext = path.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    format!("{stem} ({y:04}-{mo:02}-{d:02} {h:02}-{mi:02}){ext}")
}

/// Местные год, месяц, день, час, минута.
#[cfg(windows)]
fn local_now() -> (u16, u16, u16, u16, u16) {
    let st = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    (st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute)
}
#[cfg(target_os = "macos")]
use macos::local_now;

fn backup_once(app: &AppHandle, path: &PathBuf) {
    let now = SystemTime::now();
    {
        let backed = app.state::<Backed>();
        let mut done = backed.0.lock().unwrap();
        if done.get(path).is_some_and(|t| now.duration_since(*t).unwrap_or_default() < VERSION_EVERY) {
            return;
        }
        done.insert(path.clone(), now);
    }
    let Some(dir) = backups_dir(app) else { return };
    let _ = fs::create_dir_all(&dir);
    let dst = free_path(&dir, &backup_name(path));
    // CopyFile сохраняет дату изменения исходника — ставим текущую, иначе старый файл сразу уйдёт при очистке
    if fs::copy(path, &dst).is_ok() {
        let _ = fs::File::options().write(true).open(&dst).and_then(|f| f.set_modified(now));
        let mut list = read_index(&dir);
        let time = now.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_secs();
        list.push(Version { file: dst.file_name().unwrap().to_string_lossy().into_owned(), path: path.clone(), time });
        write_index(&dir, &list);
    }
}

/// Удаляет копии старше max_age; возвращает, сколько удалено.
fn prune_backups(dir: &Path, max_age: Duration) -> usize {
    let Ok(entries) = fs::read_dir(dir) else { return 0 };
    let now = SystemTime::now();
    let n = entries
        .flatten()
        .filter(|e| e.file_name() != INDEX)
        .filter(|e| e.metadata().and_then(|m| m.modified()).is_ok_and(|t| now.duration_since(t).unwrap_or_default() >= max_age))
        .filter(|e| fs::remove_file(e.path()).is_ok())
        .count();
    write_index(dir, &read_index(dir));
    n
}

#[tauri::command]
fn open_backups(app: AppHandle) -> Result<(), String> {
    let dir = backups_dir(&app).ok_or("нет папки данных")?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
fn clear_backups(app: AppHandle) -> usize {
    backups_dir(&app).map_or(0, |d| prune_backups(&d, Duration::ZERO))
}

/// После замазывания: все прежние версии этого файла удаляются — иначе незамазанный текст 14 дней лежал бы
/// в «Резервных копиях». Веб-часть зовёт это сразу после записи замазанного файла на диск.
#[tauri::command]
fn purge_versions(app: AppHandle, id: usize) -> Result<usize, String> {
    let path = app.state::<Files>().get(id)?;
    let dir = backups_dir(&app).ok_or("нет папки данных")?;
    let key = path.to_string_lossy().to_lowercase();
    let (gone, keep): (Vec<Version>, Vec<Version>) = read_index(&dir).into_iter().partition(|v| v.path.to_string_lossy().to_lowercase() == key);
    for v in &gone {
        let _ = fs::remove_file(dir.join(&v.file));
    }
    write_index(&dir, &keep);
    Ok(gone.len())
}

#[derive(Serialize)]
struct VersionItem {
    index: usize,
    time: u64,
    size: u64,
}

/// Прежние версии открытого файла (по номеру файла), новые сверху. index — номер в общем списке копий.
#[tauri::command]
fn file_versions(app: AppHandle, id: usize) -> Result<Vec<VersionItem>, String> {
    let path = app.state::<Files>().get(id)?;
    let Some(dir) = backups_dir(&app) else { return Ok(vec![]) };
    let key = path.to_string_lossy().to_lowercase();
    let mut out: Vec<VersionItem> = read_index(&dir)
        .iter()
        .enumerate()
        .filter(|(_, v)| v.path.to_string_lossy().to_lowercase() == key)
        .map(|(index, v)| VersionItem { index, time: v.time, size: fs::metadata(dir.join(&v.file)).map(|m| m.len()).unwrap_or(0) })
        .collect();
    out.reverse();
    Ok(out)
}

/// Байты версии — только если она действительно копия этого файла (веб-часть не прочтёт чужие копии перебором).
#[tauri::command]
fn read_version(app: AppHandle, id: usize, index: usize) -> Result<Response, String> {
    seal::guard()?;
    let path = app.state::<Files>().get(id)?;
    let dir = backups_dir(&app).ok_or("нет папки данных")?;
    let v = read_index(&dir).into_iter().nth(index).ok_or("версия не найдена")?;
    if v.path.to_string_lossy().to_lowercase() != path.to_string_lossy().to_lowercase() {
        return Err("это версия другого файла".into());
    }
    fs::read(dir.join(&v.file)).map(Response::new).map_err(|e| format!("не удалось прочитать версию: {e}"))
}

#[derive(Serialize)]
struct Integrity {
    path: String,
    sha256: String,
}

/// SHA-256 файла самой программы — для сверки с эталоном, опубликованным IT.
/// Это защита от повреждения и неумелой подмены; подменённая программа может показать что угодно,
/// поэтому новые установщики проверяют уже установленной программой («Проверить файл…»).
#[tauri::command]
async fn app_integrity() -> Result<Integrity, String> {
    use sha2::{Digest, Sha256};
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let bytes = fs::read(&exe).map_err(|e| format!("не удалось прочитать программу: {e}"))?;
    Ok(Integrity { path: exe.to_string_lossy().into_owned(), sha256: Sha256::digest(&bytes).iter().map(|b| format!("{b:02X}")).collect() })
}

/// Результат фоновой самопроверки (seal.rs); пока идёт первая проверка — state "pending",
/// результат придёт событием lumen://integrity.
#[tauri::command]
fn integrity_status() -> seal::Status {
    seal::status()
}

/// Есть ли новая версия (update.rs). Ошибка — источник недоступен или подпись не та.
#[tauri::command]
async fn update_check() -> Result<update::Info, String> {
    if policy::read().updates == Some(false) {
        return Err("проверка обновлений выключена администратором".into());
    }
    tauri::async_runtime::spawn_blocking(update::check).await.map_err(|e| e.to_string())?
}

/// Откуда берутся обновления: folder, web или none (в этой сборке не настроено).
#[tauri::command]
fn update_kind() -> &'static str {
    update::kind()
}

#[derive(Serialize, Clone)]
struct UpdateProgress {
    done: u64,
    total: u64,
}

/// Скачивает найденное обновление (ход — событием lumen://update-progress), сверяет и запускает установку;
/// программа закрывается, установщик откроет её снова. Документы веб-часть сохраняет до вызова.
#[tauri::command]
async fn update_install(app: AppHandle, window: tauri::Window) -> Result<(), String> {
    // программа закроется целиком, а сохраняет документы только это окно
    if app.webview_windows().len() > 1 {
        return Err("закройте остальные окна программы и нажмите «Обновить» ещё раз".into());
    }
    let h = app.clone();
    let label = window.label().to_string();
    let setup = tauri::async_runtime::spawn_blocking(move || {
        let mut last = 0u64;
        update::download(|done, total| {
            if done == total || done - last >= 512 * 1024 {
                last = done;
                let _ = h.emit_to(label.as_str(), "lumen://update-progress", UpdateProgress { done, total });
            }
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    update::launch(&setup)?;
    app.exit(0);
    Ok(())
}

/// Шифрование ключом учётной записи (secure.rs): тело запроса — данные, ответ — зашифрованные/расшифрованные байты.
#[tauri::command]
fn secure_available() -> bool {
    secure::available()
}

#[tauri::command]
fn protect(request: Request<'_>) -> Result<Response, String> {
    let InvokeBody::Raw(bytes) = request.body() else { return Err("ожидались байты".into()) };
    secure::protect(bytes).map(Response::new)
}

#[tauri::command]
fn unprotect(request: Request<'_>) -> Result<Response, String> {
    let InvokeBody::Raw(bytes) = request.body() else { return Err("ожидались байты".into()) };
    secure::unprotect(bytes).map(Response::new)
}

/// Имя для штампов и комментариев по умолчанию: полное имя из домена, иначе имя входа без домена.
#[tauri::command]
fn user_name() -> String {
    let full = secure::full_name();
    if !full.is_empty() {
        return full;
    }
    login().rsplit(['\\', '/']).next().unwrap_or_default().to_string()
}

/// Системный шрифт Windows для нового текста при правке PDF. Только из белого списка: веб-часть
/// не может прочитать через эту команду произвольный файл.
#[tauri::command]
fn system_font(file: String) -> Result<Response, String> {
    const ALLOWED: &[&str] = &[
        "times.ttf", "timesbd.ttf", "timesi.ttf", "timesbi.ttf", "arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf",
        "calibri.ttf", "calibrib.ttf", "calibrii.ttf", "calibriz.ttf", "cour.ttf", "courbd.ttf", "couri.ttf", "courbi.ttf",
        "verdana.ttf", "verdanab.ttf", "verdanai.ttf", "verdanaz.ttf", "tahoma.ttf", "tahomabd.ttf",
        "segoeui.ttf", "segoeuib.ttf", "segoeuii.ttf", "segoeuiz.ttf", "georgia.ttf", "georgiab.ttf", "georgiai.ttf", "georgiaz.ttf",
    ];
    if !ALLOWED.contains(&file.as_str()) {
        return Err("такой шрифт не используем".into());
    }
    font_paths(&file).into_iter().find_map(|p| fs::read(p).ok()).map(Response::new).ok_or_else(|| format!("шрифта {file} нет в системе"))
}

#[cfg(windows)]
fn font_paths(file: &str) -> Vec<PathBuf> {
    let windir = std::env::var_os("WINDIR").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let user = std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join(r"Microsoft\Windows\Fonts"));
    [Some(windir.join("Fonts")), user].into_iter().flatten().map(|d| d.join(file)).collect()
}
#[cfg(target_os = "macos")]
use macos::font_paths;

/// Ссылки из PDF — только http(s) и почта, в системном браузере и только после вопроса системным окном.
/// Спрашиваем здесь, а не в веб-части: если чужой код и выполнится в окне (через уязвимость в разборе PDF),
/// молча открыть адрес и унести в нём данные он не сможет.
#[tauri::command]
async fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")) {
        return Err("такие ссылки не открываем".into());
    }
    let shown: String = if url.chars().count() > 300 { url.chars().take(300).collect::<String>() + "…" } else { url.clone() };
    let yes = app
        .dialog()
        .message(format!("Документ ведёт по ссылке:\n\n{shown}\n\nОткрывайте, только если доверяете отправителю документа."))
        .title("Открыть ссылку в браузере?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Открыть".into(), "Отмена".into()))
        .blocking_show();
    if !yes {
        return Ok(());
    }
    tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct Printers {
    list: Vec<String>,
    default: Option<String>,
    /// true — принтер, копии и две стороны выбираются в системном окне печати (macOS), наше окно их не показывает
    system_dialog: bool,
}

/// macOS: печатать без системного окна WKWebView не умеет — показываем окно печати macOS
/// (там принтер, копии и две стороны), а страницы готовит наше окно, как и в Windows.
#[cfg(target_os = "macos")]
#[tauri::command]
fn printers() -> Printers {
    Printers { list: vec![], default: None, system_dialog: true }
}

#[cfg(target_os = "macos")]
#[tauri::command]
async fn print_silent(window: tauri::WebviewWindow, printer: String, copies: i32, color: bool, duplex: bool, landscape: bool) -> Result<(), String> {
    let _ = (printer, copies, color, duplex, landscape);
    window.print().map_err(|e| e.to_string())
}

/// Принтеры Windows для своего окна печати: установленные и подключённые сетевые, и принтер по умолчанию.
#[cfg(windows)]
#[tauri::command]
fn printers() -> Printers {
    use windows::Win32::Graphics::Printing::{EnumPrintersW, GetDefaultPrinterW, PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL, PRINTER_INFO_4W};
    use windows::core::{PCWSTR, PWSTR};
    let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
    let mut list = Vec::new();
    unsafe {
        let (mut need, mut count) = (0u32, 0u32);
        let _ = EnumPrintersW(flags, PCWSTR::null(), 4, None, &mut need, &mut count);
        // буфер из u64 — чтобы структуры с указателями внутри были выровнены
        let mut buf = vec![0u64; (need as usize).div_ceil(8)];
        let bytes = std::slice::from_raw_parts_mut(buf.as_mut_ptr().cast::<u8>(), buf.len() * 8);
        if need > 0 && EnumPrintersW(flags, PCWSTR::null(), 4, Some(bytes), &mut need, &mut count).is_ok() {
            let infos = std::slice::from_raw_parts(buf.as_ptr().cast::<PRINTER_INFO_4W>(), count as usize);
            list = infos.iter().filter_map(|i| i.pPrinterName.to_string().ok()).collect();
        }
        let mut len = 0u32;
        let _ = GetDefaultPrinterW(None, &mut len);
        let mut name = vec![0u16; len as usize];
        let default = (len > 0 && GetDefaultPrinterW(Some(PWSTR(name.as_mut_ptr())), &mut len).as_bool())
            .then(|| String::from_utf16_lossy(&name[..(len as usize).saturating_sub(1)]));
        Printers { list, default, system_dialog: false }
    }
}

/// Печать без системного окна: страницы уже лежат картинками в странице (#printBox), WebView2 печатает их
/// с настройками из нашего окна печати. Ответ — когда задание ушло в очередь принтера.
#[cfg(windows)]
#[tauri::command]
async fn print_silent(window: tauri::WebviewWindow, printer: String, copies: i32, color: bool, duplex: bool, landscape: bool) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::PrintCompletedHandler;
    use windows::core::{HSTRING, Interface};
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let fail = tx.clone();
    window
        .with_webview(move |pw| {
            let started = (|| -> windows::core::Result<()> {
                unsafe {
                    let s = pw.environment().cast::<ICoreWebView2Environment6>()?.CreatePrintSettings()?;
                    s.SetOrientation(if landscape { COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE } else { COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT })?;
                    s.SetShouldPrintHeaderAndFooter(false)?;
                    s.SetShouldPrintBackgrounds(true)?;
                    for set in [ICoreWebView2PrintSettings::SetMarginTop, ICoreWebView2PrintSettings::SetMarginBottom, ICoreWebView2PrintSettings::SetMarginLeft, ICoreWebView2PrintSettings::SetMarginRight] {
                        set(&s, 0.0)?;
                    }
                    let s2 = s.cast::<ICoreWebView2PrintSettings2>()?;
                    s2.SetPrinterName(&HSTRING::from(printer.as_str()))?;
                    s2.SetCopies(copies.clamp(1, 99))?;
                    s2.SetColorMode(if color { COREWEBVIEW2_PRINT_COLOR_MODE_COLOR } else { COREWEBVIEW2_PRINT_COLOR_MODE_GRAYSCALE })?;
                    s2.SetDuplex(if duplex { COREWEBVIEW2_PRINT_DUPLEX_TWO_SIDED_LONG_EDGE } else { COREWEBVIEW2_PRINT_DUPLEX_ONE_SIDED })?;
                    let done = PrintCompletedHandler::create(Box::new(move |res, status| {
                        let _ = tx.send(match (res, status) {
                            (Ok(()), COREWEBVIEW2_PRINT_STATUS_SUCCEEDED) => Ok(()),
                            (_, COREWEBVIEW2_PRINT_STATUS_PRINTER_UNAVAILABLE) => Err("Принтер недоступен — проверьте, что он включён и подключён".into()),
                            _ => Err("Не удалось напечатать".into()),
                        });
                        Ok(())
                    }));
                    pw.controller().CoreWebView2()?.cast::<ICoreWebView2_16>()?.Print(&s, &done)
                }
            })();
            if let Err(e) = started {
                let _ = fail.send(Err(format!("Не удалось начать печать: {}", e.message())));
            }
        })
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(300)).unwrap_or_else(|_| Err("Принтер не ответил".into())))
        .await
        .map_err(|e| e.to_string())?
}

/// Куда программа отправляет отчёт «Сообщить об ошибке»: PHP-приёмник из папки `server/`, он пишет письмо в IT.
/// Адрес и ключ зашиваются при сборке (веб-часть не может отправить данные куда-то ещё): LUMEN_REPORT_URL и
/// LUMEN_REPORT_KEY — переменные среды сборки, scripts/build-setup.ps1 берёт их из scripts/report-url.txt и
/// scripts/report-key.txt (не в git). Ключ отсекает ботов, но не секрет: его можно достать из программы.
const REPORT_URL: &str = match option_env!("LUMEN_REPORT_URL") {
    Some(u) => u,
    None => "",
};
const REPORT_KEY: &str = match option_env!("LUMEN_REPORT_KEY") {
    Some(k) => k,
    None => "",
};

#[derive(Serialize)]
struct Report {
    message: String,
    errors: Vec<String>,
    user: String,
    computer: String,
    os: String,
    version: &'static str,
}

/// Учётная запись Windows: ДОМЕН\имя.
#[cfg(target_os = "macos")]
use macos::{computer, login, os_version};

#[cfg(windows)]
fn computer() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_default()
}

#[cfg(windows)]
fn login() -> String {
    let user = std::env::var("USERNAME").unwrap_or_else(|_| "неизвестно".into());
    match std::env::var("USERDOMAIN") {
        Ok(d) if !d.is_empty() => format!(r"{d}\{user}"),
        _ => user,
    }
}

/// «Windows 11 Pro 24H2 (26100)». В реестре у Windows 11 по-прежнему написано «Windows 10» — поправляем по номеру сборки.
#[cfg(windows)]
fn os_version() -> String {
    let key = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE).open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
    let Ok(key) = key else { return "Windows".into() };
    let get = |n: &str| key.get_value::<String, _>(n).unwrap_or_default();
    let build = get("CurrentBuild");
    let mut name = get("ProductName");
    if build.parse::<u32>().unwrap_or(0) >= 22000 {
        name = name.replacen("Windows 10", "Windows 11", 1);
    }
    format!("{name} {} ({build})", get("DisplayVersion")).replace("  ", " ")
}

fn report(message: String, errors: Vec<String>) -> Report {
    Report {
        message: message.chars().take(4000).collect(),
        errors: errors.into_iter().take(10).map(|e| e.chars().take(400).collect()).collect(),
        user: login(),
        computer: computer(),
        os: os_version(),
        version: env!("CARGO_PKG_VERSION"),
    }
}

fn send_report(url: &str, r: &Report) -> Result<(), String> {
    if REPORT_KEY.is_empty() || url.is_empty() {
        return Err("В этой сборке отправка отчётов не настроена. Сообщите администратору другим способом".into());
    }
    use std::time::Duration;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        // сертификаты — из хранилища Windows: так работает и за корпоративным прокси с собственным сертификатом
        .tls_config(ureq::tls::TlsConfig::builder().root_certs(ureq::tls::RootCerts::PlatformVerifier).build())
        .build()
        .into();
    let mut resp = agent
        .post(url)
        .header("X-Report-Key", REPORT_KEY)
        .send_json(r)
        .map_err(|_| "Нет связи с сервером. Нажмите «Сохранить в файл…» и передайте отчёт администратору".to_string())?;
    let status = resp.status().as_u16();
    let body = resp.body_mut().read_to_string().unwrap_or_default();
    report_accepted(status, &body)
}

/// Доставлен ли отчёт. Только ответ приёмника {"ok":true}: если по адресу приёмника стоит обычный сайт
/// (report.php не выложен), он отвечает своей страницей с кодом 200 — раньше это принималось за успех,
/// и человек видел «отправлено», хотя письмо никуда не уходило.
fn report_accepted(status: u16, body: &str) -> Result<(), String> {
    let json = serde_json::from_str::<serde_json::Value>(body).ok();
    if (200..300).contains(&status) && json.as_ref().is_some_and(|v| v["ok"] == true) {
        return Ok(());
    }
    // приёмник отвечает {"ok":false,"message":"…"} — показываем его объяснение
    match json.as_ref().and_then(|v| v["message"].as_str()) {
        Some(why) => Err(format!("Сервер не принял отчёт: {why}")),
        None => Err(format!("Приём отчётов на сервере не настроен (ответ без подтверждения, код {status}). Сообщите в IT другим способом")),
    }
}

/// «Сообщить об ошибке»: программа сама отправляет отчёт в IT — описание, последние ошибки,
/// учётную запись Windows, имя компьютера, версии Windows и программы. Текст документов не отправляется.
#[tauri::command]
async fn report_error(message: String, errors: Vec<String>) -> Result<String, String> {
    let r = report(message, errors);
    tauri::async_runtime::spawn_blocking(move || {
        // папка, которую задал IT (внутренняя сеть без интернета), важнее адреса, вшитого при сборке
        if let Some(dir) = report_dir() {
            return save_report_to(&dir, &r).map(|_| "folder".to_string());
        }
        if REPORT_URL.is_empty() {
            return Err("В этой сборке отправка отчётов не настроена. Нажмите «Сохранить в файл…» и передайте файл администратору".into());
        }
        send_report(REPORT_URL, &r).map(|()| "sent".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Папка для отчётов во внутренней сети (закрытый контур без интернета): LUMEN_REPORT_DIR при сборке или
/// HKCU\Software\Lumen PDF\ReportDir (IT задаёт групповой политикой). Программа кладёт туда текстовый файл.
const REPORT_DIR: Option<&str> = option_env!("LUMEN_REPORT_DIR");

fn report_dir() -> Option<PathBuf> {
    let given = |s: String| Some(s.trim().to_string()).filter(|s| !s.is_empty()).map(PathBuf::from);
    REPORT_DIR.map(String::from).and_then(given).or_else(|| policy::read().report_dir.and_then(given)).or_else(|| {
        #[cfg(windows)]
        {
            let k = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER).open_subkey(r"Software\Lumen PDF").ok()?;
            k.get_value::<String, _>("ReportDir").ok().and_then(given)
        }
        #[cfg(not(windows))]
        None
    })
}

/// Отчёт текстом — для файла и для «Скопировать».
fn report_text(r: &Report) -> String {
    let (y, mo, d, h, mi) = local_now();
    let mut t = format!(
        "Lumen PDF — отчёт об ошибке\r\n\r\nПользователь: {}\r\nКомпьютер: {}\r\nСистема: {}\r\nВерсия: {}\r\nВремя: {d:02}.{mo:02}.{y:04} {h:02}:{mi:02}\r\n\r\nЧто случилось:\r\n{}\r\n",
        r.user,
        r.computer,
        r.os,
        r.version,
        if r.message.trim().is_empty() { "(без описания)" } else { r.message.trim() }
    );
    if !r.errors.is_empty() {
        t.push_str("\r\nПоследние ошибки программы:\r\n");
        for e in &r.errors {
            t.push_str(&format!("- {e}\r\n"));
        }
    }
    t
}

fn report_file_name(r: &Report) -> String {
    let (y, mo, d, h, mi) = local_now();
    let user = r.user.rsplit(['\\', '/']).next().unwrap_or("");
    safe_name(&format!("Отчёт Lumen PDF {y:04}-{mo:02}-{d:02} {h:02}-{mi:02} {user} {}.txt", r.computer))
}

fn save_report_to(dir: &Path, r: &Report) -> Result<PathBuf, String> {
    let path = free_path(dir, &report_file_name(r));
    let mut bytes = vec![0xEF, 0xBB, 0xBF]; // с BOM — «Блокнот» и почта не путают кодировку
    bytes.extend_from_slice(report_text(r).as_bytes());
    write_atomic(&path, &bytes).map_err(|e| format!("Не удалось записать отчёт в {}: {e}", dir.display()))?;
    Ok(path)
}

/// «Сохранить в файл…»: системное окно, отчёт текстом. None — отменили.
#[tauri::command]
async fn report_save(app: AppHandle, message: String, errors: Vec<String>) -> Result<Option<String>, String> {
    let r = report(message, errors);
    let name = report_file_name(&r);
    let Some(path) = app.dialog().file().set_title("Сохранить отчёт").set_file_name(&name).add_filter("Текст", &["txt"]).blocking_save_file() else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    let dir = path.parent().ok_or("нет папки")?.to_path_buf();
    let mut bytes = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(report_text(&r).as_bytes());
    write_atomic(&path, &bytes).map_err(|e| format!("Не удалось сохранить отчёт: {e}"))?;
    let _ = dir;
    Ok(Some(path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()))
}

/// Текст отчёта — для кнопки «Скопировать».
#[tauri::command]
fn report_preview(message: String, errors: Vec<String>) -> String {
    report_text(&report(message, errors))
}

fn url_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len()
            && let Some(v) = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Объём памяти компьютера в ГБ.
#[cfg(windows)]
fn total_memory_gb() -> f64 {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut st = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    if unsafe { GlobalMemoryStatusEx(&mut st) }.is_ok() { st.ullTotalPhys as f64 / 1073741824.0 } else { 8.0 }
}

/// Программа раньше выходила под другим названием — с другим идентификатором и, значит, другими папками
/// данных (настройки и подпись — в WebView2, недавние файлы и резервные копии — в папке программы).
/// Прежний идентификатор задаётся при сборке (LUMEN_LEGACY_IDENT, scripts/legacy.env — не в git); при первом
/// запуске папки переезжают под новое имя. Если прежняя программа ещё открыта и папку не отдать — копируем.
const LEGACY_IDENT: Option<&str> = option_env!("LUMEN_LEGACY_IDENT");

fn migrate_legacy(app: &tauri::App) {
    let Some(old) = LEGACY_IDENT.filter(|s| !s.is_empty()) else { return };
    for new in [app.path().app_data_dir(), app.path().app_local_data_dir()].into_iter().flatten() {
        let Some(from) = new.parent().map(|p| p.join(old)) else { continue };
        if from.is_dir() && !new.exists() && fs::rename(&from, &new).is_err() {
            let _ = copy_dir(&from, &new);
        }
    }
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for e in fs::read_dir(from)?.flatten() {
        let (src, dst) = (e.path(), to.join(e.file_name()));
        if src.is_dir() {
            let _ = copy_dir(&src, &dst);
        } else {
            let _ = fs::copy(&src, &dst);
        }
    }
    Ok(())
}

/// Политики IT (policy.rs) — веб-часть закрывает заданные настройки.
#[tauri::command]
fn policies() -> policy::Policies {
    policy::read()
}

/// Подпись PDF средствами Windows (sigverify.rs). Тело: длина подписи (4 байта, LE), подпись, подписанные байты;
/// x-time — время подписи, мс от 1970 года.
#[tauri::command]
async fn verify_signature(request: Request<'_>) -> Result<sigverify::Verdict, String> {
    let InvokeBody::Raw(body) = request.body() else { return Err("нет данных подписи".into()) };
    let (len, rest) = body.split_first_chunk::<4>().ok_or("нет данных подписи")?;
    let (sig, data) = rest.split_at_checked(u32::from_le_bytes(*len) as usize).ok_or("нет данных подписи")?;
    let time = request.headers().get("x-time").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
    Ok(sigverify::verify(sig, data, time))
}

/// Сертификаты, которыми можно подписать (sigsign.rs): хранилище «Личное» текущего пользователя.
#[tauri::command]
async fn sign_certs() -> Result<Vec<sigsign::Cert>, String> {
    sigsign::list()
}

/// Отсоединённая подпись (CMS) над телом запроса сертификатом x-cert. Пароль или токен спрашивает криптопровайдер.
#[tauri::command]
async fn sign_data(request: Request<'_>) -> Result<tauri::ipc::Response, String> {
    let InvokeBody::Raw(body) = request.body() else { return Err("нет данных".into()) };
    let id = request.headers().get("x-cert").and_then(|v| v.to_str().ok()).ok_or("не выбран сертификат")?;
    sigsign::sign(id, body).map(tauri::ipc::Response::new)
}

/// Документ Word или Excel → PDF рядом с ним («Договор.docx» → «Договор.pdf», не перезаписывая), открыть вкладкой.
#[tauri::command]
async fn convert_office(app: AppHandle) -> Result<Option<FileRef>, String> {
    let all: Vec<&str> = convert::WORD.iter().chain(convert::EXCEL).copied().collect();
    let Some(picked) = app.dialog().file().set_title("Документ Word или Excel").add_filter("Word и Excel", &all).blocking_pick_file() else { return Ok(None) };
    let input = picked.into_path().map_err(|e| e.to_string())?;
    let dir = input.parent().map(Path::to_path_buf).unwrap_or_else(std::env::temp_dir);
    let stem = input.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "документ".into());
    let output = free_path(&dir, &format!("{stem}.pdf"));
    let (i, o) = (input.clone(), output.clone());
    tauri::async_runtime::spawn_blocking(move || convert::to_pdf(&i, &o)).await.map_err(|e| e.to_string())??;
    remember(&app, &output);
    Ok(Some(app.state::<Files>().add(output)))
}

#[derive(Serialize)]
struct FolderFile {
    id: usize,
    name: String,
    /// папка внутри выбранной («Договоры\2026»), пусто — в самой выбранной
    folder: String,
}
#[derive(Serialize)]
struct FolderList {
    folder: String,
    files: Vec<FolderFile>,
    /// файлов больше предела — показаны не все
    more: bool,
}
const FOLDER_MAX: usize = 3000;

/// PDF в выбранной папке и вложенных (до 8 уровней) — для поиска по всем документам папки.
#[tauri::command]
async fn folder_pdfs(app: AppHandle) -> Option<FolderList> {
    let root = app.dialog().file().set_title("Где искать").blocking_pick_folder()?.into_path().ok()?;
    let (found, more) = find_pdfs(&root, FOLDER_MAX);
    let files = found
        .into_iter()
        .map(|p| {
            let folder = p.parent().and_then(|d| d.strip_prefix(&root).ok()).map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
            let r = app.state::<Files>().add(p);
            FolderFile { id: r.id, name: r.name, folder }
        })
        .collect();
    Some(FolderList { folder: root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), files, more })
}

/// PDF в папке и вложенных до 8 уровней (скрытые «.папки» пропускаем); true — файлов больше max.
fn find_pdfs(root: &Path, max: usize) -> (Vec<PathBuf>, bool) {
    let mut found = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        let mut list: Vec<_> = entries.flatten().collect();
        list.sort_by_key(|e| e.file_name());
        for e in list {
            let p = e.path();
            let Ok(t) = e.file_type() else { continue };
            if t.is_dir() && depth < 8 && !e.file_name().to_string_lossy().starts_with('.') {
                stack.push((p, depth + 1));
            } else if t.is_file() && p.extension().is_some_and(|x| x.eq_ignore_ascii_case("pdf")) {
                if found.len() >= max {
                    return (found, true);
                }
                found.push(p);
            }
        }
    }
    (found, false)
}

/// Документ вкладки, который переезжает в новое окно: байты (с несохранёнными правками), имя, файл на диске.
struct Handoff {
    bytes: Vec<u8>,
    name: String,
    id: Option<usize>,
    dirty: bool,
}
#[derive(Default)]
struct Handoffs(Mutex<HashMap<u32, Handoff>>);

#[derive(Serialize)]
struct HandoffMeta {
    name: String,
    id: Option<usize>,
    dirty: bool,
}

/// Вкладка → отдельное окно: тело запроса — байты документа, x-name, x-id (файл на диске), x-dirty.
/// Команда асинхронная: из обычной создание окна на Windows зависает.
#[tauri::command]
async fn open_window(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else { return Err("нет документа".into()) };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(url_decode);
    let name = header("x-name").unwrap_or_else(|| "документ.pdf".into());
    let id = header("x-id").and_then(|v| v.parse().ok());
    let dirty = header("x-dirty").as_deref() == Some("1");
    let key = {
        let handoffs = app.state::<Handoffs>();
        let mut map = handoffs.0.lock().unwrap();
        let key = (1..).find(|k| !map.contains_key(k) && app.get_webview_window(&format!("doc-{k}")).is_none()).unwrap();
        map.insert(key, Handoff { bytes: bytes.clone(), name, id, dirty });
        key
    };
    create_window(&app, &format!("doc-{key}"), tauri::WebviewUrl::App(format!("index.html?handoff={key}").into())).map_err(|e| e.to_string())?;
    Ok(())
}

/// Новое окно забирает свой документ (один раз): ответ — сведения (JSON), нулевой байт, байты документа.
#[tauri::command]
fn take_handoff(handoffs: State<'_, Handoffs>, key: u32) -> Result<Response, String> {
    let h = handoffs.0.lock().unwrap().remove(&key).ok_or("документ уже открыт")?;
    let meta = serde_json::to_string(&HandoffMeta { name: h.name, id: h.id, dirty: h.dirty }).map_err(|e| e.to_string())?;
    let mut out = meta.into_bytes();
    out.push(0);
    out.extend_from_slice(&h.bytes);
    Ok(Response::new(out))
}

/// Главное и новые окна. На компьютерах с 6 ГБ памяти и меньше WebView2 рисует холсты без видеокарты: на документе
/// в 200 страниц это минус ~15 % памяти. На маленьком экране окно сразу развёрнуто (1366×768 у многих ноутбуков).
fn create_window(app: &AppHandle, label: &str, url: tauri::WebviewUrl) -> tauri::Result<tauri::WebviewWindow> {
    let small = app.primary_monitor()?.is_some_and(|m| (m.size().height as f64 / m.scale_factor()) < 900.0);
    let builder = tauri::WebviewWindowBuilder::new(app, label, url)
        .title("Lumen PDF")
        .inner_size(1280.0, 800.0)
        .min_inner_size(720.0, 480.0)
        .center()
        .maximized(small);
    #[cfg(windows)]
    let builder = {
        // свои флаги заменяют флаги Tauri по умолчанию — их повторяем
        let mut args = String::from("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection");
        if total_memory_gb() <= 6.5 {
            args.push_str(" --disable-accelerated-2d-canvas");
        }
        builder.additional_browser_args(&args)
    };
    builder.build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Одна копия программы: двойной щелчок по PDF при открытом окне открывает файл вкладкой в нём.
        // Плагин должен быть первым.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let cwd = PathBuf::from(cwd);
            let files = pdf_args(app, args.into_iter().skip(1).map(|a| cwd.join(a)));
            open_in_front(app, files);
        }))
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, position }) = event {
                let k = window.scale_factor().unwrap_or(1.0);
                on_drop(window.app_handle(), window.label(), paths, position.x / k, position.y / k);
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Files::default())
        .manage(Recent::default())
        .manage(Backed::default())
        .manage(Opened::default())
        .manage(Handoffs::default())
        .setup(|app| {
            migrate_legacy(app);
            if let Some(dir) = backups_dir(app.handle()) {
                prune_backups(&dir, Duration::from_secs(BACKUP_DAYS * 24 * 3600));
            }
            // список недавних — с прошлых запусков
            if let Some(list) = recent_path(app.handle()).and_then(|f| fs::read(f).ok()).and_then(|b| serde_json::from_slice::<Vec<PathBuf>>(&b).ok()) {
                *app.state::<Recent>().0.lock().unwrap() = list.into_iter().take(RECENT_MAX).collect();
            }
            create_window(app.handle(), "main", tauri::WebviewUrl::default())?;
            let handle = app.handle().clone();
            seal::spawn(move |s| {
                let _ = handle.emit("lumen://integrity", s); // всем окнам
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![initial_files, open_pdf, read_file, save_file, open_url, recent_files, open_recent, clear_recent, system_font, app_integrity, integrity_status, update_check, update_kind, update_install, report_error, report_save, report_preview, purge_versions, secure_available, protect, unprotect, user_name, printers, print_silent, open_backups, clear_backups, open_pdfs, pick_folder, save_near, file_versions, read_version, policies, verify_signature, sign_certs, sign_data, convert_office, folder_pdfs, open_window, take_handoff])
        .build(tauri::generate_context!())
        .expect("не удалось запустить Lumen PDF")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                on_opened(_app, urls.into_iter().filter_map(|u| u.to_file_path().ok()).collect());
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_name_keeps_stem_and_extension() {
        let n = backup_name(&Path::new("Документы").join("Договор.pdf"));
        assert!(n.starts_with("Договор (20") && n.ends_with(").pdf"), "{n}");
    }

    #[test]
    fn find_pdfs_walks_subfolders_and_stops_at_limit() {
        let dir = std::env::temp_dir().join(format!("lumen-pdf-find-{}", std::process::id()));
        fs::create_dir_all(dir.join("Договоры/2026")).unwrap();
        fs::create_dir_all(dir.join(".скрытая")).unwrap();
        for f in ["a.pdf", "b.PDF", "c.docx", "Договоры/2026/d.pdf", ".скрытая/e.pdf"] {
            fs::write(dir.join(f), b"x").unwrap();
        }
        let (all, more) = find_pdfs(&dir, 100);
        let (two, cut) = find_pdfs(&dir, 2);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!((all.len(), more), (3, false), "{all:?}");
        assert_eq!((two.len(), cut), (2, true));
    }

    #[test]
    fn prune_removes_only_old_backups() {
        let dir = std::env::temp_dir().join(format!("lumen-pdf-prune-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let old = dir.join("old.pdf");
        let new = dir.join("new.pdf");
        fs::write(&old, b"1").unwrap();
        fs::write(&new, b"2").unwrap();
        let f = fs::File::options().write(true).open(&old).unwrap();
        f.set_modified(SystemTime::now() - Duration::from_secs(15 * 24 * 3600)).unwrap();
        drop(f);
        assert_eq!(prune_backups(&dir, Duration::from_secs(14 * 24 * 3600)), 1);
        assert!(!old.exists() && new.exists());
        assert_eq!(prune_backups(&dir, Duration::ZERO), 1);
        assert!(dir.join(INDEX).exists(), "список копий остаётся (пустой)");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn safe_name_strips_folders_and_forbidden_chars() {
        let n = safe_name(r"..\..\Windows\evil.pdf");
        assert!(!n.contains('\\') && !n.contains('/') && n.ends_with("Windows evil.pdf"), "{n}");
        assert_eq!(safe_name("Глава 1: Начало?.pdf"), "Глава 1  Начало .pdf");
        assert_eq!(safe_name(" .. "), "документ.pdf");
    }

    #[test]
    fn free_path_does_not_overwrite() {
        let dir = std::env::temp_dir().join(format!("lumen-pdf-free-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(free_path(&dir, "a.pdf"), dir.join("a.pdf"));
        fs::write(dir.join("a.pdf"), b"1").unwrap();
        fs::write(dir.join("a (2).pdf"), b"1").unwrap();
        assert_eq!(free_path(&dir, "a.pdf"), dir.join("a (3).pdf"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn report_needs_confirmation_from_receiver() {
        assert!(report_accepted(200, r#"{"ok":true,"message":"Отчёт отправлен"}"#).is_ok());
        // обычная страница сайта вместо приёмника — не успех
        assert!(report_accepted(200, "<!doctype html><html>…").unwrap_err().contains("не настроен"));
        assert_eq!(report_accepted(403, r#"{"ok":false,"message":"Неверный ключ"}"#).unwrap_err(), "Сервер не принял отчёт: Неверный ключ");
    }

    #[test]
    fn files_reuse_id_for_same_path() {
        let files = Files::default();
        let a = files.add(PathBuf::from(r"C:\a.pdf"));
        let b = files.add(PathBuf::from(r"C:\b.pdf"));
        assert_eq!(files.add(PathBuf::from(r"C:\a.pdf")).id, a.id);
        assert_ne!(a.id, b.id);
    }

    #[test]
    fn recent_list_keeps_newest_first_without_duplicates() {
        let mut list = Vec::new();
        for i in 0..15 {
            bump(&mut list, PathBuf::from(format!(r"C:\Docs\{i}.pdf")));
        }
        assert_eq!(list.len(), RECENT_MAX);
        assert_eq!(list[0], PathBuf::from(r"C:\Docs\14.pdf"));
        bump(&mut list, PathBuf::from(r"c:\docs\10.PDF")); // тот же файл в другом регистре
        assert_eq!(list.len(), RECENT_MAX);
        assert_eq!(list[0], PathBuf::from(r"c:\docs\10.PDF"));
        assert_eq!(list.iter().filter(|p| p.to_string_lossy().to_lowercase().ends_with(r"\10.pdf")).count(), 1);
    }

    #[test]
    fn url_decode_handles_cyrillic_and_broken_escapes() {
        assert_eq!(url_decode("%D0%94%D0%BE%D0%B3%D0%BE%D0%B2%D0%BE%D1%80.pdf"), "Договор.pdf");
        assert_eq!(url_decode("100%25"), "100%");
        assert_eq!(url_decode("a%zz%"), "a%zz%");
    }

    #[test]
    fn report_has_login_computer_and_windows() {
        let r = report("x".repeat(5000), (0..20).map(|i| i.to_string()).collect());
        assert_eq!(r.message.chars().count(), 4000);
        assert_eq!(r.errors.len(), 10);
        assert!(!r.user.is_empty() && !r.computer.is_empty());
        assert!(r.os.starts_with(if cfg!(windows) { "Windows" } else { "macOS" }), "{}", r.os);
    }

    /// Отправка на тестовый приёмник: LUMEN_REPORT_TEST=http://127.0.0.1:порт cargo test -- --ignored
    #[test]
    #[ignore]
    fn report_reaches_test_server() {
        assert!(!REPORT_KEY.is_empty(), "соберите с LUMEN_REPORT_KEY");
        let url = std::env::var("LUMEN_REPORT_TEST").expect("адрес тестового приёмника");
        send_report(&format!("{url}/ok"), &report("Не сохраняется файл".into(), vec!["12:00 ошибка".into()])).unwrap();
        let err = send_report(&format!("{url}/deny"), &report("x".into(), vec![])).unwrap_err();
        assert_eq!(err, "Сервер не принял отчёт: Неверный ключ");
        let err = send_report("http://127.0.0.1:9/", &report("x".into(), vec![])).unwrap_err();
        assert!(err.starts_with("Нет связи"), "{err}");
    }
}
