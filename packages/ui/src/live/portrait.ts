/**
 * A small articulated portrait in sprite coordinates. Each pose has the same indexed 3D landmarks.
 * Interpolate the skeleton first, then sample each contributing texture on that ONE skeleton. This keeps
 * a tilted smile, the speaking lips and the blinking lids registered throughout a change of expression.
 * Only the ASCII sampler's 2 x 3 points per cell need shading. No canvas readback on the animation path.
 */
import { AsciiFrame, asciiGrid, glyphAtlas } from '../ascii';
import type { AsciiPalette } from '@moonpie/shared';
import { LANDMARKS, TRIANGLES } from './faces/landmarks';
import { FRAME, SHEET, VISEMES, type PhotoRig } from './photo';

const W = SHEET.cellW;
const H = SHEET.cellH;
const SIZE = W * H;
const POSES = SHEET.columns * SHEET.rows;

function clamp(x: number): number { return Math.max(0, Math.min(1, x)); }

// Lip corners, lips, chin and jaw, then left and right eye. See scripts/gen-live-landmarks.py.
const LIPS = 8;
const LEFT = 13;
const RIGHT = 17;
const END_EYES = 21;

/** Project a pose, including articulation in the face's own tilted coordinate system. */
export function project(rig: PhotoRig, poses: Int16Array[], xyz: Float32Array): void {
  xyz.fill(0);
  for (let f = 0; f < POSES; f++) {
    const weight = rig.weights[f]!;
    if (!weight) continue;
    const pose = poses[f]!;
    for (let k = 0; k < xyz.length; k++) xyz[k]! += pose[k]! * weight;
  }
  const angle = Math.atan2(xyz[18 * 3 + 1]! - xyz[LEFT * 3 + 1]!, xyz[18 * 3]! - xyz[LEFT * 3]!);
  const cos = Math.cos(angle), sin = Math.sin(angle);
  function shift(point: number, across: number, down: number): void {
    xyz[point * 3]! += across * cos - down * sin;
    xyz[point * 3 + 1]! += across * sin + down * cos;
  }
  // The upper lid travels farther. Close toward the lash line, never invert the two triangles.
  for (const eye of [LEFT, RIGHT]) {
    const upper = (eye + 2) * 3, lower = upper + 3;
    const travel = Math.max(0, (xyz[lower + 1]! - xyz[upper + 1]!) * cos - (xyz[lower]! - xyz[upper]!) * sin - 2);
    shift(eye + 2, 0, travel * rig.blink * 0.76);
    shift(eye + 3, 0, -travel * rig.blink * 0.24);
  }
  if (rig.mouth > 0) {
    // The corner heights belong to the expression. Round or spread them and hinge the lower jaw
    // away from the skull, including on poses which already have an open mouth.
    const round = rig.visemes[3]!, spread = rig.visemes[2]!;
    const aperture = (xyz[10]! - xyz[7]!) * cos - (xyz[9]! - xyz[6]!) * sin;
    const closed = poses[FRAME.neutral]!;
    const rest = closed[10]! - closed[7]!;
    const target = rest + rig.jaw * (21 - 12 * round - 6 * spread);
    const drop = (target - aperture) * rig.mouth;
    const width = (spread * 4 - 12 * round) * rig.mouth;
    shift(0, -width, drop * 0.22);
    shift(1, width, drop * 0.22);
    shift(2, 0, -drop * 0.09);
    shift(3, 0, drop * 0.91);
    shift(4, -width * 0.26, -drop * 0.06);
    shift(5, width * 0.26, -drop * 0.06);
    shift(6, -width * 0.26, drop * 0.81);
    shift(7, width * 0.26, drop * 0.81);
    const hinge = drop / 150;
    for (const point of [8, 9, 10, 11, 12, 44]) {
      const z = point * 3 + 2;
      const radius = 78 - xyz[z]!;
      shift(point, 0, radius * Math.sin(hinge));
      xyz[z]! += (xyz[z - 1]! - 144) * Math.sin(hinge);
    }
  }

  // Weak perspective, with the neck as pivot. The last eight points pin the dark border.
  const { x, y, turn, scale, pitch } = rig.head;
  const yaw = turn * 1.6;
  for (let k = 0; k < xyz.length; k += 3) {
    const depth = 60 - xyz[k + 2]!;
    const px = xyz[k]! - W / 2, py = xyz[k + 1]! - H / 2;
    xyz[k] = W * (0.5 + x) + scale * 0.92 * (px + depth * yaw - py * turn);
    xyz[k + 1] = H * (0.55 + y) + scale * 0.92 * (py + depth * pitch + px * turn);
  }
}

