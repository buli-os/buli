//! Finds or starts the `buli-daemon` daemon. The daemon owns all state and outlives the
//! app: it is spawned in its own session and never stopped from here.

use serde::Serialize;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Serialize, Clone, Debug)]
pub struct DaemonInfo {
    pub port: u16,
    pub token: String,
}

/// Serializes attach/spawn so concurrent callers never start two daemons.
static LOCK: Mutex<()> = Mutex::new(());

#[tauri::command]
pub async fn daemon_info() -> Result<DaemonInfo, String> {
    tauri::async_runtime::spawn_blocking(ensure).await.map_err(|e| e.to_string())?
}

/// Same resolution as `buli-daemon` itself, so both always agree on the directory. Debug builds keep their
/// own data, so `tauri dev` never takes over the installed app's daemon.
fn data_dir() -> Result<PathBuf, String> {
    if let Some(d) = std::env::var_os("BULI_DAEMON_DATA_DIR").filter(|d| !d.is_empty()) {
        return Ok(PathBuf::from(d));
    }
    let home = std::env::var_os("HOME").ok_or("HOME is not set")?;
    let name = if cfg!(debug_assertions) { "dev.buli.app.dev" } else { "dev.buli.app" };
    Ok(PathBuf::from(home).join("Library/Application Support").join(name))
}

