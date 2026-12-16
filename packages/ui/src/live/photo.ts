/**
 * A live character's face from photographs: each character has a sprite of 16 photos of the same real person
 * (ChatGPT image, see scripts/gen-live-faces.py), one per expression or mouth shape. `PhotoRig` decides every frame
 * which photos show and how strongly, continuously: the mood cross-fades the whole face, the loudness of the voice opens
 * the mouth area toward the mouth-shape photos, the eye area fades to the blink photo, and the head breathes and
 * nods. The mouth and eye areas come from `faces/regions.ts`. Canvases are made only in `draw`, so the motion is
 * tested on its own.
 */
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

/** Moods whose own photo already has the mouth open: while talking they mostly keep their own mouth. */
const OPEN_MOODS = new Set<Mood>(['laugh', 'excited', 'surprised', 'shocked', 'scared', 'giggle']);
/** Photos with the eyes shut or nearly (a blink on top would show nothing). */
const EYES_SHUT = new Set<number>([FRAME.blink, FRAME.laugh, FRAME.giggle, FRAME.wink, FRAME.sigh, FRAME.eyeroll]);

/**
 * Mouth shapes shown inside the mouth area, in this order in `visemes`: closed (the neutral photo), then the vowels.
 * Only one shows at a time (with a very short cross-fade): two different mouths blended show as a double mouth. The
 * wide "ah" photo is left out: it looks like a shout, not talk.
 */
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

/** A mood change takes this long, eased in and out. */
const MOOD_FADE = 0.2;
const MOOD_RATE = 1 / MOOD_FADE;
/** A face holds an expression at least this long: people do not change face several times a second. */
const MOOD_DWELL = 0.7;
/** "Thinking" only shows once the wait has lasted this long (a quick answer goes straight from listening to talking). */
const THINK_AFTER = 0.45;
/** Sudden feelings show at once. */
const QUICK_MOODS = new Set<Mood>(['laugh', 'giggle', 'surprised', 'shocked', 'scared']);
const VISEME_RATE = 1 / 0.05;
/** A mouth shape lasts at least this long (lips do not flutter). */
const VISEME_DWELL = 0.07;
/** The mouth area stays on this long after the voice drops (between words and sentences), so it does not flicker off. */
const MOUTH_HOLD = 0.6;
const BLINK_CLOSE = 0.065;
const BLINK_HOLD = 0.04;
const BLINK_OPEN = 0.11;
const BLINK = BLINK_CLOSE + BLINK_HOLD + BLINK_OPEN;

const smooth = (x: number): number => x * x * (3 - 2 * x);

/** What the face can react to, besides the voice's loudness. */
export interface FaceCue {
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

/**
 * Everything moves continuously, every frame: the mood photos cross-fade (eased, with a blink over the change, as
 * people blink when their expression shifts), the mouth area shows one mouth shape at a time and opens and closes with
 * how loud the voice is right now, the eye area fades to the blink photo and back, and the head breathes, sways, leans
 * in to listen and nods. Nothing ever switches from one picture to another in a step, and nothing moves with every
 * syllable except the mouth: in ASCII a head that shakes with the voice makes every character of the face flicker.
 */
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
  readonly head = { x: 0, y: 0, scale: 1, turn: 0 };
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
  private masks = new Map<string, HTMLCanvasElement>();
  private comp: HTMLCanvasElement | null = null;
  private part: HTMLCanvasElement | null = null;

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
    this.moodAt = -10;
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
    // Loudness, smoothed: quick to open, a little slower to close, like a jaw.
    this.level += (level - this.level) * Math.min(1, d * (level > this.level ? 30 : 14));
    this.env += (this.level - this.env) * Math.min(1, d * 3);
    const talking = this.level > 0.04;

    // The expression asked for shows once the present one has been held long enough; sudden feelings at once.
    if (this.wanted !== this.mood) {
      const waited = t - this.wantedAt;
      const ready = QUICK_MOODS.has(this.wanted) || (t - this.moodAt >= MOOD_DWELL && (this.wanted !== 'thinking' || waited >= THINK_AFTER));
      if (ready) {
        const changes = MOOD_FRAME[this.wanted] !== MOOD_FRAME[this.mood];
        this.mood = this.wanted;
        this.moodAt = t;
        this.micro = null;
        // People blink as their expression shifts; it also carries the eye over the change.
        if (changes && !EYES_SHUT.has(MOOD_FRAME[this.mood])) this.blinkNow();
      }
    }

    // The whole face: the mood's photo, with now and then a faint passing expression while not talking.
    const base = MOOD_FRAME[this.mood];
    if (!talking && t >= this.nextMicro) {
      const options = MICRO[this.mood];
      // A whole passing expression, never half of one: two faces half-blended show double features.
      if (options?.length && t - this.moodAt > 3) this.micro = { frame: options[Math.floor(this.random() * options.length)] as number, until: t + 1.6 + this.random() * 1.8, amount: 1 };
      this.nextMicro = t + 7 + this.random() * 8;
    }
    if (this.micro && (talking || t >= this.micro.until)) this.micro = null;
    const step = d * MOOD_RATE;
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

