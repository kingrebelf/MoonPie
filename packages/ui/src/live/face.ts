/**
 * The live characters' faces: drawn with shading on a hidden canvas every frame, then turned into ASCII art by
 * @moonpie/ui/ascii (the same characters as the avatar's ASCII feel). Nothing to download and no GPU: the face is a
 * set of numbers (brows, lids, gaze, smile, jaw, head pose) that ease toward the targets of the current mood with
 * springs, so changes of expression are smooth and immediate; the jaw follows the loudness of the sound that is
 * actually playing, so the lips are never ahead of or behind the voice. Blinks, small eye movements, breathing and
 * talking head motion keep it alive.
 */
import type { FaceShape, Mood } from './personas';

/** Every animated value of a face. */
export interface FacePose {
  /** Brow height -1 (low) .. 1 (raised), and slant: -1 angry (inner ends down) .. 1 sad (inner ends up). */
  brow: number;
  browSlant: number;
  /** Lid opening 0 (closed) .. 1.3 (wide), extra squint from below (smiles), 0..1. */
  lids: number;
  squint: number;
  /** Mouth corners -1 (frown) .. 1 (smile); one-sided smirk -1..1; width 0.6..1.4; jaw drop 0..1. */
  smile: number;
  smirk: number;
  wide: number;
  jaw: number;
  /** Look direction -1..1. */
  gazeX: number;
  gazeY: number;
  /** Head roll (degrees), nod (-1..1), turn (-1..1). */
  roll: number;
  nod: number;
  turn: number;
}

const BASE: FacePose = { brow: 0, browSlant: 0, lids: 1, squint: 0, smile: 0.1, smirk: 0, wide: 1, jaw: 0, gazeX: 0, gazeY: 0, roll: 0, nod: 0, turn: 0 };

/** Where each mood pulls the face (values not given stay at the base pose). */
export const MOOD_POSE: Record<Mood, Partial<FacePose>> = {
  neutral: {},
  listening: { brow: 0.15, lids: 1.05, smile: 0.15, nod: 0.08 },
  happy: { brow: 0.25, smile: 0.75, squint: 0.3, wide: 1.1 },
  laugh: { brow: 0.4, smile: 1, squint: 0.7, lids: 0.6, wide: 1.25, jaw: 0.45, nod: -0.25 },
  smirk: { brow: 0.1, browSlant: -0.15, smile: 0.25, smirk: 0.8, lids: 0.82 },
  sad: { brow: -0.1, browSlant: 0.9, smile: -0.6, lids: 0.75, gazeY: 0.35, nod: 0.25 },
  angry: { brow: -0.7, browSlant: -1, smile: -0.45, lids: 0.8, squint: 0.35, wide: 0.9, nod: 0.15 },
  annoyed: { brow: -0.3, browSlant: -0.5, smile: -0.25, smirk: -0.4, lids: 0.65, gazeX: 0.3 },
  surprised: { brow: 1, browSlant: 0.2, lids: 1.3, smile: 0, wide: 0.75, jaw: 0.5, nod: -0.2 },
  thinking: { brow: 0.35, browSlant: -0.35, smirk: -0.35, lids: 0.85, gazeX: 0.55, gazeY: -0.55, roll: 5 },
  excited: { brow: 0.7, smile: 0.95, squint: 0.2, lids: 1.2, wide: 1.2, jaw: 0.3 },
  worried: { brow: 0.35, browSlant: 0.8, smile: -0.3, lids: 1.1, wide: 0.85, gazeX: -0.2 },
  bored: { brow: -0.2, lids: 0.55, smile: -0.1, smirk: -0.2, gazeX: -0.35, gazeY: 0.15, roll: -4 },
};

const KEYS = Object.keys(BASE) as (keyof FacePose)[];

/** A pose for a mood, on top of the base pose. */
export function moodPose(mood: Mood): FacePose {
  return { ...BASE, ...MOOD_POSE[mood] };
}

/** Critically damped spring step toward `target` (smooth, no overshoot), for `dt` seconds with half-life `half`. */
export function ease(value: number, target: number, dt: number, half: number): number {
  return target + (value - target) * Math.pow(0.5, dt / Math.max(half, 1e-3));
}