pub fn ensure() -> Result<DaemonInfo, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = data_dir()?;
    if let Some((info, build, pid)) = recorded(&dir) {
        // A daemon outlives the app, so after an update the one still running may be older than
        // the binary we ship: the UI would call methods it does not know. Replace it.
        let wanted = locate().ok().and_then(|b| build_id(&b));
        if wanted.is_none() || build == wanted || !replace_outdated(&info, pid) {
            return Ok(info);
        }
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let bin = locate()?;
    let mut child = spawn_detached(&bin, &dir)?;

    let deadline = Instant::now() + Duration::from_secs(10);
    let mut exited = None;
    loop {
        if let Some(info) = running(&dir) {
            // Reap the child in the background so it never lingers as a zombie.
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Ok(info);
        }
        if exited.is_none() {
            // A second daemon racing us exits 0 after reporting the first; keep polling.
            exited = child.try_wait().ok().flatten();
            if let Some(status) = exited.filter(|s| !s.success()) {
                return Err(format!("buli-daemon exited with {status}; see {}", dir.join("buli-daemon.log").display()));
            }
        }
        if Instant::now() >= deadline {
            return Err(format!("buli-daemon did not become ready within 10s; see {}", dir.join("buli-daemon.log").display()));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The daemon recorded in `<data_dir>/buli-daemon.json`, if it answers `/health`.
fn running(dir: &Path) -> Option<DaemonInfo> {
    recorded(dir).map(|(info, _, _)| info)
}

/// Same, with the build it reported (none for daemons that predate the field) and its pid.
fn recorded(dir: &Path) -> Option<(DaemonInfo, Option<String>, Option<i32>)> {
    let raw = std::fs::read_to_string(dir.join("buli-daemon.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let port = u16::try_from(v["port"].as_u64()?).ok()?;
    let token = v["token"].as_str()?.to_string();
    let build = v["build"].as_str().map(String::from);
    let pid = v["pid"].as_i64().and_then(|p| i32::try_from(p).ok()).filter(|p| *p > 1);
    healthy(port).then_some((DaemonInfo { port, token }, build, pid))
}

/// Must match `buli_daemon::util::build_id`: the executable's size and modification time.
fn build_id(exe: &Path) -> Option<String> {
    let m = std::fs::metadata(exe).ok()?;
    let t = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(format!("{}-{}", m.len(), t.as_secs()))
}

/// Asks an outdated daemon to stop (it closes its agents and removes `buli-daemon.json`), then makes sure
/// it is gone. Sessions are durable: the new daemon picks them up. False if it is still there.
fn replace_outdated(info: &DaemonInfo, pid: Option<i32>) -> bool {
    let gone = |wait: Duration| {
        let until = Instant::now() + wait;
        while Instant::now() < until {
            if !healthy(info.port) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        false
    };
    let body = r#"{"method":"daemon.shutdown","params":{}}"#;
    let addr = SocketAddr::from(([127, 0, 0, 1], info.port));
    if let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) {
        let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
        let _ = s.write_all(
            format!(
                "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                info.port,
                info.token,
                body.len()
            )
            .as_bytes(),
        );
        let _ = s.take(4096).read_to_end(&mut Vec::new());
    }
    if gone(Duration::from_secs(3)) {
        return true;
    }
    if let Some(pid) = pid {
        unsafe { libc::kill(pid, libc::SIGTERM) };
    }
    gone(Duration::from_secs(3))
}

fn healthy(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = s.set_write_timeout(Some(Duration::from_millis(1500)));
    if s.write_all(format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").as_bytes()).is_err() {
        return false;
    }
    let mut body = Vec::new();
    let _ = s.take(8192).read_to_end(&mut body);
    let text = String::from_utf8_lossy(&body);
    text.starts_with("HTTP/1.1 200") && text.contains("\"buli-daemon\"")
}

/// `BULI_DAEMON_BIN`, else `buli-daemon` next to this executable: `target/<profile>/` in
/// development (shared workspace target dir), `Contents/MacOS/` in the bundle.
fn locate() -> Result<PathBuf, String> {
    if let Some(p) = std::env::var_os("BULI_DAEMON_BIN").filter(|p| !p.is_empty()) {
        let p = PathBuf::from(p);
        return if p.is_file() { Ok(p) } else { Err(format!("BULI_DAEMON_BIN points to a missing file: {}", p.display())) };
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = exe.canonicalize().unwrap_or(exe);
    let dir = exe.parent().ok_or("executable has no parent directory")?;
    let candidate = dir.join("buli-daemon");
    if candidate.is_file() {
        return Ok(candidate);
    }
    Err(format!("buli-daemon not found next to the app ({}). Build it with `cargo build -p buli-daemon` or set BULI_DAEMON_BIN.", candidate.display()))
}

/// Starts `buli-daemon` in its own session with no ties to this process: no terminal,
/// no shared process group, output appended to `<data_dir>/buli-daemon.log`.
fn spawn_detached(bin: &Path, dir: &Path) -> Result<std::process::Child, String> {
    use std::os::unix::process::CommandExt;

    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("buli-daemon.log"))
        .map_err(|e| format!("cannot open buli-daemon.log: {e}"))?;
    let err = log.try_clone().map_err(|e| e.to_string())?;

    let mut cmd = Command::new(bin);
    cmd.env("BULI_DAEMON_DATA_DIR", dir)
        .current_dir(std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| dir.to_path_buf()))
        .stdin(Stdio::null())
        .stdout(log)
        .stderr(err);
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    cmd.spawn().map_err(|e| format!("cannot start {}: {e}", bin.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pid(dir: &Path) -> i64 {
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("buli-daemon.json")).unwrap()).unwrap();
        v["pid"].as_i64().unwrap()
    }

    /// Needs `cargo build -p buli-daemon` first; skipped when the daemon binary is not there.
    #[test]
    fn an_outdated_daemon_is_replaced_and_a_current_one_is_kept() {
        let bin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/debug/buli-daemon");
        if !bin.is_file() {
            eprintln!("skipped: {} not built", bin.display());
            return;
        }
        let dir = std::env::temp_dir().join(format!("buli-shell-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // The only test of this binary that touches the environment.
        unsafe {
            std::env::set_var("BULI_DAEMON_DATA_DIR", &dir);
            std::env::set_var("BULI_DAEMON_BIN", &bin);
        }

        let first = ensure().unwrap();
        let p1 = pid(&dir);
        assert_eq!(ensure().unwrap().port, first.port, "an up-to-date daemon is reused");
        assert_eq!(pid(&dir), p1);

        // Pretend the running daemon comes from an older build.
        let file = dir.join("buli-daemon.json");
        let mut v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        v["build"] = serde_json::json!("0-0");
        std::fs::write(&file, v.to_string()).unwrap();
        let second = ensure().unwrap();
        assert_ne!(pid(&dir), p1, "the old process was replaced");
        assert!(healthy(second.port));
        let (_, build, p2) = recorded(&dir).unwrap();
        assert_eq!(build, build_id(&bin));

        assert!(replace_outdated(&second, p2), "cleanup");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
