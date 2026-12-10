# Buli: build the macOS app and install it in /Applications.
#   make build    builds the release app, quits the running one, replaces it and relaunches it
#   make bundle   only builds the release app

APP_NAME := Buli
BUNDLE   := target/release/bundle/macos/$(APP_NAME).app
DEST     := /Applications/$(APP_NAME).app
PNPM     ?= pnpm
# Optional: the name of a certificate in your login keychain, e.g.
#   make build SIGN_IDENTITY="Apple Development: Your Name (TEAMID)"
# Signed with one, the Keychain recognises the daemon from one build to the next, so "Always
# Allow" on its prompt holds. Without it the build is ad-hoc signed and the Keychain asks again.
SIGN_IDENTITY ?=

.PHONY: build bundle sign install stop start

build: bundle install

bundle:
	$(PNPM) tauri build --bundles app
	@$(MAKE) --no-print-directory sign

# Stable identifiers too: an ad-hoc build names its binaries after their hash.
sign:
	@if [ -z "$(SIGN_IDENTITY)" ]; then \
		echo "SIGN_IDENTITY is not set: the app stays ad-hoc signed"; \
	elif security find-identity -v -p codesigning | grep -qF "$(SIGN_IDENTITY)"; then \
		echo "Signing with $(SIGN_IDENTITY)…"; \
		codesign --force --sign "$(SIGN_IDENTITY)" --identifier dev.buli.app.daemon "$(BUNDLE)/Contents/MacOS/buli-daemon" && \
		codesign --force --sign "$(SIGN_IDENTITY)" --identifier dev.buli.app.sim "$(BUNDLE)/Contents/MacOS/buli-sim" && \
		codesign --force --sign "$(SIGN_IDENTITY)" --identifier dev.buli.app --entitlements src-tauri/Entitlements.plist "$(BUNDLE)"; \
	else \
		echo "$(SIGN_IDENTITY) not in the keychain: the app stays ad-hoc signed" >&2; \
	fi

# The daemon outlives the app and keeps the sessions: the new app replaces it if it is outdated.
install: stop
	@test -d "$(BUNDLE)" || { echo "$(BUNDLE) not found: run make bundle first" >&2; exit 1; }
	rm -rf "$(DEST)"
	ditto "$(BUNDLE)" "$(DEST)"
	@$(MAKE) --no-print-directory start

# `( |$$)`: the app only. buli-daemon lives in the same folder and must keep running.
stop:
	@if pgrep -f "$(DEST)/Contents/MacOS/buli( |$$)" >/dev/null; then \
		echo "Quitting $(APP_NAME)…"; \
		osascript -e 'quit app "$(APP_NAME)"' >/dev/null 2>&1 || true; \
		for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -f "$(DEST)/Contents/MacOS/buli( |$$)" >/dev/null || break; sleep 0.5; done; \
		pkill -f "$(DEST)/Contents/MacOS/buli( |$$)" 2>/dev/null || true; \
	fi

start:
	open "$(DEST)"
