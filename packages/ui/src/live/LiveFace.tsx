import { useEffect, useRef } from 'react';
import type { AsciiPalette } from '@moonpie/shared';
import { Portrait } from './portrait';
import { FACE_REGIONS } from './faces/regions';
import { MOOD_FRAME, PhotoRig, loadSprite } from './photo';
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
  /** The current expression is tied to playing speech. */
  speaking?: boolean;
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

export function LiveFace({ persona, mood, level, vowel, heard, attentive = false, speaking = false, nods = 0, columns = 140, palette, aspect = 0.82, still = false, className, label }: LiveFaceProps) {
  const target = useRef<HTMLCanvasElement>(null);
  const rig = useRef<PhotoRig | null>(null);
  const cues = useRef({ mood, level, vowel, heard, attentive, speaking });
  cues.current = { mood, level, vowel, heard, attentive, speaking };
  const nodded = useRef(nods);
  useEffect(() => {
    if (nods > nodded.current) rig.current?.nod();
    nodded.current = nods;
  }, [nods]);

  useEffect(() => {
    const canvas = target.current;
    if (!canvas) return;
    const face = new PhotoRig(FACE_REGIONS[persona.id]);
    rig.current = face;
    let gone = false;
    let raf = 0;
    void loadSprite(persona.id).then((sprite) => {
      if (gone) return;
      face.settle(cues.current.mood);
      const portrait = new Portrait(canvas, sprite, persona.id, columns, aspect, palette ?? persona.palette, still ? MOOD_FRAME[cues.current.mood] : -1);
      let last = performance.now();
      const frame = (now: number): void => {
        const cue = cues.current;
        face.setMood(cue.mood);
        const seconds = (now - last) / 1000;
        face.step(seconds, cue.level?.() ?? 0, {
          vowel: cue.vowel?.() ?? 0, heard: cue.heard?.() ?? 0, attentive: cue.attentive, speaking: cue.speaking,
        });
        last = now;
        portrait.draw(face, seconds);
        if (!still) raf = requestAnimationFrame(frame);
      };
      frame(last);
    }).catch((error: unknown) => {
      if (!gone) console.warn('Live portrait unavailable', error);
    });
    return () => {
      gone = true;
      rig.current = null;
      cancelAnimationFrame(raf);
    };
  }, [persona, palette, columns, aspect, still, still ? mood : null]);

  return <canvas ref={target} className={className} role="img" aria-label={label ?? `${persona.name}, ${mood}`} data-mood={mood} data-testid="live-face" />;
}
