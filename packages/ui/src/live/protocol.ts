/**
 * The talker's reply as it streams in, cut into what to say and what to do.
 *
 * Spoken text carries `[mood]` tags; it is cut into short pieces so the voice can start after the first few words
 * (prefer complete sentences, with a clause break for longer thoughts). Lines that
 * start with `@@` are directives for the background agent and are never spoken; they come after the spoken part and
 * are handed over when the reply ends (a brief may run over several lines). Pure: no timers, no I/O.
 */
import { isMood, type Mood } from './personas';

export type DirectiveOp = 'start' | 'add' | 'answer' | 'allow' | 'deny' | 'stop' | 'remember' | 'auto' | 'tune';
export const DIRECTIVE_OPS: readonly DirectiveOp[] = ['start', 'add', 'answer', 'allow', 'deny', 'stop', 'remember', 'auto', 'tune'];

export type TalkOut = { type: 'say'; text: string; mood: Mood; vocal?: Vocal } | { type: 'directive'; op: DirectiveOp; arg: string };

// These labels are captions only. The player receives the cue separately from ordinary speech.
export const VOCALS = {
  chuckle: { text: '[chuckles]', mood: 'giggle' },
  haha: { text: '[laughs]', mood: 'laugh' },
  hehe: { text: '[giggles]', mood: 'giggle' },
  sigh: { text: '[sighs]', mood: 'weary' },
  groan: { text: '[groans]', mood: 'tired' },
  scoff: { text: '[scoffs]', mood: 'eyeroll' },
  hmm: { text: '[hums]', mood: 'thinking' },
  gasp: { text: '[gasps]', mood: 'shocked' },
  tsk: { text: '[clicks tongue]', mood: 'disgusted' },
  phew: { text: '[exhales]', mood: 'weary' },
  aww: { text: '[aww]', mood: 'tender' },
  ooh: { text: '[ooh]', mood: 'surprised' },
  ugh: { text: '[groans]', mood: 'disgusted' },
  yawn: { text: '[yawns]', mood: 'tired' },
} as const satisfies Record<string, { text: string; mood: Mood }>;
export type Vocal = keyof typeof VOCALS;
export const isVocal = (s: string): s is Vocal => Object.prototype.hasOwnProperty.call(VOCALS, s);

// Common near-misses from the talker still deserve the right face.
const ALIASES: Record<string, Mood | Vocal> = {
  smile: 'happy', smiling: 'happy', amused: 'smirk', playful: 'wink', gentle: 'tender',
  warm: 'tender', serious: 'determined', curious: 'listening', concerned: 'worried',
  sympathetic: 'tender', laughing: 'laugh', sighs: 'sigh', chuckles: 'chuckle', gasps: 'gasp', groans: 'groan',
  yawns: 'yawn', laughs: 'haha', giggles: 'hehe', scoffs: 'scoff', exhales: 'sigh', hums: 'hmm',
};

/** Words a spoken phrase can be cut in front of without sounding chopped. */
const JOINERS = new Set(['and', 'but', 'or', 'so', 'because', 'with', 'to', 'for', 'in', 'on', 'at', 'of', 'that', 'which', 'when', 'if', 'then', 'while', 'from', 'by', 'about']);
const WORD = /\S+/g;
const words = (s: string): number => (s.match(WORD) ?? []).length;

/** Cut a reply (or a narrator line) into spoken pieces and directives in one go. */
export function parseTalk(text: string, mood: Mood = 'neutral'): TalkOut[] {
  const p = new TalkParser(mood);
  return [...p.feed(text), ...p.end()];
}

export function parseDirective(line: string): TalkOut | null {
  const m = /^@@[ \t]*([a-z]+)[ \t]*:?[ \t]*([\s\S]*)$/i.exec(line.trim());
  if (!m) return null;
  const op = (m[1] ?? '').toLowerCase() as DirectiveOp;
  if (!DIRECTIVE_OPS.includes(op)) return null;
  const raw = m[2] ?? '';
  // `@@allow` and `@@stop` take no text beyond their own line.
  return { type: 'directive', op, arg: (op === 'allow' || op === 'stop' || op === 'auto' || op === 'tune' ? (raw.split('\n')[0] ?? '') : raw).trim() };
}

