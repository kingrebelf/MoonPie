import { isAbortError } from '../../util/async.js';
import { MediaError, type MediaProvider } from './provider.js';
import type { MediaLibraryVoice, MediaVoiceListing } from './types.js';

/**
 * Voices for the media tools: `list_voices`, `generate_speech` with a voice of the user's library, and singing a song
 * in a cloned voice (`generate_music` `singer_voice`, `voice_swap`). An agent may name a voice by id (`af_heart`,
 * `v1a2b3c4d`) or by the name the user gave it ("Grandad"); the listing of `GET /v1/audio/voices` turns a name into
 * the id the server wants. The server lists only the caller's own voices and shared ones, so a name can never reach
 * somebody else's voice.
 */

/** `v` + 8 hex digits: a clone; `b` + 8 hex digits: a Kokoro blend. */
export const LIBRARY_VOICE_ID = /^[vb][0-9a-f]{8}$/;
/** A built-in Kokoro voice id (`af_heart`, `bm_george`). */
const BUILTIN_VOICE_ID = /^[a-z]{2}_[a-z0-9_]{1,40}$/;

/** The speech engines `/v1/audio/speech` knows (`VOICE_ENGINES` in `@moonpie/shared`). */
export const SPEECH_ENGINES = ['kokoro', 'chatterbox', 'chatterbox_mtl', 'cosyvoice', 'indextts'] as const;
export type SpeechEngine = (typeof SPEECH_ENGINES)[number];

export interface ResolvedVoice {
  id: string;
  /** What to call it in messages: the library name, or the built-in voice's name. */
  name: string;
  type: 'builtin' | 'clone' | 'blend';
}

const fromLibrary = (v: MediaLibraryVoice): ResolvedVoice => ({ id: v.id, name: v.name || v.id, type: v.type });

/** A voice of `listing` by id, by exact name (any case), or by a part of a library name that only one voice has. */
export function resolveVoice(listing: MediaVoiceListing, ref: string): ResolvedVoice {
  const wanted = ref.trim();
  const lower = wanted.toLowerCase();
  const library = listing.library ?? [];
  const byId = library.find((v) => v.id === wanted);
  if (byId) return fromLibrary(byId);
  const named = library.filter((v) => v.name.trim().toLowerCase() === lower);
  if (named.length === 1) return fromLibrary(named[0]!);
  if (named.length > 1) throw new MediaError(`Several voices of the library are called "${wanted}" (${named.map((v) => v.id).join(', ')}): give the id.`);
  const builtin = listing.data.find((v) => v.id === wanted) ?? listing.data.find((v) => v.id.toLowerCase() === lower || (v.name ?? '').toLowerCase() === lower);
  if (builtin) return { id: builtin.id, name: builtin.name ?? builtin.id, type: 'builtin' };
  if (LIBRARY_VOICE_ID.test(wanted)) throw new MediaError(`There is no voice ${wanted} in your voice library. Call list_voices to see the voices you can use.`);
  const partial = lower.length >= 3 ? library.filter((v) => v.name.toLowerCase().includes(lower)) : [];
  if (partial.length === 1) return fromLibrary(partial[0]!);
  // A built-in id the listing does not show (an older cached list): let the server decide.
  if (BUILTIN_VOICE_ID.test(wanted)) return { id: wanted, name: wanted, type: 'builtin' };
  const mine = library.slice(0, 6).map((v) => `"${v.name}" (${v.id})`);
  throw new MediaError(`No voice called "${wanted}".${mine.length ? ` Your library has ${mine.join(', ')}.` : ' Your voice library is empty.'} Call list_voices to see every voice.`);
}

/** The voice listing of a set of tools, asked from the server at most every `ttlMs`. */
export class VoiceDirectory {
  private cached: { at: number; listing: MediaVoiceListing } | null = null;

  constructor(
    private readonly provider: MediaProvider,
    private readonly ttlMs = 30_000,
  ) {}

  get available(): boolean {
    return typeof this.provider.voices === 'function';
  }

