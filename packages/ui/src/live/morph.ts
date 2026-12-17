/**
 * In-between frames of a face, made by morphing: every photo of a character comes with a flow, the map of where each
 * point of the neutral photo is in that photo (`faces/<id>.flow.png`, made by scripts/gen-live-faces.py with dense
 * optical flow). A face part-way between photos is drawn by moving every point part of the way along its flows and
 * only then mixing the photos, so the two are always lined up where they are mixed: one mouth that moves, never two
 * mouths fading through each other. Any share of any photo gives a frame, so there is an in-between for every screen
 * frame at any frame rate.
 *
 * Shares are per place: the whole face is between at most two expression photos, the mouth area is pulled toward a
 * mouth-shape photo by how open the jaw is, and the eyelids slide down over the eyes from the blink photo. At a full
 * share the result is that photo exactly.
 *
 * Pure arithmetic on arrays (no canvas), so it is tested on its own.
 */

/** A soft-edged ellipse, 0..1 of the cell. */
export interface MorphEllipse {
  x: number;
  y: number;
  rx: number;
  ry: number;
}
/** One eye: its middle and half width, the top of the open eye and where the lashes rest when shut (0..1 of the cell). */
export interface Lid {
  x: number;
  rx: number;
  top: number;
  lash: number;
}

export interface FaceData {
  /** Size of one photo, px. */
  w: number;
  h: number;
  /** The photos, brightness only (w * h each). */
  cells: Uint8Array[];
  /** Size of the flow grid. */
  gw: number;
  gh: number;
  /** Per photo: (dx, dy) in px for each grid point, neutral -> that photo. The neutral photo's is all zero. */
  flows: Float32Array[];
}

export interface MorphState {
  /** The expression photos the whole face is between, and how far (0: all `from`, 1: all `to`). */
  from: number;
  to: number;
  amount: number;
  /**
   * How much the top of the face (eyes, brows) runs ahead of the mouth in a change of expression, as a share of the
   * change (0: all together). Real expressions start round the eyes.
   */
  lead?: number;
  /**
   * Go by way of the neutral photo's picture: for two expressions that are far apart (a smile to a scowl), where the
   * middle of the change should look like neither. The shape still goes straight from one to the other.
   */
  via?: boolean;
  /** Mouth-shape photos and their share of the mouth area (0..1 each, together at most 1). */
  mouths?: { frame: number; amount: number }[];
  mouth?: MorphEllipse;
  /** How shut the eyes are (0..1), the blink photo and the eyes. */
  blink?: number;
  blinkFrame?: number;
  lids?: Lid[];
}

const smooth = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

/** Decode a flow picture (RGBA bytes of the whole atlas: red dx, green dy, around 128) into one flow per photo. */
export function decodeFlows(rgba: Uint8ClampedArray | Uint8Array, atlasWidth: number, gw: number, gh: number, scales: readonly number[], columns = 4): Float32Array[] {
  return scales.map((scale, i) => {
    const out = new Float32Array(gw * gh * 2);
    if (i === 0 || !scale) return out;
    const ox = (i % columns) * gw;
    const oy = Math.floor(i / columns) * gh;
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const o = ((oy + y) * atlasWidth + ox + x) * 4;
        out[(y * gw + x) * 2] = (((rgba[o] as number) - 128) / 127) * scale;
        out[(y * gw + x) * 2 + 1] = (((rgba[o + 1] as number) - 128) / 127) * scale;
      }
    }
    return out;
  });
}

/** The same the other way (for the tests): a flow as bytes around 128 with its scale. */
export function encodeFlow(flow: Float32Array): { bytes: Uint8Array; scale: number } {
  let scale = 1;
  for (let i = 0; i < flow.length; i++) scale = Math.max(scale, Math.abs(flow[i] as number));
  const bytes = new Uint8Array(flow.length);
  for (let i = 0; i < flow.length; i++) bytes[i] = Math.max(1, Math.min(255, Math.round(((flow[i] as number) / scale) * 127 + 128)));
  return { bytes, scale };
}

/**
 * The stretch of a change of expression (0..1 of the way) over which the picture itself goes from one photo to the
 * other. Before and after, a single photo is shown, moved into shape.
 */
