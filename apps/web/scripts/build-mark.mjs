// Writes the static brand SVGs (the masters the favicon, PWA and desktop icons are rendered from) from the mark
// geometry in packages/ui/src/brand/mark.ts, so they stay equal to the React <Logo>.
// Usage: node scripts/build-mark.mjs [outDir]   (default: packages/ui/src/brand; also copies brand/moonpie-mark.svg
// at the repo root), then `npm run icons` here and in apps/desktop. Needs Node 22.18+ (it imports a .ts file).
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GLITCH_CYAN, GLITCH_RED, MARK_EDGE, MARK_GLITCH_BARS, MARK_OUTLINE, MARK_PADS, MARK_TONES, MARK_TRACES, MARK_TUBE, MARK_TUBE_2, TILE_EDGE,
} from '../../../packages/ui/src/brand/mark.ts';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] ?? resolve(here, '../../../packages/ui/src/brand');
const root = resolve(here, '../../..');

/**
 * One SVG of the mark.
 *   tone    a key of MARK_TONES
 *   tile    'round' (app icon), 'square' (maskable: the OS cuts its own shape) or 'none'
 *   traces  draw the circuit traces on the tile (large sizes only)
 *   scale   shrink the pie towards the centre (maskable safe zone)
 *   small   heavier lines, no inner edge or second tube, no blur (16 to 48 px)
 */
export function markSvg({ tone = 'amber', tile = 'round', traces = true, scale = 1, small = false, tiny = false } = {}) {
  const t = MARK_TONES[tone];
  const w = small ? { glow: 11, edge: 0, line: 6.4, core: 2.6, tube: 5, tubeCore: 2 } : { glow: 6, edge: 1.1, line: 2.6, core: 1, tube: 2.8, tubeCore: 1.1 };
  const tubes = tiny ? [] : small ? [MARK_TUBE] : [MARK_TUBE, MARK_TUBE_2];
  const defs = [
    `<radialGradient id="mp-night" cx="50%" cy="48%" r="72%"><stop offset="0" stop-color="${t.tile}"/><stop offset="1" stop-color="${TILE_EDGE}"/></radialGradient>`,
    small ? '' : `<filter id="mp-blur" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="3.2"/></filter>`,
    tile === 'round' ? '<clipPath id="mp-tile"><rect width="128" height="128" rx="29"/></clipPath>' : '',
  ].filter(Boolean).join('\n    ');
  const bg = tile === 'none' ? '' : `<rect width="128" height="128"${tile === 'round' ? ' rx="29"' : ''} fill="url(#mp-night)"/>`;
  const board = tile !== 'none' && traces
    ? `<g${tile === 'round' ? ' clip-path="url(#mp-tile)"' : ''} fill="none" stroke="${t.neon}" stroke-opacity=".22" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"><path d="${MARK_TRACES}"/>${MARK_PADS.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.7"/>`).join('')}</g>`
    : '';
  const lines = (stroke, a, b) => `<path d="${MARK_OUTLINE}" stroke="${stroke}" stroke-width="${a}"/>${tubes.map((d) => `<path d="${d}" stroke="${stroke}" stroke-width="${b}"/>`).join('')}`;
  const glitch = tone === 'glitch'
    ? `<g opacity=".8" style="mix-blend-mode:screen"><g transform="translate(-1.4 0)">${lines(GLITCH_RED, w.line * 0.7, w.tube * 0.6)}</g><g transform="translate(1.4 .4)">${lines(GLITCH_CYAN, w.line * 0.7, w.tube * 0.6)}</g></g>` +
      (small ? '' : `<g stroke-width="1.1">${MARK_GLITCH_BARS.map(([x, y, len], i) => `<path d="M${x} ${y}h${len}" stroke="${i % 2 ? GLITCH_CYAN : GLITCH_RED}" opacity=".7"/>`).join('')}</g>`)
    : '';
  const pie = `<g fill="none" stroke-linecap="round" stroke-linejoin="round">
    ${small ? '' : `<g filter="url(#mp-blur)" opacity=".75">${lines(t.glow, w.glow, w.glow)}</g>`}
    ${small ? `<g opacity=".35">${lines(t.glow, w.glow, w.glow)}</g>` : ''}
    ${w.edge ? `<path d="${MARK_EDGE}" stroke="${t.neon}" stroke-opacity=".42" stroke-width="${w.edge}"/>` : ''}
    ${lines(t.neon, w.line, w.tube)}
    ${glitch}
    ${lines(t.core, w.core, w.tubeCore)}
  </g>`;
  const body = scale === 1 ? pie : `<g transform="translate(64 64) scale(${scale}) translate(-64 -64)">${pie}</g>`;
  // `small` zooms in on the pie: the tile's own margin would waste a third of a 16 px favicon.
  const viewBox = small && tile === 'none' ? '22 22 84 84' : '0 0 128 128';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" role="img" aria-label="Moon-Pie">
  <defs>
    ${defs}
  </defs>
  ${bg}
  ${board}
  ${small && tile !== 'none' ? `<g transform="translate(64 64) scale(1.3) translate(-64 -64)">${pie}</g>` : body}
</svg>
`;
}

/** Single-colour glyph (currentColor), no tile, no glow: the outline and the main tube. */
export function monoSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="22 22 84 84" role="img" aria-label="Moon-Pie">
  <g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
    <path d="${MARK_OUTLINE}" stroke-width="5"/>
    <path d="${MARK_TUBE}" stroke-width="3.6"/>
  </g>
</svg>
`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mark = markSvg();
  writeFileSync(out + '/moonpie-mark.svg', mark);
  writeFileSync(root + '/brand/moonpie-mark.svg', mark);
  writeFileSync(out + '/moonpie-maskable.svg', markSvg({ tile: 'square', scale: 0.78 }));
  writeFileSync(out + '/moonpie-mark-small.svg', markSvg({ small: true, traces: false }));
  // 16 px: only the outline, so the bite still reads.
  writeFileSync(out + '/moonpie-mark-tiny.svg', markSvg({ small: true, tiny: true, traces: false }));
  writeFileSync(out + '/moonpie-mark-mono.svg', monoSvg());
  for (const tone of ['cyan', 'magenta', 'green', 'glitch']) writeFileSync(`${out}/moonpie-mark-${tone}.svg`, markSvg({ tone }));
  console.log('brand SVGs written to', out);
}
