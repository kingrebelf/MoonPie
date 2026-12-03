// Builds the three bundles of the desktop app into out/:
//   out/main/index.js      Electron main process (ESM; the harness and every dependency bundled in)
//   out/preload/index.cjs  sandboxed preload (CommonJS, required by sandbox: true)
//   out/renderer/          React renderer (Vite)
//   out/resources/         built-in skills copied from @moonpie/harness, tray icons
import { build as esbuild } from 'esbuild';
import { build as viteBuild } from 'vite';
import react from '@vitejs/plugin-react';
import { cp, mkdir, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(root, '../..');
// MOONPIE_OUT builds into another folder, so several builds can coexist (e.g. while one is being tested).
const out = resolve(root, process.env.MOONPIE_OUT ?? 'out');
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const want = (part) => only.length === 0 || only.includes(part);
const dev = process.argv.includes('--dev');

if (only.length === 0) await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  sourcemap: dev ? 'inline' : false,
  minify: false,
  logLevel: 'warning',
  legalComments: 'none',
};

// Build facts for the updater (src/main/build-info.ts): the GitHub repository whose Releases are an update feed,
// and whether this build is signed (macOS installs updates by itself only then).
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const repoField = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url ?? '');
const githubRepo = (process.env.MOONPIE_GITHUB_REPO || repoField).trim();
const signed = process.env.MOONPIE_SIGNED === '1' || process.env.MOONPIE_SIGNED === 'true';
// The public key that signs update feeds (docs/DESKTOP.md, "Signed update feeds"). Public, so it may live in the repo.
const keyFile = resolve(root, 'build/update-public-key.pem');
const updatePublicKey = (process.env.MOONPIE_UPDATE_PUBLIC_KEY || (existsSync(keyFile) ? readFileSync(keyFile, 'utf8') : '')).trim();
if (/PRIVATE KEY/.test(updatePublicKey)) throw new Error('MOONPIE_UPDATE_PUBLIC_KEY / build/update-public-key.pem holds a PRIVATE key: use the public one');

if (want('main')) {
  await esbuild({
    ...common,
    define: { __MOONPIE_GITHUB_REPO__: JSON.stringify(githubRepo), __MOONPIE_SIGNED__: JSON.stringify(signed), __MOONPIE_UPDATE_PUBLIC_KEY__: JSON.stringify(updatePublicKey) },
    entryPoints: [resolve(root, 'src/main/index.ts')],
    outfile: resolve(out, 'main/index.js'),
    format: 'esm',
    // Everything is bundled except Electron itself and optional native add-ons, which fall back to JavaScript.
    external: ['electron', '*.node', 'cpu-features', 'bufferutil', 'utf-8-validate'],
    banner: {
      js: "import { createRequire as __mpCreateRequire } from 'node:module';\nimport { fileURLToPath as __mpFileURLToPath } from 'node:url';\nimport { dirname as __mpDirname } from 'node:path';\nconst require = __mpCreateRequire(import.meta.url);\nconst __filename = __mpFileURLToPath(import.meta.url);\nconst __dirname = __mpDirname(__filename);",
    },
  });
}

if (want('preload')) {
  await esbuild({
    ...common,
    entryPoints: [resolve(root, 'src/preload/index.ts')],
    outfile: resolve(out, 'preload/index.cjs'),
    format: 'cjs',
    external: ['electron'],
  });
  await esbuild({
    ...common,
    entryPoints: [resolve(root, 'src/preload/overlay.ts')],
    outfile: resolve(out, 'preload/overlay.cjs'),
    format: 'cjs',
    external: ['electron'],
  });
  await esbuild({
    ...common,
    entryPoints: [resolve(root, 'src/preload/quickask.ts')],
    outfile: resolve(out, 'preload/quickask.cjs'),
    format: 'cjs',
    external: ['electron'],
  });
}

if (want('renderer')) {
  // The no-flash theme script of the design system: a classic file next to the pages (the CSP allows no inline script).
  await mkdir(resolve(root, 'src/renderer/public'), { recursive: true });
  await cp(resolve(repo, 'packages/ui/src/theme/theme-boot.js'), resolve(root, 'src/renderer/public/theme-boot.js'));
  await viteBuild({
    configFile: false,
    root: resolve(root, 'src/renderer'),
    base: './',
    plugins: [react()],
    resolve: { dedupe: ['react', 'react-dom'] },
    logLevel: 'warn',
    build: {
      outDir: resolve(out, 'renderer'),
      emptyOutDir: true,
      target: 'chrome130',
      sourcemap: dev,
      chunkSizeWarningLimit: 4000,
      rollupOptions: {
        input: {
          index: resolve(root, 'src/renderer/index.html'),
          overlay: resolve(root, 'src/renderer/overlay.html'),
          quickask: resolve(root, 'src/renderer/quickask.html'),
        },
      },
    },
  });
}

if (want('resources')) {
  const res = resolve(out, 'resources');
  await mkdir(res, { recursive: true });
  await cp(resolve(repo, 'packages/harness/skills'), resolve(res, 'skills'), { recursive: true });
  if (existsSync(resolve(root, 'resources'))) await cp(resolve(root, 'resources'), res, { recursive: true });
}

console.log('built', only.length ? only.join(', ') : 'main, preload, renderer, resources', `(update repo: ${githubRepo || 'none'}, signed: ${signed})`);
