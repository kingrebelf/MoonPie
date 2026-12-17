/**
 * A live character's face from photographs: each character has a sprite of 32 photos of the same real person
 * (ChatGPT image, see scripts/gen-live-faces.py), one per expression or mouth shape, and a flow for each: the map of
 * where every point of the neutral photo is in that photo. `PhotoRig` decides every frame which photos show and how
 * strongly, and `FaceMorph` (`morph.ts`) draws the in-between: points move along their flows and only then are the
 * photos mixed, so a change of expression is one face changing shape, never two faces fading through each other. The
 * mouth area is pulled toward a mouth-shape photo by how loud the voice is, the eyelids slide down from the blink
 * photo, and the head breathes and nods. Canvases are made only in `draw`, so the motion is tested on its own.
 */
import { FLOW_GRID, FACE_FLOWS } from './faces/flows';
import { FaceMorph, decodeFlows, farApart, type FaceData, type Lid, type MorphState } from './morph';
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

/**
 * A change of expression takes this long from start to full (eased in and out). Real expressions take about 0.3 to
 * 0.5 s to form; faster reads as a cut.
 */
export const MOOD_FADE = 0.55;
/**
 * The eyes and brows start this share of the change before the mouth does, as in real faces. Small: with more, the
 * middle of a change shows one expression's brows over the other's mouth.
 */
export const MOOD_LEAD = 0.1;
/** A passing expression drifts in and out this many times slower than a real change. */
const MICRO_SLOW = 2.2;
/** A change under way is hurried by this much when the face is already wanted somewhere else. */
const MOOD_HURRY = 2.6;
/** A face holds an expression at least this long: people do not change face several times a second. */
const MOOD_DWELL = 1.0;
/** "Thinking" only shows once the wait has lasted this long (a quick answer goes straight from listening to talking). */
const THINK_AFTER = 0.45;
/** Sudden feelings show at once. */
const QUICK_MOODS = new Set<Mood>(['laugh', 'giggle', 'surprised', 'shocked', 'scared']);
const VISEME_RATE = 1 / 0.07;
/** A mouth shape lasts at least this long (lips do not flutter). */
const VISEME_DWELL = 0.09;
/** The mouth area stays on this long after the voice drops (between words and sentences), so it does not flicker off. */
const MOUTH_HOLD = 0.6;
/**
 * A blink: the lid drops quickly (speeding up), rests shut a moment and comes up more slowly (slowing down). About a
 * third of a second in all, as measured on people; shorter looks like a twitch.
 */
export const BLINK_CLOSE = 0.1;
export const BLINK_HOLD = 0.05;
export const BLINK_OPEN = 0.23;
const BLINK = BLINK_CLOSE + BLINK_HOLD + BLINK_OPEN;
/** How far the mouth goes toward a mouth-shape photo for the quietest sound that still opens it. */
const MOUTH_MIN = 0.16;
/** ... and for the loudest: the mouth-shape photos are held poses, wider than anyone's mouth goes in ordinary talk. */
const MOUTH_MAX = 0.46;

