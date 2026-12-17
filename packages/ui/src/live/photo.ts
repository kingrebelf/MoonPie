/** Time-based performance controls for the landmark rig in portrait.ts. */
import type { Mood } from './personas';

/** The sheet's cells, in the order the sheets were drawn. */
export const FRAME = {
  neutral: 0,
  listening: 1,
  blink: 2,
  ah: 3,
  oo: 4,
  ee: 5,
  mid: 6,
  smile: 7,
  laugh: 8,
  smirk: 9,
  surprised: 10,
  thinking: 11,
  sad: 12,
  angry: 13,
  excited: 14,
  sideEye: 15,
  // The second sheet.
  skeptical: 16,
  disgusted: 17,
  scared: 18,
  embarrassed: 19,
  proud: 20,
  confused: 21,
  pensive: 22,
  eyeroll: 23,
  smug: 24,
  tender: 25,
  determined: 26,
  tired: 27,
  shocked: 28,
  giggle: 29,
  sigh: 30,
  wink: 31,
} as const;

export const SHEET = { columns: 4, rows: 8, cellW: 240, cellH: 292 } as const;

/** The photo each mood rests on (mouth closed or as the mood has it). */
export const MOOD_FRAME: Record<Mood, number> = {
  neutral: FRAME.neutral,
  happy: FRAME.smile,
  laugh: FRAME.laugh,
  smirk: FRAME.smirk,
  sad: FRAME.sad,
  angry: FRAME.angry,
  annoyed: FRAME.angry,
  surprised: FRAME.surprised,
  thinking: FRAME.thinking,
  excited: FRAME.excited,
  worried: FRAME.sad,
  bored: FRAME.sideEye,
  listening: FRAME.listening,
  skeptical: FRAME.skeptical,
  disgusted: FRAME.disgusted,
  scared: FRAME.scared,
  embarrassed: FRAME.embarrassed,
  proud: FRAME.proud,
  confused: FRAME.confused,
  pensive: FRAME.pensive,
  eyeroll: FRAME.eyeroll,
  smug: FRAME.smug,
  tender: FRAME.tender,
  determined: FRAME.determined,
  tired: FRAME.tired,
  shocked: FRAME.shocked,
  giggle: FRAME.giggle,
  weary: FRAME.sigh,
  wink: FRAME.wink,
  sarcastic: FRAME.smug,
};

/** Photos with the eyes shut or nearly (a blink on top would show nothing). */
const EYES_SHUT = new Set<number>([FRAME.blink, FRAME.laugh, FRAME.giggle, FRAME.wink, FRAME.sigh, FRAME.eyeroll]);

/** Texture sources for the lips. Geometry follows the continuous jaw signal. */
export const VISEMES = [FRAME.neutral, FRAME.mid, FRAME.ee, FRAME.oo] as const;

/**
 * Small expressions that pass over a resting face now and then, so it never freezes. Only near neighbours of the mood
 * (a hint of attention, a hint of a smile): an unrelated face passing by reads as a glitch, not as life.
 */
const MICRO: Partial<Record<Mood, number[]>> = {
  neutral: [FRAME.listening],
  listening: [FRAME.neutral, FRAME.smile],
  happy: [FRAME.listening],
  bored: [FRAME.neutral],
  smirk: [FRAME.neutral],
  smug: [FRAME.smirk],
  proud: [FRAME.smile],
  tender: [FRAME.smile],
  pensive: [FRAME.thinking],
  thinking: [FRAME.pensive],
};

// Roll and pitch accents in radians. Related expressions can use the same photo with distinct postures.
const BODY: Partial<Record<Mood, [number, number]>> = {
  worried: [0.027, -0.012], sad: [-0.008, 0.035], annoyed: [-0.024, -0.008], angry: [0, 0.025],
  sarcastic: [-0.035, -0.013], smug: [0, -0.026], skeptical: [0.023, 0], tender: [0.018, 0.01],
  excited: [0.01, -0.026], surprised: [0, -0.03], proud: [0, -0.024], weary: [0.012, 0.03],
  laugh: [-0.018, -0.035], giggle: [0.02, 0.016], pensive: [-0.018, 0.022],
};

