// A production-like dev server for timing the UI without `vite build`:
//
//   MOONPIE_DEV_SERVER=http://127.0.0.1:7720 NODE_ENV=production PERF_CACHE=/some/empty/dir \
//     npx vite --config scripts/vite.perf.config.mjs --mode production --port 7811 --strictPort --host 127.0.0.1
//
// It is the project's own config with a separate dependency cache (PERF_CACHE), so React is pre-bundled as its
// production build (no development checks, the production JSX runtime) without disturbing the cache that ordinary
// dev servers share. Modules are still served one by one and unminified, so numbers are an upper bound for a real build.
import { fileURLToPath } from 'node:url';
import { mergeConfig } from 'vite';
import base from '../vite.config.ts';

export default mergeConfig(base, {
  root: fileURLToPath(new URL('..', import.meta.url)),
  cacheDir: process.env.PERF_CACHE ?? fileURLToPath(new URL('../node_modules/.vite-perf', import.meta.url)),
  // No hot reload: a file saved by someone else must not reload the page in the middle of a measurement.
  server: { hmr: false },
});
