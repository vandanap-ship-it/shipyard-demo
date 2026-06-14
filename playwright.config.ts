import { defineConfig, devices } from '@playwright/test'

// Playwright config for Shipyard integration tests.
//
// What these tests do:
//   - Spin up the static prototype on python http.server (no backend needed)
//   - Seed localStorage with a fake auth session + minimal data
//   - Drive the UI: click buttons, fill forms, verify state
//   - Fail if console has any errors OR if expected UI elements are missing
//
// Why this exists:
//   The single-file 5000-line prototype is fragile - one syntax error kills
//   the entire client side and the build doesn't catch it. These tests catch
//   that class of bug + many others.

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,        // Serial - shared static server
  workers: 1,                  // Serial again - localStorage is global
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: 'http://localhost:4322',
    trace: 'on-first-retry',
    headless: true,
    // Browser console errors fail tests by default - this is the whole
    // point: catch SyntaxErrors that would otherwise silently disable the app.
  },
  webServer: {
    command: 'python3 -m http.server 4322 --directory public',
    port: 4322,
    timeout: 10_000,
    reuseExistingServer: !process.env.CI,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
})