/** A mood change takes this long, eased in and out. */
const MOOD_FADE = 0.28;
/** A wink should not leave one eye closed for the whole sentence. Keep the underlying feeling. */
const RELEASE: Partial<Record<Mood, [number, Mood]>> = {
  wink: [0.46, 'smirk'], eyeroll: [0.74, 'skeptical'], giggle: [0.86, 'happy'],
  laugh: [1.2, 'happy'], shocked: [1.18, 'surprised'], surprised: [1.35, 'neutral'],
};

/** A face holds an expression at least this long: people do not change face several times a second. */
const MOOD_DWELL = 0.7;
/** "Thinking" only shows once the wait has lasted this long (a quick answer goes straight from listening to talking). */
const THINK_AFTER = 0.45;
/** Sudden feelings show at once. */
const QUICK_MOODS = new Set<Mood>(['laugh', 'giggle', 'surprised', 'shocked', 'scared']);
const VISEME_RATE = 1 / 0.085;
/** A mouth shape lasts at least this long (lips do not flutter). */
const VISEME_DWELL = 0.07;
/** The mouth area stays on this long after the voice drops (between words and sentences), so it does not flicker off. */
const MOUTH_HOLD = 0.18;
const BLINK_CLOSE = 0.065;
const BLINK_HOLD = 0.04;
const BLINK_OPEN = 0.11;
const BLINK = BLINK_CLOSE + BLINK_HOLD + BLINK_OPEN;

const smooth = (x: number): number => x * x * (3 - 2 * x);

/** What the face can react to, besides the voice's loudness. */
export interface FaceCue {
  /** A mood tag belonging to the line actually playing, including short interjections. */
  speaking?: boolean;
  /** The mouth shape the sound suggests: 1 mid, 2 "ee", 3 "oo"; 0 or absent: not known. */
  vowel?: number;
  /** The user is talking: lean in a little and pay attention. */
  attentive?: boolean;
  /** How loud the user is, 0..1 (the listener's face follows it a little). */
  heard?: number;
}

export interface Ellipse {
  x: number;
  y: number;
  rx: number;
  ry: number;
}
export interface FaceRegions {
  mouth: Ellipse;
  eyes: Ellipse;
}
const DEFAULT_REGIONS: FaceRegions = { mouth: { x: 0.5, y: 0.78, rx: 0.2, ry: 0.15 }, eyes: { x: 0.5, y: 0.44, rx: 0.3, ry: 0.085 } };

const approach = (v: number, goal: number, step: number): number => (goal > v ? Math.min(goal, v + step) : Math.max(goal, v - step));

export class PhotoRig {
  /** How strongly each photo shows as the whole face (they add up to 1). */
  readonly weights = new Float32Array(SHEET.columns * SHEET.rows);
  /** The same before easing: straight-line fades, which `weights` rounds off at both ends. */
  private readonly lin = new Float32Array(SHEET.columns * SHEET.rows);
  /** The mouth shapes' share of the mouth area (`VISEMES` order; they add up to 1). */
  readonly visemes = new Float32Array(VISEMES.length);
  /** How much of the mouth area shows the mouth shapes, 0..1 (on for a whole stretch of talk). */
  mouth = 0;
  /** How far the jaw is open right now, 0..1: it follows the loudness of the voice, continuously. */
  jaw = 0;
  /** How shut the eyes are, 0..1. */
  blink = 0;
  readonly head = { x: 0, y: 0, scale: 1, turn: 0, pitch: 0 };
  private mood: Mood = 'neutral';
  private wanted: Mood = 'neutral';
  private wantedAt = 0;
  private moodAt = -10;
  private level = 0;
  /** The voice's loudness over about a third of a second: what the head follows (never the syllables). */
  private env = 0;
  private dip = 1;
  private vowel = 1;
  private vowelAt = -1;
  private lastVoice = -10;
  private wasTalking = false;
  private time = 0;
  private nextBlink: number;
  private blinkAt = -1;
  private nextMicro: number;
  private micro: { frame: number; until: number; amount: number } | null = null;
  private nodAt = -10;
  private nodSize = 0;
  private lean = 0;
  private spokenUntil = -1;
  private fade = MOOD_FADE;
  private tilt = 0;
  private lift = 0;

