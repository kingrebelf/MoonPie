/**
 * A live character's face from photographs: each character has a sprite of 16 photos of the same real person
 * (ChatGPT image, see scripts/gen-live-faces.py), one per expression or mouth shape. `PhotoRig` decides every frame
 * which photos show and how strongly: the mood picks the expression, the loudness of the voice picks mouth shapes
 * while talking, the eyes blink now and then, and every change cross-fades in a few tens of milliseconds so nothing
 * pops. A little head movement (breathing, sway, a nod on loud syllables) keeps it alive. No DOM here except the
 * 2D context handed to `draw`, so the timing logic is tested on its own.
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
} as const;

export const SHEET = { columns: 4, rows: 4, cellW: 240, cellH: 292 } as const;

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
};

/** Moods whose own photo already has the mouth open: while talking loudly they stay on it instead of a mouth shape. */
const OPEN_MOODS = new Set<Mood>(['laugh', 'excited', 'surprised']);
/** Moods with open eyes looking ahead, where a blink reads right. */
const BLINKABLE = new Set<number>([FRAME.neutral, FRAME.listening, FRAME.smile, FRAME.smirk, FRAME.sad, FRAME.angry, FRAME.mid, FRAME.oo, FRAME.ee]);

const FADE_MOOD = 0.14;
const FADE_MOUTH = 0.05;
const FADE_BLINK = 0.035;
/** A mouth shape is held at least this long, so fast speech does not flicker. */
const MOUTH_HOLD = 0.075;

/** Loudness (0..1) to mouth shape: closed, a little open, a vowel, wide. */
const QUIET = 0.07;
const OPEN = 0.22;
const WIDE = 0.45;

export class PhotoRig {
  /** How strongly each photo shows now (they add up to 1). */
  readonly weights = new Float32Array(SHEET.columns * SHEET.rows);
  private mood: Mood = 'neutral';
  private target: number = FRAME.neutral;
  private fade = FADE_MOOD;
  private mouth: number | null = null;
  private mouthSince = 0;
  private level = 0;
  private time = 0;
  private nextBlink: number;
  private blinkUntil = 0;
  private vowel = 0;
  readonly head = { x: 0, y: 0, scale: 1, turn: 0 };

  constructor(private readonly random: () => number = Math.random) {
    this.weights[FRAME.neutral] = 1;
    this.nextBlink = 1.5 + random() * 3;
  }

  setMood(mood: Mood): void {
    this.mood = mood;
  }

  /** Jump straight to the mood (previews). */
  settle(mood: Mood): void {
    this.mood = mood;
    this.weights.fill(0);
    this.weights[MOOD_FRAME[mood]] = 1;
    this.target = MOOD_FRAME[mood];
  }

