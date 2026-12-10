//! iOS simulators. Devices are listed, booted and shut down with `xcrun simctl`; the screen and
//! the input of a booted device go through `buli-sim`, one bridge process per connected device
//! (see `native/buli-sim.m`). A device is held by one session at a time (`sim_claims`), and the
//! user and Claude drive it through the same path, so each sees what the other does.

use crate::util::{now_ms, str_of};
use crate::{Core, Buli};
use anyhow::{anyhow, bail, Context, Result};
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket};
use parking_lot::{Mutex, RwLock};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, oneshot, watch, OwnedMutexGuard};

/// Longest edge of the screenshots Claude receives. Its tools take coordinates in pixels of that image.
pub const SHOT_MAX_EDGE: u32 = 1568;
/// What the socket answers when the session's device is not booted.
const NOT_RUNNING: &str = "The simulator is not running.";
const NO_XCODE: &str = "Xcode was not found on this Mac. Install Xcode and at least one iOS simulator, then check again.";

#[derive(Clone, Default)]
pub struct SimConfig {
    /// The bridge binary. `None`: the one next to the daemon, or the one built with it.
    pub bridge: Option<PathBuf>,
    /// Replaces `xcrun simctl` (tests use a scripted stand-in).
    pub simctl: Option<PathBuf>,
    /// Extra environment for the bridge and simctl.
    pub env: Vec<(String, String)>,
}

impl SimConfig {
    pub fn from_env() -> Self {
        let path = |k: &str| std::env::var(k).ok().filter(|s| !s.is_empty()).map(PathBuf::from);
        SimConfig { bridge: path("BULI_SIM_BIN"), simctl: path("BULI_SIMCTL_BIN"), env: vec![] }
    }
}

#[derive(Clone, PartialEq, Debug)]
enum Phase {
    Starting,
    Ready,
    /// The bridge could not start: message, code.
    Failed(String, String),
    Stopped,
    /// The session let go of the device: the bridge is being closed on purpose.
    Released,
}

pub struct Shot {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

/// One running `buli-sim` process.
pub struct Bridge {
    pub udid: String,
    pub session_id: String,
    pub name: String,
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    phase: watch::Sender<Phase>,
    frame: watch::Sender<Bytes>,
    events: broadcast::Sender<Value>,
    /// Pixel size of the device screen.
    size: Mutex<(u32, u32)>,
    shots: Mutex<HashMap<u32, oneshot::Sender<Shot>>>,
    next_shot: AtomicU32,
    /// Size of the last screenshot Claude was given: its coordinates are pixels of that image.
    seen: Mutex<Option<(u32, u32)>>,
    /// Held from touch down to touch up, so a gesture of the user and one of Claude never interleave.
    gesture: Arc<tokio::sync::Mutex<()>>,
    viewers: AtomicUsize,
}

impl Bridge {
    fn send(&self, cmd: Value) -> Result<()> {
        let mut stdin = self.stdin.lock();
        stdin.write_all(cmd.to_string().as_bytes()).and_then(|_| stdin.write_all(b"\n")).and_then(|_| stdin.flush()).map_err(|_| anyhow!(NOT_RUNNING))
    }

    pub fn size(&self) -> (u32, u32) {
        *self.size.lock()
    }

    fn touch(&self, phase: &str, x: f64, y: f64) -> Result<()> {
        self.send(json!({ "t": "touch", "phase": phase, "x": x.clamp(0.0, 1.0), "y": y.clamp(0.0, 1.0) }))
    }

    fn key(&self, usage: u32, down: bool) -> Result<()> {
        self.send(json!({ "t": "key", "usage": usage, "down": down }))
    }

    async fn shot(&self, max_edge: u32, format: &str) -> Result<Shot> {
        let id = self.next_shot.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.shots.lock().insert(id, tx);
        self.send(json!({ "t": "shot", "id": id, "maxEdge": max_edge, "format": format }))?;
        let shot = tokio::time::timeout(Duration::from_secs(8), rx).await;
        self.shots.lock().remove(&id);
        match shot {
            Ok(Ok(s)) if !s.data.is_empty() => Ok(s),
            _ => bail!("The simulator did not return a screenshot."),
        }
    }

    fn stop(&self) {
        let _ = self.child.lock().kill();
    }

    /// Close the bridge because its session let go of the device. Panels are told so, rather
    /// than left to conclude that the device stopped.
    fn release(&self) {
        self.phase.send_replace(Phase::Released);
        let _ = self.events.send(json!({ "e": "released" }));
        self.stop();
    }

    fn set_streaming(&self) {
        let _ = self.send(json!({ "t": "stream", "on": self.viewers.load(Ordering::Relaxed) > 0 }));
    }

    fn ready_event(&self) -> Value {
        let (w, h) = self.size();
        json!({ "e": "ready", "udid": self.udid, "name": self.name, "w": w, "h": h })
    }
}

pub struct SimManager {
    cfg: RwLock<SimConfig>,
    bridges: Mutex<HashMap<String, Arc<Bridge>>>,
    /// One attach at a time, so two callers never start two bridges for a device.
    attaching: tokio::sync::Mutex<()>,
    /// Set when a bridge reported that this Xcode is not supported; a recheck clears it.
    unsupported: Mutex<Option<String>>,
    status: Mutex<Option<(i64, Value)>>,
}

impl Default for SimManager {
    fn default() -> Self {
        SimManager { cfg: RwLock::new(SimConfig::from_env()), bridges: Mutex::default(), attaching: tokio::sync::Mutex::new(()), unsupported: Mutex::default(), status: Mutex::default() }
    }
}

impl SimManager {
    pub fn configure(&self, cfg: SimConfig) {
        *self.cfg.write() = cfg;
        *self.status.lock() = None;
    }

    pub fn stop_all(&self) {
        for (_, b) in self.bridges.lock().drain() {
            b.stop();
        }
    }