  constructor(
    readonly regions: FaceRegions = DEFAULT_REGIONS,
    private readonly random: () => number = Math.random,
  ) {
    this.weights[FRAME.neutral] = 1;
    this.lin[FRAME.neutral] = 1;
    this.visemes[0] = 1;
    this.nextBlink = 1.2 + random() * 2.5;
    this.nextMicro = 5 + random() * 6;
  }

  /** The expression to move to. It shows as soon as the face has held its present one long enough. */
  setMood(mood: Mood): void {
    if (mood === this.wanted) return;
    this.wanted = mood;
    this.wantedAt = this.time;
  }

  /** Jump straight to the mood (previews). */
  settle(mood: Mood): void {
    this.mood = mood;
    this.wanted = mood;
    this.moodAt = RELEASE[mood] ? this.time : -10;
    this.micro = null;
    this.lin.fill(0);
    this.lin[MOOD_FRAME[mood]] = 1;
    this.weights.fill(0);
    this.weights[MOOD_FRAME[mood]] = 1;
  }

  /** A small nod ("mm-hm", "I heard you"). `size` 1 is a plain nod. */
  nod(size = 1): void {
    this.nodAt = this.time;
    this.nodSize = size;
  }

  /** Blink now, unless one is under way. */
  private blinkNow(): void {
    if (this.time - this.blinkAt < BLINK + 0.25) return;
    this.blinkAt = this.time;
    this.nextBlink = this.time + this.blinkGap();
  }

  /** Time to the next blink: mostly 2 to 5 s, now and then much sooner or later, as with real eyes. */
  private blinkGap(): number {
    const u = Math.max(1e-6, this.random());
    const v = this.random();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    return Math.max(0.9, Math.min(9, Math.exp(Math.log(3.2) + 0.45 * z)));
  }

