use buli_daemon::{Config, Buli};
use std::path::PathBuf;

fn data_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("BULI_DAEMON_DATA_DIR") {
        return PathBuf::from(d);
    }
    // Debug builds keep their own data, so a dev build never takes over the installed app's daemon.
    let name = if cfg!(debug_assertions) { "dev.buli.app.dev" } else { "dev.buli.app" };
    buli_daemon::util::expand_home(&format!("~/Library/Application Support/{name}"))
}

/// True when another daemon already serves this data dir.
fn already_running(dir: &std::path::Path) -> Option<serde_json::Value> {
    let info: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("buli-daemon.json")).ok()?).ok()?;
    let port = info["port"].as_u64()? as u16;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(300)).ok()?;
    Some(info)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let dir = data_dir();
    std::fs::create_dir_all(&dir)?;
    if let Some(info) = already_running(&dir) {
        println!("{}", serde_json::json!({ "ready": true, "alreadyRunning": true, "port": info["port"], "token": info["token"] }));
        return Ok(());
    }
    let cfg = Config {
        token: std::env::var("BULI_DAEMON_TOKEN").unwrap_or_else(|_| buli_daemon::util::new_uuid()),
        claude_bin: std::env::var("BULI_CLAUDE_BIN").ok().filter(|s| !s.is_empty()),
        idle_secs: std::env::var("BULI_DAEMON_IDLE_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(900),
    };
    let port: u16 = std::env::var("BULI_DAEMON_PORT").ok().and_then(|s| s.parse().ok()).unwrap_or(0);
    let buli = Buli::open(&dir, cfg)?;
    let (addr, server) = buli_daemon::server::serve(buli.clone(), port).await?;
    println!("{}", serde_json::json!({ "ready": true, "port": addr.port(), "token": buli.cfg.token, "dataDir": dir }));

    tokio::select! {
        _ = server => {}
        _ = tokio::signal::ctrl_c() => {}
    }
    buli.stop_all_agents();
    buli.runs.stop_all();
    buli.sims.stop_all();
    let _ = std::fs::remove_file(dir.join("buli-daemon.json"));
    Ok(())
}