    fn bridge_for(&self, udid: &str) -> Option<Arc<Bridge>> {
        self.bridges.lock().get(udid).cloned()
    }

    fn bridge_path(&self) -> Option<PathBuf> {
        if let Some(p) = self.cfg.read().bridge.clone() {
            return p.exists().then_some(p);
        }
        let beside = std::env::current_exe().ok().and_then(|e| e.parent().map(|d| d.join("buli-sim")));
        let built = option_env!("BULI_SIM_BUILT").map(PathBuf::from);
        beside.into_iter().chain(built).find(|p| p.exists())
    }
}

fn developer_dir() -> Option<String> {
    let out = Command::new("/usr/bin/xcode-select").arg("-p").output().ok()?;
    let dir = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !dir.is_empty() && std::path::Path::new(&dir).join("usr/bin/simctl").exists()).then_some(dir)
}

fn xcode_version() -> Option<String> {
    let out = Command::new("/usr/bin/xcodebuild").arg("-version").output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let name = lines.next()?.trim().to_string();
    let build = lines.next().map(|l| l.trim().trim_start_matches("Build version ").to_string());
    (!name.is_empty()).then(|| match build {
        Some(b) if !b.is_empty() => format!("{name} ({b})"),
        _ => name,
    })
}

/// `com.apple.CoreSimulator.SimRuntime.iOS-27-2` → `iOS 27.2`. `None` for other platforms.
fn ios_runtime(key: &str) -> Option<String> {
    let tail = key.rsplit('.').next()?;
    let version = tail.strip_prefix("iOS-")?;
    Some(format!("iOS {}", version.replace('-', ".")))
}

fn version_key(runtime: &str) -> Vec<u32> {
    runtime.trim_start_matches("iOS ").split('.').filter_map(|p| p.parse().ok()).collect()
}

/// The iOS devices of `simctl list devices --json`: running ones first, then the newest runtime.
pub fn parse_devices(list: &Value) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for (key, devices) in list["devices"].as_object().into_iter().flatten() {
        let Some(runtime) = ios_runtime(key) else { continue };
        for d in devices.as_array().into_iter().flatten() {
            if d["isAvailable"] == false {
                continue;
            }
            let (Some(udid), Some(name)) = (d["udid"].as_str(), d["name"].as_str()) else { continue };
            let state = d["state"].as_str().unwrap_or("Shutdown").to_ascii_lowercase();
            out.push(json!({ "udid": udid, "name": name, "runtime": runtime, "state": state }));
        }
    }
    out.sort_by(|a, b| {
        let running = |d: &Value| d["state"] != "shutdown";
        running(b).cmp(&running(a)).then_with(|| version_key(b["runtime"].as_str().unwrap_or("")).cmp(&version_key(a["runtime"].as_str().unwrap_or(""))))
    });
    out
}

/// Size of the screenshot Claude gets for a screen of `w`×`h` pixels (same rule as the bridge).
pub fn shot_size(w: u32, h: u32) -> (u32, u32) {
    let longest = w.max(h);
    if longest <= SHOT_MAX_EDGE || longest == 0 {
        return (w, h);
    }
    let scale = SHOT_MAX_EDGE as f64 / longest as f64;
    ((w as f64 * scale).round() as u32, (h as f64 * scale).round() as u32)
}

#[derive(Debug, PartialEq)]
pub enum TypeStep {
    /// A key of the US layout, by HID usage, with or without Shift and Option.
    Key { usage: u32, shift: bool, option: bool },
    /// Text the US layout cannot produce (emoji, other scripts): it goes through the device pasteboard.
    Paste(String),
}

const KEY_SHIFT: u32 = 0xE1;
const KEY_OPTION: u32 = 0xE2;
const KEY_COMMAND: u32 = 0xE3;
const KEY_V: u32 = 0x19;

fn us_key(c: char) -> Option<(u32, bool)> {
    const PLAIN: &str = "-=[]\\";
    const SHIFTED_DIGITS: &str = "!@#$%^&*(";
    Some(match c {
        'a'..='z' => (4 + (c as u32 - 'a' as u32), false),
        'A'..='Z' => (4 + (c as u32 - 'A' as u32), true),
        '1'..='9' => (30 + (c as u32 - '1' as u32), false),
        '0' => (39, false),
        ')' => (39, true),
        '\n' | '\r' => (40, false),
        '\t' => (43, false),
        ' ' => (44, false),
        ';' => (51, false),
        ':' => (51, true),
        '\'' => (52, false),
        '"' => (52, true),
        '`' => (53, false),
        '~' => (53, true),
        ',' => (54, false),
        '<' => (54, true),
        '.' => (55, false),
        '>' => (55, true),
        '/' => (56, false),
        '?' => (56, true),
        '_' => (45, true),
        '+' => (46, true),
        '{' => (47, true),
        '}' => (48, true),
        '|' => (49, true),
        _ => {
            if let Some(i) = PLAIN.find(c) {
                (45 + i as u32, false)
            } else if let Some(i) = SHIFTED_DIGITS.find(c) {
                (30 + i as u32, true)
            } else {
                return None;
            }
        }
    })
}

/// Accents the US layout types with a dead key: Option and a key, then the letter.
/// Each entry: the dead key's usage, the plain letters, the accented ones.
const DEAD_KEYS: &[(u32, &str, &str)] = &[
    (8, "aeiouAEIOU", "áéíóúÁÉÍÓÚ"),   // Option-e: acute
    (53, "aeiouAEIOU", "àèìòùÀÈÌÒÙ"),  // Option-`: grave
    (12, "aeiouAEIOU", "âêîôûÂÊÎÔÛ"),  // Option-i: circumflex
    (24, "aeiouyAEIOU", "äëïöüÿÄËÏÖÜ"), // Option-u: diaeresis
    (17, "anoANO", "ãñõÃÑÕ"),          // Option-n: tilde
];