  async list(signal?: AbortSignal, fresh = false): Promise<MediaVoiceListing | null> {
    if (!this.provider.voices) return null;
    if (!fresh && this.cached && Date.now() - this.cached.at < this.ttlMs) return this.cached.listing;
    const listing = await this.provider.voices(signal);
    this.cached = { at: Date.now(), listing };
    return listing;
  }

  /**
   * A voice by id or name. Without a listing (no provider support, or the key lacks the `voice` scope) the reference
   * goes to the server as it is, and the server checks it.
   */
  async resolve(ref: string, signal?: AbortSignal): Promise<ResolvedVoice> {
    const wanted = ref.trim();
    let listing: MediaVoiceListing | null = null;
    try {
      listing = await this.list(signal);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      listing = null;
    }
    if (listing) return resolveVoice(listing, wanted);
    if (LIBRARY_VOICE_ID.test(wanted)) return { id: wanted, name: wanted, type: wanted.startsWith('v') ? 'clone' : 'blend' };
    return { id: wanted, name: wanted, type: 'builtin' };
  }
}

export interface DescribeVoicesOptions {
  /** `library`: only the user's voices; `builtin`: only the built-in ones. Default both. */
  show?: 'all' | 'library' | 'builtin';
  /** Only built-in voices whose language contains this ("english", "French"). */
  language?: string;
  /** Whether songs can be sung in a cloned voice on this server (it says so next to each clone). */
  canSing?: boolean;
}

/** The listing as short lines a model reads well. */
export function describeVoices(listing: MediaVoiceListing, options: DescribeVoicesOptions = {}): string {
  const show = options.show ?? 'all';
  const out: string[] = [];
  if (show !== 'builtin') {
    const library = listing.library ?? [];
    out.push(library.length ? `Your voice library (${library.length}):` : 'Your voice library is empty (the user can clone a voice from a recording in the Studio, Voice tab).');
    for (const v of library) {
      const facts = [
        v.type === 'clone' ? `cloned voice, ${v.engine}` : 'Kokoro blend',
        v.language || null,
        typeof v.seconds === 'number' ? `${Math.round(v.seconds)} s sample` : null,
        v.tags?.length ? `tags: ${v.tags.join(', ')}` : null,
        v.owner === 'shared' ? 'shared' : null,
        v.type === 'clone' && options.canSing ? 'can sing songs (singer_voice / voice_swap)' : null,
      ].filter(Boolean);
      out.push(`- ${v.id} "${v.name}": ${facts.join('; ')}${v.description ? `. ${v.description.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`);
    }
  }
  if (show !== 'library') {
    const want = options.language?.trim().toLowerCase();
    const rows = listing.data.filter((v) => !v.alias_of && (!want || (v.language ?? '').toLowerCase().includes(want)));
    const byLanguage = new Map<string, string[]>();
    for (const v of rows) {
      const key = v.language || 'other';
      byLanguage.set(key, [...(byLanguage.get(key) ?? []), `${v.id}${v.gender ? ` (${v.gender[0]})` : ''}`]);
    }
    out.push(`Built-in voices (${rows.length}${want ? `, language "${options.language}"` : ''}; f = female, m = male):`);
    for (const [language, ids] of byLanguage) out.push(`- ${language}: ${ids.join(', ')}`);
    const aliases = listing.data.filter((v) => v.alias_of).map((v) => v.id);
    if (aliases.length && !want) out.push(`OpenAI voice names also work: ${aliases.join(', ')}.`);
    if (listing.default) out.push(`Default voice: ${listing.default}.`);
  }
  const engines = listing.engines ?? [];
  if (engines.length) {
    out.push(`Speech engines: ${engines.map((e) => `${e.id} (${e.available ? 'available' : (e.reason ?? 'not available')}${e.clones ? ', speaks cloned voices' : ''}${e.commercial_use === 'no' ? ', NON-COMMERCIAL' : ''})`).join('; ')}.`);
  }
  out.push('Pass a voice to generate_speech as its id or its name. A cloned voice is spoken by chatterbox unless you pick another cloning engine.');
  return out.join('\n');
}
