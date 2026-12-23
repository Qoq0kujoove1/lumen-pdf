# Русские подписи pdf.js: всплывающие подсказки и подписи для экранного диктора у пометок на странице.
# Чего здесь нет, pdf.js показывает по-английски из встроенного словаря.

pdfjs-page-landmark =
    .aria-label = Страница { $page }
pdfjs-text-annotation-type =
    .alt = [Пометка: { $type }]
pdfjs-annotation-date-time-string = { DATETIME($dateObj, dateStyle: "short", timeStyle: "medium") }

pdfjs-free-text2 =
    .aria-label = Надпись
    .default-content = Начните печатать…
pdfjs-editor-highlight-editor =
    .aria-label = Маркер
pdfjs-editor-ink-editor =
    .aria-label = Рисунок
pdfjs-editor-stamp-editor =
    .aria-label = Картинка
pdfjs-editor-signature-editor1 =
    .aria-description = Подпись: { $description }

pdfjs-editor-remove-ink-button =
    .title = Удалить рисунок
pdfjs-editor-remove-freetext-button =
    .title = Удалить надпись
pdfjs-editor-remove-stamp-button =
    .title = Удалить картинку
pdfjs-editor-remove-highlight-button =
    .title = Удалить маркер
pdfjs-editor-remove-signature-button =
    .title = Удалить подпись

pdfjs-editor-color-picker-free-text-input =
    .title = Цвет текста
pdfjs-editor-color-picker-ink-input =
    .title = Цвет рисунка
pdfjs-editor-colorpicker-button =
    .title = Сменить цвет
pdfjs-editor-colorpicker-dropdown =
    .aria-label = Выбор цвета
pdfjs-editor-colorpicker-yellow =
    .title = Жёлтый
pdfjs-editor-colorpicker-green =
    .title = Зелёный
pdfjs-editor-colorpicker-blue =
    .title = Голубой
pdfjs-editor-colorpicker-pink =
    .title = Розовый
pdfjs-editor-colorpicker-red =
    .title = Красный
pdfjs-editor-highlight-colorpicker-label = Цвет маркера

pdfjs-editor-alt-text-button =
    .aria-label = Описание картинки
pdfjs-editor-alt-text-button-label = Описание
pdfjs-editor-alt-text-edit-button =
    .aria-label = Изменить описание картинки
pdfjs-editor-alt-text-decorative-tooltip = Отмечена как украшение
pdfjs-editor-new-alt-text-added-button =
    .aria-label = Описание добавлено
pdfjs-editor-new-alt-text-added-button-label = Описание добавлено
pdfjs-editor-new-alt-text-missing-button =
    .aria-label = Нет описания
pdfjs-editor-new-alt-text-missing-button-label = Нет описания
pdfjs-editor-new-alt-text-to-review-button =
    .aria-label = Проверить описание
pdfjs-editor-new-alt-text-to-review-button-label = Проверить описание
pdfjs-editor-new-alt-text-generated-alt-text-with-disclaimer = Создано автоматически: { $generatedAltText }

pdfjs-editor-resizer-top-left =
    .aria-label = Левый верхний угол — изменить размер
pdfjs-editor-resizer-top-middle =
    .aria-label = Сверху посередине — изменить размер
pdfjs-editor-resizer-top-right =
    .aria-label = Правый верхний угол — изменить размер
pdfjs-editor-resizer-middle-right =
    .aria-label = Справа посередине — изменить размер
pdfjs-editor-resizer-bottom-right =
    .aria-label = Правый нижний угол — изменить размер
pdfjs-editor-resizer-bottom-middle =
    .aria-label = Снизу посередине — изменить размер
pdfjs-editor-resizer-bottom-left =
    .aria-label = Левый нижний угол — изменить размер
pdfjs-editor-resizer-middle-left =
    .aria-label = Слева посередине — изменить размер

pdfjs-highlight-floating-button1 =
    .title = Выделить маркером
    .aria-label = Выделить маркером
pdfjs-highlight-floating-button-label = Маркер
pdfjs-comment-floating-button =
    .title = Комментарий
    .aria-label = Комментарий
pdfjs-comment-floating-button-label = Комментарий
pdfjs-editor-add-comment-button =
    .title = Добавить комментарий
pdfjs-show-comment-button =
    .title = Показать комментарий

pdfjs-editor-highlight-added-alert = Маркер добавлен
pdfjs-editor-freetext-added-alert = Надпись добавлена
pdfjs-editor-ink-added-alert = Рисунок добавлен
pdfjs-editor-stamp-added-alert = Картинка добавлена
pdfjs-editor-signature-added-alert = Подпись добавлена

pdfjs-editor-undo-bar-message-highlight = Маркер удалён
pdfjs-editor-undo-bar-message-freetext = Надпись удалена
pdfjs-editor-undo-bar-message-ink = Рисунок удалён
pdfjs-editor-undo-bar-message-stamp = Картинка удалена
pdfjs-editor-undo-bar-message-signature = Подпись удалена
pdfjs-editor-undo-bar-message-comment = Комментарий удалён
pdfjs-editor-undo-bar-undo-button =
    .title = Вернуть
pdfjs-editor-undo-bar-undo-button-label = Вернуть
pdfjs-editor-undo-bar-close-button =
    .title = Закрыть
pdfjs-editor-undo-bar-close-button-label = Закрыть

pdfjs-find-reached-top = Достигнуто начало документа, поиск продолжен с конца
pdfjs-find-reached-bottom = Достигнут конец документа, поиск продолжен с начала
pdfjs-find-not-found = Фраза не найдена
pdfjs-rendering-error = Не удалось показать страницу.
