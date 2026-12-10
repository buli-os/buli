//! The in-app browser of the side panel: a native webview laid over the panel's page area.
//! A real browser view, unlike an iframe: pages that refuse to be framed (`X-Frame-Options`,
//! CSP `frame-ancestors`) show, and back / forward follow every navigation. The web UI keeps it
//! where its placeholder is (`browser_bounds`), hides it when the tab is not shown, and closes it
//! with the tab.

use serde_json::json;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewBuilder, WebviewUrl};

fn view(app: &AppHandle, label: &str) -> Result<Webview, String> {
    app.get_webview(label).ok_or_else(|| format!("No browser view {label}"))
}

fn parse(url: &str) -> Result<Url, String> {
    let u = Url::parse(url).map_err(|e| e.to_string())?;
    match u.scheme() {
        "http" | "https" => Ok(u),
        s => Err(format!("Only http and https pages open here, not {s}:")),
    }
}

/// Opens `url` in the view `label`, creating it at the given place (logical pixels of the window).
#[tauri::command]
pub async fn browser_open(app: AppHandle, label: String, url: String, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    let url = parse(&url)?;
    if let Some(v) = app.get_webview(&label) {
        return v.navigate(url).map_err(|e| e.to_string());
    }
    let window = app.get_window("main").ok_or("No main window")?;
    let (a1, l1) = (app.clone(), label.clone());
    let (a2, l2) = (app.clone(), label.clone());
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
        .on_page_load(move |_, p| {
            let event = match p.event() {
                PageLoadEvent::Started => "start",
                PageLoadEvent::Finished => "load",
            };
            let _ = a1.emit("browser", json!({ "label": l1, "event": event, "url": p.url().as_str() }));
        })
        .on_document_title_changed(move |_, title| {
            let _ = a2.emit("browser", json!({ "label": l2, "event": "title", "title": title }));
        });
    window
        .add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(width.max(1.0), height.max(1.0)))
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Where the view goes, and whether it shows (hidden while its tab is not on screen or covered).
#[tauri::command]
pub fn browser_bounds(app: AppHandle, label: String, x: f64, y: f64, width: f64, height: f64, visible: bool) -> Result<(), String> {
    let v = view(&app, &label)?;
    if !visible {
        return v.hide().map_err(|e| e.to_string());
    }
    v.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
    v.set_size(LogicalSize::new(width.max(1.0), height.max(1.0))).map_err(|e| e.to_string())?;
    v.show().map_err(|e| e.to_string())
}

/// Back (-1) or forward (1) in the view's own history.
#[tauri::command]
pub fn browser_go(app: AppHandle, label: String, delta: i32) -> Result<(), String> {
    view(&app, &label)?.eval(format!("history.go({delta})")).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn browser_reload(app: AppHandle, label: String) -> Result<(), String> {
    view(&app, &label)?.reload().map_err(|e| e.to_string())
}

/// The page shown now (it changes without a load in single-page apps).
#[tauri::command]
pub fn browser_url(app: AppHandle, label: String) -> Result<String, String> {
    view(&app, &label)?.url().map(|u| u.to_string()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn browser_close(app: AppHandle, label: String) -> Result<(), String> {
    match app.get_webview(&label) {
        Some(v) => v.close().map_err(|e| e.to_string()),
        None => Ok(()),
    }
}
