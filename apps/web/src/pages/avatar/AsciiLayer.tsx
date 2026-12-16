/**
 * The avatar's ASCII feel: a canvas over the stage that redraws whatever face is showing (the still portrait, the
 * idle loop or the talking pictures) as photorealistic ASCII art, about 25 times a second while it moves.
 * The drawing itself is @moonpie/ui/ascii, the same rules and characters as the Image Studio's "ASCII art".
 */
import { useEffect, useRef, type RefObject } from 'react';
import { AsciiPainter } from '@moonpie/ui/ascii';
import type { AsciiLook } from './lib/settings';

/** The picture on top of the stage right now: the talking canvas, else the idle loop, else the portrait. */
function topLayer(media: HTMLElement): { el: CanvasImageSource; w: number; h: number; moving: boolean } | null {
  const talk = media.querySelector<HTMLCanvasElement>('canvas.av-stage__talk[data-on]');
  if (talk && talk.width > 0 && talk.height > 0) return { el: talk, w: talk.width, h: talk.height, moving: true };
  const idle = media.querySelector<HTMLVideoElement>('video.av-stage__idle--on');
  if (idle && idle.readyState >= 2 && idle.videoWidth > 0) return { el: idle, w: idle.videoWidth, h: idle.videoHeight, moving: !idle.paused };
  const poster = media.querySelector<HTMLImageElement>('img.av-stage__poster');
  if (poster && poster.complete && poster.naturalWidth > 0) return { el: poster, w: poster.naturalWidth, h: poster.naturalHeight, moving: false };
  return null;
}

const FRAME_MS = 33;

export function AsciiLayer({ look, media }: { look: AsciiLook; media: RefObject<HTMLDivElement | null> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { palette, columns } = look;
  useEffect(() => {
    const painter = new AsciiPainter();
    let raf = 0;
    let last = 0;
    let drawn: { el: CanvasImageSource; w: number; h: number; aspect: number } | null = null;
    const tick = (now: number): void => {
      raf = requestAnimationFrame(tick);
      if (now - last < FRAME_MS) return;
      const box = media.current;
      const target = canvas.current;
      if (!box || !target) return;
      const layer = topLayer(box);
      const aspect = box.clientWidth > 0 && box.clientHeight > 0 ? box.clientWidth / box.clientHeight : 1;
      if (!layer) {
        delete target.dataset['on'];
        drawn = null;
        return;
      }
      // A still picture is drawn once (again only when it or the stage's shape changes).
      if (!layer.moving && drawn && drawn.el === layer.el && drawn.w === layer.w && drawn.h === layer.h && Math.abs(drawn.aspect - aspect) < 0.005) return;
      last = now;
      try {
        painter.paint(layer.el, layer.w, layer.h, target, { palette, columns, aspect });
        target.dataset['on'] = '1';
        drawn = { el: layer.el, w: layer.w, h: layer.h, aspect };
      } catch {
        // A frame that cannot be read (a picture from elsewhere): try again on the next one.
        drawn = null;
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [media, palette, columns]);
  return <canvas ref={canvas} className="av-stage__ascii" aria-hidden data-testid="avatar-ascii" data-palette={palette} />;
}
