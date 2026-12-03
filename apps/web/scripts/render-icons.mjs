// Renders the favicon, PWA icons and social image from the brand SVG masters in packages/ui/src/brand.
// Usage: npm run icons -w @moonpie/web
import { Resvg } from '@resvg/resvg-js';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const brand = resolve(here, '../../../packages/ui/src/brand');
const out = resolve(here, '../public');
mkdirSync(out, { recursive: true });

const mark = readFileSync(join(brand, 'moonpie-mark.svg'), 'utf8');
const maskable = readFileSync(join(brand, 'moonpie-maskable.svg'), 'utf8');
// Browser tabs draw the icon at 16 to 48 px, where the glow and the circuit traces turn to mud: they get the small
// mark (heavier lines, no traces); at 16 px the tiny one (only the outline, so the bite still reads).
const small = readFileSync(join(brand, 'moonpie-mark-small.svg'), 'utf8');
const tiny = readFileSync(join(brand, 'moonpie-mark-tiny.svg'), 'utf8');

// Fraunces for the wordmark on the social image. resvg reads ttf/otf/woff2; if none is found the wordmark is
// simply left to the fallback serif.
function fontFiles() {
  try {
    const require = createRequire(import.meta.url);
    const dir = join(dirname(require.resolve('@fontsource-variable/fraunces/package.json')), 'files');
    return readdirSync(dir)
      .filter((f) => /^fraunces-latin-(soft|wght)-normal\.woff2$/.test(f))
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

function png(svg, width, name) {
  const r = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: true, serifFamily: 'DejaVu Serif' },
  });
  const data = r.render().asPng();
  writeFileSync(join(out, name), data);
  console.log(`${name.padEnd(26)} ${width}px  ${(data.length / 1024).toFixed(1)} KB`);
}

copyFileSync(join(brand, 'moonpie-mark-small.svg'), join(out, 'favicon.svg'));
copyFileSync(join(brand, 'moonpie-mark.svg'), join(out, 'icon.svg'));
png(tiny, 16, 'favicon-16.png');
png(small, 32, 'favicon-32.png');
png(small, 48, 'favicon-48.png');
png(mark, 180, 'apple-touch-icon.png');
png(mark, 192, 'icon-192.png');
png(mark, 512, 'icon-512.png');
png(maskable, 512, 'icon-maskable-512.png');

// Social image: the mark (inlined, ids prefixed so they cannot clash) beside the wordmark on a night sky.
const inner = mark
  .replace(/^[\s\S]*?<svg[^>]*>/, '')
  .replace(/<\/svg>\s*$/, '');
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const stars = Array.from({ length: 90 }, () => {
  const x = rnd() * 1200, y = rnd() * 630, r = 0.6 + rnd() * 1.6, o = 0.25 + rnd() * 0.6;
  return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(2)}" opacity="${o.toFixed(2)}"/>`;
}).join('');
const og = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <radialGradient id="og-sky" cx="30%" cy="20%" r="110%"><stop offset="0" stop-color="#2b2768"/><stop offset=".5" stop-color="#110f2c"/><stop offset="1" stop-color="#07061a"/></radialGradient>
    <linearGradient id="og-aurora" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#6ee7c8" stop-opacity="0"/><stop offset=".3" stop-color="#6ee7c8" stop-opacity=".35"/><stop offset=".6" stop-color="#9d8cff" stop-opacity=".4"/><stop offset="1" stop-color="#c79bff" stop-opacity="0"/></linearGradient>
    <linearGradient id="og-word" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fffaf0"/><stop offset="1" stop-color="#f2d6a8"/></linearGradient>
    <filter id="og-blur" x="-20%" y="-100%" width="140%" height="300%"><feGaussianBlur stdDeviation="38"/></filter>
  </defs>
  <rect width="1200" height="630" fill="url(#og-sky)"/>
  <g filter="url(#og-blur)"><path d="M-50 470C250 330 520 520 800 400s380-120 500-60v120H-50z" fill="url(#og-aurora)"/></g>
  <g fill="#fff3dc">${stars}</g>
  <svg x="96" y="145" width="340" height="340" viewBox="0 0 128 128">${inner}</svg>
  <text x="486" y="335" font-family="Fraunces Variable, Fraunces, DejaVu Serif, Georgia, serif" font-weight="600" font-size="150" letter-spacing="-4" fill="url(#og-word)">Moon-Pie</text>
  <text x="496" y="400" font-family="Fraunces Variable, Fraunces, DejaVu Serif, Georgia, serif" font-weight="400" font-size="38" fill="#c9c2e0">Your own AI server, freshly baked.</text>
</svg>`;
// resvg cannot read woff2, so the wordmark is set in Fraunces through headless Chromium when Playwright is
// available, and falls back to resvg with a system serif otherwise.
async function ogWithBrowser() {
  const woff = fontFiles().find((f) => f.includes('soft')) ?? fontFiles()[0];
  if (!woff) throw new Error('Fraunces not found');
  const { chromium } = await import('playwright');
  const face = `@font-face{font-family:'Fraunces Variable';font-weight:100 900;src:url(data:font/woff2;base64,${readFileSync(woff).toString('base64')}) format('woff2');}`;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
    await page.setContent(`<style>${face}html,body{margin:0;background:#07061a}svg{display:block}text{font-variation-settings:'SOFT' 100}</style>${og}`);
    await page.evaluate(() => document.fonts.ready);
    const data = await page.screenshot({ type: 'png' });
    writeFileSync(join(out, 'og-image.png'), data);
    console.log(`${'og-image.png'.padEnd(26)} 1200px  ${(data.length / 1024).toFixed(1)} KB (chromium, Fraunces)`);
  } finally {
    await browser.close();
  }
}
try {
  await ogWithBrowser();
} catch (e) {
  console.warn(`og-image: browser render unavailable (${e.message.split('\n')[0]}); using resvg with a system serif`);
  png(og, 1200, 'og-image.png');
}

writeFileSync(
  join(out, 'manifest.webmanifest'),
  JSON.stringify(
    {
      name: 'Moon-Pie',
      short_name: 'Moon-Pie',
      description: 'Self-hosted AI server: chat, studio, agents, keys and a live monitor.',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      theme_color: '#0a0920',
      background_color: '#0a0920',
      icons: [
        { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      ],
    },
    null,
    2,
  ) + '\n',
);
console.log('manifest.webmanifest');