  /** Advance `dt` seconds with the voice at loudness `level` (0..1). */
  step(dt: number, level: number, cue: FaceCue = {}): void {
    const d = Math.min(Math.max(dt, 0), 0.1);
    this.time += d;
    const t = this.time;
    // Use time constants rather than per-frame gains. A consonant can close the lips between vowels.
    this.level += (Math.min(1, Math.max(0, level)) - this.level) * (1 - Math.exp(-d / (level > this.level ? 0.026 : 0.047)));
    this.env += (this.level - this.env) * (1 - Math.exp(-d * 3));
    const talking = this.level > 0.04;
    if (cue.speaking) this.spokenUntil = t + 0.65;
    if (this.wanted !== this.mood) {
      const waited = t - this.wantedAt;
      const quick = QUICK_MOODS.has(this.wanted);
      const ready = cue.speaking || cue.attentive || quick ||
        (t >= this.spokenUntil && t - this.moodAt >= MOOD_DWELL && (this.wanted !== 'thinking' || waited >= THINK_AFTER));
      if (ready) {
        this.fade = quick ? 0.17 : cue.speaking ? 0.23 : cue.attentive ? 0.32 : this.moodAt < 0 ? MOOD_FADE : 0.45;
        this.mood = this.wanted;
        this.moodAt = t;
        this.micro = null;
      }
    }

    // Resolve brief gestures once. The next different tag can still interrupt the release.
    const elapsed = t - this.moodAt;
    const release = RELEASE[this.mood];
    const resting = release && elapsed > release[0] ? release[1] : this.mood;
    const base = MOOD_FRAME[resting];
    if (!talking && !cue.speaking && t >= this.nextMicro) {
      const options = MICRO[this.mood];
      // Landmarks keep a small change around the eyes or smile registered with the current pose.
      if (options?.length && t - this.moodAt > 3) this.micro = { frame: options[Math.floor(this.random() * options.length)] as number, until: t + 1.3 + this.random(), amount: 0.24 };
      this.nextMicro = t + 7 + this.random() * 8;
    }
    if (this.micro && (talking || cue.speaking || t >= this.micro.until)) this.micro = null;
    const step = d / (resting === this.mood ? this.fade : 0.36);
    let sum = 0;
    for (let i = 0; i < this.lin.length; i++) {
      let goal = i === base ? 1 : 0;
      if (this.micro) goal = i === this.micro.frame ? this.micro.amount : i === base ? 1 - this.micro.amount : 0;
      // Passing expressions drift in slowly; real mood changes are quick.
      this.lin[i] = approach(this.lin[i] as number, goal, this.micro ? step * 0.4 : step);
      sum += this.lin[i] as number;
    }
    let eased = 0;
    for (let i = 0; i < this.lin.length; i++) {
      if (sum > 0) this.lin[i] = (this.lin[i] as number) / sum;
      this.weights[i] = smooth(this.lin[i] as number);
      eased += this.weights[i] as number;
    }
    if (eased > 0) for (let i = 0; i < this.weights.length; i++) this.weights[i] = (this.weights[i] as number) / eased;

    // The mouth: closed between sounds, a vowel shape on each syllable. One shape at a time with a ~85 ms cross-fade,
    // the mouth area itself on for the whole stretch of talk; the shape comes from the sound when it is known (bright:
    // spread lips, dark: rounded), and the jaw follows the loudness all the time, so the mouth is never still in speech.
    const open = 1 - Math.exp(-Math.max(0, this.level - 0.035) * 2.8);
    this.jaw = open;
    if (this.level < this.dip) this.dip = this.level;
    const heardVowel = cue.vowel && cue.vowel >= 1 && cue.vowel <= 3 ? Math.round(cue.vowel) : 0;
    if (heardVowel) {
      if (heardVowel !== this.vowel && t - this.vowelAt >= VISEME_DWELL) {
        this.vowel = heardVowel;
        this.vowelAt = t;
      }
    } else if (cue.vowel === undefined && this.level > this.dip + 0.12) {
      this.vowel = 1 + ((this.vowel + Math.floor(this.random() * 2)) % 3);
      this.vowelAt = t;
    }
    if (this.level > this.dip + 0.12) this.dip = this.level;
    const shape = open < 0.13 ? 0 : this.vowel;
    const vstep = d * VISEME_RATE;
    let vsum = 0;
    for (let i = 0; i < this.visemes.length; i++) {
      this.visemes[i] = approach(this.visemes[i] as number, i === shape ? 1 : 0, vstep);
      vsum += this.visemes[i] as number;
    }
    if (vsum > 0) for (let i = 0; i < this.visemes.length; i++) this.visemes[i] = (this.visemes[i] as number) / vsum;
    if (talking) this.lastVoice = t;
    // Keep the lip rig engaged through small pauses. The smile stays in the cheeks and lip corners.
    const goalMouth = talking || (cue.speaking && t - this.lastVoice < MOUTH_HOLD) ? 1 : 0;
    this.mouth = approach(this.mouth, goalMouth, d / (goalMouth > this.mouth ? 0.08 : 0.24));

    // Blinks: close fast, open a little slower; every few seconds at uneven intervals, sometimes two in a row, and
    // often as a stretch of talk starts or ends.
    if (talking !== this.wasTalking) {
      if (t - this.lastTalkEdge > 1.2 && this.random() < 0.18 && !QUICK_MOODS.has(this.mood)) this.blinkNow();
      this.lastTalkEdge = t;
      this.wasTalking = talking;
    }
    if (t >= this.nextBlink) {
      this.blinkAt = t;
      this.nextBlink = t + (this.random() < 0.12 ? BLINK + 0.07 : this.blinkGap());
    }
    const since = t - this.blinkAt;
    let shut = 0;
    if (this.blinkAt >= 0 && since < BLINK) {
      if (since < BLINK_CLOSE) shut = since / BLINK_CLOSE;
      else if (since < BLINK_CLOSE + BLINK_HOLD) shut = 1;
      else shut = 1 - (since - BLINK_CLOSE - BLINK_HOLD) / BLINK_OPEN;
    }
    let alreadyShut = 0;
    for (const frame of EYES_SHUT) alreadyShut += this.weights[frame]!;
    this.blink = Math.max(0, 1 - alreadyShut) * smooth(shut);

    // The head: breathing and a slow sway all the time; a lean toward the user while they talk; a slow lift while it
    // talks itself (by the phrase, never by the syllable); and nods, each a quick dip that settles.
    this.lean = approach(this.lean, cue.attentive ? 1 : 0, d / 0.5);
    const u = t - this.nodAt;
    const nod = u >= 0 && u < 0.9 ? this.nodSize * 0.011 * Math.exp(-u / 0.2) * Math.sin((2 * Math.PI * u) / 0.42) : 0;
    const heard = Math.max(0, Math.min(1, cue.heard ?? 0));
    this.heardEnv += (heard - this.heardEnv) * Math.min(1, d * 2);
    const pose = BODY[resting];
    const follow = 1 - Math.exp(-d / 0.19);
    this.tilt += ((pose?.[0] ?? 0) - this.tilt) * follow;
    this.lift += ((pose?.[1] ?? 0) - this.lift) * follow;
    this.head.x = Math.sin(t * 0.53) * 0.005 + Math.sin(t * 1.31) * 0.002;
    this.head.y = Math.sin(t * 0.87) * 0.004 - this.env * 0.005 + nod + this.lift * 0.35;
    this.head.scale = 1 + Math.sin(t * 0.41) * 0.004 + smooth(this.lean) * (0.018 + this.heardEnv * 0.004);
    this.head.turn = Math.sin(t * 0.37) * 0.008 + this.tilt;
    this.head.pitch = this.lift + nod * 2.2 - this.env * 0.008;
  }

