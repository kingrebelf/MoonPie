// A tiny timeline for explainer scenes (scripts/explainer/render.mjs): everything is computed from t, so any frame
// can be drawn on its own. The scene calls `explainer({ duration, parts })`; each part is `{ from, to, draw(p, t) }`
// with p running 0..1 across the part, and may use the helpers below. Kept beside each scene so a folder is whole.
(() => {
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const ease = (x) => { const c = clamp(x); return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2; };
  const lerp = (a, b, p) => a + (b - a) * p;
  /** 0..1 as t goes from a to b. */
  const span = (t, a, b) => clamp((t - a) / (b - a));
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  /** Fade and rise in from `at` (seconds), over `dur`. */
  function appear(el, t, at, dur = 0.6, rise = 18) {
    const p = ease(span(t, at, at + dur));
    el.style.opacity = String(p);
    el.style.transform = `translateY(${(1 - p) * rise}px)`;
  }

  /**
   * A screenshot in a window frame, zoomed so that a focus rectangle (in the picture's own pixels) fills the frame.
   * `focus` may be one rect or a list of `{ at: 0..1, rect }` to pan between; `ring` draws a highlight rectangle.
   */
  function shot(el, { src, size = [1920, 1080], focus, p, ring, ringAt = 0.35 }) {
    const img = el.querySelector('img');
    if (img.getAttribute('src') !== src) img.setAttribute('src', src);
    const W = el.clientWidth;
    const H = el.clientHeight;
    const full = [0, 0, size[0], size[1]];
    const stops = Array.isArray(focus[0]) || typeof focus[0] === 'object' ? focus : [{ at: 0, rect: full }, { at: 0.28, rect: focus }, { at: 1, rect: focus }];
    let a = stops[0];
    let b = stops[stops.length - 1];
    for (let i = 0; i < stops.length - 1; i += 1) if (p >= stops[i].at && p <= stops[i + 1].at) { a = stops[i]; b = stops[i + 1]; }
    const q = ease(span(p, a.at, b.at || 1));
    const r = a.rect.map((v, i) => lerp(v, b.rect[i], q));
    const scale = Math.min(W / r[2], H / r[3]);
    const x = (W - r[2] * scale) / 2 - r[0] * scale;
    const y = (H - r[3] * scale) / 2 - r[1] * scale;
    img.style.width = `${size[0]}px`;
    img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    const mark = el.querySelector('.ring');
    if (mark) {
      if (!ring) mark.style.opacity = '0';
      else {
        const show = ease(span(p, ringAt, ringAt + 0.12));
        mark.style.opacity = String(show * (0.75 + 0.25 * Math.sin(p * 40)));
        mark.style.left = `${x + ring[0] * scale - 6}px`;
        mark.style.top = `${y + ring[1] * scale - 6}px`;
        mark.style.width = `${ring[2] * scale + 12}px`;
        mark.style.height = `${ring[3] * scale + 12}px`;
      }
    }
  }

  window.explainer = ({ duration, parts, always }) => {
    window.DURATION = duration;
    window.seek = (t) => {
      for (const part of parts) {
        const on = t >= part.from - 0.4 && t < part.to + 0.4;
        const el = part.el ? $(part.el) : null;
        if (el) {
          // Parts cross-fade over 0.4 s.
          const fade = Math.min(ease(span(t, part.from - 0.2, part.from + 0.25)), 1 - ease(span(t, part.to - 0.25, part.to + 0.2)));
          el.style.opacity = String(on ? fade : 0);
          el.style.visibility = on && fade > 0.001 ? 'visible' : 'hidden';
        }
        if (on) part.draw(span(t, part.from, part.to), t - part.from, t);
      }
      if (always) always(t);
    };
    window.seek(0);
  };
  window.kit = { clamp, ease, lerp, span, appear, shot, $, $$ };
})();
