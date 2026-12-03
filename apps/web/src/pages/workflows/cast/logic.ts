/**
 * What the Cast picker hands to a studio: nothing new, only values for fields the studios already have (reference
 * pictures, a voice with its usual mood). Kept apart from the components so it can be tested without a DOM.
 */
import type { CastCharacter, CastSlot } from '@moonpie/shared';
import type { ImgSource } from '../../studio/formParts';

/** The order pictures are offered as references: the portrait says most about a character, the back least. */
const REFERENCE_ORDER: CastSlot[] = ['portrait', 'full', 'side', 'back'];

/**
 * A character's pictures as picture sources of a studio form, portrait first, at most `max`. A picture of the
 * caller's own library goes by its job id (nothing is uploaded again); one of a shared character is fetched through
 * the cast route and sent as an upload.
 */
export function castSources(character: CastCharacter, max = 4): ImgSource[] {
  const out: ImgSource[] = [];
  for (const slot of REFERENCE_ORDER) {
    const picture = character.pictures.find((entry) => entry.slot === slot);
    if (!picture?.url) continue;
    out.push({
      key: `cast:${character.id}:${slot}`,
      name: `${character.name} (${slot})`,
      thumbUrl: picture.url,
      fullUrl: picture.url,
      ...(picture.job_id ? { jobId: picture.job_id } : {}),
    });
    if (out.length >= max) break;
  }
  return out;
}

/** Add a character's pictures to the references a form already has: no doubles, the newest kept when it overflows. */
export function withCast(current: readonly ImgSource[], character: CastCharacter, max: number, take = max): ImgSource[] {
  const added = castSources(character, take);
  const keys = new Set(added.map((source) => source.key));
  const jobs = new Set(added.flatMap((source) => (source.jobId ? [source.jobId] : [])));
  const kept = current.filter((source) => !keys.has(source.key) && !(source.jobId && jobs.has(source.jobId)));
  return [...kept, ...added].slice(-max);
}

/** The portrait (or the first picture there is) of a character, for lists and pickers. */
export function castFace(character: CastCharacter): string | null {
  return castSources(character, 1)[0]?.thumbUrl ?? null;
}

/** One line about a character's voice: "bm_george · serious · 0.95x". */
export function voiceLine(character: CastCharacter): string {
  const voice = character.voice;
  if (!voice) return 'No voice yet';
  const parts = [voice.name ?? voice.voice];
  if (voice.preset) parts.push(voice.preset);
  if (typeof voice.speed === 'number' && voice.speed !== 1) parts.push(`${voice.speed}x`);
  return parts.join(' · ');
}

/** Is any picture of the sheet still being drawn? (The page polls while this is true.) */
export function isDrawing(character: CastCharacter | null | undefined): boolean {
  return !!character?.pictures.some((picture) => picture.state === 'drawing');
}

/** `?cast=<id>` on a studio address: the character to load into the form once, then dropped from the address. */
export function takeCastParam(): string | null {
  if (typeof window === 'undefined') return null;
  const url = new URL(window.location.href);
  const id = url.searchParams.get('cast');
  if (!id) return null;
  url.searchParams.delete('cast');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  return /^cast_[a-z0-9]{12}$/.test(id) ? id : null;
}