interface Layer {
  pose: Int16Array;
  pixels: Float32Array;
  weight: number;
  area: 'base' | 'lips' | 'eyes';
}

// Feather the speaking and blink textures across adjacent triangles. Keep the brows and nose
// entirely in the requested expression. The cheeks and outer eye corners stay with the head.
function mask(area: Layer['area'], point: number): number {
  if (area === 'base') return 1;
  if (area === 'eyes') return point >= LEFT && point < END_EYES ? 1 : 0;
  return point < LIPS ? 1 : 0;
}

export class Portrait {
  private readonly poses: Int16Array[];
  private readonly xyz: Float32Array;
  private readonly columns: number;
  private readonly rows: number;
  private readonly sample: Uint8ClampedArray;
  private readonly plane: Float32Array;
  private readonly ascii = new AsciiFrame();
  private readonly image: ImageData;
  private readonly textures: Float32Array[][] = [];
  private readonly ctx: CanvasRenderingContext2D;
  private readonly channels: number;
  private readonly ink: CanvasRenderingContext2D | null;
  private painted = false;

  constructor(target: HTMLCanvasElement, sprite: HTMLImageElement, persona: string, columns: number, aspect: number, private readonly palette: AsciiPalette, preview = -1) {
    this.poses = LANDMARKS[persona] ?? LANDMARKS.rook!;
    this.xyz = new Float32Array(this.poses[0]!.length);
    const grid = asciiGrid(aspect * 1000, 1000, columns);
    this.columns = grid.columns;
    this.rows = grid.rows;
    this.plane = new Float32Array(grid.columns * grid.rows * 6);
    this.sample = new Uint8ClampedArray(this.plane.length * 4);
    const atlas = glyphAtlas();
    target.width = grid.columns * atlas.width;
    target.height = grid.rows * atlas.height;
    this.ctx = target.getContext('2d', { alpha: false })!;
    const ink = document.createElement('canvas');
    ink.width = target.width;
    ink.height = target.height;
    this.ink = preview < 0 ? ink.getContext('2d', { alpha: false }) : null;
    this.image = this.ctx.createImageData(target.width, target.height);
    this.channels = palette === 'color' ? 3 : 1;
    const source = document.createElement('canvas');
    source.width = preview >= 0 ? W : sprite.naturalWidth;
    source.height = preview >= 0 ? H : sprite.naturalHeight;
    const ctx = source.getContext('2d', { willReadFrequently: true })!;
    if (preview < 0) ctx.drawImage(sprite, 0, 0);
    else ctx.drawImage(sprite, -(preview % SHEET.columns) * W, -Math.floor(preview / SHEET.columns) * H);
    const data = ctx.getImageData(0, 0, source.width, source.height).data;
    for (let f = 0; f < POSES; f++) {
      if (preview >= 0 && f !== preview) continue;
      const channels = Array.from({ length: this.channels }, () => new Float32Array(SIZE));
      this.textures[f] = channels;
      const x0 = preview >= 0 ? 0 : (f % SHEET.columns) * W;
      const y0 = preview >= 0 ? 0 : Math.floor(f / SHEET.columns) * H;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = ((y0 + y) * source.width + x0 + x) * 4;
          const fade = clamp(Math.min(x, W - 1 - x) / (W * 0.1)) * clamp((H - 1 - y) / (H * 0.12));
          for (let c = 0; c < this.channels; c++) {
            const value = this.channels === 1 ? data[i]! * 0.2126 + data[i+1]! * 0.7152 + data[i+2]! * 0.0722 : data[i + c]!;
            channels[c]![y * W + x] = Math.max(0, value * 1.12 - 15) * fade;
          }
        }
      }
    }
  }

  draw(rig: PhotoRig, seconds: number): void {
    project(rig, this.poses, this.xyz);
    const w = this.columns * 2, h = this.rows * 3;
    for (let i = 0; i < this.xyz.length; i += 3) {
      this.xyz[i]! *= w / W;
      this.xyz[i + 1]! *= h / H;
    }
    for (let c = 0; c < this.channels; c++) {
      const layers: Layer[] = [];
      const add = (f: number, weight: number, area: Layer['area']) => {
        if (weight > 0.0001) layers.push({ pose: this.poses[f]!, pixels: this.textures[f]![c]!, weight, area });
      };
      for (let f = 0; f < POSES; f++) add(f, rig.weights[f]!, 'base');
      // Composite articulation in normalized order, even when switching vowels mid-syllable.
      for (let i = 0; i < VISEMES.length; i++) {
        const weight = rig.mouth * rig.visemes[i]!;
        add(VISEMES[i]!, weight, 'lips');
      }
      add(FRAME.blink, rig.blink, 'eyes');
      this.plane.fill(0);
      for (let i = 0; i < TRIANGLES.length; i += 3) {
        this.triangle(TRIANGLES[i]!, TRIANGLES[i + 1]!, TRIANGLES[i + 2]!, layers, w, h, rig.mouth, rig.blink);
      }
      for (let k = 0; k < this.plane.length; k++) {
        if (this.channels === 1) this.sample[k*4] = this.sample[k*4+1] = this.sample[k*4+2] = this.plane[k]!;
        else this.sample[k*4+c] = this.plane[k]!;
      }
    }
    this.ascii.draw(this.sample, this.columns, this.rows, this.image.data, { palette: this.palette, contrast: 1, steady: 0.055 });
    // Let individual glyph changes settle over a frame or two, independent of display rate.
    if (this.ink) {
      this.ink.putImageData(this.image, 0, 0);
      this.ctx.globalAlpha = this.painted ? 1 - Math.exp(-Math.max(0, seconds) / 0.023) : 1;
      this.ctx.drawImage(this.ink.canvas, 0, 0);
      this.ctx.globalAlpha = 1;
      this.painted = true;
    } else this.ctx.putImageData(this.image, 0, 0);
  }

  /** Scan the projected triangle at sample centres. Affine texture coordinates advance by addition per pixel. */
  private triangle(a: number, b: number, c: number, layers: Layer[], w: number, h: number, mouth: number, blink: number): void {
    const p = this.xyz;
    const i = 3*a, j = 3*b, k = 3*c;
    const ax = p[i]!, ay = p[i+1]!, bx = p[j]!, by = p[j+1]!, cx = p[k]!, cy = p[k+1]!;
    const det = (bx-ax)*(cy-ay) - (cx-ax)*(by-ay);
    if (det < 1e-5) return;
    const db = (cy-ay)/det, dc = (ay-by)/det;
    const start = Math.max(0, Math.ceil(Math.min(ay, by, cy)-0.5));
    const end = Math.min(h, Math.ceil(Math.max(ay, by, cy)-0.5));
    for (const layer of layers) {
      const { pose, pixels, area, weight } = layer;
      const opacity = (point: number) => weight * (area === 'base'
        ? 1 - mouth * mask('lips', point) - blink * mask('eyes', point) : mask(area, point));
      const ma = opacity(a), mb = opacity(b), mc = opacity(c);
      if (ma + mb + mc === 0) continue;
      const ux = pose[j]! - pose[i]!, vx = pose[k]! - pose[i]!;
      const uy = pose[j+1]! - pose[i+1]!, vy = pose[k+1]! - pose[i+1]!;
      const dx = ux*db + vx*dc, dy = uy*db + vy*dc, dm = (mb-ma)*db + (mc-ma)*dc;
      for (let y = start; y < end; y++) {
        const sy = y + 0.5;
        let x0 = w, x1 = 0;
        if ((ay <= sy) !== (by <= sy)) x0 = x1 = ax + (bx-ax)*(sy-ay)/(by-ay);
        if ((by <= sy) !== (cy <= sy)) {
          const x = bx + (cx-bx)*(sy-by)/(cy-by);
          x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        }
        if ((cy <= sy) !== (ay <= sy)) {
          const x = cx + (ax-cx)*(sy-cy)/(ay-cy);
          x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        }
        const begin = Math.max(0, Math.ceil(x0-0.5)), stop = Math.min(w, Math.ceil(x1-0.5));
        const u = db*(begin+0.5-ax) + (ax-cx)*(sy-ay)/det;
        const v = dc*(begin+0.5-ax) + (bx-ax)*(sy-ay)/det;
        let tx = pose[i]! + ux*u + vx*v, ty = pose[i+1]! + uy*u + vy*v;
        let alpha = ma + (mb-ma)*u + (mc-ma)*v;
        for (let x = begin; x < stop; x++, tx += dx, ty += dy, alpha += dm) {
          const ix = tx | 0, iy = ty | 0;
          if (tx < 0 || ty < 0 || ix >= W-1 || iy >= H-1) continue;
          const n = iy*W + ix;
          const fx = tx-ix, fy = ty-iy;
          const top = pixels[n]! + (pixels[n+1]! - pixels[n]!)*fx;
          const bottom = pixels[n+W]! + (pixels[n+W+1]! - pixels[n+W]!)*fx;
          this.plane[y*w+x]! += (top + (bottom-top)*fy)*alpha;
        }
      }
    }
  }
}