    // The mouth: closed between sounds, a vowel shape on each syllable. One shape at a time with a ~50 ms cross-fade,
    // the mouth area itself on for the whole stretch of talk; the shape comes from the sound when it is known (bright:
    // spread lips, dark: rounded), and the jaw follows the loudness all the time, so the mouth is never still in speech.
    const open = Math.max(0, Math.min(1, (this.level - 0.04) / 0.42));
    this.jaw = open;
    if (this.level < this.dip) this.dip = this.level;
    const heardVowel = cue.vowel && cue.vowel >= 1 && cue.vowel <= 3 ? Math.round(cue.vowel) : 0;
    if (heardVowel) {
      if (heardVowel !== this.vowel && t - this.vowelAt >= VISEME_DWELL) {
        this.vowel = heardVowel;
        this.vowelAt = t;
      }
    } else if (this.level > this.dip + 0.12) {
      this.vowel = 1 + ((this.vowel + Math.floor(this.random() * 2)) % 3);
      this.vowelAt = t;
    }
    if (this.level > this.dip + 0.12) this.dip = this.level;
    const shape = open < 0.1 ? 0 : this.vowel;
    const vstep = d * VISEME_RATE;
    let vsum = 0;
    for (let i = 0; i < this.visemes.length; i++) {
      this.visemes[i] = approach(this.visemes[i] as number, i === shape ? 1 : 0, vstep);
      vsum += this.visemes[i] as number;
    }
    if (vsum > 0) for (let i = 0; i < this.visemes.length; i++) this.visemes[i] = (this.visemes[i] as number) / vsum;
    if (talking) this.lastVoice = t;
    // Open-mouthed moods (laughing, shocked) keep their own mouth: a talking mouth on top would be a second one.
    const goalMouth = !OPEN_MOODS.has(this.mood) && t - this.lastVoice < MOUTH_HOLD ? 1 : 0;
    this.mouth = approach(this.mouth, goalMouth, d * (goalMouth > this.mouth ? 1 / 0.06 : 1 / 0.22));

    // Blinks: close fast, open a little slower; every few seconds at uneven intervals, sometimes two in a row, and
    // often as a stretch of talk starts or ends.
    if (talking !== this.wasTalking) {
      if (t - this.lastTalkEdge > 1.2 && this.random() < 0.5) this.blinkNow();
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
    this.blink = EYES_SHUT.has(base) || (this.micro !== null && EYES_SHUT.has(this.micro.frame)) ? 0 : smooth(shut);

    // The head: breathing and a slow sway all the time; a lean toward the user while they talk; a slow lift while it
    // talks itself (by the phrase, never by the syllable); and nods, each a quick dip that settles.
    this.lean = approach(this.lean, cue.attentive ? 1 : 0, d / 0.5);
    const u = t - this.nodAt;
    const nod = u >= 0 && u < 0.9 ? this.nodSize * 0.011 * Math.exp(-u / 0.2) * Math.sin((2 * Math.PI * u) / 0.42) : 0;
    const heard = Math.max(0, Math.min(1, cue.heard ?? 0));
    this.heardEnv += (heard - this.heardEnv) * Math.min(1, d * 2);
    this.head.x = Math.sin(t * 0.53) * 0.006 + Math.sin(t * 1.31) * 0.002;
    this.head.y = Math.sin(t * 0.87) * 0.004 + this.env * 0.005 + nod;
    this.head.scale = 1.0 + Math.sin(t * 0.41) * 0.004 + smooth(this.lean) * (0.012 + this.heardEnv * 0.004);
    this.head.turn = Math.sin(t * 0.37) * 0.008 + Math.sin(t * 1.7) * 0.006 * this.env;
  }

  private lastTalkEdge = -10;
  private heardEnv = 0;

  /** The whole-face photos to draw, back to front, each with the alpha to draw it at over what is below. */
  layers(): { frame: number; alpha: number }[] {
    return stack(this.weights);
  }