/// Characters the US layout types with Option held: the key they sit on, as a plain character.
const OPTION_KEYS: &[(char, char)] = &[
    ('ç', 'c'), ('Ç', 'C'), ('ß', 's'), ('œ', 'q'), ('Œ', 'Q'), ('æ', '\''), ('Æ', '"'), ('å', 'a'), ('Å', 'A'), ('ø', 'o'), ('Ø', 'O'),
    ('¡', '1'), ('¿', '?'), ('€', '@'), ('£', '3'), ('«', '\\'), ('»', '|'), ('…', ';'), ('–', '-'), ('—', '_'),
    ('“', '['), ('”', '{'), ('‘', ']'), ('’', '}'), ('°', '*'), ('•', '8'), ('©', 'g'), ('®', 'r'), ('™', '2'),
];

/// The key strokes that type `c`, when the US layout can: one stroke, or a dead key and a letter.
fn strokes(c: char) -> Option<Vec<TypeStep>> {
    if let Some((usage, shift)) = us_key(c) {
        return Some(vec![TypeStep::Key { usage, shift, option: false }]);
    }
    if let Some((_, key)) = OPTION_KEYS.iter().find(|(with_option, _)| *with_option == c) {
        let (usage, shift) = us_key(*key)?;
        return Some(vec![TypeStep::Key { usage, shift, option: true }]);
    }
    for (dead, plain, accented) in DEAD_KEYS {
        if let Some(i) = accented.chars().position(|a| a == c) {
            let (usage, shift) = us_key(plain.chars().nth(i)?)?;
            return Some(vec![TypeStep::Key { usage: *dead, shift: false, option: true }, TypeStep::Key { usage, shift, option: false }]);
        }
    }
    None
}

/// How to type `text`: key strokes wherever the US layout has them — accents included, as on a
/// Mac keyboard — and the pasteboard for the rest. Pasting is the last resort: iOS adds a space
/// around what is pasted next to a word, which would split "é" from the word it is in.
pub fn plan_typing(text: &str) -> Vec<TypeStep> {
    let mut out: Vec<TypeStep> = Vec::new();
    for c in text.chars() {
        match strokes(c) {
            Some(keys) => out.extend(keys),
            None => match out.last_mut() {
                Some(TypeStep::Paste(s)) => s.push(c),
                _ => out.push(TypeStep::Paste(c.to_string())),
            },
        }
    }
    out
}

/// Keys the UI and `sim_press` name: HID usage, or `None` for the Home button.
pub fn named_key(name: &str) -> Option<Option<u32>> {
    Some(match name.to_ascii_lowercase().as_str() {
        "home" => None,
        "enter" | "return" => Some(40),
        "escape" | "esc" => Some(41),
        "backspace" | "delete" => Some(42),
        "tab" => Some(43),
        "space" => Some(44),
        "right" => Some(79),
        "left" => Some(80),
        "down" => Some(81),
        "up" => Some(82),
        _ => return None,
    })
}

pub fn base64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

fn read_loop(buli: Core, b: Arc<Bridge>, mut out: impl Read) {
    let mut head = [0u8; 5];
    loop {
        if out.read_exact(&mut head).is_err() {
            break;
        }
        let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
        if len > 96 * 1024 * 1024 {
            break;
        }
        let mut body = vec![0u8; len];
        if out.read_exact(&mut body).is_err() {
            break;
        }
        match head[0] {
            b'J' => {
                b.frame.send_replace(Bytes::from(body));
            }
            b'S' if len >= 12 => {
                let n = |i: usize| u32::from_be_bytes([body[i], body[i + 1], body[i + 2], body[i + 3]]);
                if let Some(tx) = b.shots.lock().remove(&n(0)) {
                    let _ = tx.send(Shot { width: n(4), height: n(8), data: body[12..].to_vec() });
                }
            }
            b'E' => {
                if let Ok(v) = serde_json::from_slice::<Value>(&body) {
                    on_event(&buli, &b, v);
                }
            }
            _ => {}
        }
    }
    let _ = b.child.lock().wait();
    buli.sims.bridges.lock().retain(|_, x| !Arc::ptr_eq(x, &b));
    let was = b.phase.borrow().clone();
    if matches!(was, Phase::Starting | Phase::Ready) {
        b.phase.send_replace(Phase::Stopped);
        let _ = b.events.send(json!({ "e": "stopped" }));
    }
    buli.changed();
}

fn on_event(buli: &Core, b: &Arc<Bridge>, v: Value) {
    let size = |v: &Value| (v["w"].as_u64().unwrap_or(0) as u32, v["h"].as_u64().unwrap_or(0) as u32);
    match v["e"].as_str().unwrap_or("") {
        "ready" => {
            *b.size.lock() = size(&v);
            *buli.sims.unsupported.lock() = None;
            b.phase.send_replace(Phase::Ready);
            let _ = b.events.send(b.ready_event());
        }
        "geometry" => {
            *b.size.lock() = size(&v);
            let _ = b.events.send(v);
        }
        "error" => {
            let message = v["message"].as_str().unwrap_or("The simulator bridge failed.").to_string();
            let code = v["code"].as_str().unwrap_or("").to_string();
            if code == "unsupported" {
                *buli.sims.unsupported.lock() = Some(message.clone());
                *buli.sims.status.lock() = None;
            }
            b.phase.send_replace(Phase::Failed(message, code));
            let _ = b.events.send(v);
        }
        "stopped" => {
            b.phase.send_replace(Phase::Stopped);
            let _ = b.events.send(v);
        }
        _ => {}
    }
}

async fn wait_ready(b: &Arc<Bridge>) -> Result<()> {
    let mut rx = b.phase.subscribe();
    let phase = tokio::time::timeout(Duration::from_secs(30), rx.wait_for(|p| *p != Phase::Starting)).await.map(|r| r.map(|p| p.clone()));
    match phase {
        Ok(Ok(Phase::Ready)) => Ok(()),
        Ok(Ok(Phase::Failed(message, _))) => bail!(message),
        Ok(_) => bail!(NOT_RUNNING),
        Err(_) => {
            b.stop();
            bail!("The simulator took too long to answer.")
        }
    }
}

