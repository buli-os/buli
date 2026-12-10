import { defineConfig } from "@playwright/test";

/**
 * End-to-end tests drive the real UI against a real `buli-daemon` daemon and a scripted Claude CLI.
 * The specs share one daemon and build on each other's state, so they run in order, one worker.
 */
export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:1431",
    channel: "chrome",
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    permissions: ["clipboard-read", "clipboard-write"],
  },
  webServer: [
    { command: "node e2e/server.mjs", url: "http://127.0.0.1:14398/info", reuseExistingServer: false, stdout: "ignore" },
    { command: "pnpm exec vite --port 1431 --strictPort --bypass-lock", url: "http://localhost:1431", reuseExistingServer: false, env: { VITE_BULI_DAEMON_URL: "http://127.0.0.1:14399", VITE_BULI_DAEMON_TOKEN: "e2e" } },
  ],
});
