import { imageSize } from '../generators/uploads.js';
import { isRecord } from '../util/misc.js';
import type { GenerationKind } from './dialects.js';
import { MEDIA_KINDS } from './media.js';

/**
 * NInfer's Qwen vision front end refuses a whole request when the pictures in it add up to more than 32,768 vision
 * tokens ("vision raw patches exceed processor budget", HTTP 400). Agent runs collect screenshots turn after turn, so a
 * long run hits that wall and every later turn fails the same way, because the history still holds every picture.
 * llama.cpp has no such prompt-wide cap. Before a request goes to an NInfer replica, the oldest pictures are swapped
 * for a short note until the newest ones fit under the budget; the model keeps seeing the recent pictures.
 */

/** NInfer's own prompt-wide limit (kMaximumPromptVisionTokens). */
export const NINFER_PICTURE_TOKEN_LIMIT = 32_768;
/** What Moon-Pie lets through: below the limit, so rounding in NInfer's resize never tips a request over. */
export const NINFER_PICTURE_TOKEN_BUDGET = 28_000;

/** Qwen vision: 16 px patches merged 2x2, so one token per 32x32 pixel block after resizing. */
const PIXELS_PER_TOKEN_SIDE = 32;
/** NInfer's per-picture ceiling (kMaximumVisionItemTokens); also what a picture whose size cannot be read is counted as. */
const MAX_TOKENS_PER_PICTURE = 16_384;
const MIN_TOKENS_PER_PICTURE = 4;
/** Base64 characters decoded to find a picture's size; JPEG frame headers can sit behind a large EXIF block. */
const HEADER_BASE64_CHARS = 256 * 1024;

export const PICTURE_LEFT_OUT =
  '[An earlier picture was left out here: the model can only look at a limited number of pictures at once. Ask to see it again if it is still needed.]';

/** Vision tokens one picture costs on a Qwen model in NInfer, from the size in its header. */
export function pictureTokens(base64: string): number {
  let bytes: Buffer;
  try {
    const head = base64.length > HEADER_BASE64_CHARS ? base64.slice(0, HEADER_BASE64_CHARS) : base64;
    bytes = Buffer.from(head, 'base64');
  } catch {
    return MAX_TOKENS_PER_PICTURE;
  }
  const size = imageSize(bytes);
  if (!size || size.width <= 0 || size.height <= 0) return MAX_TOKENS_PER_PICTURE;
  // Round each side up to the block size: never lower than NInfer's own rounding.
  const tokens = Math.ceil(size.width / PIXELS_PER_TOKEN_SIDE) * Math.ceil(size.height / PIXELS_PER_TOKEN_SIDE);
  return Math.min(MAX_TOKENS_PER_PICTURE, Math.max(MIN_TOKENS_PER_PICTURE, tokens));
}

/** Base64 data of a data: URI or of raw base64; null for anything else (a URL, an empty string). */
function base64Of(value: string): string | null {
  if (value.startsWith('data:')) {
    const comma = value.indexOf(',');
    return comma < 0 ? null : value.slice(comma + 1);
  }
  if (value.length === 0 || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  return value;
}

interface PictureRef {
  tokens: number;
  /** Replace the picture by the note, in place. */
  drop(): void;
}

/** Every inline picture under `body`, in the order the model reads them. */
function findPictures(body: Record<string, unknown>): PictureRef[] {
  const found: PictureRef[] = [];
  const leftOut = (part: Record<string, unknown>): void => {
    for (const key of Object.keys(part)) delete part[key];
    part.type = 'text';
    part.text = PICTURE_LEFT_OUT;
  };
  const visit = (node: Record<string, unknown>, holder: unknown[] | null): void => {
    let data: string | null = null;
    // OpenAI chat: {type: "image_url", image_url: {url} | url}
    if (node.type === 'image_url' || (node.type === undefined && 'image_url' in node)) {
      const value = node.image_url;
      const url = typeof value === 'string' ? value : isRecord(value) && typeof value.url === 'string' ? value.url : null;
      if (url !== null) data = base64Of(url);
    }
    // OpenAI responses: {type: "input_image", image_url: "data:..."}
    else if (node.type === 'input_image' && typeof node.image_url === 'string') data = base64Of(node.image_url);
    // Anthropic: {type: "image", source: {type: "base64", data}}
    else if (node.type === 'image' && isRecord(node.source) && node.source.type === 'base64' && typeof node.source.data === 'string') data = node.source.data;
    if (data === null) return;
    // Only parts that sit in a content list can be swapped for text; a stray picture elsewhere is left as it is.
    if (holder === null) return;
    found.push({ tokens: pictureTokens(data), drop: () => leftOut(node) });
  };
  const walk = (value: unknown, holder: unknown[] | null, depth: number): void => {
    if (depth > 16) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, value, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    if (value.type === 'tool_use') return;
    visit(value, holder);
    for (const [key, item] of Object.entries(value)) {
      if (key === 'image_url' || key === 'source') continue;
      if (item !== null && typeof item === 'object') walk(item, null, depth + 1);
    }
  };
  for (const key of ['system', 'messages', 'input'] as const) if (body[key] !== undefined) walk(body[key], null, 0);
  return found;
}

/**
 * The body with its oldest pictures left out until the rest fit `budget` vision tokens; the newest picture is always
 * kept. Returns the body unchanged, not copied, when it already fits.
 *
 * Pictures are left out in steps of half the budget, counted from the oldest, so the cut stays put for several turns
 * while a run adds pictures: the start of the prompt does not change every turn and NInfer's prefix cache keeps working.
 */
export function fitPictureBudget(kind: GenerationKind, body: Record<string, unknown>, budget = NINFER_PICTURE_TOKEN_BUDGET): { body: Record<string, unknown>; dropped: number } {
  if (!MEDIA_KINDS.has(kind)) return { body, dropped: 0 };
  const probe = findPictures(body);
  const total = probe.reduce((sum, p) => sum + p.tokens, 0);
  if (probe.length === 0 || total <= budget) return { body, dropped: 0 };
  const step = Math.max(1, Math.floor(budget / 2));
  const target = Math.ceil((total - budget) / step) * step;
  let cut = 0;
  let removed = 0;
  while (cut < probe.length - 1 && removed < target) removed += (probe[cut++] as PictureRef).tokens;
  const copy = structuredClone(body);
  const pictures = findPictures(copy);
  for (let i = 0; i < cut; i++) (pictures[i] as PictureRef).drop();
  return { body: copy, dropped: cut };
}
