import { defineConfig } from '@playwright/test';

// The file-links test brings its own server and a scripted model (no GPU), so it does not need the shared gateway.
//   MOONPIE_OUT=out-filelinks node scripts/build.mjs && MOONPIE_E2E_OUT=out-filelinks npx playwright test -c e2e/file-links.config.ts
export default defineConfig({
  testDir: '.',
  testMatch: 'file-links.spec.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: '.tmp/results-filelinks',
});
