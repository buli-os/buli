// Prevents an extra console window on Windows in release; harmless on macOS.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod browser;
mod daemon;
mod dictation;

use tauri::menu::{Menu, MenuItem, MenuItemKind};
use tauri::Manager;

/// The standard menu, except Undo and Redo. The native ones take ⌘Z before the page sees it and
/// only know what was typed into a field, not what the code editor did (a deleted line, a
/// replaced selection). Ours hand the key to the page, which undoes in whatever has the focus.
fn menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    for item in menu.items()? {
        let MenuItemKind::Submenu(sub) = item else { continue };
        let natives: Vec<_> = sub.items()?.into_iter().filter(|i| matches!(i, MenuItemKind::Predefined(p) if matches!(p.text().as_deref(), Ok("Undo" | "Redo")))).collect();
        if natives.is_empty() {
            continue;
        }
        for n in &natives {
            sub.remove(n)?;
        }
        sub.insert(&MenuItem::with_id(app, "edit-undo", "Undo", true, Some("CmdOrCtrl+Z"))?, 0)?;
        sub.insert(&MenuItem::with_id(app, "edit-redo", "Redo", true, Some("CmdOrCtrl+Shift+Z"))?, 1)?;
    }
    Ok(menu)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .menu(menu)
        .on_menu_event(|app, event| {
            let kind = match event.id().as_ref() {
                "edit-undo" => "undo",
                "edit-redo" => "redo",
                _ => return,
            };
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.eval(format!("window.__buliEdit && window.__buliEdit('{kind}')"));
            }
        })
        .setup(|app| {
            dictation::init(app.handle().clone());
            // Warm the daemon up so the first `daemon_info` call answers quickly.
            std::thread::spawn(|| {
                if let Err(e) = daemon::ensure() {
                    eprintln!("buli-daemon: {e}");
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            daemon::daemon_info,
            dictation::dictation_start,
            dictation::dictation_stop,
            browser::browser_open,
            browser::browser_bounds,
            browser::browser_go,
            browser::browser_reload,
            browser::browser_url,
            browser::browser_close
        ])
        // The daemon is deliberately left running when the app quits.
        .run(tauri::generate_context!())
        .expect("error while running Buli");
}
