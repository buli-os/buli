#!/bin/sh
# Runs as Tauri's beforeBundleCommand: builds the daemon in the same profile as
# the app and stages it so the bundler copies it to Contents/MacOS/buli-daemon, along
# with buli-sim, the simulator bridge the daemon's build script compiles next to it.
set -eu
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
target_dir="${CARGO_TARGET_DIR:-$root/target}"
triple="${TAURI_ENV_TARGET_TRIPLE:-}"
host="$(rustc -vV | sed -n 's/^host: //p')"
if [ "${TAURI_ENV_DEBUG:-false}" = "true" ]; then profile=debug; flag=""; else profile=release; flag="--release"; fi
if [ -n "$triple" ] && [ "$triple" != "$host" ]; then
  cargo build -p buli-daemon $flag --target "$triple"
  bin="$target_dir/$triple/$profile/buli-daemon"
else
  cargo build -p buli-daemon $flag
  bin="$target_dir/$profile/buli-daemon"
fi
mkdir -p "$root/src-tauri/staging"
cp -f "$bin" "$root/src-tauri/staging/buli-daemon"
echo "staged $bin -> src-tauri/staging/buli-daemon"
sim="$(dirname "$bin")/buli-sim"
if [ ! -x "$sim" ]; then
  echo "buli-sim was not built next to $bin: the Xcode command line tools are needed to bundle the simulator bridge" >&2
  exit 1
fi
cp -f "$sim" "$root/src-tauri/staging/buli-sim"
echo "staged $sim -> src-tauri/staging/buli-sim"
