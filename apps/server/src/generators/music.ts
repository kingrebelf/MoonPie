/**
 * Lyrics for the music studio, written by the server's own language model (`POST /v1/music/lyrics`). Pure helpers:
 * the prompt we send and the parse of what comes back, so both are testable without a model.
 */

export interface LyricsAsk {
  /** What the song is about, in the caller's words. */
  idea: string;
  /** The style the caller already chose (genre, mood, instruments); may be empty. */
  style: string;
  /** Lyrics already in the box: the model rewrites or continues them when given. */
  draft: string;
  language: string;
  /** Rough length: short (~1 min), normal (~2–3 min), long (~4 min). */
  length: 'short' | 'normal' | 'long';
}

export interface LyricsAnswer {
  title: string;
  style: string;
  lyrics: string;
}

export const LYRIC_SECTIONS = ['Intro', 'Verse', 'Pre-Chorus', 'Chorus', 'Bridge', 'Outro', 'Instrumental', 'Hook', 'Break'] as const;

const SHAPES: Record<LyricsAsk['length'], string> = {
  short: '[Verse] (4 lines), [Chorus] (4 lines), [Outro] (2 lines)',
  normal: '[Intro], [Verse] (4-8 lines), [Pre-Chorus] (2-4 lines), [Chorus] (4 lines), [Verse], [Chorus], [Bridge] (2-4 lines), [Chorus], [Outro]',
  long: '[Intro], [Verse], [Pre-Chorus], [Chorus], [Verse], [Pre-Chorus], [Chorus], [Bridge], [Instrumental], [Chorus], [Chorus], [Outro]',
};

export function lyricsMessages(ask: LyricsAsk): { role: 'system' | 'user'; content: string }[] {
  const system = [
    'You are a professional songwriter. You write original, singable song lyrics with natural rhythm and rhyme.',
    'Never copy or quote lyrics of existing songs, and never imitate a named living artist.',
    `Mark every section on its own line with one of these tags in square brackets: ${LYRIC_SECTIONS.map((s) => `[${s}]`).join(', ')}.`,
    'An [Intro], [Instrumental] or [Break] section may have no lines. Keep lines short enough to sing (about 4-10 words).',
    'Answer with JSON only: {"title": string, "style": string, "lyrics": string}. "style" is a comma-separated description',
    'for a music model: genre, mood, tempo feel, main instruments and the lead vocal (for example',
    '"indie folk, warm, mid-tempo, acoustic guitar, soft drums, female vocal"). "lyrics" uses \\n between lines.',
  ].join(' ');
  const parts = [
    ask.idea ? `Song idea: ${ask.idea}` : 'Song idea: surprise me with an original idea.',
    ask.style ? `Style already chosen (keep it, you may refine it): ${ask.style}` : '',
    `Language of the lyrics: ${ask.language || 'English'}.`,
    `Structure: ${SHAPES[ask.length]}.`,
    ask.draft ? `Lyrics written so far (keep what works, finish or improve the rest):\n${ask.draft}` : '',
  ].filter(Boolean);
  return [{ role: 'system', content: system }, { role: 'user', content: parts.join('\n\n') }];
}

/** The first JSON object in a model's answer (it may wrap it in a code fence or add a sentence around it). */
function firstObject(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '');
  const start = cleaned.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < cleaned.length; i += 1) {
    const c = cleaned[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const value = JSON.parse(cleaned.slice(start, i + 1)) as unknown;
          return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** Normalise section tags to `[Name]` on their own line and drop stray blank lines. */
export function tidyLyrics(lyrics: string): string {
  const known = new Map(LYRIC_SECTIONS.map((s) => [s.toLowerCase().replace(/[^a-z]/g, ''), s]));
  const lines = lyrics.replace(/\r\n?/g, '\n').split('\n').map((line) => {
    const m = /^\s*[[(]\s*([A-Za-z -]+?)\s*(\d+)?\s*[\])]\s*:?\s*$/.exec(line);
    if (!m) return line.trimEnd();
    const name = known.get((m[1] as string).toLowerCase().replace(/[^a-z]/g, ''));
    return name ? `[${name}]` : line.trimEnd();
  });
  const out: string[] = [];
  for (const line of lines) {
    if (line.startsWith('[') && out.length && out[out.length - 1] !== '') out.push('');
    if (line === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

/** What the model answered, as title, style and lyrics; plain text without JSON becomes the lyrics. */
export function parseLyrics(text: string): LyricsAnswer {
  const object = firstObject(text);
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  if (object) {
    const lyrics = tidyLyrics(str(object.lyrics));
    if (lyrics) return { title: str(object.title).slice(0, 80), style: str(object.style).slice(0, 1000), lyrics: lyrics.slice(0, 8000) };
  }
  const plain = tidyLyrics(text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```[a-z]*\n?|```/g, ''));
  return { title: '', style: '', lyrics: plain.slice(0, 8000) };
}

// ---- singer controls ------------------------------------------------------------------------------------------------

export interface SingerChoice {
  range: string;
  tones: string[];
  delivery: string;
  harmony: string;
}

const HARMONY_WORDS: Record<string, string> = { solo: 'solo lead vocal, no backing vocals', harmonies: 'backing vocal harmonies', choir: 'choir backing vocals' };
const DELIVERY_WORDS: Record<string, string> = { 'spoken word': 'spoken word vocals', rap: 'rap vocals', operatic: 'operatic vocals', falsetto: 'falsetto vocals', crooning: 'crooning vocals', belting: 'belting vocals', soft: 'soft vocals' };

/**
 * The singer controls as style words both engines read ("tenor voice, raspy, warm, belting vocals, choir backing
 * vocals"); '' when every control is on auto. A word the caller already wrote as a tag of its own in the style is not repeated.
 */
export function singerPhrase(choice: SingerChoice, prompt = ''): string {
  const have = new Set(prompt.toLowerCase().split(/[,;\n.]+/).map((tag) => tag.trim()).filter(Boolean));
  const parts: string[] = [];
  if (choice.range !== 'auto') parts.push(`${choice.range} voice`);
  for (const tone of choice.tones) parts.push(tone);
  if (choice.delivery !== 'auto') parts.push(DELIVERY_WORDS[choice.delivery] ?? `${choice.delivery} vocals`);
  if (choice.harmony !== 'auto') parts.push(HARMONY_WORDS[choice.harmony] ?? choice.harmony);
  return parts.filter((part) => !have.has(part)).join(', ');
}

/** The style text the engine reads: the caller's style, then the singer words. */
export function withSinger(prompt: string, phrase: string): string {
  if (!phrase) return prompt;
  return prompt.trim() ? `${prompt.trim().replace(/[,.\s]+$/, '')}, ${phrase}` : phrase;
}
