//! Functional tests of the iOS simulator support: the real daemon core, with scripted stand-ins
//! for `xcrun simctl` (`fake-simctl.mjs`) and for the bridge (`fake-sim.mjs`), so neither Xcode
//! nor a booted device is needed.

use buli_daemon::sim::SimConfig;
use buli_daemon::{api::dispatch, Config, Core, Buli};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

fn script(name: &str) -> PathBuf {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join(name);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755));
    }
    p
}

struct T {
    buli: Core,
    dir: tempfile::TempDir,
}

impl T {
    fn state_file(&self) -> PathBuf {
        self.dir.path().join("simctl.json")
    }

    /// The fake simctl's state: devices, appearance, pasteboard, and the calls it received.
    fn simctl(&self) -> Value {
        serde_json::from_str(&std::fs::read_to_string(self.state_file()).unwrap_or_else(|_| "{}".into())).unwrap_or(json!({}))
    }

    fn device_state(&self, udid: &str) -> String {
        let s = self.simctl();
        s["devices"].as_object().unwrap().values().flat_map(|v| v.as_array().unwrap().clone()).find(|d| d["udid"] == udid).map(|d| d["state"].as_str().unwrap().to_string()).unwrap_or_default()
    }

    fn set_device_state(&self, udid: &str, state: &str) {
        let mut s = self.simctl();
        for list in s["devices"].as_object_mut().unwrap().values_mut() {
            for d in list.as_array_mut().unwrap() {
                if d["udid"] == udid {
                    d["state"] = json!(state);
                }
            }
        }
        std::fs::write(self.state_file(), s.to_string()).unwrap();
    }

    fn read_bridge_log(&self) -> Vec<Value> {
        std::fs::read_to_string(self.dir.path().join("bridge.log")).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }

    /// Commands the fake bridge received, oldest first. The bridge is another process: wait
    /// until it has written down everything it was sent.
    async fn bridge_log(&self) -> Vec<Value> {
        let mut last = self.read_bridge_log();
        let mut quiet = 0;
        for _ in 0..200 {
            tokio::time::sleep(Duration::from_millis(20)).await;
            let now = self.read_bridge_log();
            quiet = if now.len() == last.len() { quiet + 1 } else { 0 };
            last = now;
            if quiet >= 4 {
                break;
            }
        }
        last
    }

    fn clear_bridge_log(&self) {
        let _ = std::fs::remove_file(self.dir.path().join("bridge.log"));
    }
}

fn fakes(dir: &Path) -> SimConfig {
    SimConfig {
        bridge: Some(script("fake-sim.mjs")),
        simctl: Some(script("fake-simctl.mjs")),
        env: vec![
            ("BULI_FAKE_SIMCTL_STATE".into(), dir.join("simctl.json").to_string_lossy().to_string()),
            ("BULI_FAKE_SIM_LOG".into(), dir.join("bridge.log").to_string_lossy().to_string()),
            ("BULI_FAKE_SIMCTL_BOOT_MS".into(), "10".into()),
        ],
    }
}

async fn boot_in(dir: &Path) -> Core {
    let buli = Buli::open(dir, Config { token: "test-token".into(), claude_bin: Some(script("fake-claude.mjs").to_string_lossy().to_string()), idle_secs: 900 }).unwrap();
    buli.sims.configure(fakes(dir));
    buli_daemon::server::serve(buli.clone(), 0).await.unwrap();
    buli
}

async fn boot() -> T {
    let dir = tempfile::tempdir().unwrap();
    let buli = boot_in(dir.path()).await;
    T { buli, dir }
}

async fn rpc(buli: &Core, method: &str, params: Value) -> Value {
    dispatch(buli, method, &params).await.unwrap_or_else(|e| panic!("{method} failed: {e}"))
}

async fn rpc_err(buli: &Core, method: &str, params: Value) -> String {
    dispatch(buli, method, &params).await.err().map(|e| e.to_string()).unwrap_or_else(|| panic!("{method} should have failed"))
}

