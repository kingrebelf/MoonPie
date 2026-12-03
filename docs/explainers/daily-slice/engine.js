// A tiny timeline for explainer scenes (scripts/explainer/README.md). Nothing animates by itself: `window.seek(t)`
// draws the frame at second t from the data attributes below, so the renderer can step through it frame by frame.
//
//   .shot[data-from][data-to]            visible between the two times, cross-fading over 0.45 s
//   [data-at] (+ data-until)             rises in at that time (absolute seconds); fades out at data-until
//   .zoom[data-s0][data-s1][data-ox][data-oy]   scales from s0 to s1 around (ox%, oy%) over its shot
//   [data-grow="from,to"]                width goes 0% to 100% between the two times
//   [data-count="from,to,a,b,suffix"]    text counts from a to b
//   window.onSeek(t)                     anything else a scene wants to draw
(function () {
  const clamp = (x) => Math.max(0, Math.min(1, x));
  const ease = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const num = (el, name, fallback) => (el.dataset[name] === undefined ? fallback : Number(el.dataset[name]));
  const FADE = 0.45;

  window.seek = function (t) {
    for (const shot of document.querySelectorAll('.shot')) {
      const from = num(shot, 'from', 0);
      const to = num(shot, 'to', window.DURATION);
      const alpha = Math.min(from <= 0 ? 1 : clamp((t - from) / FADE + 0.0001), to >= window.DURATION ? 1 : clamp((to - t) / FADE));
      shot.style.opacity = t < from || t > to ? 0 : alpha;
      shot.style.visibility = t < from - 0.01 || t > to + 0.01 ? 'hidden' : 'visible';
      const p = clamp((t - from) / (to - from));
      for (const zoom of shot.querySelectorAll('.zoom')) {
        const s = num(zoom, 's0', 1) + (num(zoom, 's1', 1) - num(zoom, 's0', 1)) * ease(clamp((p - 0.12) / 0.6));
        zoom.style.transformOrigin = `${num(zoom, 'ox', 50)}% ${num(zoom, 'oy', 50)}%`;
        zoom.style.transform = `scale(${s})`;
      }
    }
    for (const el of document.querySelectorAll('[data-at]')) {
      const at = Number(el.dataset.at);
      const until = num(el, 'until', Infinity);
      const p = ease(clamp((t - at) / 0.5)) * clamp((until - t) / 0.35);
      el.style.opacity = p;
      el.style.translate = `0 ${(1 - ease(clamp((t - at) / 0.5))) * 16}px`;
    }
    for (const el of document.querySelectorAll('[data-grow]')) {
      const [from, to] = el.dataset.grow.split(',').map(Number);
      el.style.width = `${clamp((t - from) / (to - from)) * 100}%`;
    }
    for (const el of document.querySelectorAll('[data-count]')) {
      const [from, to, a, b, suffix] = el.dataset.count.split(',');
      const p = clamp((t - Number(from)) / (Number(to) - Number(from)));
      el.textContent = `${Math.round(Number(a) + (Number(b) - Number(a)) * p)}${suffix || ''}`;
    }
    if (typeof window.onSeek === 'function') window.onSeek(t, { clamp, ease });
  };
  window.addEventListener('DOMContentLoaded', () => window.seek(Number(new URLSearchParams(location.search).get('t') || 0)));
})();