export const TEXTURE_FROM = 0.4;
export const TEXTURE_TO = 0.6;
/**
 * By way of neutral (`via`): the first photo's picture gives way to the neutral one over the first of these stretches
 * and the neutral one to the second photo's over the last, so the middle of a change from a smile to a scowl is a
 * plain face on its way, not a smile under angry brows.
 */
export const VIA_OUT: readonly [number, number] = [0.18, 0.42];
export const VIA_IN: readonly [number, number] = [0.58, 0.82];
/**
 * The eyes do not glide from one look to another, they jump (a saccade takes a few hundredths of a second): the
 * picture of the eyes goes from one photo to the other over this short stretch round the middle, which the blink
 * that goes with a change of expression covers.
 */
export const EYE_FROM = 0.46;
export const EYE_TO = 0.54;

const farCache = new WeakMap<FaceData, Map<number, boolean>>();

/**
 * Whether two photos are far apart as faces: further from each other than either is from the neutral photo (a smile
 * and a scowl), going by how far the points of the face move. Such a change goes by way of the neutral picture.
 */
export function farApart(face: FaceData, a: number, b: number): boolean {
  if (a === b || a === 0 || b === 0) return false;
  let cache = farCache.get(face);
  if (!cache) farCache.set(face, (cache = new Map()));
  const key = a < b ? a * 1000 + b : b * 1000 + a;
  const known = cache.get(key);
  if (known !== undefined) return known;
  const fa = face.flows[a];
  const fb = face.flows[b];
  let far = false;
  if (fa && fb) {
    let da = 0;
    let db = 0;
    let dab = 0;
    for (let i = 0; i < fa.length; i += 2) {
      const ax = fa[i] as number;
      const ay = fa[i + 1] as number;
      const bx = fb[i] as number;
      const by = fb[i + 1] as number;
      da += Math.hypot(ax, ay);
      db += Math.hypot(bx, by);
      dab += Math.hypot(ax - bx, ay - by);
    }
    const n = fa.length / 2;
    far = dab / n > 0.8 && dab > 0.85 * Math.max(da, db);
  }
  cache.set(key, far);
  return far;
}

interface Layer {
  frame: number;
  /** Share of this photo at each grid point (in the neutral photo's own geometry). */
  share: Float32Array;
  /**
   * How much of this photo's own picture (skin, hair, eyes) shows at each grid point. Not the same as `share`: the
   * shape changes all the way through, but the picture changes over only a short stretch in the middle. Two photos'
   * textures mixed for long show as ghosting wherever they do not line up exactly (hairline, stubble, the irises).
   */
  tex: Float32Array;
  /** Per grid point of the output: where to read this photo (px), and its share there. */
  sx: Float32Array;
  sy: Float32Array;
  sw: Float32Array;
}

/** Draws in-between frames of one character. Keeps its buffers, so a frame allocates nothing. */
export class FaceMorph {
  private readonly n: number;
  private readonly layers: Layer[] = [];
  private readonly dx: Float32Array;
  private readonly dy: Float32Array;
  private readonly nx: Float32Array;
  private readonly ny: Float32Array;
  private readonly bx: Float32Array;
  private readonly by: Float32Array;
  /** The photos mixed in the last frame as the whole face (never more than two), for the tests. */
  lastFace: number[] = [];

  constructor(readonly face: FaceData) {
    this.n = face.gw * face.gh;
    this.dx = new Float32Array(this.n);
    this.dy = new Float32Array(this.n);
    this.nx = new Float32Array(this.n);
    this.ny = new Float32Array(this.n);
    this.bx = new Float32Array(this.n);
    this.by = new Float32Array(this.n);
  }

  private layer(i: number, frame: number): Layer {
    let l = this.layers[i];
    if (!l) {
      l = { frame, share: new Float32Array(this.n), tex: new Float32Array(this.n), sx: new Float32Array(this.n), sy: new Float32Array(this.n), sw: new Float32Array(this.n) };
      this.layers[i] = l;
    }
    l.frame = frame;
    return l;
  }

