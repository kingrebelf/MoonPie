/**
 * Geometry of the Studio's image editor (crop, rotate, flip, resize), kept free of React and the DOM so it can be
 * tested. The server applies the edit in this order (`POST /v1/images/{id}/derive`, image worker op `derive`):
 * crop (in the source picture's pixels) -> rotate clockwise -> flip left-right -> flip top-bottom -> resize.
 */

export interface Size { width: number; height: number }
export interface Box { x: number; y: number; w: number; h: number }
export type Turn = 0 | 90 | 180 | 270;

export interface EditState {
  /** In source pixels; null keeps the whole picture. */
  crop: Box | null;
  rotate: Turn;
  flipX: boolean;
  flipY: boolean;
  /** Final size; null on both keeps the size after crop and rotation. */
  width: number | null;
  height: number | null;
}

export const EMPTY_EDIT: EditState = { crop: null, rotate: 0, flipX: false, flipY: false, width: null, height: null };

/** The server's limits: each side of the result 16..8192 px; the worker refuses crops under 8 px. */
export const MIN_SIDE = 16;
export const MAX_SIDE = 8192;
export const MIN_CROP = 16;

export interface AspectPreset {
  id: string;
  label: string;
  /** Width / height of the RESULT (after rotation); null = free, 'source' = the picture's own shape. */
  ratio: number | null | 'source';
}

export const ASPECTS: readonly AspectPreset[] = [
  { id: 'free', label: 'Free', ratio: null },
  { id: 'source', label: 'Original', ratio: 'source' },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '3:4', label: '3:4', ratio: 3 / 4 },
  { id: '3:2', label: '3:2', ratio: 3 / 2 },
  { id: '2:3', label: '2:3', ratio: 2 / 3 },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
  { id: '9:16', label: '9:16', ratio: 9 / 16 },
];

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const sideways = (rotate: number): boolean => ((rotate % 360) + 360) % 360 % 180 === 90;

/** Normalise any whole-turn angle to 0, 90, 180 or 270. */
export function turn(rotate: number, by = 0): Turn {
  return ((((Math.round((rotate + by) / 90) * 90) % 360) + 360) % 360) as Turn;
}

/**
 * Width / height a crop box must have in SOURCE pixels so that the result has `preset`'s shape, given the rotation
 * that follows it. Null for a free crop.
 */
export function cropRatio(preset: AspectPreset, source: Size, rotate: number): number | null {
  if (preset.ratio === null) return null;
  if (preset.ratio === 'source') return source.width / source.height;
  return sideways(rotate) ? 1 / preset.ratio : preset.ratio;
}

/** The largest box of this ratio, centred in the picture. */
export function fitAspect(source: Size, ratio: number): Box {
  let w = source.width;
  let h = Math.round(w / ratio);
  if (h > source.height) {
    h = source.height;
    w = Math.round(h * ratio);
  }
  w = clamp(w, 1, source.width);
  h = clamp(h, 1, source.height);
  return { x: Math.floor((source.width - w) / 2), y: Math.floor((source.height - h) / 2), w, h };
}

/** A whole-pixel box inside the picture, at least MIN_CROP on each side (or the picture itself when smaller). */
export function clampBox(box: Box, source: Size): Box {
  const w = clamp(Math.round(box.w), Math.min(MIN_CROP, source.width), source.width);
  const h = clamp(Math.round(box.h), Math.min(MIN_CROP, source.height), source.height);
  return { x: clamp(Math.round(box.x), 0, source.width - w), y: clamp(Math.round(box.y), 0, source.height - h), w, h };
}

export type Handle = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

/**
 * The crop box after dragging `handle` by (dx, dy) source pixels from `start`. With a ratio only the corners resize
 * (the opposite corner stays put) and the box keeps its shape; edges then behave like the nearest corner.
 */