impl Buli {
    // ------------------------------------------------------------------ availability

    /// Whether this Mac can drive simulators, with a reason to show when it cannot.
    pub fn sim_status(&self, recheck: bool) -> Value {
        if recheck {
            *self.sims.unsupported.lock() = None;
            *self.sims.status.lock() = None;
        }
        if let Some((at, v)) = self.sims.status.lock().clone() {
            if now_ms() - at < 30_000 {
                return v;
            }
        }
        let unavailable = |reason: &str, detail: Option<String>| json!({ "available": false, "reason": reason, "detail": detail });
        let simctl = self.sims.cfg.read().simctl.clone();
        let no_xcode = match &simctl {
            Some(p) => !p.exists(),
            None => developer_dir().is_none(),
        };
        let v = if no_xcode {
            unavailable(NO_XCODE, None)
        } else if self.sims.bridge_path().is_none() {
            unavailable("The simulator bridge is missing from this build of Buli.", None)
        } else if let Some(missing) = self.sims.unsupported.lock().clone() {
            let xcode = if simctl.is_none() { xcode_version() } else { None };
            unavailable("This version of Xcode is not supported yet. The rest of Buli is not affected.", Some([xcode, Some(missing)].into_iter().flatten().collect::<Vec<_>>().join("\n")))
        } else {
            json!({ "available": true })
        };
        *self.sims.status.lock() = Some((now_ms(), v.clone()));
        v
    }

    fn sim_require_available(&self) -> Result<()> {
        let s = self.sim_status(false);
        if s["available"] != true {
            bail!(s["reason"].as_str().unwrap_or(NO_XCODE).to_string());
        }
        Ok(())
    }

    /// Simulator tools exist for Development sessions on a Mac that can drive simulators.
    pub fn sim_tools_enabled(&self, session: &Value) -> bool {
        session["spaceKind"] == "dev" && self.sim_status(false)["available"] == true
    }

    // ------------------------------------------------------------------ simctl