/// A project with a Development space and a General one; returns their first sections.
async fn spaces(t: &T) -> (String, String) {
    let repo = t.dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("README.md"), "# Demo\n").unwrap();
    let out = std::process::Command::new("sh").arg("-c").arg("git init -q -b main && git config user.email t@t.t && git config user.name T && git add -A && git commit -q -m init").current_dir(&repo).output().unwrap();
    assert!(out.status.success());
    let p = rpc(&t.buli, "project.create", json!({ "name": "Orbit", "repoPath": repo.canonicalize().unwrap(), "spaces": [{ "name": "Mobile", "kind": "dev" }, { "name": "Strategy", "kind": "general" }] })).await;
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    let section_of = |kind: &str| {
        let space = snap["families"].as_array().unwrap().iter().find(|f| f["projectId"] == p["id"] && f["kind"] == kind).unwrap()["id"].clone();
        snap["sections"].as_array().unwrap().iter().find(|s| s["familyId"] == space).unwrap()["id"].as_str().unwrap().to_string()
    };
    (section_of("dev"), section_of("general"))
}

/// A session working in the repo's current checkout (no worktree to create).
async fn session(buli: &Core, section: &str, title: &str) -> String {
    rpc(buli, "session.create", json!({ "sectionId": section, "title": title, "workspace": "local" })).await["id"].as_str().unwrap().to_string()
}

/// Call an `buli` MCP tool the way Claude does; returns (content blocks, is error).
async fn tool(buli: &Core, sid: &str, name: &str, args: Value) -> (Vec<Value>, bool) {
    let r = buli.mcp_handle_async(sid, &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": args } })).await.expect("a response");
    (r["result"]["content"].as_array().cloned().unwrap_or_default(), r["result"]["isError"] == true)
}

fn tool_names(buli: &Core, sid: &str) -> Vec<String> {
    let r = buli.mcp_handle(sid, &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })).unwrap();
    r["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect()
}

fn sims(snap: &Value) -> Vec<Value> {
    snap["sims"].as_array().cloned().unwrap_or_default()
}

const AIR: &str = "AIR-0001";
const IP17: &str = "IP17-0002";

