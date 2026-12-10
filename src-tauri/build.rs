use std::{env, path::PathBuf, process::Command};

fn main() {
    build_dictation();
    tauri_build::build();
}

/// Compiles `swift/Dictation.swift` into a static library linked into the app,
/// so speech/microphone permission prompts are attributed to the app itself.
fn build_dictation() {
    let src = "swift/Dictation.swift";
    println!("cargo:rerun-if-changed={src}");
    println!("cargo:rerun-if-changed=Info.plist");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        other => other,
    }
    .to_string();
    let min = env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_else(|_| "13.0".into());
    let lib = out.join("libbulidictation.a");
    let optimize = env::var("PROFILE").as_deref() == Ok("release");

    let mut cmd = Command::new("xcrun");
    cmd.args(["swiftc", "-emit-library", "-static", "-parse-as-library", "-swift-version", "5"])
        .args(["-module-name", "BuliDictation"])
        .args(["-target", &format!("{arch}-apple-macosx{min}")])
        .arg(if optimize { "-O" } else { "-Onone" })
        .arg(src)
        .arg("-o")
        .arg(&lib);
    let status = cmd.status().expect("swiftc not found: install the Xcode command line tools");
    assert!(status.success(), "swiftc failed to compile {src}");

    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=bulidictation");
    for fw in ["Foundation", "AVFoundation", "Speech", "CoreMedia"] {
        println!("cargo:rustc-link-lib=framework={fw}");
    }
    // Swift runtime: system dylibs, plus the toolchain dir for compatibility shims.
    if let Some(sdk) = xcrun(&["--sdk", "macosx", "--show-sdk-path"]) {
        println!("cargo:rustc-link-search=native={sdk}/usr/lib/swift");
    }
    if let Some(swiftc) = xcrun(&["--find", "swiftc"]) {
        if let Some(usr) = PathBuf::from(swiftc).parent().and_then(|p| p.parent()) {
            println!("cargo:rustc-link-search=native={}", usr.join("lib/swift/macosx").display());
        }
    }
    println!("cargo:rustc-link-search=native=/usr/lib/swift");
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
}

fn xcrun(args: &[&str]) -> Option<String> {
    let out = Command::new("xcrun").args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string()).filter(|s| !s.is_empty())
}