/** How shut the eyes are `since` seconds into a blink. */
export function blinkCurve(since: number): number {
  if (since < 0 || since >= BLINK) return 0;
  if (since < BLINK_CLOSE) return (since / BLINK_CLOSE) ** 1.7;
  if (since < BLINK_CLOSE + BLINK_HOLD) return 1;
  const u = (since - BLINK_CLOSE - BLINK_HOLD) / BLINK_OPEN;
  return (1 - u) ** 2.2;
}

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
  /** The two eyes, for the eyelids. */
  lids?: Lid[];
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
  /**
   * How strongly each photo shows as the whole face (they add up to 1). Never more than two at once: the face is
   * always between the photo it is leaving and the one it is going to.
   */
  readonly weights = new Float32Array(SHEET.columns * SHEET.rows);
  /** The change of expression under way: from one photo to another, and how far (0..1, before easing). */
  private from: number = FRAME.neutral;
  private to: number = FRAME.neutral;
  private fade = 1;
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
  private comp: HTMLCanvasElement | null = null;
  private morph: FaceMorph | null = null;
  private image: ImageData | null = null;
  private drawn = '';

  constructor(
    readonly regions: FaceRegions = DEFAULT_REGIONS,
    private readonly random: () => number = Math.random,
  ) {
    this.weights[FRAME.neutral] = 1;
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
    this.from = MOOD_FRAME[mood];
    this.to = MOOD_FRAME[mood];
    this.fade = 1;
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
    this.blinkDepth = 1;
    this.nextBlink = this.time + this.blinkGap();
  }

  /** Time to the next blink: mostly 2 to 5 s, now and then much sooner or later, as with real eyes. */
  /** How far this blink closes: about a third of real blinks stop short of fully shut. */
  private blinkDepth = 1;
  private blinkDue = -1;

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
        // It is timed so the lids are shut as the picture of the eyes goes from one photo to the other.
        if (changes && !EYES_SHUT.has(MOOD_FRAME[this.mood])) this.blinkDue = t + MOOD_FADE * 0.42 - BLINK_CLOSE;
      }
    }

    if (this.blinkDue >= 0 && t >= this.blinkDue) {
      this.blinkDue = -1;
      this.blinkNow();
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
    // The face is always between two photos: the one it is leaving and the one it is going to. A new aim waits for
    // the change under way to finish (hurried along), so there is never a third face in the mix and never a jump.
    const aim = this.micro ? this.micro.frame : base;
    if (this.fade >= 1 && this.to !== aim) {
      this.from = this.to;
      this.to = aim;
      this.fade = 0;
      this.slow = this.micro !== null || this.wasMicro;
    }
    this.wasMicro = this.micro !== null;
    if (this.fade < 1) {
      const rate = (1 / MOOD_FADE) * (this.to !== aim ? MOOD_HURRY : this.slow ? 1 / MICRO_SLOW : 1);
      this.fade = Math.min(1, this.fade + d * rate);
    }
    const eased = smooth(this.fade);
    this.weights.fill(0);
    if (this.from === this.to) this.weights[this.to] = 1;
    else {
      this.weights[this.from] = 1 - eased;
      this.weights[this.to] = eased;
    }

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
      this.blinkDepth = this.random() < 0.35 ? 0.65 + this.random() * 0.2 : 1;
      this.nextBlink = t + (this.random() < 0.1 ? BLINK + 0.12 : this.blinkGap());
    }
    const since = t - this.blinkAt;
    let shut = 0;
    if (this.blinkAt >= 0) shut = blinkCurve(since) * this.blinkDepth;
    // Photos with the eyes already shut (a laugh, a wink) do not blink; while changing to or from one, less so.
    const eyesOpen = (EYES_SHUT.has(this.from) ? 0 : (this.weights[this.from] as number)) + (this.from !== this.to && !EYES_SHUT.has(this.to) ? (this.weights[this.to] as number) : 0);
    this.blink = shut * Math.max(0, Math.min(1, eyesOpen));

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

  private slow = false;
  private wasMicro = false;
  private lastTalkEdge = -10;
  private heardEnv = 0;

  /** The whole-face photos showing, strongest first, with their share. */
  layers(): { frame: number; alpha: number }[] {
    const out: { frame: number; alpha: number }[] = [];
    for (let i = 0; i < this.weights.length; i++) if ((this.weights[i] as number) > 0.01) out.push({ frame: i, alpha: this.weights[i] as number });
    return out.sort((a, b) => b.alpha - a.alpha);
  }

  /** What `FaceMorph` is to draw now. */
  state(face?: FaceData): MorphState {
    // The mouth goes toward a mouth-shape photo by how open the jaw is; between sounds it is the mood's own mouth.
    const reach = this.mouth * (MOUTH_MIN + (MOUTH_MAX - MOUTH_MIN) * smooth(Math.min(1, this.jaw * 1.3)));
    const mouths: { frame: number; amount: number }[] = [];
    for (let i = 1; i < this.visemes.length; i++) {
      const v = this.visemes[i] as number;
      if (v > 0.01 && reach > 0.01) mouths.push({ frame: VISEMES[i] as number, amount: v * reach });
    }
    return {
      from: this.from,
      to: this.to,
      amount: smooth(this.fade),
      lead: MOOD_LEAD,
      via: face ? farApart(face, this.from, this.to) : false,
      mouths,
      mouth: this.regions.mouth,
      blink: this.blink,
      blinkFrame: FRAME.blink,
      lids: this.regions.lids ?? defaultLids(this.regions.eyes),
    };
  }

  /** Draw the face into `ctx` (w x h) from the character's photos and flows. */
  draw(ctx: CanvasRenderingContext2D, face: FaceData, w: number, h: number): void {
    if (!this.morph || this.morph.face !== face) {
      this.morph = new FaceMorph(face);
      this.drawn = '';
    }
    const comp = (this.comp = sized(this.comp, face.w, face.h));
    const c = comp.getContext('2d');
    if (!c) return;
    if (!this.image || this.image.width !== face.w || this.image.height !== face.h) this.image = new ImageData(face.w, face.h);
    // A face that has not changed since the last frame (resting, between blinks) is not drawn again; only the head moves.
    const state = this.state(face);
    const key = `${state.from}:${state.to}:${state.amount.toFixed(4)}:${(state.blink ?? 0).toFixed(3)}:${(state.mouths ?? []).map((m) => `${m.frame}=${m.amount.toFixed(3)}`).join(',')}`;
    if (key !== this.drawn) {
      this.morph.render(state, this.image.data);
      this.drawn = key;
    }
    c.globalCompositeOperation = 'source-over';
    c.globalAlpha = 1;
    c.putImageData(this.image, 0, 0);
    // Fade the photo's left, right and bottom edges into the background, so the shoulders end softly, not in a line.
    const fw = face.w;
    const fh = face.h;
    const fade = (x0: number, y0: number, x1: number, y1: number, rx: number, ry: number, rw: number, rh: number): void => {
      const g = c.createLinearGradient(x0, y0, x1, y1);
      g.addColorStop(0, 'rgba(0,0,0,1)'); // colour-ok: background
      g.addColorStop(1, 'rgba(0,0,0,0)'); // colour-ok: background
      c.fillStyle = g;
      c.fillRect(rx, ry, rw, rh);
    };
    fade(0, 0, fw * 0.1, 0, 0, 0, fw * 0.1, fh);
    fade(fw, 0, fw * 0.9, 0, fw * 0.9, 0, fw * 0.1, fh);
    fade(0, fh, 0, fh * 0.88, 0, fh * 0.88, fw, fh * 0.12);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000'; // colour-ok: the photos' own background, turned into ASCII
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
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(comp, -w / 2, -h / 2, w, h);
    ctx.filter = 'none';
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
}