// ---------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
async fn lists_ios_devices_and_proposes_the_running_one() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let sid = session(&t.buli, &dev, "Tab bar icons").await;

    assert_eq!(rpc(&t.buli, "sim.status", json!({})).await["available"], true);
    let r = rpc(&t.buli, "sim.devices", json!({ "sessionId": sid })).await;
    let names: Vec<&str> = r["devices"].as_array().unwrap().iter().map(|d| d["name"].as_str().unwrap()).collect();
    // The watch is left out; the running device comes first, then the newest runtime.
    assert_eq!(names, ["iPhone Air", "iPhone 17", "iPad Air 11-inch (M4)"]);
    assert_eq!(r["devices"][0]["state"], "booted");
    assert_eq!(r["devices"][0]["runtime"], "iOS 27.2");
    assert_eq!(r["suggested"], AIR);
    assert!(r["current"].is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn connecting_claims_the_device_boots_it_and_starts_the_bridge() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let sid = session(&t.buli, &dev, "Search focus").await;
    rpc(&t.buli, "sim.devices", json!({ "sessionId": sid })).await;

    assert_eq!(t.device_state(IP17), "Shutdown");
    let r = rpc(&t.buli, "sim.connect", json!({ "sessionId": sid, "udid": IP17 })).await;
    assert_eq!(r["name"], "iPhone 17");
    assert_eq!((r["w"].as_u64(), r["h"].as_u64()), (Some(1206), Some(2622)));
    assert_eq!(t.device_state(IP17), "Booted");
    // Booted without opening Simulator.app: `bootstatus -b`, never `open`.
    assert!(t.simctl()["log"].as_array().unwrap().iter().any(|c| c == &json!(["bootstatus", IP17, "-b"])));

    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    assert_eq!(sims(&snap).len(), 1);
    assert_eq!(sims(&snap)[0]["sessionId"], sid.as_str());
    assert_eq!(sims(&snap)[0]["sessionTitle"], "Search focus");
    let devices = rpc(&t.buli, "sim.devices", json!({ "sessionId": sid })).await;
    assert_eq!(devices["current"], IP17);

    // Switching device frees the first one: a session drives one device.
    rpc(&t.buli, "sim.connect", json!({ "sessionId": sid, "udid": AIR })).await;
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    assert_eq!(sims(&snap).iter().map(|s| s["udid"].as_str().unwrap().to_string()).collect::<Vec<_>>(), [AIR]);
    // The next session of the project is offered the device used last, when it is free.
    rpc(&t.buli, "sim.disconnect", json!({ "sessionId": sid })).await;
    let other = session(&t.buli, &dev, "Another").await;
    assert_eq!(rpc(&t.buli, "sim.devices", json!({ "sessionId": other })).await["suggested"], AIR);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_session_is_told_who_holds_the_device() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let first = session(&t.buli, &dev, "Search focus").await;
    let second = session(&t.buli, &dev, "Build scripts").await;
    rpc(&t.buli, "sim.connect", json!({ "sessionId": first, "udid": AIR })).await;

    let err = rpc_err(&t.buli, "sim.connect", json!({ "sessionId": second, "udid": AIR })).await;
    assert!(err.contains("iPhone Air is in use by “Search focus”"), "{err}");
    let r = rpc(&t.buli, "sim.devices", json!({ "sessionId": second })).await;
    let air = r["devices"].as_array().unwrap().iter().find(|d| d["udid"] == AIR).unwrap().clone();
    assert_eq!(air["heldBy"]["sessionId"], first.as_str());
    // Nothing free is running: the panel says who holds the running device.
    assert!(r["suggested"].is_null());
    assert_eq!(r["blocked"], AIR);

    // Two sessions can drive two devices at the same time.
    rpc(&t.buli, "sim.connect", json!({ "sessionId": second, "udid": IP17 })).await;
    assert_eq!(sims(&rpc(&t.buli, "snapshot", json!({})).await).len(), 2);
    // Claude gets the same answer as the panel.
    let (content, is_error) = tool(&t.buli, &second, "sim_connect", json!({ "udid": AIR })).await;
    assert!(is_error);
    assert!(content[0]["text"].as_str().unwrap().contains("in use by “Search focus”"));
}

