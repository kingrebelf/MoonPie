import type { AvatarRecordingStep } from '@moonpie/shared';

/**
 * Optional scripts to read aloud while recording training footage for an avatar. Each one is written for lip-sync
 * and gesture training: every English mouth shape (lips closed on p/b/m, teeth on lip for f/v, tongue out for th,
 * rounded oo/oh, wide ee/ay), natural pauses where the face rests, and a few emotional tones.
 *
 * Markup, kept simple so a pasted script needs none:
 * - a blank line starts a new paragraph;
 * - `[pause]` (or `...` on its own) is a beat of silence;
 * - any other `[words]` is a cue, shown as a chip and not read (`[smile]`, `[turn left]`, `[serious]`).
 */

export interface ScriptTemplate {
  id: string;
  label: string;
  /** The recording step it is written for (the recorder picks it for that step). */
  step: AvatarRecordingStep;
  text: string;
}

export const SCRIPT_TEMPLATES: readonly ScriptTemplate[] = [
  {
    id: 'talk',
    step: 'talk',
    label: 'Talk to the camera (about 2 min)',
    text: `[warm] Hi there. My name is ___, and this is my voice and my face, recorded for my own avatar. [pause]

Let me tell you a little about myself. I grew up somewhere with big skies and busy mornings, and I still love an early walk before the world wakes up. [pause] Coffee first, then a plan, then whatever the day throws at me.

[thoughtful] The thing I know best is ___. People often ask me how it works, so here is the short version. You begin with the basics, you practise them until they feel boring, and then, quite suddenly, they become yours. [pause]

[cheerful] Five fresh figs, a few very ripe peaches, and a bowl of blueberries: that's my favourite breakfast. Maybe that's a strange thing to share, but somebody always asks!

[serious] Here's something I believe. Good work is quiet. It doesn't need a big show; it just needs patience, a bit of courage, and the habit of showing up. [pause]

Think of the way water moves over smooth stones, or how a wave folds over itself, again and again. Through thick and thin, the rhythm keeps going.

[curious] Have you ever wondered why some ideas stick and others vanish? I think it's because the good ones are simple. Who, what, where, when, and why: answer those, and you can explain almost anything. [pause]

[calm] So, to sum up. Be kind, be curious, and keep moving. Thank you for watching, and I'll see you very soon. [smile]`,
  },
  {
    id: 'gestures',
    step: 'gestures',
    label: 'Talk with your hands (about 1 min)',
    text: `[open your hands] Let me show you how I'd explain a big idea. [pause]

[count on your fingers] There are three parts. First, the problem. Second, the plan. And third, the payoff.

[hands wide apart] Some problems are huge, as big as a whole building. [hands close together] Others are tiny, about this small.

[point to the side] Over here, you've got what you have today. [point to the other side] Over there, where you'd like to be. [pause] The plan is the bridge between them.

[hand on your chest] Personally, I prefer to build that bridge one plank at a time.

[shrug] Will it always work? Maybe not. [pause] But it beats standing still.

[both thumbs up] And when it does work, believe me, it feels fantastic!`,
  },
  {
    id: 'turns',
    step: 'turns',
    label: 'Turn your head (about 20 s)',
    text: `[look at the lens] I'm looking straight at you.

[slowly turn left] Now a little to my left... [back to the middle] and back.

[slowly turn right] Now to my right... [back to the middle] and back again.

[tilt up a little] Up toward the ceiling, [tilt down a little] and down toward the floor.

[look at the lens] And home. [smile]`,
  },
  {
    id: 'expressions',
    step: 'expressions',
    label: 'Expressions (about 30 s)',
    text: `[smile] I'm really happy you're here.

[laugh] Ha! Oh, that's so funny!

[serious] Now, this part matters. Listen carefully.

[surprised] Wait, what? Oh wow, really?

[sad] I miss the old place sometimes. [pause]

[excited] But guess what? We're going back!

[calm] Breathe in, breathe out. [smile]`,
  },
  {
    id: 'idle',
    step: 'idle',
    label: 'Listen quietly (about 20 s)',
    text: `[don't speak] Look at the lens and listen, as if a friend were telling you a story.

[nod gently] Nod now and then, as if you agree. [pause]

[small smile] React a little: a small smile, a raised eyebrow.

[blink and breathe normally] Keep your mouth relaxed and closed. [pause] [pause]`,
  },
];

/** The ready-made script for a recording step. */
export function templateForStep(step: AvatarRecordingStep): ScriptTemplate {
  return SCRIPT_TEMPLATES.find((t) => t.step === step) ?? SCRIPT_TEMPLATES[0]!;
}

export type ScriptToken = { kind: 'text'; text: string } | { kind: 'pause' } | { kind: 'cue'; text: string };

