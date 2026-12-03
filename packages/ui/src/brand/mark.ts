/**
 * Geometry and colours of the Moon-Pie mark: a bitten moon-pie drawn as a neon tube (the "neon circuit" mark).
 *
 * One description for everything that draws the mark: the React `Logo` and the static SVG masters written by
 * apps/web/scripts/build-mark.mjs (favicon, PWA and desktop icons are rendered from those). All coordinates are in a
 * 128-unit square with the pie centred on (64, 64), outer radius 36.
 *
 * The paths were traced from the 1024 px amber artwork the owner supplied (brand/art/): the round edge is a true
 * circle fitted to the outer neon line; the bite, the two inner tubes and the dim inner edge of the band are smooth
 * curves (Catmull-Rom) through points sampled along the lines of the picture, so they keep its slightly hand-made
 * drift instead of being perfect circles.
 */

/** The closed outline: the round edge, then the jagged bite back to the top. */
export const MARK_OUTLINE =
  'M81.53 31.91A36 36 0 1 0 98.22 72.17L94.43 70.51L90.17 71.82L86.5 72.41L83.89 70.87L81.64 68.74L79.39 67.79L76.67 66.61L75.37 65.07L74.78 62.7L74.18 60.57L72.88 58.67L71.46 56.54L70.63 54.41L70.75 52.99L71.7 50.86L72.05 48.61L71.46 46.12L71.46 43.87L72.53 41.38L74.18 39.01L76.2 36.76L78.68 34.39L81.53 31.91Z';
/** The main inner neon tube, from under the top tip round the left side to the bottom tip. */
export const MARK_TUBE =
  'M74.66 32.74C73.84 32.51 72.02 31.61 69.76 31.35C67.51 31.09 63.95 30.86 61.13 31.2C58.31 31.54 55.45 32.31 52.86 33.4C50.27 34.48 47.74 35.97 45.59 37.71C43.44 39.45 41.58 41.63 39.96 43.83C38.34 46.03 36.83 48.4 35.88 50.89C34.93 53.38 34.53 56.14 34.26 58.76C33.99 61.38 33.95 64.04 34.27 66.6C34.59 69.16 35.03 71.37 36.18 74.13C37.33 76.89 39 80.54 41.14 83.18C43.28 85.82 46.07 88.27 49.02 89.95C51.97 91.63 55.49 92.73 58.84 93.27C62.19 93.8 65.85 93.83 69.14 93.16C72.43 92.49 76.03 90.7 78.57 89.23C81.1 87.76 82.79 86.06 84.35 84.35C85.91 82.63 86.91 80.85 87.9 78.94C88.89 77.03 89.89 73.89 90.29 72.88';
/** The short second tube along the bottom, between the main tube and the edge. */
export const MARK_TUBE_2 =
  'M48.37 93.13C49.07 93.5 50.46 94.67 52.58 95.38C54.7 96.09 58.21 97.14 61.08 97.39C63.95 97.64 66.99 97.47 69.8 96.89C72.61 96.31 75.42 95.25 77.96 93.94C80.49 92.63 82.96 90.85 85.01 89.04C87.06 87.23 88.66 85.64 90.25 83.07C91.84 80.49 93.83 75.17 94.55 73.59';
/** The dim inner edge of the band. */
export const MARK_EDGE =
  'M76.67 36.53C75 36.09 70.04 34.18 66.63 33.92C63.22 33.66 59.48 33.98 56.21 34.95C52.94 35.92 49.7 37.69 47.02 39.75C44.34 41.81 41.85 44.46 40.14 47.29C38.43 50.12 37.41 53.52 36.78 56.71C36.16 59.9 36.02 63.26 36.39 66.42C36.76 69.58 37.68 72.77 38.99 75.66C40.3 78.55 42.05 81.46 44.24 83.76C46.43 86.06 49.25 88.09 52.14 89.44C55.03 90.79 58.39 91.62 61.56 91.84C64.73 92.06 68.35 91.54 71.17 90.77C73.99 90 76.43 88.51 78.5 87.2C80.57 85.89 82.26 84.26 83.59 82.92C84.92 81.58 86 79.79 86.48 79.16';

/** Circuit traces on the app-icon tile (they run in from the edges and stop short of the pie), and their pads. */
export const MARK_TRACES =
  'M0 40H12l8 8M0 70H16M0 86h10l8-8M10 128V112l8-8M40 128v-14M64 128v-18M96 128V114l-6-6M128 76h-14l-6 6M128 52h-20M118 0v14l-8 8M84 0v10l-6 6M52 0v14M22 0v12l6 6M0 18h8l6 6';
export const MARK_PADS: readonly (readonly [number, number])[] = [
  [20, 48], [16, 70], [18, 78], [18, 104], [40, 114], [64, 110], [90, 108], [108, 82], [108, 52], [110, 22], [78, 16], [52, 14], [28, 18], [14, 24],
];

/** Glitch streaks of the Neon Circuit variant: short horizontal bars across the pie. */
export const MARK_GLITCH_BARS: readonly (readonly [number, number, number])[] = [
  [24, 54, 14], [44, 60, 22], [30, 66, 9], [52, 70, 16], [76, 62, 12], [40, 78, 8],
];

export type MarkTone = 'amber' | 'cyan' | 'magenta' | 'green' | 'glitch' | 'white';

/** Neon colours of each variant: the tube colour, the wide glow under it, and the near-white hot core. */
/**
 * Colours of each variant: the tube colour, the wide glow under it, the near-white hot core, the night of the tile,
 * and `ink`, the tube colour on light paper (the bare mark in a light theme, where neon on cream would wash out).
 */
export const MARK_TONES: Record<MarkTone, { neon: string; glow: string; core: string; tile: string; ink: string }> = {
  amber: { neon: '#ffb53d', glow: '#ff8a00', core: '#fff2cf', tile: '#1c150b', ink: '#a35c00' },
  cyan: { neon: '#3ff0ff', glow: '#00b8ff', core: '#e8fdff', tile: '#08171c', ink: '#00738f' },
  magenta: { neon: '#ff5ad9', glow: '#e600c4', core: '#ffe6f9', tile: '#1a0a19', ink: '#a3168a' },
  green: { neon: '#5cff74', glow: '#00d63c', core: '#eaffec', tile: '#0a190c', ink: '#167a2a' },
  // Glitch: a cool white-cyan tube; the red and cyan offsets are drawn on top.
  glitch: { neon: '#9ff3ff', glow: '#3aa8ff', core: '#ffffff', tile: '#0d0f1c', ink: '#2a52c9' },
  white: { neon: '#ffffff', glow: '#ffffff', core: '#ffffff', tile: '#000000', ink: '#000000' },
};
/** The two channels of the glitch offsets. */
export const GLITCH_RED = '#ff3b5c';
export const GLITCH_CYAN = '#2fe6ff';
/** Outer colour of the tile's night (the centre takes the tone's `tile`). */
export const TILE_EDGE = '#040306';