export function dragCrop(start: Box, handle: Handle, dx: number, dy: number, source: Size, ratio: number | null): Box {
  if (handle === 'move') return clampBox({ ...start, x: start.x + dx, y: start.y + dy }, source);
  const left0 = start.x;
  const top0 = start.y;
  const right0 = start.x + start.w;
  const bottom0 = start.y + start.h;
  const west = handle.includes('w');
  const east = handle.includes('e');
  const north = handle.includes('n');
  const south = handle.includes('s');
  if (ratio === null) {
    let left = west ? clamp(left0 + dx, 0, right0 - MIN_CROP) : left0;
    let right = east ? clamp(right0 + dx, left0 + MIN_CROP, source.width) : right0;
    let top = north ? clamp(top0 + dy, 0, bottom0 - MIN_CROP) : top0;
    let bottom = south ? clamp(bottom0 + dy, top0 + MIN_CROP, source.height) : bottom0;
    left = Math.max(0, left); top = Math.max(0, top);
    right = Math.min(source.width, right); bottom = Math.min(source.height, bottom);
    return clampBox({ x: left, y: top, w: right - left, h: bottom - top }, source);
  }
  // Keep the shape: grow from the opposite corner (edges pick a corner: n -> ne, s -> se, e -> se, w -> sw).
  const gx = west ? -1 : 1;
  const gy = north ? -1 : 1;
  const ax = gx < 0 ? right0 : left0;
  const ay = gy < 0 ? bottom0 : top0;
  const fromX = east || west ? start.w + gx * dx : null;
  const fromY = north || south ? (start.h + gy * dy) * ratio : null;
  // Follow whichever axis the pointer moved further along (as a change of the box's width).
  let w = fromX === null ? (fromY as number) : fromY === null ? fromX : Math.abs(fromX - start.w) >= Math.abs(fromY - start.w) ? fromX : fromY;
  const roomX = gx < 0 ? ax : source.width - ax;
  const roomY = gy < 0 ? ay : source.height - ay;
  w = Math.min(w, roomX, roomY * ratio);
  const minW = Math.max(MIN_CROP, MIN_CROP * ratio);
  w = Math.max(w, Math.min(minW, roomX, roomY * ratio));
  const h = w / ratio;
  const x = gx < 0 ? ax - w : ax;
  const y = gy < 0 ? ay - h : ay;
  return clampBox({ x, y, w, h }, source);
}

/** Size after crop and rotation, before any resize. */
export function baseSize(source: Size, edit: Pick<EditState, 'crop' | 'rotate'>): Size {
  const w = edit.crop ? edit.crop.w : source.width;
  const h = edit.crop ? edit.crop.h : source.height;
  return sideways(edit.rotate) ? { width: h, height: w } : { width: w, height: h };
}

/** The final size of the new picture, the way the worker works it out (a missing side follows the proportions). */
export function outputSize(source: Size, edit: EditState): Size {
  const base = baseSize(source, edit);
  if (edit.width === null && edit.height === null) return base;
  const width = edit.width ?? Math.round((base.width * (edit.height as number)) / base.height);
  const height = edit.height ?? Math.round((base.height * (edit.width as number)) / base.width);
  return { width, height };
}

/** A resize to `scale` times the base size, both sides kept within the server's limits (proportions kept). */
export function scaled(base: Size, scale: number): Size {
  let s = scale;
  s = Math.min(s, MAX_SIDE / base.width, MAX_SIDE / base.height);
  s = Math.max(s, MIN_SIDE / base.width, MIN_SIDE / base.height);
  return { width: clamp(Math.round(base.width * s), MIN_SIDE, MAX_SIDE), height: clamp(Math.round(base.height * s), MIN_SIDE, MAX_SIDE) };
}

/** The other side of a resize that keeps the proportions of `base`. */
export function linked(base: Size, side: 'width' | 'height', value: number): Size {
  if (side === 'width') return { width: value, height: Math.max(1, Math.round((base.height * value) / base.width)) };
  return { width: Math.max(1, Math.round((base.width * value) / base.height)), height: value };
}

