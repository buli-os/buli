//! Compiles `native/buli-sim.m`, the bridge to the iOS simulator, next to the daemon binary.
//! Without the Xcode command line tools the daemon still builds: the simulator panel then
//! reports that the bridge is missing.

use std::path::PathBuf;
use std::process::Command;

fn main() {
    let src = "native/buli-sim.m";
    println!("cargo:rerun-if-changed={src}");
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    // OUT_DIR is target/<profile>/build/buli-daemon-<hash>/out: the daemon binary lands three levels up.
    let Some(bin_dir) = out.ancestors().nth(3).map(PathBuf::from) else { return };
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default().as_str() {
        "aarch64" => "arm64".to_string(),
        other => other.to_string(),
    };
    let min = std::env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_else(|_| "13.0".into());
    let bridge = bin_dir.join("buli-sim");
    let optimize = if std::env::var("PROFILE").as_deref() == Ok("release") { "-O2" } else { "-O1" };
    let status = Command::new("xcrun")
        .args(["clang", "-fno-objc-arc", optimize, "-Wall", "-Wno-deprecated-declarations"])
        .args(["-target", &format!("{arch}-apple-macosx{min}")])
        .args(["-framework", "Foundation", "-framework", "IOSurface", "-framework", "CoreImage", "-framework", "CoreGraphics", "-framework", "ImageIO"])
        .arg(src)
        .arg("-o")
        .arg(&bridge)
        .status();
    match status {
        Ok(s) if s.success() => println!("cargo:rustc-env=BULI_SIM_BUILT={}", bridge.display()),
        _ => println!("cargo:warning=buli-sim was not built (xcrun clang failed): the iOS Simulator panel will be unavailable"),
    }
}