  /** Advance `dt` seconds with the voice at loudness `level` (0..1). */
  step(dt: number, level: number): void {
    const d = Math.min(Math.max(dt, 0), 0.1);
    this.time += d;
    // Fast attack, slower release: syllables open the mouth at once and close it a touch later.
    this.level += (level - this.level) * Math.min(1, d * (level > this.level ? 40 : 16));
    const base = MOOD_FRAME[this.mood];
    let target = base;
    let fade = FADE_MOOD;

    const talking = this.level > QUIET;
    if (talking) {
      const shape = this.mouthFor(this.level, base);
      if (shape !== this.mouth && this.time - this.mouthSince >= MOUTH_HOLD) {
        this.mouth = shape;
        this.mouthSince = this.time;
      }
      if (this.mouth !== null) {
        target = this.mouth;
        fade = FADE_MOUTH;
      }
    } else if (this.mouth !== null) {
      this.mouth = null;
      fade = FADE_MOUTH;
    }

    // Blinks: every few seconds, never in the middle of a wide mouth or a laugh.
    if (this.time >= this.nextBlink) {
      if (BLINKABLE.has(target)) this.blinkUntil = this.time + 0.11 + this.random() * 0.05;
      this.nextBlink = this.time + 2.2 + this.random() * 3.8;
    }
    if (this.time < this.blinkUntil && BLINKABLE.has(target)) {
      target = FRAME.blink;
      fade = FADE_BLINK;
    }

    if (target !== this.target) {
      this.target = target;
      this.fade = fade;
    }
    // Move every weight toward the target at the fade's pace.
    const rate = d / this.fade;
    let sum = 0;
    for (let i = 0; i < this.weights.length; i++) {
      const goal = i === this.target ? 1 : 0;
      const w = this.weights[i] as number;
      this.weights[i] = goal > w ? Math.min(goal, w + rate) : Math.max(goal, w - rate);
      sum += this.weights[i] as number;
    }
    if (sum > 0) for (let i = 0; i < this.weights.length; i++) this.weights[i] = (this.weights[i] as number) / sum;

    // Breathing, a slow sway, and a small nod with loud syllables.
    const t = this.time;
    this.head.x = Math.sin(t * 0.53) * 0.008 + Math.sin(t * 1.31) * 0.003;
    this.head.y = Math.sin(t * 0.87) * 0.006 + this.level * 0.012;
    this.head.scale = 1.0 + Math.sin(t * 0.41) * 0.006;
    this.head.turn = Math.sin(t * 0.37) * 0.008 + (this.level - 0.2) * 0.01;
  }

  private mouthFor(level: number, base: number): number {
    if (level >= WIDE) return OPEN_MOODS.has(this.mood) ? base : FRAME.ah;
    if (level >= OPEN) {
      // Vowels alternate so long speech does not look like one held "ee".
      if (this.mouth === null || this.time - this.mouthSince >= MOUTH_HOLD * 2) this.vowel = (this.vowel + 1 + Math.floor(this.random() * 2)) % 3;
      return OPEN_MOODS.has(this.mood) ? base : ([FRAME.ee, FRAME.oo, FRAME.mid] as const)[this.vowel] as number;
    }
    // Barely open: happy moods keep their smile, the rest part the lips.
    return base === FRAME.smile || base === FRAME.smirk || OPEN_MOODS.has(this.mood) ? base : FRAME.mid;
  }

  /** The photos to draw, back to front, each with the alpha to draw it at over what is below. */
  layers(): { frame: number; alpha: number }[] {
    const shown: { frame: number; w: number }[] = [];
    for (let i = 0; i < this.weights.length; i++) if ((this.weights[i] as number) > 0.01) shown.push({ frame: i, w: this.weights[i] as number });
    shown.sort((a, b) => b.w - a.w);
    let total = 0;
    return shown.map((s, i) => {
      total += s.w;
      return { frame: s.frame, alpha: i === 0 ? 1 : s.w / total };
    });
  }

  /** Draw the face into `ctx` (w x h) from the loaded sprite. */
  draw(ctx: CanvasRenderingContext2D, sprite: CanvasImageSource, w: number, h: number): void {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000'; // colour-ok: the photos' own background, turned into ASCII
    ctx.fillRect(0, 0, w, h);
    const { x, y, scale, turn } = this.head;
    ctx.translate(w / 2 + x * w, h / 2 + y * h);
    ctx.rotate(turn * 0.35);
    // A touch larger than the canvas so the edges never show while the head moves.
    const s = scale * 1.04;
    ctx.scale(s, s);
    // A touch of contrast sends the compressed background's near-black noise to pure black, so the ASCII background
    // stays empty instead of sprinkled with dots.
    ctx.filter = 'contrast(1.12)';
    for (const l of this.layers()) {
      ctx.globalAlpha = l.alpha;
      const sx = (l.frame % SHEET.columns) * SHEET.cellW;
      const sy = Math.floor(l.frame / SHEET.columns) * SHEET.cellH;
      ctx.drawImage(sprite, sx, sy, SHEET.cellW, SHEET.cellH, -w / 2, -h / 2, w, h);
    }
    ctx.filter = 'none';
    ctx.globalAlpha = 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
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