/** Remove markdown and other things that should not be read aloud. */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*?([^*]+)\*\*?/g, '$1')
    .replace(/https?:\/\/\S+/g, 'the link')
    .replace(/^[#>\-*\s]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export class TalkParser {
  private buf = '';
  /** Spoken text waiting for a place to cut, and the mood it started with. */
  private pending = '';
  private pendingMood: Mood;
  private mood: Mood;
  private directive: string | null = null;
  private pieces = 0;
  /** Some chat templates emit literal tool XML despite being called without tools. */
  invalid = false;

  constructor(mood: Mood = 'neutral') {
    this.mood = mood;
    this.pendingMood = mood;
  }

  /** The mood the last tag set. */
  get currentMood(): Mood {
    return this.mood;
  }

  feed(delta: string): TalkOut[] {
    const out: TalkOut[] = [];
    if (this.invalid) return out;
    // Everything from the first `@@` on is the directive block (said after the spoken part, so it can wait for the end).
    if (this.directive !== null) {
      this.directive += delta;
      return out;
    }
    this.buf += delta;
    const at = this.buf.indexOf('@@');
    const speech = at < 0 ? this.buf : this.buf.slice(0, at);
    if (/<(?:tool[_-]?call|function|parameter|think|!doctype|html|script)\b|```/i.test(speech)) {
      this.invalid = true;
      this.buf = '';
      this.pending = '';
      return out;
    }
    if (at >= 0) {
      this.spoken(this.buf.slice(0, at), out);
      this.flush(out);
      this.directive = this.buf.slice(at);
      this.buf = '';
      return out;
    }
    // Hold back what may be the start of a tag or `@@`.
    let keep = 0;
    if (this.buf.endsWith('@')) keep = 1;
    // Stage cues such as *sighs* may also span token boundaries.
    const markup = /(?:<[a-z_!-]{0,15}|`{1,2})$/i.exec(this.buf);
    if (markup) keep = Math.max(keep, markup[0].length);
    const star = /\*[a-z]{0,12}$/i.exec(this.buf);
    if (star && !/\*[a-z]+\*$/i.test(this.buf)) keep = Math.max(keep, star[0].length);
    const aside = /\([a-z]{0,12}$/i.exec(this.buf);
    if (aside) keep = Math.max(keep, aside[0].length);
    const open = this.buf.lastIndexOf('[');
    if (open >= 0 && this.buf.indexOf(']', open) < 0 && this.buf.length - open < 16) keep = Math.max(keep, this.buf.length - open);
    this.spoken(this.buf.slice(0, this.buf.length - keep), out);
    this.buf = this.buf.slice(this.buf.length - keep);
    return out;
  }

  end(): TalkOut[] {
    const out: TalkOut[] = [];
    if (this.directive !== null) {
      // Each `@@op: text` runs to the next `@@`; a brief may span several lines.
      for (const part of this.directive.split(/(?=@@)/)) {
        const d = parseDirective(part);
        if (d) out.push(d);
      }
      this.directive = null;
    } else {
      this.spoken(this.buf, out);
    }
    this.buf = '';
    this.flush(out);
    return out;
  }

  private spoken(text: string, out: TalkOut[]): void {
    // Models sometimes write sounds as stage directions.
    let rest = text.replace(/\*([a-z]+)\*|\(([a-z]+)\)/gi, (original, star: string, paren: string) => {
      const word = (star || paren).toLowerCase();
      const cue = ALIASES[word] ?? word;
      return isVocal(cue) ? '[' + cue + ']' : original;
    });
    const tag = /\[([a-z]+)\]/i;
    for (;;) {
      const m = tag.exec(rest);
      const before = m ? rest.slice(0, m.index) : rest;
      this.add(before, out);
      if (!m) break;
      const raw = (m[1] ?? '').toLowerCase();
      const name = ALIASES[raw] ?? raw;
      if (isVocal(name)) {
        // A sound: its own piece, between the words around it.
        this.flush(out);
        this.reaction(name, out);
      } else if (isMood(name)) {
        // A tag between pieces: the next piece starts in it.
        if (!this.pending.trim()) this.pendingMood = name;
        else {
          // Mid-sentence change of mood: cut here so the face changes with the words.
          this.flush(out);
          this.pendingMood = name;
        }
        this.mood = name;
      }
      rest = rest.slice((m.index ?? 0) + m[0].length);
    }
  }

  private add(text: string, out: TalkOut[]): void {
    if (!text) return;
    if (!this.pending.trim()) this.pendingMood = this.mood;
    this.pending += text.replace(/\n+/g, ' ');
    for (;;) {
      const cut = this.cutAt(this.pending);
      if (cut <= 0) break;
      this.emit(this.pending.slice(0, cut), out);
      this.pending = this.pending.slice(cut);
      this.pendingMood = this.mood;
    }
  }

  /** Where to cut the pending text (0: not yet). */
  private cutAt(text: string): number {
    const first = this.pieces === 0;
    const re = /[.!?…,:;—]["'”’)]?(?=\s)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const end = m.index + m[0].length;
      // "e.g." and "i.e." are not the end of anything.
      if (m[0] === '.' && /(?:^|[\s(])(?:[a-z]|(?:[a-z]\.)+[a-z]|vs|etc|mr|mrs|ms|dr|prof|st|sr|jr)\.$/i.test(text.slice(0, end))) continue;
      const n = words(text.slice(0, end));
      const sentence = /[.!?…]/.test(m[0]);
      if (sentence || n >= (first ? 9 : 14)) return end;
    }
    // Nothing to cut at: a long run of words is cut so the voice never waits for long, before a joining word when
    // there is one ("I think we should go | with the dark theme"), never in the middle of a phrase when it can be helped.
    const limit = first ? 14 : 22;
    // Count complete words so chunking is independent of how the network split the tokens.
    const complete = [...text.matchAll(/\S+(?=\s)/g)];
    if (complete.length >= limit) {
      for (let i = limit - 1; i >= 7; i--) {
        const word = complete[i]!;
        if (JOINERS.has(word[0].toLowerCase())) return word.index;
      }
      if (complete.length >= limit + 5) {
        const last = complete[limit + 4]!;
        return last.index + last[0].length;
      }
    }
    return 0;
  }

  private flush(out: TalkOut[]): void {
    if (this.pending.trim()) this.emit(this.pending, out);
    this.pending = '';
  }

  private reaction(vocal: Vocal, out: TalkOut[]): void {
    out.push({ type: 'say', ...VOCALS[vocal], vocal });
    this.pieces += 1;
  }

  private emit(text: string, out: TalkOut[]): void {
    // Old calls taught the talker literal "Hhhhh." and "Hhhaaah.".
    // Catch those even when streamed a letter at a time. Preserve acronyms like HTTP.
    const breath = /\b(?:h{3,}(?:a+h*)?|h{2,}a{2,}h+|h(?:[ \t]+h){2,})\b[.!?,…]*/gi;
    let from = 0;
    for (const m of text.matchAll(breath)) {
      this.words(text.slice(from, m.index), out);
      this.reaction('sigh', out);
      from = m.index + m[0].length;
    }
    this.words(text.slice(from), out);
  }

  private words(text: string, out: TalkOut[]): void {
    const clean = speakable(text);
    if (!clean || !/[\p{L}\p{N}]/u.test(clean)) return;
    out.push({ type: 'say', text: clean, mood: this.pendingMood });
    this.pieces += 1;
  }
}

/** The narrator's answer: null to stay silent. */
export function parseNarration(reply: string, mood: Mood): TalkOut[] | null {
  const text = reply.trim();
  if (!text || /^\W*skip\W*$/i.test(text) || /^skip\b/i.test(text)) return null;
  const out = parseTalk(text, mood).filter((o) => o.type === 'say');
  return out.length ? out : null;
}
