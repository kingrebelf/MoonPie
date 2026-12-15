/**
 * Upscaling a finished picture (`POST /v1/images/upscale`, worker `image-upscale`, Real-ESRGAN): the size rules the
 * server and the worker apply, and the choices the Studios offer (web and desktop).
 */

/** The steps the Studios offer. */
export const UPSCALE_SCALES = [2, 4, 8] as const;
/** Longest side of a result: 8192 x 8192 is 67 megapixels. A bigger ask is shrunk to fit (same proportions). */
export const UPSCALE_MAX_SIDE = 8192;
/** Longest side of a picture that can be upscaled. */
export const UPSCALE_MAX_SOURCE = 4096;

/** The size an upscale of `width` x `height` by `scale` comes out at (long side capped), or null when unknown. */
export function upscaleSize(width: number, height: number, scale: number): { width: number; height: number; scale: number } | null {
  if (!(width > 0 && height > 0)) return null;
  const fit = Math.min(scale, UPSCALE_MAX_SIDE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * fit)), height: Math.max(1, Math.round(height * fit)), scale: Math.round(fit * 1000) / 1000 };
}

/** "8K", "4K", "2K"... for a long side, as people say it. */
export function resolutionWord(longSide: number): string {
  if (longSide >= 7600) return '8K';
  if (longSide >= 5000) return '5K+';
  if (longSide >= 3800) return '4K';
  if (longSide >= 2500) return '2.5K+';
  if (longSide >= 1900) return '2K';
  return `${longSide} px`;
}

export interface UpscaleChoice {
  /** The scale to send. */
  scale: number;
  /** "4x · 4K"; a capped step shows its real factor ("5.3x · 8K"). */
  label: string;
  /** "4096 × 4096". */
  hint: string;
}

/**
 * The choices for a picture of `width` x `height`: each step that still makes it bigger, with the size it comes out
 * at. Unknown size: the plain steps. A picture over UPSCALE_MAX_SOURCE: none.
 */
export function upscaleChoices(width: number | null, height: number | null): UpscaleChoice[] {
  if (!width || !height) return UPSCALE_SCALES.map((scale) => ({ scale, label: `${scale}x`, hint: 'A bigger copy' }));
  if (Math.max(width, height) > UPSCALE_MAX_SOURCE) return [];
  const out: UpscaleChoice[] = [];
  let last = 0;
  for (const scale of UPSCALE_SCALES) {
    const made = upscaleSize(width, height, scale);
    if (!made || made.scale <= 1.01 || made.width <= last) continue;
    last = made.width;
    const capped = made.scale < scale - 0.01;
    out.push({ scale, label: `${capped ? `${made.scale.toFixed(1)}x` : `${scale}x`} · ${resolutionWord(Math.max(made.width, made.height))}`, hint: `${made.width} × ${made.height}${capped ? ' (the largest)' : ''}` });
  }
  return out;
}