#[tokio::test(flavor = "multi_thread")]
async fn disconnecting_archiving_and_deleting_release_the_device() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let held = |buli: &Core| buli.sim_claims().unwrap().len();

    let a = session(&t.buli, &dev, "A").await;
    rpc(&t.buli, "sim.connect", json!({ "sessionId": a, "udid": AIR })).await;
    rpc(&t.buli, "sim.disconnect", json!({ "sessionId": a })).await;
    assert_eq!(held(&t.buli), 0);
    // Disconnecting leaves the device running.
    assert_eq!(t.device_state(AIR), "Booted");

    rpc(&t.buli, "sim.connect", json!({ "sessionId": a, "udid": AIR })).await;
    rpc(&t.buli, "session.archive", json!({ "id": a })).await;
    assert_eq!(held(&t.buli), 0);

    let b = session(&t.buli, &dev, "B").await;
    rpc(&t.buli, "sim.connect", json!({ "sessionId": b, "udid": AIR })).await;
    rpc(&t.buli, "session.delete", json!({ "id": b })).await;
    assert_eq!(held(&t.buli), 0);

    // "Shut down" stops the device and frees it.
    let c = session(&t.buli, &dev, "C").await;
    rpc(&t.buli, "sim.connect", json!({ "sessionId": c, "udid": AIR })).await;
    rpc(&t.buli, "sim.shutdown", json!({ "sessionId": c })).await;
    assert_eq!(held(&t.buli), 0);
    assert_eq!(t.device_state(AIR), "Shutdown");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tap_converts_screenshot_pixels_and_sends_down_then_up() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let sid = session(&t.buli, &dev, "Taps").await;
    let (content, is_error) = tool(&t.buli, &sid, "sim_connect", json!({})).await;
    assert!(!is_error, "{content:?}");
    assert!(content[0]["text"].as_str().unwrap().starts_with("Connected to iPhone Air (iOS 27.2)."), "{content:?}");

    t.clear_bridge_log();
    let (content, is_error) = tool(&t.buli, &sid, "sim_tap", json!({ "x": 360.5, "y": 392 })).await;
    assert!(!is_error, "{content:?}");
    let touches: Vec<Value> = t.bridge_log().await.into_iter().filter(|c| c["t"] == "touch").collect();
    assert_eq!(touches.iter().map(|c| c["phase"].as_str().unwrap()).collect::<Vec<_>>(), ["down", "up"]);
    assert!((touches[0]["x"].as_f64().unwrap() - 0.5).abs() < 1e-9);
    assert!((touches[0]["y"].as_f64().unwrap() - 0.25).abs() < 1e-9);
    // The action comes back with what the screen shows now.
    assert!(content[0]["text"].as_str().unwrap().starts_with("Tapped at 360.5, 392."));
    assert_eq!(content[1]["type"], "image");
    assert_eq!(content[1]["mimeType"], "image/jpeg");
    assert!(content[1]["data"].as_str().unwrap().starts_with("/9j/"), "a base64 JPEG");

    // Out of the screenshot: refused, nothing is sent.
    t.clear_bridge_log();
    let (content, is_error) = tool(&t.buli, &sid, "sim_tap", json!({ "x": 900, "y": 10 })).await;
    assert!(is_error);
    assert!(content[0]["text"].as_str().unwrap().contains("outside the screenshot (0–721)"));
    assert!(t.bridge_log().await.is_empty());

    // `screenshot: false` skips the image.
    let (content, _) = tool(&t.buli, &sid, "sim_tap", json!({ "x": 10, "y": 10, "screenshot": false })).await;
    assert_eq!(content.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn gestures_never_interleave() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let sid = session(&t.buli, &dev, "Swipes").await;
    rpc(&t.buli, "sim.connect", json!({ "sessionId": sid, "udid": AIR })).await;
    t.clear_bridge_log();

    let (buli, s) = (t.buli.clone(), sid.clone());
    let swipe = tokio::spawn(async move { tool(&buli, &s, "sim_swipe", json!({ "x1": 360, "y1": 1200, "x2": 360, "y2": 400, "duration_ms": 200, "screenshot": false })).await });
    tokio::time::sleep(Duration::from_millis(40)).await;
    let (_, tap_error) = tool(&t.buli, &sid, "sim_tap", json!({ "x": 100, "y": 100, "screenshot": false })).await;
    let (_, swipe_error) = swipe.await.unwrap();
    assert!(!tap_error && !swipe_error);

    let log = t.bridge_log().await;
    let phases: Vec<String> = log.iter().filter(|c| c["t"] == "touch").map(|c| c["phase"].as_str().unwrap().to_string()).collect();
    // One whole swipe (down, moves, up), then the tap: never a second "down" before the first "up".
    let first_up = phases.iter().position(|p| p == "up").unwrap();
    assert_eq!(phases[0], "down");
    assert!(first_up >= 4, "a swipe has several moves: {phases:?}");
    assert!(phases[1..first_up].iter().all(|p| p == "move"), "{phases:?}");
    assert_eq!(phases[first_up + 1..], ["down", "up"]);
    // The swipe goes from the bottom of the screen towards the top.
    let ys: Vec<f64> = log.iter().filter(|c| c["t"] == "touch").take(first_up + 1).map(|c| c["y"].as_f64().unwrap()).collect();
    assert!(ys.windows(2).all(|w| w[1] <= w[0]), "{ys:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn typing_sends_keys_accents_included_and_pastes_what_has_no_key() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let sid = session(&t.buli, &dev, "Typing").await;
    rpc(&t.buli, "sim.connect", json!({ "sessionId": sid, "udid": AIR })).await;
    t.clear_bridge_log();

    let (content, is_error) = tool(&t.buli, &sid, "sim_type", json!({ "text": "Hé", "screenshot": false })).await;
    assert!(!is_error, "{content:?}");
    let keys = |log: &[Value]| -> Vec<(u64, bool)> { log.iter().filter(|c| c["t"] == "key").map(|c| (c["usage"].as_u64().unwrap(), c["down"].as_bool().unwrap())).collect() };
    // "H": Shift down, h down, h up, Shift up. "é", as on a Mac keyboard: Option-e, then e.
    assert_eq!(keys(&t.bridge_log().await), [(0xE1, true), (0x0B, true), (0x0B, false), (0xE1, false), (0xE2, true), (0x08, true), (0x08, false), (0xE2, false), (0x08, true), (0x08, false)]);
    // The pasteboard is left alone when keys can do it.
    assert!(t.simctl()["pasteboard"][AIR].is_null());

    // An emoji has no key: it is pasted, ⌘V after the pasteboard was filled.
    t.clear_bridge_log();
    let (content, is_error) = tool(&t.buli, &sid, "sim_type", json!({ "text": "😀", "screenshot": false })).await;
    assert!(!is_error, "{content:?}");
    assert_eq!(keys(&t.bridge_log().await), [(0xE3, true), (0x19, true), (0x19, false), (0xE3, false)]);
    assert_eq!(t.simctl()["pasteboard"][AIR], "😀");

    t.clear_bridge_log();
    let (content, is_error) = tool(&t.buli, &sid, "sim_press", json!({ "key": "home", "screenshot": false })).await;
    assert!(!is_error, "{content:?}");
    tool(&t.buli, &sid, "sim_press", json!({ "key": "enter", "screenshot": false })).await;
    let log = t.bridge_log().await;
    assert_eq!(log[0], json!({ "t": "button", "name": "home" }));
    assert_eq!(log[1], json!({ "t": "key", "usage": 40, "down": true }));
    let (content, is_error) = tool(&t.buli, &sid, "sim_press", json!({ "key": "f13" })).await;
    assert!(is_error);
    assert!(content[0]["text"].as_str().unwrap().contains("Unknown key: f13"));
}

#[tokio::test(flavor = "multi_thread")]
async fn launching_opening_urls_and_appearance_go_through_simctl() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let sid = session(&t.buli, &dev, "Launch").await;
    rpc(&t.buli, "sim.connect", json!({ "sessionId": sid, "udid": AIR })).await;

    let (content, is_error) = tool(&t.buli, &sid, "sim_launch", json!({ "bundle_id": "com.example.orbit", "relaunch": true })).await;
    assert!(!is_error, "{content:?}");
    assert_eq!(content[1]["type"], "image");
    tool(&t.buli, &sid, "sim_open_url", json!({ "url": "orbit://inbox", "screenshot": false })).await;
    let log = t.simctl()["log"].as_array().unwrap().clone();
    let at = |cmd: &Value| log.iter().position(|c| c == cmd).unwrap_or_else(|| panic!("{cmd} was not called: {log:?}"));
    assert!(at(&json!(["terminate", AIR, "com.example.orbit"])) < at(&json!(["launch", AIR, "com.example.orbit"])));
    at(&json!(["openurl", AIR, "orbit://inbox"]));

    assert_eq!(rpc(&t.buli, "sim.appearance", json!({ "sessionId": sid })).await["appearance"], "light");
    rpc(&t.buli, "sim.appearance", json!({ "sessionId": sid, "value": "dark" })).await;
    assert_eq!(rpc(&t.buli, "sim.appearance", json!({ "sessionId": sid })).await["appearance"], "dark");
    assert!(rpc_err(&t.buli, "sim.appearance", json!({ "sessionId": sid, "value": "sepia" })).await.contains("light or dark"));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_users_screenshot_is_stored_as_an_attachment() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let sid = session(&t.buli, &dev, "Shots").await;
    rpc(&t.buli, "sim.connect", json!({ "sessionId": sid, "udid": AIR })).await;
    t.clear_bridge_log();

    let a = rpc(&t.buli, "sim.screenshot", json!({ "sessionId": sid })).await;
    assert_eq!(a["kind"], "image");
    assert!(a["name"].as_str().unwrap().starts_with("iPhone Air "), "{a}");
    assert!(a["name"].as_str().unwrap().ends_with(".png"));
    let path = PathBuf::from(a["path"].as_str().unwrap());
    assert!(path.starts_with(t.buli.attachments_dir()));
    assert!(std::fs::metadata(&path).unwrap().len() > 0);
    // Full resolution, as a PNG — not the reduced picture Claude gets.
    let first = t.bridge_log().await[0].clone();
    assert_eq!(first, json!({ "t": "shot", "id": first["id"], "maxEdge": 0, "format": "png" }));
    // Claude's own screenshot is a reduced JPEG, returned as an image block.
    let (content, is_error) = tool(&t.buli, &sid, "sim_screenshot", json!({})).await;
    assert!(!is_error);
    assert!(content[0]["text"].as_str().unwrap().contains("721×1568 px"));
    assert_eq!(content[1]["type"], "image");
}

