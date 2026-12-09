<?php
// Приёмник отчётов «Сообщить об ошибке» из Lumen PDF: принимает JSON от программы и отправляет
// письмо в IT в оформлении программы. Положить на любой хостинг с PHP 7.4+ и работающей функцией mail().
// Программа обращается к адресу, записанному в src-tauri/src/lib.rs (REPORT_URL).

// ---------- Настройки ----------
// Адрес IT и ключ — в report-config.php рядом с этим файлом (образец — report-config.example.php).
// Ключ совпадает с тем, с которым собрана программа (scripts/report-key.txt). Отсекает случайные запросы
// и ботов, но не секрет: он зашит в программу.
if (!is_file(__DIR__ . '/report-config.php')) {
    http_response_code(500);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(['ok' => false, 'message' => 'Приёмник отчётов не настроен: нет report-config.php'], JSON_UNESCAPED_UNICODE);
    exit;
}
require __DIR__ . '/report-config.php';
// Не больше стольких писем в час с одного адреса — чтобы ящик IT не завалили.
const PER_HOUR = 20;

header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');

function reply(int $code, string $text) {
    http_response_code($code);
    echo json_encode(['ok' => $code === 200, 'message' => $text], JSON_UNESCAPED_UNICODE);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') reply(405, 'Только POST');
if (!hash_equals(REPORT_KEY, (string)($_SERVER['HTTP_X_REPORT_KEY'] ?? ''))) reply(403, 'Неверный ключ');

$raw = file_get_contents('php://input', false, null, 0, 64 * 1024);
$in = json_decode((string)$raw, true);
if (!is_array($in)) reply(400, 'Ожидается JSON');

// Строка без управляющих знаков (переводы строк — только там, где разрешено) и не длиннее $max.
function clean($v, int $max, bool $multiline = false): string {
    $s = is_scalar($v) ? (string)$v : '';
    $s = mb_convert_encoding($s, 'UTF-8', 'UTF-8');
    $s = str_replace("\r\n", "\n", $s);
    $s = preg_replace($multiline ? '/[^\P{C}\n\t]/u' : '/\p{C}/u', '', $s) ?? '';
    return mb_substr(trim($s), 0, $max);
}

$r = [
    'message'  => clean($in['message'] ?? '', 4000, true),
    'user'     => clean($in['user'] ?? '', 120),
    'computer' => clean($in['computer'] ?? '', 120),
    'os'       => clean($in['os'] ?? '', 120),
    'version'  => clean($in['version'] ?? '', 40),
    'errors'   => array_slice(array_map(fn($e) => clean($e, 400), is_array($in['errors'] ?? null) ? $in['errors'] : []), 0, 10),
];
if ($r['message'] === '' && !$r['errors']) reply(400, 'Пустой отчёт');
if ($r['user'] === '' || $r['computer'] === '') reply(400, 'Нет учётной записи или имени компьютера');

// ---------- Ограничение частоты ----------
$ip = $_SERVER['REMOTE_ADDR'] ?? 'unknown';
$stamp = sys_get_temp_dir() . '/lumen-pdf-report-' . md5($ip);
$recent = array_filter(array_map('intval', @file($stamp, FILE_IGNORE_NEW_LINES) ?: []), fn($t) => $t > time() - 3600);
if (count($recent) >= PER_HOUR) reply(429, 'Слишком много отчётов, попробуйте через час');
$recent[] = time();
@file_put_contents($stamp, implode("\n", $recent), LOCK_EX);

// ---------- Письмо ----------
$h = fn($s) => htmlspecialchars($s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
$when = (new DateTime('now', new DateTimeZone('Europe/Moscow')))->format('d.m.Y H:i');

$rows = '';
foreach (['Пользователь' => $r['user'], 'Компьютер' => $r['computer'], 'Windows' => $r['os'], 'Версия' => 'Lumen PDF ' . $r['version'], 'Время' => $when . ' МСК'] as $k => $v) {
    if ($v === '' || $v === 'Lumen PDF ') continue;
    $rows .= '<tr><td style="padding:6px 0;color:#7A8496;width:120px;vertical-align:top">' . $h($k) . '</td>'
           . '<td style="padding:6px 0;color:#1E2A3D;font-weight:600">' . $h($v) . '</td></tr>';
}
$message = $r['message'] !== '' ? nl2br($h($r['message'])) : '<span style="color:#7A8496">Без описания</span>';
$errors = '';
if ($r['errors']) {
    $items = implode('', array_map(fn($e) => '<div style="padding:6px 0;border-top:1px solid #DDE2EA">' . $h($e) . '</div>', $r['errors']));
    $errors = '<tr><td style="padding:0 28px 24px">'
            . '<div style="font:600 11px Arial,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#7A8496;margin-bottom:8px">Последние ошибки программы</div>'
            . '<div style="background:#F6E3E1;color:#B4443F;border-radius:12px;padding:6px 14px;font:12px/1.45 Consolas,monospace">' . $items . '</div>'
            . '</td></tr>';
}

$html = '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>'
. '<body style="margin:0;background:#EDF0F4;font:15px/1.5 \'Golos Text\',\'Segoe UI\',Arial,sans-serif;color:#1E2A3D">'
. '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDF0F4;padding:24px 12px"><tr><td align="center">'
. '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#F9FAFB;border-radius:22px;overflow:hidden;border:1px solid #DDE2EA">'
. '<tr><td style="background:#3550C8;padding:20px 28px">'
.   '<span style="display:inline-block;background:#FFC53D;color:#1F2E80;font:700 15px Georgia,serif;padding:6px 10px;border-radius:10px">&#10022;</span>'
.   '<span style="color:#fff;font:600 18px Georgia,\'Source Serif 4\',serif;margin-left:12px;vertical-align:middle">Ошибка в Lumen PDF</span>'
. '</td></tr>'
. '<tr><td style="padding:24px 28px 8px"><table role="presentation" cellpadding="0" cellspacing="0" style="font-size:14px">' . $rows . '</table></td></tr>'
. '<tr><td style="padding:8px 28px 24px">'
.   '<div style="font:600 11px Arial,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#7A8496;margin-bottom:8px">Что случилось</div>'
.   '<div style="background:#E2E7F5;border-radius:14px;padding:14px 16px;color:#1E2A3D">' . $message . '</div>'
. '</td></tr>'
. $errors
. '<tr><td style="padding:14px 28px;border-top:1px solid #DDE2EA;color:#7A8496;font-size:12px">Отправлено из программы кнопкой «Сообщить об ошибке». Отвечайте пользователю напрямую — обратного адреса у письма нет.</td></tr>'
. '</table></td></tr></table></body></html>';

$text = "Ошибка в Lumen PDF\n\nПользователь: {$r['user']}\nКомпьютер: {$r['computer']}\nWindows: {$r['os']}\nВерсия: Lumen PDF {$r['version']}\nВремя: $when МСК\n\nЧто случилось:\n"
      . ($r['message'] !== '' ? $r['message'] : 'Без описания')
      . ($r['errors'] ? "\n\nПоследние ошибки программы:\n" . implode("\n", $r['errors']) : '') . "\n";

$host = preg_replace('/[^a-z0-9.-]/i', '', $_SERVER['SERVER_NAME'] ?? 'localhost');
$enc = fn($s) => '=?UTF-8?B?' . base64_encode($s) . '?=';
$boundary = 'lumen' . bin2hex(random_bytes(12));
$headers = implode("\r\n", [
    'From: ' . $enc('Lumen PDF') . " <noreply@$host>",
    'MIME-Version: 1.0',
    "Content-Type: multipart/alternative; boundary=\"$boundary\"",
    'X-Mailer: Lumen PDF report',
]);
$body = "--$boundary\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n"
      . chunk_split(base64_encode($text))
      . "--$boundary\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n"
      . chunk_split(base64_encode($html))
      . "--$boundary--\r\n";
$subject = $enc("Lumen PDF: ошибка — {$r['user']}, {$r['computer']}");

// -f задаёт адрес возврата; часть хостингов его запрещает — тогда без него
$sent = mail(REPORT_TO, $subject, $body, $headers, "-fnoreply@$host") || mail(REPORT_TO, $subject, $body, $headers);
if (!$sent) reply(502, 'Сервер не смог отправить письмо');
reply(200, 'Отчёт отправлен');