/** A script as paragraphs of text, pauses and cues (see the markup above). Empty paragraphs are dropped. */
export function parseScript(text: string): ScriptToken[][] {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((para) => {
      const tokens: ScriptToken[] = [];
      for (const part of para.split(/(\[[^\]\n]*\]|(?:^|\s)\.\.\.(?=\s|$))/)) {
        if (!part) continue;
        const cue = /^\[([^\]]*)\]$/.exec(part);
        if (cue || part.trim() === '...') {
          const inner = cue ? cue[1]!.trim() : 'pause';
          if (!inner) continue;
          tokens.push(/^(pause|beat)$/i.test(inner) ? { kind: 'pause' } : { kind: 'cue', text: inner });
          continue;
        }
        const words = part.replace(/\s+/g, ' ');
        if (!words.trim()) continue;
        const last = tokens[tokens.length - 1];
        if (last?.kind === 'text') last.text += words;
        else tokens.push({ kind: 'text', text: words });
      }
      // Trim the paragraph's edges; spaces between tokens stay.
      const first = tokens[0];
      if (first?.kind === 'text') first.text = first.text.trimStart();
      const end = tokens[tokens.length - 1];
      if (end?.kind === 'text') end.text = end.text.trimEnd();
      return tokens.filter((t) => t.kind !== 'text' || t.text);
    })
    .filter((para) => para.length > 0);
}

/** Words to be read aloud (cues and pauses are not read). */
export function scriptWords(text: string): number {
  return parseScript(text).flat().reduce((n, t) => n + (t.kind === 'text' ? t.text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length : 0), 0);
}

export const PROMPTER_LIMITS = { minWpm: 80, maxWpm: 200, defaultWpm: 130, pauseSeconds: 1.2, paragraphSeconds: 0.6, cueSeconds: 1 } as const;

/**
 * How long reading the script takes at `wpm` words a minute, with a beat for each pause, cue and paragraph break.
 * A script of cues only (the head-turn and listening steps) still takes a few seconds per cue.
 */
export function scriptSeconds(text: string, wpm: number = PROMPTER_LIMITS.defaultWpm): number {
  const paras = parseScript(text);
  if (paras.length === 0) return 0;
  const rate = Math.min(PROMPTER_LIMITS.maxWpm, Math.max(PROMPTER_LIMITS.minWpm, wpm));
  let seconds = (scriptWords(text) / rate) * 60 + (paras.length - 1) * PROMPTER_LIMITS.paragraphSeconds;
  for (const t of paras.flat()) {
    if (t.kind === 'pause') seconds += PROMPTER_LIMITS.pauseSeconds;
    else if (t.kind === 'cue') seconds += PROMPTER_LIMITS.cueSeconds;
  }
  return Math.round(seconds * 10) / 10;
}

/**
 * How far the teleprompter has scrolled (0..1) after `elapsed` seconds of a script that takes `total` seconds. It
 * holds still for `leadIn` seconds so the first line can be read before anything moves.
 */
export function prompterProgress(elapsed: number, total: number, leadIn = 2): number {
  if (!(total > 0) || !(elapsed > leadIn)) return 0;
  return Math.min(1, (elapsed - leadIn) / total);
}

export type PrompterSize = 's' | 'm' | 'l';

export interface PrompterPrefs {
  /** The script panel is open in the recorder. Off by default: recording works as it always did. */
  show: boolean;
  /** Read the person's own text instead of the ready-made script. */
  useOwn: boolean;
  own: string;
  /** Scroll on its own while recording (a teleprompter). */
  scroll: boolean;
  wpm: number;
  size: PrompterSize;
}

export const PROMPTER_DEFAULTS: PrompterPrefs = { show: false, useOwn: false, own: '', scroll: true, wpm: PROMPTER_LIMITS.defaultWpm, size: 'm' };
const PREFS_KEY = 'moonpie.avatar.script';
const OWN_MAX = 20_000;

/** Saved prompter settings, each checked; anything odd falls back to the default. */
export function readPrompterPrefs(raw: string | null | undefined): PrompterPrefs {
  let v: Record<string, unknown> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) v = parsed as Record<string, unknown>;
  } catch {
    /* defaults */
  }
  const d = PROMPTER_DEFAULTS;
  return {
    show: typeof v.show === 'boolean' ? v.show : d.show,
    useOwn: typeof v.useOwn === 'boolean' ? v.useOwn : d.useOwn,
    own: typeof v.own === 'string' ? v.own.slice(0, OWN_MAX) : d.own,
    scroll: typeof v.scroll === 'boolean' ? v.scroll : d.scroll,
    wpm: typeof v.wpm === 'number' && Number.isFinite(v.wpm) ? Math.round(Math.min(PROMPTER_LIMITS.maxWpm, Math.max(PROMPTER_LIMITS.minWpm, v.wpm))) : d.wpm,
    size: v.size === 's' || v.size === 'm' || v.size === 'l' ? v.size : d.size,
  };
}

export function loadPrompterPrefs(): PrompterPrefs {
  try {
    return readPrompterPrefs(globalThis.localStorage?.getItem(PREFS_KEY));
  } catch {
    return { ...PROMPTER_DEFAULTS };
  }
}

export function savePrompterPrefs(prefs: PrompterPrefs): void {
  try {
    globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify({ ...prefs, own: prefs.own.slice(0, OWN_MAX) }));
  } catch {
    /* private mode or full: the choice lasts for this visit */
  }
}
