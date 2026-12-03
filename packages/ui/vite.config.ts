import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

const root = import.meta.dirname;

// Peer and runtime dependencies stay out of dist; the consumer's bundler resolves them once.
const external = [
  /^react($|\/)/,
  /^react-dom($|\/)/,
  /^motion($|\/)/,
  /^lucide-react($|\/)/,
  /^marked($|\/)/,
  /^highlight\.js($|\/)/,
  /^clsx($|\/)/,
  /^three($|\/)/,
  /^@moonpie\/shared($|\/)/,
];

// Library build (ESM + one CSS file) so non-Vite consumers can use dist/.
// Vite apps in this monorepo (web, desktop) consume ./src directly.
// Output: index.js, charts.js, markdown.js, styles.js (empty; it only carries the global CSS) and ui.css,
// plus the variable-font .woff2 files that ui.css references.
export default defineConfig({
  plugins: [react()],
  build: {
    lib: {
      entry: {
        index: resolve(root, 'src/index.ts'),
        charts: resolve(root, 'src/charts/index.ts'),
        media: resolve(root, 'src/media/index.ts'),
        decisions: resolve(root, 'src/decisions/index.ts'),
        training: resolve(root, 'src/training/index.ts'),
        'avatar-studio': resolve(root, 'src/avatar-studio/index.ts'),
        memory: resolve(root, 'src/memory/index.ts'),
        translate: resolve(root, 'src/translate/index.ts'),
        markdown: resolve(root, 'src/markdown/index.ts'),
        appearance: resolve(root, 'src/theme/AppearancePanel.tsx'),
        styles: resolve(root, 'src/styles.ts'),
      },
      formats: ['es'],
      cssFileName: 'ui',
    },
    cssCodeSplit: false,
    // Vite 8 bundles with Rolldown.
    rolldownOptions: { external },
  },
  test: { environment: 'node', include: ['test/**/*.test.ts', 'test/**/*.test.tsx'] },
});