export class FaceRig {
  pose: FacePose = { ...BASE };
  private target: FacePose = { ...BASE };
  private mood: Mood = 'neutral';
  private t = 0;
  private blinkAt = 1.5;
  private blink = 0;
  private saccadeAt = 0.8;
  private saccade = { x: 0, y: 0 };
  private talk = 0;
  private lastLevel = 0;
  private nodKick = 0;

  constructor(public shape: FaceShape) {}

  setMood(mood: Mood): void {
    if (mood !== this.mood) {
      this.mood = mood;
      this.target = moodPose(mood);
      // A small nod with every change of expression reads as intent.
      this.nodKick = mood === 'laugh' || mood === 'excited' ? 0.5 : 0.25;
    }
  }

  /** Advance `dt` seconds; `level` is the loudness of the voice now (0..1). */
  step(dt: number, level: number): void {
    const d = Math.min(dt, 0.1);
    this.t += d;
    const energy = this.shape.energy;
    // Expression: fast (about 80 ms to half way) so a tag lands with its words.
    for (const k of KEYS) {
      if (k === 'jaw' || k === 'gazeX' || k === 'gazeY' || k === 'nod' || k === 'roll' || k === 'turn') continue;
      this.pose[k] = ease(this.pose[k], this.target[k], d, 0.08);
    }
    // Jaw: attack fast, release a little slower, like real speech.
    const open = Math.min(1, Math.max(0, (level - 0.04) * 1.6));
    this.talk = open > this.talk ? ease(this.talk, open, d, 0.018) : ease(this.talk, open, d, 0.05);
    const syllable = level > 0.05 && this.lastLevel <= 0.05;
    this.lastLevel = level;
    if (syllable) this.nodKick = Math.max(this.nodKick, 0.12 * energy);
    this.pose.jaw = ease(this.pose.jaw, Math.max(this.target.jaw, this.talk * (0.75 + 0.25 * energy)), d, 0.02);
    // Blinks every few seconds (sometimes twice), faster while thinking.
    if (this.t >= this.blinkAt) {
      this.blink = 1;
      this.blinkAt = this.t + (this.mood === 'thinking' ? 1.4 : 2.2) + Math.random() * 3.6;
      if (Math.random() < 0.15) this.blinkAt = this.t + 0.28;
    }
    this.blink = Math.max(0, this.blink - d / 0.14);
    // Small eye movements, larger while thinking, toward the user while listening.
    if (this.t >= this.saccadeAt) {
      const spread = this.mood === 'listening' ? 0.08 : this.mood === 'thinking' ? 0.3 : 0.18;
      this.saccade = { x: (Math.random() - 0.5) * 2 * spread, y: (Math.random() - 0.5) * spread };
      this.saccadeAt = this.t + 0.6 + Math.random() * 2.4;
    }
    this.pose.gazeX = ease(this.pose.gazeX, this.target.gazeX + this.saccade.x, d, 0.035);
    this.pose.gazeY = ease(this.pose.gazeY, this.target.gazeY + this.saccade.y, d, 0.035);
    // Head: breathing sway, talking motion, laughter bounce, nods.
    const talking = this.talk > 0.05 ? 1 : 0;
    const sway = Math.sin(this.t * 0.7) * 1.2 + Math.sin(this.t * 1.9) * 0.4 * talking * (0.5 + energy);
    this.pose.roll = ease(this.pose.roll, this.shape.tilt + this.target.roll + sway, d, 0.25);
    this.pose.turn = ease(this.pose.turn, this.target.turn + Math.sin(this.t * 0.45) * 0.05 + Math.sin(this.t * 2.3) * 0.04 * talking * energy, d, 0.2);
    this.nodKick = Math.max(0, this.nodKick - d * 2.5);
    const laugh = this.mood === 'laugh' ? Math.abs(Math.sin(this.t * 9)) * 0.25 : 0;
    this.pose.nod = ease(this.pose.nod, this.target.nod + this.nodKick * Math.sin(this.t * 10) + laugh + Math.sin(this.t * 1.1) * 0.03, d, 0.06);
  }

  /** The lid opening right now, blinks included. */
  get eyeOpen(): number {
    const b = this.blink > 0 ? Math.sin(Math.min(1, this.blink) * Math.PI) : 0;
    return Math.max(0, this.pose.lids * (1 - b));
  }