  private lastTalkEdge = -10;
  private heardEnv = 0;

  /** The whole-face photos to draw, back to front, each with the alpha to draw it at over what is below. */
  layers(): { frame: number; alpha: number }[] {
    return stack(this.weights);
  }
}

function stack(weights: Float32Array): { frame: number; alpha: number }[] {
  const shown: { frame: number; w: number }[] = [];
  for (let i = 0; i < weights.length; i++) if ((weights[i] as number) > 0.01) shown.push({ frame: i, w: weights[i] as number });
  shown.sort((a, b) => b.w - a.w);
  let total = 0;
  return shown.map((s, i) => {
    total += s.w;
    return { frame: s.frame, alpha: i === 0 ? 1 : s.w / total };
  });
}

/** The sprite of each character, by persona id. */
const SPRITES: Record<string, string> = {
  rook: new URL('./faces/rook.webp', import.meta.url).href,
  pip: new URL('./faces/pip.webp', import.meta.url).href,
  vesper: new URL('./faces/vesper.webp', import.meta.url).href,
  ruth: new URL('./faces/ruth.webp', import.meta.url).href,
  glitch: new URL('./faces/glitch.webp', import.meta.url).href,
  sage: new URL('./faces/sage.webp', import.meta.url).href,
};

export function spriteUrl(personaId: string): string {
  return SPRITES[personaId] ?? (SPRITES.rook as string);
}

const loaded = new Map<string, Promise<HTMLImageElement>>();

/** Load (once) and decode a character's sprite. */
export function loadSprite(personaId: string): Promise<HTMLImageElement> {
  const url = spriteUrl(personaId);
  let p = loaded.get(url);
  if (!p) {
    p = new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => {
        loaded.delete(url);
        reject(new Error(`Could not load ${url}`));
      };
      img.src = url;
    });
    loaded.set(url, p);
  }
  return p;
}
