/**
 * A live character's face as ASCII art: `PhotoRig` blends the character's photos (expressions and mouth shapes) on a
 * hidden canvas every animation frame, and `AsciiPainter` turns that into characters. `level`
 * is read every frame (the loudness of the voice playing now), so the mouth follows the sound with no lag; mood
 * changes cross-fade within about 220 ms, and it is painted every screen frame. `still` draws one frame (the picker's previews).
 */
import { useEffect, useRef } from 'react';
import type { AsciiPalette } from '@moonpie/shared';
import { AsciiPainter } from '../ascii';
import { FACE_REGIONS } from './faces/regions';
import { PhotoRig, loadSprite } from './photo';
import type { Mood, Persona } from './personas';

export interface LiveFaceProps {
  persona: Persona;
  mood: Mood;
  /** Loudness of the voice now, 0..1 (called every frame). */
  level?: () => number;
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
/** Paint every screen frame; on a slow machine (painting takes longer than this) every other one. */
const SLOW_PAINT_MS = 9;

export function LiveFace({ persona, mood, level, columns = 140, palette, aspect = 0.82, still = false, className, label }: LiveFaceProps) {
  const target = useRef<HTMLCanvasElement>(null);
  const rig = useRef<PhotoRig | null>(null);
  const moodRef = useRef(mood);
  moodRef.current = mood;
  const levelRef = useRef(level);
  levelRef.current = level;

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
    let sprite: HTMLImageElement | null = null;
    let gone = false;
    const paint = (): void => {
      try {
        painter.paint(face, face.width, face.height, canvas, { palette: pal, columns, aspect, contrast: 1 });
      } catch {
        /* a frame that cannot be drawn: the next one will be */
      }
    };
    void loadSprite(persona.id)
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
    const frame = (now: number): void => {
      raf = requestAnimationFrame(frame);
      const dt = (now - last) / 1000;
      last = now;
      r.setMood(moodRef.current);
      r.step(dt, levelRef.current?.() ?? 0);
      if (!sprite) return;
      skip = cost > SLOW_PAINT_MS ? !skip : false;
      if (skip) return;
      const t0 = performance.now();
      r.draw(ctx, sprite, face.width, face.height);
      paint();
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
