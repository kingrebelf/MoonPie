/**
 * Library Brain (docs/LIBRARY-BRAIN.md): find anything in the Library by describing it. In idle moments a vision
 * model looks at each result and writes a short description and tags; speech and songs contribute their words; a
 * full-text index holds it all. This file is the contract (types, route paths) and the pure logic the server and the
 * web UI's mock share: reading the model's answer, word handling, ranking, "more like this" and duplicate checks.
 */

export const BRAIN_ROUTES = {
  status: '/v1/library/brain/status',
  prefs: '/v1/library/brain/prefs',
  search: '/v1/library/brain/search',
  item: '/v1/library/brain/items/:id',
  similar: '/v1/library/brain/items/:id/similar',
  look: '/v1/library/brain/items/:id/look',
  description: '/v1/library/brain/items/:id/description',
  tag: '/v1/library/brain/items/:id/tags/:tag',
  keepTag: '/v1/library/brain/items/:id/tags/:tag/keep',
  suggestions: '/v1/library/brain/suggestions',
  acceptCollection: '/v1/library/brain/suggestions/collection',
  dismiss: '/v1/library/brain/suggestions/dismiss',
  forget: '/v1/library/brain/forget',
  reel: '/v1/library/brain/reel',
  reelVideo: '/v1/library/brain/reel/video',
} as const;

/** How the indexer learnt about a result. */
export type BrainSource = 'picture' | 'frames' | 'preview' | 'words' | 'prompt';

export const BRAIN_SOURCE_WORDS: Record<BrainSource, string> = {
  picture: 'seen in the picture',
  frames: 'seen in video frames',
  preview: 'seen in its preview',
  words: 'read from its words',
  prompt: 'from its prompt',
};

/** Why a result matched a search, most telling reason first. */
export type BrainWhyKind = 'tag' | 'your_tag' | 'seen' | 'heard' | 'prompt' | 'name' | 'meaning';

export interface BrainWhy {
  kind: BrainWhyKind;
  /** "tag: watering can", "seen in the picture", "lyrics mention it", ... */
  text: string;
}

export interface BrainItem {
  job_id: string;
  /** `waiting`: not looked at yet. `looked`: the model wrote about it. `failed`: it tried and could not. */
  state: 'waiting' | 'looked' | 'failed';
  description: string;
  /** Who wrote the description: the model, or its owner (an edited description is never overwritten). */
  description_by: 'model' | 'you' | null;
  source: BrainSource | null;
  /** Tags the indexer added (the owner's own tags are on the job, and are never touched). */
  auto_tags: string[];
  /** The first words it heard or read (speech text, lyrics, a transcript). */
  heard: string;
  model: string | null;
  looked_at: number | null;
  error: string | null;
}

export interface BrainResult {
  /** The Library job object (with `tags` and `collections`). */
  job: Record<string, unknown> & { id: string; kind: string };
  item: BrainItem;
  why: BrainWhy;
  score: number;
}

export interface BrainSearchResponse {
  q: string;
  /** `words`: the full-text index. `meaning`: an embeddings model re-ranked and added to it. */
  mode: 'words' | 'meaning';
  total: number;
  /** Results per kind, for "7 results in 4 kinds". */
  kinds: Record<string, number>;
  results: BrainResult[];
}

export interface BrainStatus {
  /** `generators.library_brain.enabled`. */
  enabled: boolean;
  /** This account lets the model look at its results. */
  mine: boolean;
  /** A weekly reel of this account's starred results is made by itself. */
  weekly_reel: boolean;
  /** Results in this account's Library the indexer may look at, and how many it has looked at. */
  total: number;
  looked: number;
  failed: number;
  /** `indexing`, `idle` (all done), `waiting` (the model is not loaded or busy with people), `off`. */
  state: 'indexing' | 'idle' | 'waiting' | 'off';
  /** In words: why it waits. */
  note: string;
  model: string | null;
  model_loaded: boolean;
  /** An embeddings model is configured: search and "more like this" also go by meaning. */
  meaning: boolean;
  /** The tags it added, with counts. */
  tags: { tag: string; count: number }[];
}

export interface BrainCollectionSuggestion {
  key: string;
  tag: string;
  /** The collection it would make. */
  name: string;
  count: number;
  /** A few of its results, for the picture strip. */
  sample: string[];
}

export interface BrainDuplicateGroup {
  key: string;
  /** Job ids of pictures that look the same, oldest first. */
  ids: string[];
  jobs: Record<string, unknown>[];
}

