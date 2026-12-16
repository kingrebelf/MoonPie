/**
 * Photorealistic ASCII art: a picture redrawn with printable ASCII characters, each picked for its shape, the ink as
 * bright as that part of the picture. Made by `POST /v1/images/{id}/ascii` (the image worker's CPU op `ascii`) and
 * drawn live on the avatar's face by its "ASCII" feel (@moonpie/ui/ascii). The options and their ranges live here so
 * the server, both Studios and the avatar agree on them.
 */

/** Ink and background. `paper` is dark characters on a light page; `color` keeps the picture's own colours. */
export const ASCII_PALETTES = ['cyan', 'green', 'amber', 'white', 'paper', 'color'] as const;
export type AsciiPalette = (typeof ASCII_PALETTES)[number];
export const ASCII_PALETTE_LABELS: Record<AsciiPalette, string> = {
  cyan: 'Cyan terminal',
  green: 'Green phosphor',
  amber: 'Amber',
  white: 'White on black',
  paper: 'Ink on paper',
  color: 'Original colours',
};
/** Background and ink of each palette as RGB (`color`: no single ink). The worker's PALETTES are the same. */
export const ASCII_PALETTE_RGB: Record<AsciiPalette, { bg: [number, number, number]; ink: [number, number, number] | null; light?: boolean }> = {
  cyan: { bg: [10, 21, 40], ink: [128, 255, 236] },
  green: { bg: [3, 12, 6], ink: [96, 255, 140] },
  amber: { bg: [16, 9, 2], ink: [255, 186, 72] },
  white: { bg: [0, 0, 0], ink: [240, 240, 240] },
  paper: { bg: [246, 242, 232], ink: [22, 22, 28], light: true },
  color: { bg: [6, 6, 10], ink: null },
};

/** Characters across. Each character is 8 x 14 px in a saved picture, so 160 columns make a 1280 px wide image. */
export const ASCII_COLUMNS = { min: 40, max: 400, default: 160 } as const;
/** How hard the edges inside a character cell are sharpened (1: not at all). */
export const ASCII_CONTRAST = { min: 1, max: 3, default: 1.6 } as const;
/** Pixels per character in a saved picture. */
export const ASCII_CELL = { width: 8, height: 14 } as const;

/** `POST /v1/images/{id}/ascii`: a new library image (and its characters as `ascii.txt`). Answers 201 when done. */
export interface AsciiRequest {
  /** 40 to 400, default 160. */
  columns?: number;
  /** Default `cyan`. */
  palette?: AsciiPalette;
  /** 1 to 3, default 1.6. */
  contrast?: number;
  /** Default "<source name> (ASCII)" when the source has a name. */
  name?: string | null;
}

/** The size of the saved picture for a source of `width` x `height` at `columns` (the worker's grid_size). */
export function asciiSize(width: number, height: number, columns: number = ASCII_COLUMNS.default): { columns: number; rows: number; width: number; height: number } | null {
  if (!(width > 0 && height > 0)) return null;
  const cols = Math.max(ASCII_COLUMNS.min, Math.min(Math.trunc(columns), ASCII_COLUMNS.max));
  const rows = Math.max(8, roundHalfEven(cols * (height / width) * (ASCII_CELL.width / ASCII_CELL.height)));
  return { columns: cols, rows, width: cols * ASCII_CELL.width, height: rows * ASCII_CELL.height };
}

/** Python's round(): halves go to the even neighbour, so the size here is the worker's to the pixel. */
function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (Math.abs(diff - 0.5) > 1e-9) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}