    async fn simctl(&self, args: &[&str], stdin: Option<&str>, secs: u64) -> Result<String> {
        let cfg = self.sims.cfg.read().clone();
        let mut cmd = match &cfg.simctl {
            Some(p) => tokio::process::Command::new(p),
            None => {
                let mut c = tokio::process::Command::new("/usr/bin/xcrun");
                c.arg("simctl");
                c
            }
        };
        cmd.args(args).envs(cfg.env.iter().cloned()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        cmd.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() });
        let mut child = cmd.spawn().context("simctl could not start")?;
        if let (Some(text), Some(mut pipe)) = (stdin, child.stdin.take()) {
            use tokio::io::AsyncWriteExt;
            let _ = pipe.write_all(text.as_bytes()).await;
        }
        let out = tokio::time::timeout(Duration::from_secs(secs), child.wait_with_output()).await.map_err(|_| anyhow!("The simulator did not answer in time."))??;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            bail!(err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("simctl failed").trim().to_string());
        }
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    }

    /// iOS devices, each with the session that holds it.
    pub async fn sim_list(&self) -> Result<Vec<Value>> {
        self.sim_require_available()?;
        let raw = self.simctl(&["list", "devices", "--json"], None, 20).await?;
        let mut devices = parse_devices(&serde_json::from_str(&raw).context("simctl returned an unreadable device list")?);
        let claims = self.sim_claims()?;
        for d in devices.iter_mut() {
            if let Some(c) = claims.iter().find(|c| c["udid"] == d["udid"]) {
                d["heldBy"] = json!({ "sessionId": c["sessionId"], "title": c["sessionTitle"] });
            }
        }
        Ok(devices)
    }

    // ------------------------------------------------------------------ claims

    pub fn sim_claims(&self) -> Result<Vec<Value>> {
        self.store.rows(
            "SELECT c.udid, c.session_id, c.name, c.runtime, c.claimed_at, s.title AS session_title FROM sim_claims c JOIN sessions s ON s.id = c.session_id ORDER BY c.claimed_at",
            &[],
        )
    }

    fn sim_claim(&self, session_id: &str) -> Result<Option<Value>> {
        self.store.row("SELECT udid, session_id, name, runtime FROM sim_claims WHERE session_id = ?", &[json!(session_id)])
    }

    /// What the panel of a session needs to start: availability, devices, and the device to propose.
    pub async fn sim_devices(&self, session_id: &str) -> Result<Value> {
        let s = self.session(session_id)?;
        let devices = self.sim_list().await?;
        let mine = self.sim_claim(session_id)?;
        let last = self.store.setting(&format!("sim.last.{}", s["projectId"].as_str().unwrap_or(""))).and_then(|v| v.as_str().map(str::to_string));
        let free = |d: &&Value| d["heldBy"].is_null();
        let running = |d: &&Value| d["state"] == "booted";
        let is_last = |d: &&Value| last.as_deref() == d["udid"].as_str();
        let suggested = devices
            .iter()
            .find(|d| running(d) && free(d) && is_last(d))
            .or_else(|| devices.iter().find(|d| running(d) && free(d)))
            .or_else(|| devices.iter().find(|d| free(d) && is_last(d)));
        // Nothing free is running: say who holds the running device rather than nothing.
        let blocked = if suggested.is_none() { devices.iter().find(|d| running(d) && !free(d)) } else { None };
        Ok(json!({ "devices": devices, "current": mine.map(|m| m["udid"].clone()), "suggested": suggested.map(|d| d["udid"].clone()), "blocked": blocked.map(|d| d["udid"].clone()) }))
    }

    /// Give a device to a session: boot it if needed and start its bridge.
    pub async fn sim_connect(self: &Core, session_id: &str, udid: &str) -> Result<Value> {
        let s = self.session(session_id)?;
        if s["spaceKind"] != "dev" {
            bail!("Simulators are available in Development spaces only.");
        }
        if !s["archivedAt"].is_null() {
            bail!("This session is archived.");
        }
        let devices = self.sim_list().await?;
        let d = devices.iter().find(|d| d["udid"] == udid).cloned().ok_or_else(|| anyhow!("This simulator no longer exists."))?;
        let name = d["name"].as_str().unwrap_or("Simulator").to_string();
        if let Some(holder) = d.get("heldBy").filter(|h| !h.is_null() && h["sessionId"] != session_id) {
            bail!("{name} is in use by “{}”. Choose another device, or disconnect it there.", holder["title"].as_str().unwrap_or("another session"));
        }
        // A session drives one device.
        if self.sim_claim(session_id)?.is_some_and(|c| c["udid"] != udid) {
            self.sim_release(session_id);
        }
        self.store.exec(
            "INSERT INTO sim_claims (udid, session_id, name, runtime, claimed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(udid) DO UPDATE SET name = excluded.name, runtime = excluded.runtime",
            &[json!(udid), json!(session_id), json!(name), d["runtime"].clone(), json!(now_ms())],
        )?;
        self.changed();
        let started = async {
            if d["state"] != "booted" {
                // Boots without opening Simulator.app, and returns once the device is usable.
                self.simctl(&["bootstatus", udid, "-b"], None, 240).await?;
            }
            self.sim_attach(session_id).await
        }
        .await;
        match started {
            Ok(b) => {
                let _ = self.store.set_setting(&format!("sim.last.{}", s["projectId"].as_str().unwrap_or("")), &json!(udid));
                let (w, h) = b.size();
                Ok(json!({ "udid": udid, "name": name, "runtime": d["runtime"], "w": w, "h": h }))
            }
            Err(e) => {
                self.sim_release(session_id);
                Err(e)
            }
        }
    }

    /// The running bridge of a session's device, started if needed (first use, or after a daemon restart).
    pub async fn sim_attach(self: &Core, session_id: &str) -> Result<Arc<Bridge>> {
        let claim = self.sim_claim(session_id)?.ok_or_else(|| anyhow!("No simulator is connected to this session."))?;
        let udid = claim["udid"].as_str().unwrap_or_default().to_string();
        let bridge = {
            let _one = self.sims.attaching.lock().await;
            match self.sims.bridge_for(&udid) {
                Some(b) => b,
                None => {
                    let devices = self.sim_list().await?;
                    if !devices.iter().any(|d| d["udid"] == udid.as_str() && d["state"] == "booted") {
                        bail!(NOT_RUNNING);
                    }
                    self.sim_spawn(&udid, session_id, claim["name"].as_str().unwrap_or("Simulator"))?
                }
            }
        };
        wait_ready(&bridge).await?;
        Ok(bridge)
    }

    fn sim_spawn(self: &Core, udid: &str, session_id: &str, name: &str) -> Result<Arc<Bridge>> {
        let bin = self.sims.bridge_path().ok_or_else(|| anyhow!("The simulator bridge is missing from this build of Buli."))?;
        let cfg = self.sims.cfg.read().clone();
        let mut child = Command::new(&bin)
            .arg(udid)
            .envs(cfg.env.iter().cloned())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .with_context(|| format!("Could not start {}", bin.display()))?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!("The simulator bridge has no input"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("The simulator bridge has no output"))?;
        let bridge = Arc::new(Bridge {
            udid: udid.to_string(),
            session_id: session_id.to_string(),
            name: name.to_string(),
            stdin: Mutex::new(stdin),
            child: Mutex::new(child),
            phase: watch::channel(Phase::Starting).0,
            frame: watch::channel(Bytes::new()).0,
            events: broadcast::channel(64).0,
            size: Mutex::new((0, 0)),
            shots: Mutex::default(),
            next_shot: AtomicU32::new(1),
            seen: Mutex::new(None),
            gesture: Arc::new(tokio::sync::Mutex::new(())),
            viewers: AtomicUsize::new(0),
        });
        self.sims.bridges.lock().insert(udid.to_string(), bridge.clone());
        let (buli, b) = (self.clone(), bridge.clone());
        std::thread::spawn(move || read_loop(buli, b, stdout));
        Ok(bridge)
    }

    /// Free whatever device the session holds. The device keeps running.
    pub fn sim_release(&self, session_id: &str) {
        let held = self.store.rows("SELECT udid FROM sim_claims WHERE session_id = ?", &[json!(session_id)]).unwrap_or_default();
        if held.is_empty() {
            return;
        }
        let _ = self.store.exec("DELETE FROM sim_claims WHERE session_id = ?", &[json!(session_id)]);
        for row in &held {
            if let Some(b) = row["udid"].as_str().and_then(|u| self.sims.bridge_for(u)) {
                b.release();
            }
        }
        self.changed();
    }

    pub async fn sim_shutdown(&self, session_id: &str) -> Result<()> {
        let claim = self.sim_claim(session_id)?.ok_or_else(|| anyhow!("No simulator is connected to this session."))?;
        self.sim_release(session_id);
        // Already stopped is fine: the user asked for a stopped device.
        let _ = self.simctl(&["shutdown", claim["udid"].as_str().unwrap_or_default()], None, 60).await;
        Ok(())
    }

    /// Light or dark appearance of the session's device; sets it when `value` is given.
    pub async fn sim_appearance(&self, session_id: &str, value: Option<&str>) -> Result<Value> {
        let claim = self.sim_claim(session_id)?.ok_or_else(|| anyhow!("No simulator is connected to this session."))?;
        let udid = claim["udid"].as_str().unwrap_or_default();
        if let Some(v) = value {
            if v != "light" && v != "dark" {
                bail!("Appearance is light or dark.");
            }
            self.simctl(&["ui", udid, "appearance", v], None, 15).await?;
            return Ok(json!({ "appearance": v }));
        }
        Ok(json!({ "appearance": self.simctl(&["ui", udid, "appearance"], None, 15).await?.trim() }))
    }

    /// A full-resolution screenshot stored as an attachment, ready for the message box.
    pub async fn sim_screenshot(self: &Core, session_id: &str) -> Result<Value> {
        let b = self.sim_attach(session_id).await?;
        let shot = b.shot(0, "png").await?;
        let name = format!("{} {}.png", b.name, chrono::Local::now().format("%H.%M.%S"));
        self.upload(&name, &shot.data)
    }

    // ------------------------------------------------------------------ input

    async fn sim_type(&self, b: &Bridge, text: &str) -> Result<()> {
        let pause = || tokio::time::sleep(Duration::from_millis(12));
        for step in plan_typing(text) {
            match step {
                TypeStep::Key { usage, shift, option } => {
                    if option {
                        b.key(KEY_OPTION, true)?;
                    }
                    if shift {
                        b.key(KEY_SHIFT, true)?;
                    }
                    if option {
                        // Like ⌘, Option needs a moment before the key it modifies.
                        tokio::time::sleep(Duration::from_millis(40)).await;
                    }
                    b.key(usage, true)?;
                    pause().await;
                    b.key(usage, false)?;
                    if shift {
                        b.key(KEY_SHIFT, false)?;
                    }
                    if option {
                        b.key(KEY_OPTION, false)?;
                        tokio::time::sleep(Duration::from_millis(40)).await;
                    }
                    pause().await;
                }
                TypeStep::Paste(s) => {
                    self.simctl(&["pbcopy", &b.udid], Some(&s), 10).await.map_err(|e| anyhow!("Could not type “{s}”: {e}"))?;
                    // ⌘V. Unlike Shift, the chord is ignored when its keys follow each other within a
                    // few milliseconds (measured on iOS 27.2).
                    let beat = || tokio::time::sleep(Duration::from_millis(90));
                    b.key(KEY_COMMAND, true)?;
                    beat().await;
                    b.key(KEY_V, true)?;
                    beat().await;
                    b.key(KEY_V, false)?;
                    beat().await;
                    b.key(KEY_COMMAND, false)?;
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            }
        }
        Ok(())
    }

    async fn sim_press(&self, b: &Bridge, name: &str) -> Result<()> {
        match named_key(name) {
            None => bail!("Unknown key: {name}. Use home, enter, backspace, tab, escape, space, up, down, left or right."),
            Some(None) => b.send(json!({ "t": "button", "name": "home" })),
            Some(Some(usage)) => {
                b.key(usage, true)?;
                tokio::time::sleep(Duration::from_millis(30)).await;
                b.key(usage, false)
            }
        }
    }

    // ------------------------------------------------------------------ Claude's tools

    /// Run one `sim_*` tool for a session. Returns MCP content blocks.
    pub async fn sim_tool(self: &Core, session_id: &str, name: &str, a: &Value) -> Result<Vec<Value>> {
        let s = self.session(session_id)?;
        if !self.sim_tools_enabled(&s) {
            bail!("The iOS simulator is not available in this session.");
        }
        let text = |t: String| vec![json!({ "type": "text", "text": t })];
        match name {
            "sim_list" => {
                let devices = self.sim_list().await?;
                let mine = self.sim_claim(session_id)?;
                let lines: Vec<String> = devices
                    .iter()
                    .map(|d| {
                        let held = match d.get("heldBy").filter(|h| !h.is_null()) {
                            Some(h) if h["sessionId"] == session_id => " — connected to this session".to_string(),
                            Some(h) => format!(" — in use by “{}”", h["title"].as_str().unwrap_or("another session")),
                            None => String::new(),
                        };
                        format!("- {} · {} · {} · udid {}{held}", d["name"].as_str().unwrap_or(""), d["runtime"].as_str().unwrap_or(""), d["state"].as_str().unwrap_or(""), d["udid"].as_str().unwrap_or(""))
                    })
                    .collect();
                let head = if mine.is_some() { "Simulators:" } else { "Simulators (none connected to this session yet — call sim_connect):" };
                Ok(text(format!("{head}\n{}", lines.join("\n"))))
            }
            "sim_connect" => {
                let udid = match str_of(a, "udid") {
                    Some(u) => u.to_string(),
                    None => match self.sim_claim(session_id)? {
                        Some(c) => c["udid"].as_str().unwrap_or_default().to_string(),
                        None => {
                            let devices = self.sim_list().await?;
                            let free: Vec<&Value> = devices.iter().filter(|d| d["state"] == "booted" && d["heldBy"].is_null()).collect();
                            match free.as_slice() {
                                [one] => one["udid"].as_str().unwrap_or_default().to_string(),
                                _ => bail!("Pass a udid: call sim_list to see the devices."),
                            }
                        }
                    },
                };
                let r = self.sim_connect(session_id, &udid).await?;
                Ok(text(format!("Connected to {} ({}). The user sees it live in Buli. Look with sim_screenshot; tap and swipe coordinates are pixels of the screenshot.", r["name"].as_str().unwrap_or("the simulator"), r["runtime"].as_str().unwrap_or(""))))
            }
            "sim_launch" => {
                let b = self.sim_attach(session_id).await?;
                let bundle = str_of(a, "bundle_id").ok_or_else(|| anyhow!("bundle_id is required"))?;
                if a["relaunch"] == true {
                    let _ = self.simctl(&["terminate", &b.udid, bundle], None, 20).await;
                }
                self.simctl(&["launch", &b.udid, bundle], None, 60).await?;
                self.sim_after(&b, name, a, format!("Launched {bundle}.")).await
            }
            "sim_open_url" => {
                let b = self.sim_attach(session_id).await?;
                let url = str_of(a, "url").ok_or_else(|| anyhow!("url is required"))?;
                self.simctl(&["openurl", &b.udid, url], None, 30).await?;
                self.sim_after(&b, name, a, format!("Opened {url}.")).await
            }
            "sim_screenshot" => {
                let b = self.sim_attach(session_id).await?;
                let _ = b.events.send(json!({ "e": "agent", "tool": name }));
                self.sim_shot_blocks(&b, "Screenshot.".to_string()).await
            }
            "sim_tap" | "sim_swipe" | "sim_type" | "sim_press" => {
                let b = self.sim_attach(session_id).await?;
                // Pixels of the screenshot Claude last saw; before any, of the one it would get.
                let (iw, ih) = b.seen.lock().unwrap_or_else(|| {
                    let (w, h) = b.size();
                    shot_size(w, h)
                });
                let coord = |key: &str, max: u32| -> Result<f64> {
                    let v = a[key].as_f64().ok_or_else(|| anyhow!("{key} is required"))?;
                    if v < 0.0 || v > max as f64 {
                        bail!("{key} = {v} is outside the screenshot (0–{max}).");
                    }
                    Ok(v / max.max(1) as f64)
                };
                let done = match name {
                    "sim_tap" => {
                        let (x, y) = (coord("x", iw)?, coord("y", ih)?);
                        let hold = a["hold_ms"].as_u64().unwrap_or(0).clamp(60, 5000);
                        let _g = self.sim_gesture(&b).await?;
                        b.touch("down", x, y)?;
                        tokio::time::sleep(Duration::from_millis(hold)).await;
                        b.touch("up", x, y)?;
                        format!("{} at {}, {}.", if hold > 400 { "Long-pressed" } else { "Tapped" }, a["x"], a["y"])
                    }
                    "sim_swipe" => {
                        let (x1, y1, x2, y2) = (coord("x1", iw)?, coord("y1", ih)?, coord("x2", iw)?, coord("y2", ih)?);
                        let duration = a["duration_ms"].as_u64().unwrap_or(300).clamp(60, 5000);
                        // The bridge drops moves closer than 16 ms apart.
                        let steps = (duration / 20).clamp(3, 120);
                        let _g = self.sim_gesture(&b).await?;
                        b.touch("down", x1, y1)?;
                        for i in 1..=steps {
                            tokio::time::sleep(Duration::from_millis(20)).await;
                            let t = i as f64 / steps as f64;
                            b.touch("move", x1 + (x2 - x1) * t, y1 + (y2 - y1) * t)?;
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        b.touch("up", x2, y2)?;
                        format!("Swiped from {}, {} to {}, {}.", a["x1"], a["y1"], a["x2"], a["y2"])
                    }
                    "sim_type" => {
                        let t = a["text"].as_str().filter(|t| !t.is_empty()).ok_or_else(|| anyhow!("text is required"))?;
                        self.sim_type(&b, t).await?;
                        format!("Typed {} character(s).", t.chars().count())
                    }
                    _ => {
                        let key = str_of(a, "key").ok_or_else(|| anyhow!("key is required"))?;
                        self.sim_press(&b, key).await?;
                        format!("Pressed {key}.")
                    }
                };
                self.sim_after(&b, name, a, done).await
            }
            other => bail!("Unknown tool: {other}"),
        }
    }

    async fn sim_gesture(&self, b: &Bridge) -> Result<OwnedMutexGuard<()>> {
        tokio::time::timeout(Duration::from_secs(6), b.gesture.clone().lock_owned()).await.map_err(|_| anyhow!("The user is touching the simulator. Try again in a moment."))
    }

    /// After an action: tell the panel Claude acted, let the screen settle, and return what it shows.
    async fn sim_after(&self, b: &Bridge, tool: &str, a: &Value, done: String) -> Result<Vec<Value>> {
        let _ = b.events.send(json!({ "e": "agent", "tool": tool }));
        if a["screenshot"] == false {
            return Ok(vec![json!({ "type": "text", "text": done })]);
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        self.sim_shot_blocks(b, done).await
    }

    async fn sim_shot_blocks(&self, b: &Bridge, done: String) -> Result<Vec<Value>> {
        let shot = b.shot(SHOT_MAX_EDGE, "jpeg").await?;
        *b.seen.lock() = Some((shot.width, shot.height));
        Ok(vec![
            json!({ "type": "text", "text": format!("{done} The screenshot is {}×{} px; coordinates are pixels of this image.", shot.width, shot.height) }),
            json!({ "type": "image", "data": base64(&shot.data), "mimeType": "image/jpeg" }),
        ])
    }
}

// ------------------------------------------------------------------ the panel's socket

/// `/sim/<session>`: frames and events to the panel, touches and keys back.
pub async fn socket(buli: Core, session_id: String, mut ws: WebSocket) {
    let bridge = match buli.sim_attach(&session_id).await {
        Ok(b) => b,
        Err(e) => {
            let text = e.to_string();
            let event = if text == NOT_RUNNING { json!({ "e": "stopped" }) } else { json!({ "e": "error", "message": text }) };
            let _ = ws.send(Message::Text(event.to_string().into())).await;
            return;
        }
    };
    bridge.viewers.fetch_add(1, Ordering::Relaxed);
    bridge.set_streaming();
    let mut frames = bridge.frame.subscribe();
    let mut events = bridge.events.subscribe();
    let mut held: Option<OwnedMutexGuard<()>> = None;
    let _ = ws.send(Message::Text(bridge.ready_event().to_string().into())).await;
    let first = frames.borrow_and_update().clone();
    if !first.is_empty() {
        let _ = ws.send(Message::Binary(first)).await;
    }
    loop {
        tokio::select! {
            changed = frames.changed() => {
                if changed.is_err() { break; }
                let frame = frames.borrow_and_update().clone();
                if ws.send(Message::Binary(frame)).await.is_err() { break; }
            }
            event = events.recv() => match event {
                Ok(v) => {
                    let last = matches!(v["e"].as_str(), Some("stopped") | Some("error") | Some("released"));
                    if ws.send(Message::Text(v.to_string().into())).await.is_err() || last { break; }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(_) => break,
            },
            msg = ws.recv() => match msg {
                Some(Ok(Message::Text(t))) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&t) {
                        if let Err(e) = input(&buli, &bridge, &v, &mut held).await {
                            let _ = ws.send(Message::Text(json!({ "e": "warning", "message": e.to_string() }).to_string().into())).await;
                        }
                    }
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            }
        }
    }
    // A touch left down by a closed panel would block every later gesture.
    if held.take().is_some() {
        let _ = bridge.touch("up", 0.5, 0.5);
    }
    bridge.viewers.fetch_sub(1, Ordering::Relaxed);
    bridge.set_streaming();
}

async fn input(buli: &Core, b: &Arc<Bridge>, v: &Value, held: &mut Option<OwnedMutexGuard<()>>) -> Result<()> {
    let (x, y) = (v["x"].as_f64().unwrap_or(0.0), v["y"].as_f64().unwrap_or(0.0));
    match v["t"].as_str().unwrap_or("") {
        "touch" => match v["phase"].as_str().unwrap_or("") {
            "down" => {
                // Wait for a gesture of Claude to finish, but never queue a stale touch.
                let Ok(guard) = tokio::time::timeout(Duration::from_millis(1500), b.gesture.clone().lock_owned()).await else { return Ok(()) };
                *held = Some(guard);
                b.touch("down", x, y)
            }
            "move" if held.is_some() => b.touch("move", x, y),
            "up" if held.is_some() => {
                let r = b.touch("up", x, y);
                *held = None;
                r
            }
            _ => Ok(()),
        },
        "key" => b.key(v["usage"].as_u64().unwrap_or(0) as u32, v["down"] == true),
        "text" => buli.sim_type(b, v["text"].as_str().unwrap_or("")).await,
        "button" => b.send(json!({ "t": "button", "name": v["name"] })),
        "size" => b.send(json!({ "t": "size", "w": v["w"].as_f64().unwrap_or(720.0).clamp(120.0, 4000.0) })),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_ios_devices_running_first_then_newest() {
        let list = json!({ "devices": {
            "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [{ "udid": "A", "name": "iPhone 17", "state": "Shutdown", "isAvailable": true }],
            "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [
                { "udid": "B", "name": "iPhone Air", "state": "Shutdown", "isAvailable": true },
                { "udid": "C", "name": "Broken", "state": "Shutdown", "isAvailable": false }
            ],
            "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [{ "udid": "D", "name": "iPad (A16)", "state": "Booted", "isAvailable": true }],
            "com.apple.CoreSimulator.SimRuntime.watchOS-27-0": [{ "udid": "W", "name": "Apple Watch", "state": "Booted", "isAvailable": true }]
        } });
        let d = parse_devices(&list);
        assert_eq!(d.iter().map(|d| d["udid"].as_str().unwrap()).collect::<Vec<_>>(), ["D", "B", "A"]);
        assert_eq!(d[0]["runtime"], "iOS 26.0");
        assert_eq!(d[0]["state"], "booted");
        assert_eq!(d[1]["runtime"], "iOS 27.2");
    }

    #[test]
    fn screenshots_are_capped_on_their_longest_edge() {
        assert_eq!(shot_size(1260, 2736), (722, 1568));
        assert_eq!(shot_size(2736, 1260), (1568, 722));
        assert_eq!(shot_size(750, 1334), (750, 1334));
        assert_eq!(shot_size(0, 0), (0, 0));
    }

    #[test]
    fn typing_uses_keys_accents_included_and_pastes_the_rest() {
        let key = |usage: u32| TypeStep::Key { usage, shift: false, option: false };
        let shifted = |usage: u32| TypeStep::Key { usage, shift: true, option: false };
        let option = |usage: u32| TypeStep::Key { usage, shift: false, option: true };
        assert_eq!(plan_typing("aZ1!"), vec![key(4), shifted(29), key(30), shifted(30)]);
        assert_eq!(plan_typing("a b\n"), vec![key(4), key(44), key(5), key(40)]);
        assert_eq!(plan_typing("-_=+@?"), vec![key(45), shifted(45), key(46), shifted(46), shifted(31), shifted(56)]);
        // Accents are typed like on a Mac keyboard: a dead key, then the letter.
        assert_eq!(plan_typing("é"), vec![option(8), key(8)]);
        assert_eq!(plan_typing("À"), vec![option(53), shifted(4)]);
        assert_eq!(plan_typing("ê"), vec![option(12), key(8)]);
        assert_eq!(plan_typing("ï"), vec![option(24), key(12)]);
        assert_eq!(plan_typing("ñ"), vec![option(17), key(17)]);
        // Some characters sit directly on a key, with Option.
        assert_eq!(plan_typing("ç"), vec![option(6)]);
        assert_eq!(plan_typing("œ"), vec![option(20)]);
        assert_eq!(plan_typing("«»"), vec![option(49), TypeStep::Key { usage: 49, shift: true, option: true }]);
        assert_eq!(plan_typing("€"), vec![TypeStep::Key { usage: 31, shift: true, option: true }]);
        // What no key produces goes through the pasteboard, in one piece.
        assert_eq!(plan_typing("ok 😀🎉!"), vec![key(18), key(14), key(44), TypeStep::Paste("😀🎉".into()), shifted(30)]);
        assert_eq!(plan_typing("日本"), vec![TypeStep::Paste("日本".into())]);
    }

    #[test]
    fn names_keys_and_encodes_images() {
        assert_eq!(named_key("Home"), Some(None));
        assert_eq!(named_key("enter"), Some(Some(40)));
        assert_eq!(named_key("left"), Some(Some(80)));
        assert_eq!(named_key("f13"), None);
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }
}