/** Two eyes from the eye area, when a character's own were not measured. */
function defaultLids(eyes: Ellipse): Lid[] {
  return [-1, 1].map((side) => ({ x: eyes.x + side * eyes.rx * 0.52, rx: eyes.rx * 0.26, top: eyes.y - eyes.ry * 0.3, lash: eyes.y + eyes.ry * 0.32 }));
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

const FLOWS: Record<string, string> = {
  rook: new URL('./faces/rook.flow.png', import.meta.url).href,
  pip: new URL('./faces/pip.flow.png', import.meta.url).href,
  vesper: new URL('./faces/vesper.flow.png', import.meta.url).href,
  ruth: new URL('./faces/ruth.flow.png', import.meta.url).href,
  glitch: new URL('./faces/glitch.flow.png', import.meta.url).href,
  sage: new URL('./faces/sage.flow.png', import.meta.url).href,
};

const images = new Map<string, Promise<HTMLImageElement>>();

function loadImage(url: string): Promise<HTMLImageElement> {
  let p = images.get(url);
  if (!p) {
    p = new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => {
        images.delete(url);
        reject(new Error(`Could not load ${url}`));
      };
      img.src = url;
    });
    images.set(url, p);
  }
  return p;
}

/** Load (once) and decode a character's sprite. */
export function loadSprite(personaId: string): Promise<HTMLImageElement> {
  return loadImage(spriteUrl(personaId));
}

function pixels(img: HTMLImageElement): ImageData | null {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

const faces = new Map<string, Promise<FaceData>>();

/** Load (once) a character's photos and flows, ready for `PhotoRig.draw`. */
export function loadFace(personaId: string): Promise<FaceData> {
  const id = SPRITES[personaId] ? personaId : 'rook';
  let p = faces.get(id);
  if (!p) {
    p = (async () => {
      const [sprite, flow] = await Promise.all([loadImage(SPRITES[id] as string), loadImage(FLOWS[id] as string).catch(() => null)]);
      const sp = pixels(sprite);
      if (!sp) throw new Error('No canvas to read the face with');
      const { cellW: w, cellH: h, columns } = SHEET;
      const count = Math.min(columns * SHEET.rows, Math.floor(sp.height / h) * columns);
      const cells: Uint8Array[] = [];
      for (let i = 0; i < count; i++) {
        const cell = new Uint8Array(w * h);
        const ox = (i % columns) * w;
        const oy = Math.floor(i / columns) * h;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const o = ((oy + y) * sp.width + ox + x) * 4;
            cell[y * w + x] = 0.2126 * (sp.data[o] as number) + 0.7152 * (sp.data[o + 1] as number) + 0.0722 * (sp.data[o + 2] as number);
          }
        }
        cells.push(cell);
      }
      // Without the flows (an old cache, a failed download) the face still works: in-betweens are plain dissolves.
      const fp = flow ? pixels(flow) : null;
      const scales = FACE_FLOWS[id]?.scale ?? [];
      const flows = fp ? decodeFlows(fp.data, fp.width, FLOW_GRID.w, FLOW_GRID.h, cells.map((_, i) => scales[i] ?? 0), columns) : cells.map(() => new Float32Array(FLOW_GRID.w * FLOW_GRID.h * 2));
      return { w, h, cells, gw: FLOW_GRID.w, gh: FLOW_GRID.h, flows };
    })();
    p.catch(() => faces.delete(id));
    faces.set(id, p);
  }
  return p;
}
