import { defineConfig } from '@playwright/test';

// One worker: the tests share one small model with four slots, and each test owns a whole Electron app.
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  retries: process.env.MOONPIE_E2E_RETRIES ? Number(process.env.MOONPIE_E2E_RETRIES) : 1,
  reporter: [['list']],
  outputDir: '.tmp/results',
});