  /** A grid field at grid position (gx, gy), bilinear, clamped at the edges. */
  private at(field: Float32Array, gx: number, gy: number, stride = 1, offset = 0): number {
    const { gw, gh } = this.face;
    const x = gx < 0 ? 0 : gx > gw - 1 ? gw - 1 : gx;
    const y = gy < 0 ? 0 : gy > gh - 1 ? gh - 1 : gy;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const x1 = x0 + 1 < gw ? x0 + 1 : x0;
    const y1 = y0 + 1 < gh ? y0 + 1 : y0;
    const fx = x - x0;
    const fy = y - y0;
    const a = field[(y0 * gw + x0) * stride + offset] as number;
    const b = field[(y0 * gw + x1) * stride + offset] as number;
    const c = field[(y1 * gw + x0) * stride + offset] as number;
    const d = field[(y1 * gw + x1) * stride + offset] as number;
    return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
  }

  /**
   * Draw the frame for `state` into `out`: brightness per pixel (w * h), or RGBA (w * h * 4, grey, opaque).
   */
  render(state: MorphState, out: Uint8ClampedArray | Uint8Array): void {
    const { w, h, gw, gh, cells, flows } = this.face;
    const n = this.n;
    const cw = w / gw;
    const ch = h / gh;
    const rgba = out.length >= w * h * 4;

    // 1. Each photo's share at each grid point.
    const amount = Math.max(0, Math.min(1, state.amount));
    const same = state.from === state.to || amount <= 0;
    const only = same ? state.from : amount >= 1 ? state.to : -1;
    const lead = Math.max(0, state.lead ?? 0);
    const mouths = (state.mouths ?? []).filter((m) => m.amount > 0.004 && cells[m.frame]);
    const used: Layer[] = [];
    const a = this.layer(0, only >= 0 ? only : state.from);
    used.push(a);
    const b = only >= 0 ? null : this.layer(1, state.to);
    if (b) used.push(b);
    this.lastFace = b ? [state.from, state.to] : [a.frame];
    // The neutral photo's picture in the middle of a change between two far-apart expressions.
    const mid = b && state.via && state.from !== 0 && state.to !== 0 ? this.layer(2, 0) : null;
    if (mid) used.push(mid);
    const lids = state.lids ?? [];
    const mouthLayers = mouths.map((m, i) => this.layer(3 + i, m.frame));
    used.push(...mouthLayers);
    const mo = state.mouth;
    for (let gy = 0; gy < gh; gy++) {
      const v = (gy + 0.5) / gh;
      // The top of the face runs ahead: 1 at the brows, 0 from the nose down.
      const upper = lead > 0 ? smooth((0.62 - v) / 0.24) : 0;
      const local = b ? smooth(Math.max(0, Math.min(1, amount * (1 + lead) - lead * (1 - upper)))) : 0;
      for (let gx = 0; gx < gw; gx++) {
        const i = gy * gw + gx;
        let rest = 1;
        if (mo && mouthLayers.length) {
          const ex = ((gx + 0.5) / gw - mo.x) / mo.rx;
          const ey = (v - mo.y) / mo.ry;
          const r = Math.sqrt(ex * ex + ey * ey);
          // Solid over the lips, fading out over the cheeks and chin.
          const mask = smooth((1.5 - r) / 1.05);
          for (let k = 0; k < mouthLayers.length; k++) {
            const s = mask * Math.min(1, (mouths[k] as { amount: number }).amount);
            (mouthLayers[k] as Layer).share[i] = s;
            (mouthLayers[k] as Layer).tex[i] = s;
            rest -= s;
          }
          if (rest < 0) rest = 0;
        } else for (const l of mouthLayers) { l.share[i] = 0; l.tex[i] = 0; }
        if (b) {
          a.share[i] = rest * (1 - local);
          b.share[i] = rest * local;
          // The eyes jump, the rest of the face changes over.
          let eye = 0;
          const u = (gx + 0.5) / gw;
          for (let k = 0; k < lids.length; k++) {
            const lid = lids[k] as Lid;
            const ex = (u - lid.x) / (lid.rx * 1.5);
            const ey = (v - (lid.top + lid.lash) / 2) / ((lid.lash - lid.top) * 1.6 + 0.02);
            const e = smooth((1.15 - Math.sqrt(ex * ex + ey * ey)) / 0.4);
            if (e > eye) eye = e;
          }
          const jump = smooth(Math.max(0, Math.min(1, (local - EYE_FROM) / (EYE_TO - EYE_FROM))));
          if (mid) {
            const out = smooth(Math.max(0, Math.min(1, (local - VIA_OUT[0]) / (VIA_OUT[1] - VIA_OUT[0]))));
            const into = smooth(Math.max(0, Math.min(1, (local - VIA_IN[0]) / (VIA_IN[1] - VIA_IN[0]))));
            const ta = (1 - out) * (1 - eye) + (1 - jump) * eye;
            const tb = into * (1 - eye) + jump * eye;
            a.tex[i] = rest * ta;
            b.tex[i] = rest * tb;
            mid.tex[i] = rest * Math.max(0, 1 - ta - tb);
            mid.share[i] = 0;
          } else {
            const t0 = smooth(Math.max(0, Math.min(1, (local - TEXTURE_FROM) / (TEXTURE_TO - TEXTURE_FROM))));
            const t = t0 + (jump - t0) * eye;
            a.tex[i] = rest * (1 - t);
            b.tex[i] = rest * t;
          }
        } else {
          a.share[i] = rest;
          a.tex[i] = rest;
        }
      }
    }

    // 2. Where each point of the neutral photo has moved to: by its share of each photo's flow.
    this.dx.fill(0);
    this.dy.fill(0);
    for (const l of used) {
      const f = flows[l.frame] as Float32Array;
      if (l.frame === 0) continue;
      for (let i = 0; i < n; i++) {
        const s = l.share[i] as number;
        if (s === 0) continue;
        this.dx[i] = (this.dx[i] as number) + s * (f[i * 2] as number);
        this.dy[i] = (this.dy[i] as number) + s * (f[i * 2 + 1] as number);
      }
    }

    // 3. The other way round, per grid point of the output: which neutral point is here now (a few rounds of "here
    //    minus the move of the point I think it is"), then where that point is in each photo.
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        const i = gy * gw + gx;
        let x = gx;
        let y = gy;
        // Damped, and enough rounds to settle where the move changes quickly from point to point (the jaw line of a
        // tilted head): three undamped rounds left swirls there.
        for (let k = 0; k < 10; k++) {
          const mx = this.at(this.dx, x, y) / cw;
          const my = this.at(this.dy, x, y) / ch;
          const step = k < 8 ? 0.7 : 1;
          x += (gx - mx - x) * step;
          y += (gy - my - y) * step;
        }
        this.nx[i] = x;
        this.ny[i] = y;
      }
    }
    for (const l of used) {
      const f = flows[l.frame] as Float32Array;
      for (let i = 0; i < n; i++) {
        const x = this.nx[i] as number;
        const y = this.ny[i] as number;
        // Grid position -> pixel position of the same point: the middle of grid cell g is pixel (g + 0.5) * cw - 0.5.
        l.sx[i] = (x + 0.5) * cw - 0.5 + (l.frame === 0 ? 0 : this.at(f, x, y, 2, 0));
        l.sy[i] = (y + 0.5) * ch - 0.5 + (l.frame === 0 ? 0 : this.at(f, x, y, 2, 1));
        l.sw[i] = this.at(l.tex, x, y);
      }
    }
    // The blink photo's own position of each output point (for the eyelids).
    const blink = Math.max(0, Math.min(1, state.blink ?? 0));
    const bf = state.blinkFrame ?? -1;
    const lidsOn = blink > 0.01 && lids.length > 0 && bf >= 0 && !!cells[bf];
    if (lidsOn) {
      const f = flows[bf] as Float32Array;
      for (let i = 0; i < n; i++) {
        const x = this.nx[i] as number;
        const y = this.ny[i] as number;
        this.bx[i] = (x + 0.5) * cw - 0.5 + this.at(f, x, y, 2, 0);
        this.by[i] = (y + 0.5) * ch - 0.5 + this.at(f, x, y, 2, 1);
      }
    }

    // 4. Every pixel: read each photo where this point is in it, and mix by the shares.
    let lidTop = h;
    let lidBottom = -1;
    if (lidsOn) {
      for (const l of lids) {
        lidTop = Math.min(lidTop, (l.top - (l.lash - l.top) * 2.2) * h - 14);
        lidBottom = Math.max(lidBottom, l.lash * h + 14);
      }
    }
    const blinkCell = lidsOn ? (cells[bf] as Uint8Array) : null;
    const shown = smooth(blink / 0.12);
    for (let py = 0; py < h; py++) {
      const gyf = (py + 0.5) / ch - 0.5;
      const gy0 = gyf < 0 ? 0 : gyf > gh - 1 ? gh - 1 : gyf;
      const y0 = Math.floor(gy0);
      const y1 = y0 + 1 < gh ? y0 + 1 : y0;
      const fy = gy0 - y0;
      const lidRow = lidsOn && py >= lidTop && py <= lidBottom;
      for (let px = 0; px < w; px++) {
        const gxf = (px + 0.5) / cw - 0.5;
        const gx0 = gxf < 0 ? 0 : gxf > gw - 1 ? gw - 1 : gxf;
        const x0 = Math.floor(gx0);
        const x1 = x0 + 1 < gw ? x0 + 1 : x0;
        const fx = gx0 - x0;
        const i00 = y0 * gw + x0;
        const i01 = y0 * gw + x1;
        const i10 = y1 * gw + x0;
        const i11 = y1 * gw + x1;
        const w00 = (1 - fx) * (1 - fy);
        const w01 = fx * (1 - fy);
        const w10 = (1 - fx) * fy;
        const w11 = fx * fy;
        let value = 0;
        let total = 0;
        for (let k = 0; k < used.length; k++) {
          const l = used[k] as Layer;
          const sw = l.sw;
          const share = (sw[i00] as number) * w00 + (sw[i01] as number) * w01 + (sw[i10] as number) * w10 + (sw[i11] as number) * w11;
          if (share < 0.002) continue;
          const sx = (l.sx[i00] as number) * w00 + (l.sx[i01] as number) * w01 + (l.sx[i10] as number) * w10 + (l.sx[i11] as number) * w11;
          const sy = (l.sy[i00] as number) * w00 + (l.sy[i01] as number) * w01 + (l.sy[i10] as number) * w10 + (l.sy[i11] as number) * w11;
          value += share * sample(cells[l.frame] as Uint8Array, w, h, sx, sy);
          total += share;
        }
        if (total > 0) value /= total;
        if (lidRow && blinkCell) {
          // The eyelid: the blink photo's lid slides down over the eye, its lashes leading, the skin above it
          // unfolding from the brow. `q` is this pixel's place in the blink photo.
          const qx = (this.bx[i00] as number) * w00 + (this.bx[i01] as number) * w01 + (this.bx[i10] as number) * w10 + (this.bx[i11] as number) * w11;
          const qy = (this.by[i00] as number) * w00 + (this.by[i01] as number) * w01 + (this.by[i10] as number) * w10 + (this.by[i11] as number) * w11;
          for (let k = 0; k < lids.length; k++) {
            const lid = lids[k] as Lid;
            const across = Math.abs(qx / w - lid.x) / (lid.rx * 1.45);
            if (across >= 1) continue;
            const top = lid.top * h;
            const lash = lid.lash * h;
            const brow = top - (lash - top) * 1.1;
            const edge = top + (lash - top) * blink;
            if (qy > edge + 1.5 || qy < brow - 6) continue;
            const from = qy <= brow ? qy : brow + ((qy - brow) * (lash - brow)) / Math.max(1, edge - brow);
            const alpha = shown * smooth((1 - across) / 0.3) * smooth((edge + 1.5 - qy) / 2.5) * smooth((qy - (brow - 6)) / 8);
            if (alpha > 0.003) value += (sample(blinkCell, w, h, qx, from) - value) * alpha;
          }
        }
        const o = py * w + px;
        if (rgba) {
          out[o * 4] = value;
          out[o * 4 + 1] = value;
          out[o * 4 + 2] = value;
          out[o * 4 + 3] = 255;
        } else out[o] = value;
      }
    }
  }
}

/** A photo's brightness at (x, y), between its pixels; the edge repeats outside. */
function sample(cell: Uint8Array, w: number, h: number, x: number, y: number): number {
  const cx = x < 0 ? 0 : x > w - 1 ? w - 1 : x;
  const cy = y < 0 ? 0 : y > h - 1 ? h - 1 : y;
  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 + 1 < w ? x0 + 1 : x0;
  const y1 = y0 + 1 < h ? y0 + 1 : y0;
  const fx = cx - x0;
  const fy = cy - y0;
  const a = cell[y0 * w + x0] as number;
  const b = cell[y0 * w + x1] as number;
  const c = cell[y1 * w + x0] as number;
  const d = cell[y1 * w + x1] as number;
  return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
}
