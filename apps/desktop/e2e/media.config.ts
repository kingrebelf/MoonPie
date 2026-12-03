import { defineConfig } from '@playwright/test';

// The media test brings its own server (fake generator workers, scripted model) on ports 7700-7709, so it does not
// need the shared gateway of playwright.config.ts.

export default defineConfig({
  testDir: '.',
  testMatch: 'media.spec.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 300_000,
  expect: { timeout: 20_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: '.tmp/results-media',
});
