/**
 * A live character's face as ASCII art: `PhotoRig` morphs between the character's photos (expressions and mouth shapes) on a
 * hidden canvas every animation frame, and `AsciiPainter` turns that into characters. `level`
 * is read every frame (the loudness of the voice playing now), so the mouth follows the sound with no lag; mood
 * changes morph over about 0.4 s, and it is painted every screen frame. `still` draws one frame (the picker's previews).
 */
import { useEffect, useRef } from 'react';
import type { AsciiPalette } from '@moonpie/shared';
import { AsciiPainter } from '../ascii';
import { FACE_REGIONS } from './faces/regions';
import type { FaceData } from './morph';
import { PhotoRig, loadFace } from './photo';
import type { Mood, Persona } from './personas';

export interface LiveFaceProps {
  persona: Persona;
  mood: Mood;
  /** Loudness of the voice now, 0..1 (called every frame). */
  level?: () => number;
  /** The mouth shape the voice suggests now (1 mid, 2 "ee", 3 "oo", 0 unknown; called every frame). */
  vowel?: () => number;
  /** How loud the user is now, 0..1 (called every frame). */
  heard?: (() => number) | undefined;
  /** The user is talking: the face leans in. */
  attentive?: boolean;
  /** Goes up by one for each nod. */
  nods?: number;
  /** Characters across (detail). */
  columns?: number;
  palette?: AsciiPalette;
  /** Width / height of the drawing. */
  aspect?: number;
  still?: boolean;
  className?: string;
  label?: string;
}

const FACE_W = 360;
/** A character that changes melts into the next over about this long (seconds) instead of popping. */
const DISSOLVE = 0.04;
/** A character stays unless another fits better by this much: slow head movement does not make the face flicker. */
const STEADY = 0.05;

export function LiveFace({ persona, mood, level, vowel, heard, attentive = false, nods = 0, columns = 140, palette, aspect = 0.82, still = false, className, label }: LiveFaceProps) {
  const target = useRef<HTMLCanvasElement>(null);
  const rig = useRef<PhotoRig | null>(null);
  const moodRef = useRef(mood);
  moodRef.current = mood;
  const levelRef = useRef(level);
  levelRef.current = level;
  const cueRef = useRef({ vowel, heard, attentive });
  cueRef.current = { vowel, heard, attentive };
  const nodded = useRef(nods);
  useEffect(() => {
    if (nods > nodded.current) rig.current?.nod();
    nodded.current = nods;
  }, [nods]);

  useEffect(() => {
    rig.current = new PhotoRig(FACE_REGIONS[persona.id]);
  }, [persona]);

  useEffect(() => {
    const canvas = target.current;
    if (!canvas) return;
    const face = document.createElement('canvas');
    face.width = FACE_W;
    face.height = Math.round(FACE_W / aspect);
    const ctx = face.getContext('2d');
    if (!ctx) return;
    const painter = new AsciiPainter();
    const r = (rig.current ??= new PhotoRig(FACE_REGIONS[persona.id]));
    const pal = palette ?? persona.palette;
    let sprite: FaceData | null = null;
    let gone = false;
    const paint = (dissolve = 1): void => {
      try {
        painter.paint(face, face.width, face.height, canvas, { palette: pal, columns, aspect, contrast: 1, ...(still ? {} : { steady: STEADY, dissolve }) });
      } catch {
        /* a frame that cannot be drawn: the next one will be */
      }
    };
    void loadFace(persona.id)
      .then((img) => {
        sprite = img;
        if (gone || !still) return;
        r.settle(mood);
        r.step(0, 0);
        r.draw(ctx, img, face.width, face.height);
        paint();
      })
      .catch(() => undefined);
    if (still) {
      return () => {
        gone = true;
      };
    }
    let raf = 0;
    let last = performance.now();
    let skip = false;
    let cost = 0;
    let every = 16.7;
    let sincePaint = 0;
    const frame = (now: number): void => {
      raf = requestAnimationFrame(frame);
      const dt = (now - last) / 1000;
      last = now;
      if (dt > 0 && dt < 0.1) every = every * 0.9 + dt * 1000 * 0.1;
      const cue = cueRef.current;
      r.setMood(moodRef.current);
      r.step(dt, levelRef.current?.() ?? 0, { vowel: cue.vowel?.() ?? 0, heard: cue.heard?.() ?? 0, attentive: cue.attentive });
      sincePaint += dt;
      if (!sprite) return;
      // Paint every screen frame, whatever the screen's rate; only when painting does not fit in a frame, every other.
      skip = cost > every * 0.8 ? !skip : false;
      if (skip) return;
      const t0 = performance.now();
      r.draw(ctx, sprite, face.width, face.height);
      paint(1 - Math.exp(-sincePaint / DISSOLVE));
      sincePaint = 0;
      cost = cost * 0.8 + (performance.now() - t0) * 0.2;
    };
    raf = requestAnimationFrame(frame);
    return () => {
      gone = true;
      cancelAnimationFrame(raf);
    };
    // `mood` is read through a ref while moving; a still face redraws when it changes.
  }, [persona, palette, columns, aspect, still, still ? mood : null]);

  return <canvas ref={target} className={className} role="img" aria-label={label ?? `${persona.name}, ${mood}`} data-mood={mood} data-testid="live-face" />;
}