  /** Draw the face into `ctx` (w x h) from the loaded sprite. */
  draw(ctx: CanvasRenderingContext2D, sprite: CanvasImageSource, w: number, h: number): void {
    const comp = (this.comp = sized(this.comp, w, h));
    const c = comp.getContext('2d');
    if (!c) return;
    c.globalCompositeOperation = 'source-over';
    c.globalAlpha = 1;
    c.fillStyle = '#000'; // colour-ok: the photos' own background, turned into ASCII
    c.fillRect(0, 0, w, h);
    for (const l of this.layers()) {
      c.globalAlpha = l.alpha;
      cell(c, sprite, l.frame, w, h);
    }
    if (this.mouth > 0.01) this.patch(c, sprite, stack(this.visemes).map((l) => ({ frame: VISEMES[l.frame] as number, alpha: l.alpha })), 'mouth', this.mouth, w, h, this.jaw);
    if (this.blink > 0.01) this.patch(c, sprite, [{ frame: FRAME.blink, alpha: 1 }], 'eyes', this.blink, w, h, 0);
    // Fade the photo's left, right and bottom edges into the background, so the shoulders end softly, not in a line.
    c.globalAlpha = 1;
    const fade = (x0: number, y0: number, x1: number, y1: number, rx: number, ry: number, rw: number, rh: number): void => {
      const g = c.createLinearGradient(x0, y0, x1, y1);
      g.addColorStop(0, 'rgba(0,0,0,1)'); // colour-ok: background
      g.addColorStop(1, 'rgba(0,0,0,0)'); // colour-ok: background
      c.fillStyle = g;
      c.fillRect(rx, ry, rw, rh);
    };
    fade(0, 0, w * 0.1, 0, 0, 0, w * 0.1, h);
    fade(w, 0, w * 0.9, 0, w * 0.9, 0, w * 0.1, h);
    fade(0, h, 0, h * 0.88, 0, h * 0.88, w, h * 0.12);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000'; // colour-ok: as above
    ctx.fillRect(0, 0, w, h);
    const { x, y, scale, turn } = this.head;
    // A little room above the head: the photos crop at the hairline.
    ctx.translate(w / 2 + x * w, h / 2 + y * h + h * 0.05);
    ctx.rotate(turn * 0.35);
    // Zoomed out a little so the whole head shows; the edges fade to the background, so they never show as it moves.
    const s = scale * 0.92;
    ctx.scale(s, s);
    // A touch of contrast sends the compressed background's near-black noise to pure black, so the ASCII background
    // stays empty instead of sprinkled with dots.
    ctx.filter = 'contrast(1.12)';
    ctx.drawImage(comp, -w / 2, -h / 2, w, h);
    ctx.filter = 'none';
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /** Blend photos into one area of the face (soft-edged ellipse) at `amount`. */
  private patch(c: CanvasRenderingContext2D, sprite: CanvasImageSource, layers: { frame: number; alpha: number }[], area: keyof FaceRegions, amount: number, w: number, h: number, jaw: number): void {
    const part = (this.part = sized(this.part, w, h));
    const p = part.getContext('2d');
    if (!p) return;
    p.globalCompositeOperation = 'source-over';
    p.globalAlpha = 1;
    p.clearRect(0, 0, w, h);
    for (const l of layers) {
      p.globalAlpha = l.alpha;
      cell(p, sprite, l.frame, w, h);
    }
    p.globalAlpha = 1;
    p.globalCompositeOperation = 'destination-in';
    p.drawImage(this.mask(area, w, h), 0, 0);
    p.globalCompositeOperation = 'source-over';
    c.globalAlpha = Math.min(1, amount);
    if (jaw > 0.01) {
      // The jaw: the mouth area stretched downward from the upper lip by how loud the voice is, so the mouth opens and
      // closes smoothly with the sound instead of only swapping between a few photos.
      const e = this.regions[area];
      const cx = e.x * w;
      const top = (e.y - e.ry * 0.45) * h;
      c.save();
      c.translate(cx, top);
      c.scale(1 + 0.03 * jaw, 1 + 0.2 * jaw);
      c.translate(-cx, -top);
      c.drawImage(part, 0, 0);
      c.restore();
    } else c.drawImage(part, 0, 0);
    c.globalAlpha = 1;
  }

  private mask(area: keyof FaceRegions, w: number, h: number): HTMLCanvasElement {
    const key = `${area}:${w}x${h}`;
    let m = this.masks.get(key);
    if (!m) {
      m = sized(null, w, h);
      const e = this.regions[area];
      const g = m.getContext('2d');
      if (g) {
        // An ellipse: a circle gradient squashed to the ellipse, solid in the middle, feathered to the edge.
        // The mouth area is made larger than the mouth itself and solid over most of it, so a mood's own mouth (a wide
        // smile, a frown) is fully covered while talking instead of showing round the edges as a second mouth.
        const grow = area === 'mouth' ? { x: 1.3, y: 1.35, solid: 0.72 } : { x: 1, y: 1, solid: 0.55 };
        g.translate(e.x * w, e.y * h);
        g.scale(1, (e.ry * grow.y * h) / (e.rx * grow.x * w));
        const r = e.rx * grow.x * w;
        const grad = g.createRadialGradient(0, 0, 0, 0, 0, r);
        grad.addColorStop(0, '#000'); // colour-ok: alpha mask
        grad.addColorStop(grow.solid, '#000'); // colour-ok: alpha mask
        grad.addColorStop(1, 'rgba(0,0,0,0)'); // colour-ok: alpha mask
        g.fillStyle = grad;
        g.fillRect(-r, -r, 2 * r, 2 * r);
      }
      this.masks.set(key, m);
    }
    return m;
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

function cell(c: CanvasRenderingContext2D, sprite: CanvasImageSource, frame: number, w: number, h: number): void {
  const sx = (frame % SHEET.columns) * SHEET.cellW;
  const sy = Math.floor(frame / SHEET.columns) * SHEET.cellH;
  c.drawImage(sprite, sx, sy, SHEET.cellW, SHEET.cellH, 0, 0, w, h);
}

function sized(canvas: HTMLCanvasElement | null, w: number, h: number): HTMLCanvasElement {
  const c = canvas ?? document.createElement('canvas');
  if (c.width !== w) c.width = w;
  if (c.height !== h) c.height = h;
  return c;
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
