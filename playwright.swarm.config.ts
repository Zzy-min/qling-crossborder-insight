import { defineConfig } from '@playwright/test'

// Independent config for the verify:swarm "fake users" harness.
// Product code and the existing tests/e2e/* + playwright.config.ts are untouched.
export default defineConfig({
  testDir: './tests/swarm',
  testMatch: '**/*.swarm.ts',
  outputDir: './artifacts/swarm/.test-results',
  timeout: 240_000,
  expect: { timeout: 12_000 },
  fullyParallel: true,
  workers: 7,
  retries: 0,
  reporter: 'line',
  use: {
    baseURL: 'http://127.0.0.1:5182',
    channel: 'chrome',
    headless: true,
    trace: 'retain-on-failure',
    viewport: { width: 1440, height: 900 },
  },
  webServer: {
    command: 'npm run dev -- --port 5182',
    url: 'http://127.0.0.1:5182',
    reuseExistingServer: false,
    // Keep vite's logs out of the JSON reporter stream (verify-swarm.mjs parses it).
    stdout: 'ignore',
    stderr: 'ignore',
    timeout: 120_000,
  },
})
