import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';

/**
 * Writes `<file>.br` and `<file>.gz` next to every text asset of the build, so the server can answer
 * `Accept-Encoding` without compressing anything at request time (it serves the sibling when one exists).
 */
function precompress(): Plugin {
  let outDir = 'dist';
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const file = resolve(dir, name); return statSync(file).isDirectory() ? walk(file) : [file]; });
  return {
    name: 'moonpie-precompress',
    apply: 'build',
    configResolved(config) { outDir = resolve(config.root, config.build.outDir); },
    closeBundle() {
      for (const file of walk(outDir)) {
        if (!/\.(js|css|html|svg|json|webmanifest|txt)$/.test(file)) continue;
        const raw = readFileSync(file);
        if (raw.length < 1024) continue;
        writeFileSync(`${file}.br`, brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }));
        writeFileSync(`${file}.gz`, gzipSync(raw, { level: 9 }));
      }
    },
  };
}

/**
 * Calls the bundler may drop when their result is unused. With zod aliased to `src/api/zod-inert.ts`, `z.object(…)`,
 * `z.string().describe(…)` and `SomeSchema.extend(…)` build nothing and touch nothing, but the bundler cannot know
 * that: without this, every schema of a `@moonpie/shared` module the app uses (and every `.describe()` text) stayed
 * in the bundle. Names: `z` plus every `…Schema` constant the shared build defines (capitalised, so app helpers
 * such as `resolveSchema` are not affected). `test/bundle/budget.test.ts` holds the result.
 */
function inertSchemaNames(): string[] {
  const dist = fileURLToPath(new URL('../../packages/shared/dist', import.meta.url));
  const names = new Set(['z']);
  const walkJs = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const file = resolve(dir, name); return statSync(file).isDirectory() ? walkJs(file) : file.endsWith('.js') ? [file] : []; });
  try {
    for (const file of walkJs(dist)) for (const m of readFileSync(file, 'utf8').matchAll(/\bconst ([A-Z]\w*Schema)\s*=/g)) names.add(m[1] as string);
  } catch { /* shared not built yet: `z` alone still drops most of it */ }
  return [...names];
}

// The web UI is served same-origin by @moonpie/server. In dev, API calls are proxied to the staging listener
// unless VITE_MOCK=1, in which case the in-app mock server answers them.
const target = process.env.MOONPIE_DEV_SERVER ?? 'http://127.0.0.1:7700';
const mock = process.env.VITE_MOCK === '1';

export default defineConfig({
  plugins: [react(), precompress()],
  // The real bundle never runs a zod schema (only the server and the in-app mock do): see src/api/zod-inert.ts.
  resolve: mock ? {} : { alias: [{ find: /^zod$/, replacement: fileURLToPath(new URL('./src/api/zod-inert.ts', import.meta.url)) }] },
  server: {
    proxy: mock
      ? undefined
      : {
          '/api': { target, changeOrigin: false, ws: true },
          '/v1': { target, changeOrigin: false },
          '/health': { target },
          '/metrics': { target },
          '/downloads/': { target },
        },
  },
  build: {
    // Two pages: the app, and the focused single-studio entry that `studio:<kind>` listeners serve.
    rollupOptions: {
      treeshake: mock ? undefined : { manualPureFunctions: inertSchemaNames() },
      // `share.html` is the visitor's page of a share link (`/s/<token>`, docs/SHARE-SLICES.md): no app shell, no session.
      input: { main: 'index.html', studio: 'studio.html', share: 'share.html' },
      // Libraries that change only on a dependency update get chunks of their own, so an app release does not make
      // browsers download React and the animation runtime again.
      output: {
        advancedChunks: {
          groups: [
            { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: 'motion', test: /node_modules[\\/](motion|motion-dom|motion-utils|framer-motion)[\\/]/, priority: 20 },
          ],
        },
      },
    },
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 700,
  },
});
