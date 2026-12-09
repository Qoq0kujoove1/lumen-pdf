// Без лишнего окна консоли в релизе.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    lumen_pdf_lib::run();
}
