/**
 * A live character's face as ASCII art: `FaceRig` draws the shaded face on a hidden canvas every animation frame,
 * `AsciiPainter` turns it into characters about 30 times a second. `level` is read every frame (the loudness of the
 * voice playing now), so the mouth follows the sound with no lag; `mood` changes ease in within about 80 ms.
 * `still` draws one frame (the picker's previews).
 */
import { useEffect, useRef } from 'react';
import type { AsciiPalette } from '@moonpie/shared';
import { AsciiPainter } from '../ascii';
import { FaceRig } from './face';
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
const ASCII_MS = 33;

export function LiveFace({ persona, mood, level, columns = 120, palette, aspect = 0.82, still = false, className, label }: LiveFaceProps) {
  const target = useRef<HTMLCanvasElement>(null);
  const rig = useRef<FaceRig | null>(null);
  const moodRef = useRef(mood);
  moodRef.current = mood;
  const levelRef = useRef(level);
  levelRef.current = level;

  useEffect(() => {
    rig.current = new FaceRig(persona.face);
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
    const r = (rig.current ??= new FaceRig(persona.face));
    const pal = palette ?? persona.palette;
    const paint = (): void => {
      try {
        painter.paint(face, face.width, face.height, canvas, { palette: pal, columns, aspect, contrast: 2 });
      } catch {
        /* a frame that cannot be drawn: the next one will be */
      }
    };
    if (still) {
      r.setMood(mood);
      // Settle the pose, eyes open, then one picture.
      for (let i = 0; i < 40; i++) r.step(0.05, 0);
      r.draw(ctx, face.width, face.height);
      paint();
      return;
    }
    let raf = 0;
    let last = performance.now();
    let lastPaint = 0;
    const frame = (now: number): void => {
      raf = requestAnimationFrame(frame);
      const dt = (now - last) / 1000;
      last = now;
      r.setMood(moodRef.current);
      r.step(dt, levelRef.current?.() ?? 0);
      if (now - lastPaint < ASCII_MS) return;
      lastPaint = now;
      r.draw(ctx, face.width, face.height);
      paint();
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
    // `mood` is read through a ref while moving; a still face redraws when it changes.
  }, [persona, palette, columns, aspect, still, still ? mood : null]);

  return <canvas ref={target} className={className} role="img" aria-label={label ?? `${persona.name}, ${mood}`} data-mood={mood} data-testid="live-face" />;
}