export interface BrainSuggestions {
  collections: BrainCollectionSuggestion[];
  duplicates: BrainDuplicateGroup[];
  /** Pictures in all the duplicate groups beyond the one to keep in each. */
  duplicate_count: number;
  reel: BrainReel;
}

export interface BrainReel {
  state: 'none' | 'making' | 'ready' | 'failed';
  made_at: number | null;
  /** How many results are in it. */
  items: number;
  seconds: number | null;
  /** Starred results it could be cut from now. */
  available: number;
  error: string | null;
}

// ---- words -------------------------------------------------------------------------------------------------------

const STOP = new Set(
  'a an and are as at be but by for from has have i in into is it its me my of on or that the their them then there these this to was were what when where which who will with you your that one clip song picture image video sound thing some any all'.split(' '),
);

/** Lower-case, accents removed, anything that is not a letter or digit becomes a space. */
export function foldWords(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * A word cut down to its stem, roughly: plurals and the common verb endings go ("robots" and "robot", "watering" and
 * "watered" and "water" meet). Cruder than the index's own stemmer on purpose: it is only used to compare words here.
 */
export function stemWord(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(ches|shes|sses|xes|zes)$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) w = w.slice(0, -1);
  let cut = false;
  if (w.length > 5 && w.endsWith('ing')) {
    w = w.slice(0, -3);
    cut = true;
  } else if (w.length > 4 && w.endsWith('ed')) {
    w = w.slice(0, -2);
    cut = true;
  }
  // "running" -> "runn" -> "run" (only after an ending went: "glass" and "small" keep theirs).
  if (cut && w.length > 3 && w[w.length - 1] === w[w.length - 2] && !/[aeiouls]/.test(w[w.length - 1] as string)) w = w.slice(0, -1);
  // "dancing" -> "danc", "dance" -> "danc": drop a final e so both meet.
  if (w.length > 4 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

/** The words of a text that carry meaning, stemmed, in order, without repeats. */
export function meaningWords(text: string, max = 24): string[] {
  const out: string[] = [];
  for (const word of foldWords(text).split(' ')) {
    if (word.length < 2 || STOP.has(word)) continue;
    const stem = stemWord(word);
    if (!out.includes(stem)) out.push(stem);
    if (out.length >= max) break;
  }
  return out;
}

/** The plain words of a query for the full-text index (no stemming: the index stems), stop words dropped. */
export function queryWords(text: string, max = 12): string[] {
  const words = foldWords(text).split(' ').filter((word) => word.length >= 2);
  const kept = words.filter((word) => !STOP.has(word));
  // "the one with that" has nothing left: search the words as typed rather than nothing.
  return [...new Set(kept.length ? kept : words)].slice(0, max);
}

/** How many of the query's words (stemmed) a text holds, as a fraction of them. */
export function coverage(queryStems: readonly string[], text: string): number {
  if (!queryStems.length) return 0;
  const have = new Set(foldWords(text).split(' ').map(stemWord));
  let hit = 0;
  for (const stem of queryStems) if (have.has(stem) || [...have].some((word) => word.length > 3 && stem.length > 3 && (word.startsWith(stem) || stem.startsWith(word)))) hit += 1;
  return hit / queryStems.length;
}

// ---- the model's answer --------------------------------------------------------------------------------------------

export const BRAIN_MAX_TAGS = 12;
export const BRAIN_MAX_DESCRIPTION = 400;

/** A tag as the indexer stores it: lower case, single spaces, letters, digits, spaces and dashes, 2 to 30 characters. */
export function cleanAutoTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const tag = value
    .toLowerCase()
    .replace(/[_/]+/g, ' ')
    .replace(/[^\p{L}\p{N}\- ]+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (tag.length < 2 || tag.length > 30 || tag.split(' ').length > 3) return null;
  return tag;
}

const VAGUE_TAGS = new Set(['image', 'picture', 'photo', 'photograph', 'video', 'clip', 'audio', 'sound', 'song', 'music', 'file', 'art', 'artwork', 'illustration', 'render', 'rendering', 'ai', 'generated', 'unknown', 'none', 'n a', 'text', 'thing', 'object', 'scene']);

/**
 * What the model said about a result. It is asked for JSON (`{"description": "...", "tags": [...]}`); models wrap
 * that in prose or a code fence, cut it off, or answer in plain text, so every shape is read: the first JSON object
 * if there is one, else "Description: ... Tags: a, b", else the text itself as the description. Tags are cleaned,
 * deduplicated by stem, and words that say nothing ("image", "picture") are dropped. Empty when nothing usable came.
 */
export function parseBrainAnswer(answer: string): { description: string; tags: string[] } {
  const text = answer.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  let description = '';
  let rawTags: unknown[] = [];
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  let parsed: unknown = null;
  if (start >= 0 && end > start) {
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      parsed = null;
    }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const object = parsed as Record<string, unknown>;
    const said = object.description ?? object.caption ?? object.summary;
    if (typeof said === 'string') description = said;
    const tags = object.tags ?? object.keywords;
    if (Array.isArray(tags)) rawTags = tags;
    else if (typeof tags === 'string') rawTags = tags.split(/[,;\n]/);
  } else {
    const tagLine = /(?:^|\n)\s*(?:tags|keywords)\s*[:=-]\s*(.+)/i.exec(text);
    if (tagLine) rawTags = (tagLine[1] as string).replace(/[[\]"]/g, '').split(/[,;]/);
    const descLine = /(?:^|\n)\s*(?:description|caption)\s*[:=-]\s*(.+)/i.exec(text);
    // A cut-off JSON answer still has its description string.
    const cut = /"(?:description|caption)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text);
    description = descLine ? (descLine[1] as string) : cut ? (cut[1] as string).replace(/\\(.)/g, '$1') : tagLine ? text.slice(0, tagLine.index) : text.startsWith('{') ? '' : text;
    if (!tagLine && cut) {
      const list = /"(?:tags|keywords)"\s*:\s*\[([^\]]*)/.exec(text);
      if (list) rawTags = (list[1] as string).split(',').map((part) => part.replace(/["\s]+/g, ' ').trim());
    }
  }
  description = description.replace(/\s+/g, ' ').replace(/^["'\s]+|["'\s]+$/g, '').slice(0, BRAIN_MAX_DESCRIPTION);
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTags) {
    const tag = cleanAutoTag(raw);
    if (!tag || VAGUE_TAGS.has(tag)) continue;
    const stem = tag.split(' ').map(stemWord).join(' ');
    if (seen.has(stem)) continue;
    seen.add(stem);
    tags.push(tag);
    if (tags.length >= BRAIN_MAX_TAGS) break;
  }
  return { description, tags };
}

/** What the vision model is asked about a picture (or a sheet of video frames). */
export function brainLookPrompt(what: 'picture' | 'frames' | 'preview', hint: string): string {
  const subject = what === 'frames' ? 'These are frames from one short video, in order.' : what === 'preview' ? 'This is a preview render of a 3D model.' : 'Look at this picture.';
  return [
    subject,
    'Describe what is in it in one or two plain sentences: the main subject, what it is doing, colours, setting, mood and style. Say only what you can see.',
    'Then give 5 to 10 short tags (one to three words each, lower case, singular): things, colours, setting, style, mood.',
    hint ? `Its maker called it: "${hint.slice(0, 200)}". Use that only to name things you can see.` : '',
    'Answer with JSON only: {"description": "...", "tags": ["...", "..."]}',
  ].filter(Boolean).join('\n');
}

/** What the language model is asked about a result that is only words (a song, speech, a sound prompt). */
export function brainWordsPrompt(kind: string, words: string): string {
  const what = kind === 'music' ? 'a song (its style brief and lyrics)' : kind === 'voice' ? 'a spoken clip (the words that are said)' : kind === 'sound' ? 'a sound effect (the brief it was made from)' : 'a generated clip';
  return [
    `Below is the text of ${what}.`,
    'Describe it in one plain sentence: what it is about, its mood and style, instruments or voice if they are named.',
    'Then give 4 to 8 short tags (one to three words each, lower case, singular): subject, mood, genre, instruments.',
    'Answer with JSON only: {"description": "...", "tags": ["...", "..."]}',
    '---',
    words.slice(0, 3000),
  ].join('\n');
}

// ---- likeness ----------------------------------------------------------------------------------------------------

/** Bits that differ between two 64-bit hashes written as 16 hex characters (65 when either is not one). */
export function hammingHex(a: string | null | undefined, b: string | null | undefined): number {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 65;
  let bits = 0;
  for (let i = 0; i < 16; i += 4) {
    let x = parseInt(a.slice(i, i + 4), 16) ^ parseInt(b.slice(i, i + 4), 16);
    if (Number.isNaN(x)) return 65;
    while (x) {
      bits += x & 1;
      x >>>= 1;
    }
  }
  return bits;
}

/**
 * The difference hash of a 9 x 8 greyscale picture (72 bytes, row by row): one bit per pixel, set when it is brighter
 * than its right-hand neighbour. Pictures that look the same differ in a few bits whatever their size or format.
 */
export function dhashOf(gray9x8: Uint8Array): string | null {
  if (gray9x8.length < 72) return null;
  let hex = '';
  for (let row = 0; row < 8; row += 1) {
    let byte = 0;
    for (let col = 0; col < 8; col += 1) byte = (byte << 1) | ((gray9x8[row * 9 + col] as number) > (gray9x8[row * 9 + col + 1] as number) ? 1 : 0);
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Pictures this close (bits of 64) are offered as near-duplicates. */
export const BRAIN_DUPLICATE_BITS = 5;

/** Groups of ids whose hashes are within `bits` of another member's (single linkage), groups of two or more. */
export function duplicateGroups(items: readonly { id: string; phash: string | null }[], bits = BRAIN_DUPLICATE_BITS): string[][] {
  const hashed = items.filter((item) => item.phash && item.phash.length === 16);
  const parent = hashed.map((_, index) => index);
  const find = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root] as number;
    while (parent[i] !== root) {
      const next = parent[i] as number;
      parent[i] = root;
      i = next;
    }
    return root;
  };
  for (let i = 0; i < hashed.length; i += 1) {
    for (let j = i + 1; j < hashed.length; j += 1) {
      if (hammingHex((hashed[i] as { phash: string }).phash, (hashed[j] as { phash: string }).phash) <= bits) parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, string[]>();
  hashed.forEach((item, index) => {
    const root = find(index);
    groups.set(root, [...(groups.get(root) ?? []), item.id]);
  });
  return [...groups.values()].filter((group) => group.length > 1);
}

export interface LikenessInput {
  tags: readonly string[];
  description: string;
  phash?: string | null;
  kind?: string;
}

/**
 * How alike two results are, 0 to 1, without an embeddings model: shared tags count most (by stem, so "robots" meets
 * "robot"), shared words of the descriptions next, and pictures that look the same get a lift.
 */
export function likeness(a: LikenessInput, b: LikenessInput): number {
  const stems = (tags: readonly string[]): Set<string> => new Set(tags.map((tag) => foldWords(tag).split(' ').map(stemWord).join(' ')));
  const ta = stems(a.tags);
  const tb = stems(b.tags);
  let shared = 0;
  for (const tag of ta) if (tb.has(tag)) shared += 1;
  const tagScore = ta.size && tb.size ? shared / Math.sqrt(ta.size * tb.size) : 0;
  const wa = new Set(meaningWords(a.description, 40));
  const wb = new Set(meaningWords(b.description, 40));
  let words = 0;
  for (const word of wa) if (wb.has(word)) words += 1;
  const wordScore = wa.size && wb.size ? words / Math.sqrt(wa.size * wb.size) : 0;
  const distance = hammingHex(a.phash, b.phash);
  const look = distance <= 12 ? 1 - distance / 12 : 0;
  return Math.min(1, 0.6 * tagScore + 0.3 * wordScore + 0.25 * look);
}

/** Cosine of two vectors of the same length (0 when either is empty or they differ in length). */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Things that are not counted ("snow", "night", "brass") and colours: a collection of them keeps the tag as its name. */
const UNCOUNTED = new Set(
  'snow rain water night dusk dawn day morning evening sea sky fire smoke fog mist grass sand light space music speech metal brass wood clay glass gold silver iron stone ice traffic weather winter summer autumn spring nature macro neon paper steam dust mud wind thunder lightning silence noise blue red green yellow orange purple pink black white grey gray brown violet teal'.split(' '),
);

/** "robot" -> "Robots", "watering can" -> "Watering cans", "night" -> "Night": the name of a suggested collection. */
export function collectionNameFor(tag: string): string {
  const words = tag.split(' ');
  const last = words[words.length - 1] as string;
  // Only countable-looking nouns get a plural; moods, colours, materials and styles ("night", "low-poly", "blue") stay as they are.
  const plural = last.length > 2 && !last.includes('-') && !UNCOUNTED.has(last) && !/(?:s|ing|ly|ic|al|ous|ive|ful|ish|ght|ed|ness|ism|ity|view)$/.test(last);
  const name = plural ? [...words.slice(0, -1), /(?:ch|sh|x|z)$/.test(last) ? `${last}es` : last.endsWith('y') && !/[aeiou]y$/.test(last) ? `${last.slice(0, -1)}ies` : `${last}s`].join(' ') : tag;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