  /** Draw the face onto `ctx` (a canvas of `w` x `h`), on black. */
  draw(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    drawFace(ctx, w, h, this.shape, this.pose, this.eyeOpen);
  }
}

// ---- drawing ---------------------------------------------------------------------------------------------------------

const hsl = (hue: number, sat: number, light: number, alpha = 1): string => `hsla(${hue.toFixed(0)}, ${(sat * 100).toFixed(0)}%, ${(light * 100).toFixed(1)}%, ${alpha})`;

function skinTone(s: FaceShape, l: number, alpha = 1): string {
  return hsl(18 + s.warmth * 14, 0.28 + s.warmth * 0.3, Math.max(0, Math.min(1, l)), alpha);
}

function hairTone(s: FaceShape, l: number, alpha = 1): string {
  const grey = s.hair === 'grey-bun';
  return hsl(grey ? 30 : s.hair === 'mohawk' ? 300 : 25, grey ? 0.05 : s.hair === 'mohawk' ? 0.75 : 0.35, l, alpha);
}

export function drawFace(ctx: CanvasRenderingContext2D, w: number, h: number, s: FaceShape, p: FacePose, eyeOpen: number): void {
  ctx.save();
  ctx.fillStyle = 'hsl(0, 0%, 0%)';
  ctx.fillRect(0, 0, w, h);
  const u = Math.min(w, h * 0.8);
  const cx = w / 2 + p.turn * u * 0.05;
  const cy = h * 0.46 + p.nod * u * 0.03;
  const hw = (s.headW * u) / 2;
  const hh = (s.headH * u) / 2;
  // Mid-dark skin with strong light and shade: ASCII art reads shape from contrast, not from flat brightness.
  const L = 0.2 + s.skin * 0.3;

  // Shoulders and neck (dim, under the head's tilt).
  const body = ctx.createLinearGradient(0, h * 0.72, 0, h);
  body.addColorStop(0, skinTone(s, L * 0.45));
  body.addColorStop(1, skinTone(s, L * 0.15));
  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.moveTo(cx - hw * 0.38, cy + hh * 0.7);
  ctx.lineTo(cx + hw * 0.38, cy + hh * 0.7);
  ctx.lineTo(cx + hw * 0.5, h * 0.86);
  ctx.quadraticCurveTo(cx + hw * 2, h * 0.88, cx + hw * 2.3, h);
  ctx.lineTo(cx - hw * 2.3, h);
  ctx.quadraticCurveTo(cx - hw * 2, h * 0.88, cx - hw * 0.5, h * 0.86);
  ctx.closePath();
  ctx.fill();
  // Shirt collar shadow.
  ctx.fillStyle = 'hsla(220, 20%, 10%, 0.85)';
  ctx.beginPath();
  ctx.ellipse(cx, h * 0.95, hw * 1.9, h * 0.08, 0, Math.PI, 0);
  ctx.fill();

  ctx.translate(cx, cy);
  ctx.rotate((p.roll * Math.PI) / 180);

  // Hair behind the head.
  if (s.hair === 'long' || s.hair === 'curls') {
    ctx.fillStyle = hairTone(s, 0.12 + s.hairTone * 0.25);
    ctx.beginPath();
    ctx.ellipse(0, -hh * 0.05, hw * 1.32, hh * 1.18, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  if (s.hair === 'bun' || s.hair === 'grey-bun') {
    ctx.fillStyle = hairTone(s, 0.15 + s.hairTone * 0.55);
    ctx.beginPath();
    ctx.ellipse(0, -hh * 1.08, hw * 0.42, hh * 0.3, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Ears.
  ctx.fillStyle = skinTone(s, L * 0.8);
  for (const side of [-1, 1]) {
    ctx.beginPath();
    ctx.ellipse(side * hw * 0.98 - p.turn * hw * 0.1, hh * 0.02, hw * 0.13, hh * 0.17, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Head: rounded or boxy jaw, lit from the upper left.
  const head = new Path2D();
  const jaw = s.jaw;
  head.moveTo(0, -hh);
  head.bezierCurveTo(hw * 0.8, -hh, hw, -hh * 0.6, hw, -hh * 0.05);
  head.bezierCurveTo(hw, hh * (0.35 + jaw * 0.25), hw * (0.55 + jaw * 0.3), hh * (0.82 + jaw * 0.08), 0, hh * (1 + p.jaw * 0.06));
  head.bezierCurveTo(-hw * (0.55 + jaw * 0.3), hh * (0.82 + jaw * 0.08), -hw, hh * (0.35 + jaw * 0.25), -hw, -hh * 0.05);
  head.bezierCurveTo(-hw, -hh * 0.6, -hw * 0.8, -hh, 0, -hh);
  const skin = ctx.createRadialGradient(-hw * 0.35 + p.turn * hw * 0.2, -hh * 0.35, hw * 0.1, 0, 0, hw * 1.35);
  skin.addColorStop(0, skinTone(s, L + 0.32));
  skin.addColorStop(0.45, skinTone(s, L + 0.08));
  skin.addColorStop(0.8, skinTone(s, L * 0.6));
  skin.addColorStop(1, skinTone(s, L * 0.25));
  ctx.fillStyle = skin;
  ctx.fill(head);
  ctx.save();
  ctx.clip(head);

  // Cheek light (rises with a smile) and jaw shadow.
  const cheekLift = p.smile * 0.06 + p.squint * 0.05;
  for (const side of [-1, 1]) {
    const g = ctx.createRadialGradient(side * hw * 0.48, hh * (0.22 - cheekLift), 1, side * hw * 0.48, hh * (0.22 - cheekLift), hw * 0.38);
    g.addColorStop(0, skinTone(s, L + 0.1 + Math.max(0, p.smile) * 0.06, 0.7));
    g.addColorStop(1, skinTone(s, L, 0));
    ctx.fillStyle = g;
    ctx.fillRect(-hw * 1.2, -hh, hw * 2.4, hh * 2.2);
  }
  const jawShade = ctx.createLinearGradient(0, hh * 0.55, 0, hh * 1.05);
  jawShade.addColorStop(0, 'rgba(0, 0, 0, 0)');
  jawShade.addColorStop(1, 'rgba(0, 0, 0, 0.45)');
  ctx.fillStyle = jawShade;
  ctx.fillRect(-hw * 1.2, hh * 0.5, hw * 2.4, hh * 0.6);

  // Stubble or beard: darker skin texture around the mouth and jaw.
  if (s.beard) {
    const beard = new Path2D();
    beard.ellipse(0, hh * 0.62, hw * (s.beard === 'goatee' ? 0.3 : 0.85), hh * (s.beard === 'goatee' ? 0.32 : 0.45), 0, 0, Math.PI * 2);
    ctx.fillStyle = s.beard === 'stubble' ? 'rgba(0, 0, 0, 0.28)' : hairTone(s, 0.1 + s.hairTone * 0.2, 0.9);
    ctx.fill(beard);
    if (s.beard === 'stubble') {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
      for (let i = 0; i < 260; i++) {
        const a = (i * 2.399) % (Math.PI * 2);
        const r = Math.sqrt((i * 0.618) % 1);
        ctx.fillRect(Math.cos(a) * r * hw * 0.82, hh * 0.62 + Math.sin(a) * r * hh * 0.42, 1.5, 1.5);
      }
    }
  }

  // Wrinkles and freckles.
  if (s.marks?.includes('wrinkles')) {
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.3)';
    ctx.lineWidth = u * 0.006;
    for (const y of [-0.62, -0.52]) {
      ctx.beginPath();
      ctx.moveTo(-hw * 0.4, hh * (y - p.brow * 0.04));
      ctx.quadraticCurveTo(0, hh * (y - 0.04 - p.brow * 0.05), hw * 0.4, hh * (y - p.brow * 0.04));
      ctx.stroke();
    }
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(side * hw * 0.26, hh * 0.25);
      ctx.quadraticCurveTo(side * hw * 0.42, hh * 0.45, side * hw * 0.36, hh * 0.62);
      ctx.stroke();
    }
  }
  if (s.marks?.includes('freckles')) {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
    for (let i = 0; i < 26; i++) {
      const side = i % 2 ? 1 : -1;
      ctx.beginPath();
      ctx.arc(side * hw * (0.25 + ((i * 0.37) % 0.35)), hh * (0.08 + ((i * 0.23) % 0.2)), u * 0.006, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();

  // Eyes.
  const eyeY = -hh * 0.12;
  const ex = hw * (0.3 + s.eyeGap * 0.16);
  const er = hw * (0.12 + s.eye * 0.08);
  const open = Math.max(0, eyeOpen) * (1 - p.squint * 0.35);
  for (const side of [-1, 1]) {
    const x = side * ex + p.turn * hw * 0.08;
    // Socket shadow.
    const sock = ctx.createRadialGradient(x, eyeY, er * 0.4, x, eyeY, er * 2.1);
    sock.addColorStop(0, 'rgba(0, 0, 0, 0.7)');
    sock.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = sock;
    ctx.beginPath();
    ctx.arc(x, eyeY, er * 2.1, 0, Math.PI * 2);
    ctx.fill();
    // The eye itself, cut to its open lids.
    const lidH = er * 0.75 * Math.min(1.3, open);
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(x, eyeY, er * 1.25, Math.max(0.5, lidH), 0, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = 'hsl(40, 12%, 78%)';
    ctx.fillRect(x - er * 1.4, eyeY - er, er * 2.8, er * 2);
    const ix = x + p.gazeX * er * 0.5;
    const iy = eyeY + p.gazeY * er * 0.35;
    ctx.fillStyle = hsl(s.hair === 'mohawk' ? 160 : 25, 0.35, 0.22);
    ctx.beginPath();
    ctx.arc(ix, iy, er * 0.62, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'hsl(0, 0%, 3%)';
    ctx.beginPath();
    ctx.arc(ix, iy, er * 0.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'hsl(0, 0%, 98%)';
    ctx.beginPath();
    ctx.arc(ix - er * 0.2, iy - er * 0.22, er * 0.13, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    // Upper lid line.
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.95)';
    ctx.lineWidth = u * 0.02;
    ctx.beginPath();
    ctx.ellipse(x, eyeY, er * 1.25, Math.max(0.5, lidH), 0, Math.PI * 1.08, Math.PI * 1.92);
    ctx.stroke();
  }

  // Brows.
  const browY = eyeY - er * (1.9 + p.brow * 0.7);
  ctx.strokeStyle = hairTone(s, s.hair === 'grey-bun' ? 0.55 : 0.04);
  ctx.lineCap = 'round';
  ctx.lineWidth = u * (0.026 + s.brow * 0.026);
  for (const side of [-1, 1]) {
    const x = side * ex + p.turn * hw * 0.08;
    const inner = browY + p.browSlant * -er * 0.55 + (side === 1 ? 0 : 0);
    const outer = browY + p.browSlant * er * 0.25 + p.smirk * side * er * 0.25;
    ctx.beginPath();
    ctx.moveTo(x - side * er * 1.25, inner);
    ctx.quadraticCurveTo(x, Math.min(inner, outer) - er * 0.35, x + side * er * 1.35, outer);
    ctx.stroke();
  }
  // A scar through the left brow.
  if (s.marks?.includes('scar')) {
    ctx.strokeStyle = skinTone(s, L + 0.3);
    ctx.lineWidth = u * 0.008;
    ctx.beginPath();
    ctx.moveTo(-ex - er * 0.2, browY - er * 0.8);
    ctx.lineTo(-ex + er * 0.4, eyeY - er * 0.9);
    ctx.stroke();
  }

  // Nose: a shadow down one side and the nostrils.
  const noseY = hh * 0.22;
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
  ctx.lineWidth = u * 0.016;
  ctx.beginPath();
  ctx.moveTo(-hw * 0.05 + p.turn * hw * 0.1, eyeY + er * 0.6);
  ctx.quadraticCurveTo(-hw * 0.13 + p.turn * hw * 0.12, noseY - hh * 0.05, -hw * 0.11 + p.turn * hw * 0.12, noseY);
  ctx.stroke();
  // The shadow under the nose, then the nostrils.
  const under = ctx.createRadialGradient(p.turn * hw * 0.12, noseY + hh * 0.06, 1, p.turn * hw * 0.12, noseY + hh * 0.06, hw * 0.2);
  under.addColorStop(0, 'rgba(0, 0, 0, 0.5)');
  under.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = under;
  ctx.fillRect(-hw * 0.3, noseY - hh * 0.05, hw * 0.6, hh * 0.25);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
  for (const side of [-1, 1]) {
    ctx.beginPath();
    ctx.ellipse(side * hw * 0.075 + p.turn * hw * 0.12, noseY + hh * 0.02, hw * 0.04, hh * 0.018, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  const tip = ctx.createRadialGradient(p.turn * hw * 0.12, noseY - hh * 0.03, 1, p.turn * hw * 0.12, noseY - hh * 0.03, hw * 0.12);
  tip.addColorStop(0, skinTone(s, L + 0.35, 0.9));
  tip.addColorStop(1, skinTone(s, L, 0));
  ctx.fillStyle = tip;
  ctx.fillRect(-hw * 0.2, noseY - hh * 0.15, hw * 0.4, hh * 0.2);
  if (s.marks?.includes('piercing')) {
    ctx.strokeStyle = 'hsl(50, 30%, 90%)';
    ctx.lineWidth = u * 0.007;
    ctx.beginPath();
    ctx.arc(hw * 0.085 + p.turn * hw * 0.12, noseY + hh * 0.045, hw * 0.035, 0, Math.PI * 1.6);
    ctx.stroke();
  }

  // Mouth: corners follow smile and smirk, the jaw opens it.
  const my = hh * 0.5;
  const mw = hw * (0.28 + s.mouth * 0.2) * p.wide;
  const openH = hh * (0.02 + p.jaw * 0.2);
  const cornerL = my - (p.smile + -p.smirk * 0.5) * hh * 0.09;
  const cornerR = my - (p.smile + p.smirk * 0.5) * hh * 0.09;
  const mid = my + Math.max(0, p.smile) * hh * 0.03;
  const lip = new Path2D();
  lip.moveTo(-mw, cornerL);
  lip.quadraticCurveTo(0, mid - openH * 0.35 - hh * 0.01, mw, cornerR);
  lip.quadraticCurveTo(0, mid + openH + Math.max(0, p.smile) * hh * 0.05, -mw, cornerL);
  ctx.fillStyle = 'hsl(350, 40%, 6%)';
  ctx.fill(lip);
  if (openH > hh * 0.035) {
    ctx.save();
    ctx.clip(lip);
    // Teeth show when the mouth is open and smiling; the tongue low in the mouth.
    ctx.fillStyle = 'hsl(45, 20%, 86%)';
    ctx.fillRect(-mw, mid - openH * 0.5 - hh * 0.02, mw * 2, hh * (0.035 + Math.max(0, p.smile) * 0.03));
    ctx.fillStyle = 'hsl(355, 45%, 34%)';
    ctx.beginPath();
    ctx.ellipse(0, mid + openH * 0.85, mw * 0.55, openH * 0.45, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  // Lips: a lighter lower lip catches the light.
  ctx.strokeStyle = skinTone(s, L * 0.3, 1);
  ctx.lineWidth = u * 0.016;
  ctx.stroke(lip);
  ctx.strokeStyle = skinTone(s, L + 0.3, 0.8);
  ctx.lineWidth = u * 0.01;
  ctx.beginPath();
  ctx.moveTo(-mw * 0.5, mid + openH + hh * 0.035);
  ctx.quadraticCurveTo(0, mid + openH + hh * 0.06, mw * 0.5, mid + openH + hh * 0.035);
  ctx.stroke();

  // Hair in front.
  ctx.fillStyle = hairTone(s, 0.05 + s.hairTone * 0.2);
  switch (s.hair) {
    case 'buzz': {
      ctx.fillStyle = hairTone(s, 0.1 + s.hairTone * 0.2, 0.75);
      ctx.beginPath();
      ctx.ellipse(0, -hh * 0.72, hw * 0.98, hh * 0.38, 0, Math.PI, 0);
      ctx.fill();
      break;
    }
    case 'slick': {
      ctx.beginPath();
      ctx.moveTo(-hw * 1.02, -hh * 0.2);
      ctx.bezierCurveTo(-hw * 1.05, -hh * 1.2, hw * 0.9, -hh * 1.35, hw * 1.04, -hh * 0.35);
      ctx.bezierCurveTo(hw * 0.6, -hh * 0.75, -hw * 0.2, -hh * 0.82, -hw * 1.02, -hh * 0.2);
      ctx.fill();
      ctx.strokeStyle = hairTone(s, 0.4, 0.5);
      ctx.lineWidth = u * 0.005;
      for (let i = 0; i < 6; i++) {
        ctx.beginPath();
        ctx.moveTo(-hw * 0.8 + i * hw * 0.28, -hh * (0.72 - i * 0.02));
        ctx.quadraticCurveTo(-hw * 0.4 + i * hw * 0.3, -hh * 1.05, hw * 0.4 + i * hw * 0.1, -hh * 0.95);
        ctx.stroke();
      }
      break;
    }
    case 'curls':
    case 'long': {
      for (let i = 0; i < 15; i++) {
        const a = Math.PI * (1.02 + (i / 14) * 0.96);
        ctx.beginPath();
        ctx.arc(Math.cos(a) * hw * 0.95, Math.sin(a) * hh * 0.95 - hh * 0.05, hw * (0.2 + ((i * 7) % 5) * 0.012), 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }
    case 'bun':
    case 'grey-bun': {
      ctx.fillStyle = hairTone(s, 0.15 + s.hairTone * 0.55);
      ctx.beginPath();
      ctx.moveTo(-hw * 1.02, -hh * 0.15);
      ctx.bezierCurveTo(-hw * 1.1, -hh * 1.15, hw * 1.1, -hh * 1.15, hw * 1.02, -hh * 0.15);
      ctx.bezierCurveTo(hw * 0.7, -hh * 0.7, -hw * 0.7, -hh * 0.7, -hw * 1.02, -hh * 0.15);
      ctx.fill();
      break;
    }
    case 'mohawk': {
      ctx.beginPath();
      for (let i = 0; i < 7; i++) {
        const x = -hw * 0.2 + (i / 6) * hw * 0.4;
        const y = -hh * (0.9 - Math.sin((i / 6) * Math.PI) * 0.05);
        ctx.moveTo(x - hw * 0.12, y + hh * 0.1);
        ctx.lineTo(x + hw * 0.05, y - hh * (0.45 + Math.sin(i * 1.7) * 0.08));
        ctx.lineTo(x + hw * 0.16, y + hh * 0.1);
      }
      ctx.fill();
      ctx.fillStyle = 'rgba(0, 0, 0, 0.3)';
      for (const side of [-1, 1]) {
        ctx.beginPath();
        ctx.ellipse(side * hw * 0.62, -hh * 0.62, hw * 0.4, hh * 0.25, side * 0.5, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }
    case 'bald': {
      const shine = ctx.createRadialGradient(-hw * 0.3, -hh * 0.75, 1, -hw * 0.3, -hh * 0.75, hw * 0.4);
      shine.addColorStop(0, 'rgba(255, 255, 255, 0.35)');
      shine.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = shine;
      ctx.fillRect(-hw, -hh, hw * 1.4, hh);
      break;
    }
  }

  // Glasses.
  if (s.glasses === 'round' || s.glasses === 'square') {
    ctx.strokeStyle = 'hsl(30, 10%, 70%)';
    ctx.lineWidth = u * 0.01;
    for (const side of [-1, 1]) {
      const x = side * ex + p.turn * hw * 0.08;
      ctx.beginPath();
      if (s.glasses === 'round') ctx.arc(x, eyeY, er * 1.75, 0, Math.PI * 2);
      else ctx.rect(x - er * 1.8, eyeY - er * 1.3, er * 3.6, er * 2.6);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(-ex + er * 1.7, eyeY - er * 0.2);
    ctx.quadraticCurveTo(0, eyeY - er * 0.7, ex - er * 1.7, eyeY - er * 0.2);
    ctx.stroke();
  } else if (s.glasses === 'visor') {
    const band = ctx.createLinearGradient(-hw, 0, hw, 0);
    band.addColorStop(0, 'hsla(180, 90%, 55%, 0.35)');
    band.addColorStop(0.5, 'hsla(300, 90%, 65%, 0.5)');
    band.addColorStop(1, 'hsla(180, 90%, 55%, 0.35)');
    ctx.fillStyle = band;
    ctx.beginPath();
    ctx.roundRect(-hw * 0.98, eyeY - er * 1.3, hw * 1.96, er * 2.4, er * 0.8);
    ctx.fill();
    ctx.strokeStyle = 'hsl(180, 60%, 80%)';
    ctx.lineWidth = u * 0.006;
    ctx.stroke();
  }
  ctx.restore();
}
