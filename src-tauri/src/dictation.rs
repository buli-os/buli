//! Bridge to the in-process Swift dictation engine (`swift/Dictation.swift`).
//! Results are forwarded to the webview as `dictation` events.

use std::ffi::{CStr, CString, c_char};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter};

static APP: OnceLock<AppHandle> = OnceLock::new();

unsafe extern "C" {
    fn buli_dictation_start(locale: *const c_char, callback: extern "C" fn(*const c_char));
    fn buli_dictation_stop(commit: bool);
}

pub fn init(app: AppHandle) {
    let _ = APP.set(app);
}

/// Called by Swift (on the main queue) with one JSON event per call.
extern "C" fn on_event(json: *const c_char) {
    if json.is_null() {
        return;
    }
    let text = unsafe { CStr::from_ptr(json) }.to_string_lossy();
    let (Some(app), Ok(payload)) = (APP.get(), serde_json::from_str::<serde_json::Value>(&text)) else {
        return;
    };
    let _ = app.emit("dictation", payload);
}

#[tauri::command]
pub fn dictation_start(locale: Option<String>) -> Result<(), String> {
    let locale = locale.filter(|l| !l.is_empty()).and_then(|l| CString::new(l).ok());
    unsafe { buli_dictation_start(locale.as_ref().map_or(std::ptr::null(), |l| l.as_ptr()), on_event) };
    Ok(())
}

#[tauri::command]
pub fn dictation_stop(commit: bool) -> Result<(), String> {
    unsafe { buli_dictation_stop(commit) };
    Ok(())
}