/** Why the edit cannot be saved, in plain words; null when it can. */
export function problem(source: Size, edit: EditState): string | null {
  for (const side of ['width', 'height'] as const) {
    const v = edit[side];
    if (v !== null && (!Number.isInteger(v) || v < MIN_SIDE || v > MAX_SIDE)) return `The ${side} must be a whole number from ${MIN_SIDE} to ${MAX_SIDE}.`;
  }
  const out = outputSize(source, edit);
  if (out.width < MIN_SIDE || out.height < MIN_SIDE || out.width > MAX_SIDE || out.height > MAX_SIDE) return `The new picture would be ${out.width} × ${out.height}: each side must be from ${MIN_SIDE} to ${MAX_SIDE} pixels.`;
  if (edit.crop) {
    const c = edit.crop;
    if (c.x < 0 || c.y < 0 || c.w < 8 || c.h < 8 || c.x + c.w > source.width || c.y + c.h > source.height) return 'The crop box is outside the picture.';
  }
  return null;
}

/** Does the edit change anything? */
export function isChanged(source: Size, edit: EditState): boolean {
  return body(source, edit, null) !== null;
}

export interface DeriveBody {
  crop?: [number, number, number, number];
  rotate?: number;
  flip_x?: boolean;
  flip_y?: boolean;
  width?: number;
  height?: number;
  name?: string;
}

/**
 * The request body of `POST /v1/images/{id}/derive`, with only what changes (a crop of the whole picture or a resize
 * to the same size is left out). Null when nothing changes.
 */
export function body(source: Size, edit: EditState, name: string | null): DeriveBody | null {
  const out: DeriveBody = {};
  const c = edit.crop;
  if (c && !(c.x === 0 && c.y === 0 && c.w === source.width && c.h === source.height)) out.crop = [c.x, c.y, c.w, c.h];
  const r = turn(edit.rotate);
  if (r) out.rotate = r;
  if (edit.flipX) out.flip_x = true;
  if (edit.flipY) out.flip_y = true;
  const base = baseSize(source, edit);
  const size = outputSize(source, edit);
  if (size.width !== base.width || size.height !== base.height) {
    out.width = size.width;
    out.height = size.height;
  }
  if (Object.keys(out).length === 0) return null;
  const trimmed = name?.trim();
  if (trimmed) out.name = trimmed.slice(0, 80);
  return out;
}

/** "Crop 512 × 512 · Rotate 90° · Flip ↔ · Resize to 256 × 256": what the edit does, for the summary line. */
export function describe(source: Size, edit: EditState): string[] {
  const b = body(source, edit, null);
  if (!b) return [];
  const parts: string[] = [];
  if (b.crop) parts.push(`Crop to ${b.crop[2]} × ${b.crop[3]}`);
  if (b.rotate) parts.push(`Rotate ${b.rotate}°`);
  if (b.flip_x) parts.push('Flip left-right');
  if (b.flip_y) parts.push('Flip top-bottom');
  if (b.width && b.height) parts.push(`Resize to ${b.width} × ${b.height}`);
  return parts;
}

/**
 * The 2D canvas steps that draw the result into a `width` x `height` preview: translate to the centre, flip, rotate,
 * then draw the crop box (in source pixels) centred, `dw` x `dh` before rotation.
 */
export function previewPlan(source: Size, edit: EditState, maxSide: number): { width: number; height: number; scaleX: number; scaleY: number; radians: number; crop: Box; dw: number; dh: number } {
  const crop = edit.crop ?? { x: 0, y: 0, w: source.width, h: source.height };
  const out = outputSize(source, edit);
  const fit = Math.min(1, maxSide / Math.max(out.width, out.height));
  const width = Math.max(1, Math.round(out.width * fit));
  const height = Math.max(1, Math.round(out.height * fit));
  const side = sideways(edit.rotate);
  // Before rotation the box is drawn at the result's size turned back.
  const dw = side ? height : width;
  const dh = side ? width : height;
  return { width, height, scaleX: edit.flipX ? -1 : 1, scaleY: edit.flipY ? -1 : 1, radians: (turn(edit.rotate) * Math.PI) / 180, crop, dw, dh };
}