#[tokio::test(flavor = "multi_thread")]
async fn simulator_tools_exist_only_for_development_sessions_with_xcode() {
    let t = boot().await;
    let (dev, general) = spaces(&t).await;
    let dev_sid = session(&t.buli, &dev, "Mobile work").await;
    let general_sid = rpc(&t.buli, "session.create", json!({ "sectionId": general, "title": "Notes" })).await["id"].as_str().unwrap().to_string();

    let names = tool_names(&t.buli, &dev_sid);
    for expected in ["sim_list", "sim_connect", "sim_screenshot", "sim_tap", "sim_swipe", "sim_type", "sim_press", "sim_launch", "sim_open_url"] {
        assert!(names.contains(&expected.to_string()), "{expected} is missing from {names:?}");
    }
    assert!(names.contains(&"save_artifact".to_string()));
    assert!(!tool_names(&t.buli, &general_sid).iter().any(|n| n.starts_with("sim_")));
    let (content, is_error) = tool(&t.buli, &general_sid, "sim_list", json!({})).await;
    assert!(is_error);
    assert!(content[0]["text"].as_str().unwrap().contains("not available in this session"));
    assert!(rpc_err(&t.buli, "sim.connect", json!({ "sessionId": general_sid, "udid": AIR })).await.contains("Development spaces only"));

    // Before a device is connected, Claude is told what to do instead of getting a crash.
    let (content, is_error) = tool(&t.buli, &dev_sid, "sim_tap", json!({ "x": 1, "y": 1 })).await;
    assert!(is_error);
    assert!(content[0]["text"].as_str().unwrap().contains("No simulator is connected to this session"));
    let (content, _) = tool(&t.buli, &dev_sid, "sim_list", json!({})).await;
    let listing = content[0]["text"].as_str().unwrap();
    assert!(listing.contains("call sim_connect"), "{listing}");
    assert!(listing.contains("- iPhone Air · iOS 27.2 · booted · udid AIR-0001"), "{listing}");

    // No Xcode: a reason a person can read, and no simulator tool at all.
    t.buli.sims.configure(SimConfig { simctl: Some(PathBuf::from("/nonexistent/simctl")), ..fakes(t.dir.path()) });
    let status = rpc(&t.buli, "sim.status", json!({})).await;
    assert_eq!(status["available"], false);
    assert!(status["reason"].as_str().unwrap().starts_with("Xcode was not found on this Mac."));
    assert!(!tool_names(&t.buli, &dev_sid).iter().any(|n| n.starts_with("sim_")));
    assert!(rpc_err(&t.buli, "sim.devices", json!({ "sessionId": dev_sid })).await.starts_with("Xcode was not found"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unsupported_xcode_is_reported_and_leaves_nothing_claimed() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let sid = session(&t.buli, &dev, "New Xcode").await;
    // A device whose bridge fails the way a missing private class does.
    rpc(&t.buli, "sim.devices", json!({ "sessionId": sid })).await;
    let mut state = t.simctl();
    state["devices"]["com.apple.CoreSimulator.SimRuntime.iOS-27-2"].as_array_mut().unwrap().push(json!({ "udid": "UNSUPPORTED-0009", "name": "iPhone 18 Pro", "state": "Booted", "isAvailable": true }));
    std::fs::write(t.state_file(), state.to_string()).unwrap();

    let err = rpc_err(&t.buli, "sim.connect", json!({ "sessionId": sid, "udid": "UNSUPPORTED-0009" })).await;
    assert!(err.contains("Missing: SimulatorKit.SimDeviceLegacyHIDClient"), "{err}");
    assert!(t.buli.sim_claims().unwrap().is_empty());
    let status = rpc(&t.buli, "sim.status", json!({})).await;
    assert_eq!(status["available"], false);
    assert!(status["reason"].as_str().unwrap().contains("not supported yet"));
    assert!(status["detail"].as_str().unwrap().contains("Missing: SimulatorKit.SimDeviceLegacyHIDClient"));
    // The rest of Buli carries on.
    assert!(rpc(&t.buli, "snapshot", json!({})).await["sessions"].as_array().unwrap().len() == 1);
    // "Check again" looks afresh.
    assert_eq!(rpc(&t.buli, "sim.status", json!({ "recheck": true })).await["available"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_stops_is_noticed_and_can_be_restarted() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let sid = session(&t.buli, &dev, "Crash").await;
    rpc(&t.buli, "sim.connect", json!({ "sessionId": sid, "udid": AIR })).await;

    // The device shuts down behind our back (another tool, a crash).
    t.set_device_state(AIR, "Shutdown");
    let buli = t.buli.clone();
    let s = sid.clone();
    let mut stopped = false;
    for _ in 0..200 {
        let (content, is_error) = tool(&buli, &s, "sim_screenshot", json!({})).await;
        if is_error && content[0]["text"].as_str().unwrap().contains("The simulator is not running") {
            stopped = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(stopped, "the stopped device was not noticed");
    // The session still holds it, so "Restart" is one call.
    assert_eq!(t.buli.sim_claims().unwrap().len(), 1);
    rpc(&t.buli, "sim.connect", json!({ "sessionId": sid, "udid": AIR })).await;
    assert_eq!(t.device_state(AIR), "Booted");
    let (_, is_error) = tool(&t.buli, &sid, "sim_screenshot", json!({})).await;
    assert!(!is_error);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_claim_survives_a_daemon_restart() {
    let t = boot().await;
    let (dev, _) = spaces(&t).await;
    let sid = session(&t.buli, &dev, "Restart").await;
    rpc(&t.buli, "sim.connect", json!({ "sessionId": sid, "udid": AIR })).await;
    // The daemon goes away with its bridges; the store stays.
    t.buli.sims.stop_all();

    let buli = boot_in(t.dir.path()).await;
    let snap = rpc(&buli, "snapshot", json!({})).await;
    assert_eq!(sims(&snap).len(), 1);
    assert_eq!(sims(&snap)[0]["sessionId"], sid.as_str());
    // The bridge is started again on first use.
    let (content, is_error) = tool(&buli, &sid, "sim_screenshot", json!({})).await;
    assert!(!is_error, "{content:?}");
}
