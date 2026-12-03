/** The microphone level bar. It follows a {@link LevelSource} by itself (no React state per frame). */
import { useEffect, useRef } from 'react';
import type { LevelSource } from './recorder';

const toneOf = (level: number): string => (level > 0.92 ? 'is-hot' : level > 0.35 ? 'is-good' : '');

/** `className`: the meter's class (`vs-meter` on the web, `sd-meter` on the desktop); it keeps `is-good` / `is-hot`. */
export function LevelMeter({ source, className = 'vs-meter', label = 'Microphone level' }: { source: LevelSource; className?: string; label?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const draw = (level: number) => {
      const pct = Math.round(level * 100);
      if (bar.current) bar.current.style.width = `${pct}%`;
      const el = box.current;
      if (!el) return;
      el.setAttribute('aria-valuenow', String(pct));
      el.classList.toggle('is-hot', toneOf(level) === 'is-hot');
      el.classList.toggle('is-good', toneOf(level) === 'is-good');
    };
    draw(source.get());
    return source.subscribe(draw);
  }, [source]);
  const level = source.get();
  const pct = Math.round(level * 100);
  return (
    <div ref={box} className={`${className} ${toneOf(level)}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <span ref={bar} style={{ width: `${pct}%` }} />
    </div>
  );
}
