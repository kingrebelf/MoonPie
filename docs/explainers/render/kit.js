// Small helpers shared by the Foley and Lyric Video explainer scenes (scripts/explainer/README.md).
// A scene is a 1280 x 720 stage of <section data-from data-to> shots. Elements with data-at fade and rise in at that
// second (data-until fades them out). Everything is computed from t in window.seek, so any frame can be drawn alone.
(function () {
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const ease = (x) => { x = clamp(x); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; };
  const prog = (t, a, b) => clamp((t - a) / (b - a));
  const lerp = (a, b, p) => a + (b - a) * p;
  /** A repeatable pseudo-random number for index i (rain drops, stars). */
  const rand = (i, salt = 1) => { const x = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453; return x - Math.floor(x); };

  function base(t) {
    for (const s of document.querySelectorAll('section[data-from]')) {
      const a = Number(s.dataset.from);
      const b = Number(s.dataset.to);
      const o = Math.min(prog(t, a, a + 0.5), 1 - prog(t, b - 0.4, b));
      s.style.opacity = String(ease(o));
      s.style.visibility = t >= a && t < b ? 'visible' : 'hidden';
    }
    for (const e of document.querySelectorAll('[data-at]')) {
      const a = Number(e.dataset.at);
      const until = e.dataset.until ? Number(e.dataset.until) : null;
      const inP = ease(prog(t, a, a + 0.45));
      e.style.opacity = String(inP * (until === null ? 1 : 1 - ease(prog(t, until, until + 0.3))));
      e.style.transform = `${e.dataset.tf || ''} translateY(${(1 - inP) * 18}px)`;
    }
    const cap = document.getElementById('cap');
    if (cap && window.NARRATION) {
      const line = [...window.NARRATION].reverse().find((n) => t >= n.at - 0.1);
      const next = line ? window.NARRATION[window.NARRATION.indexOf(line) + 1] : null;
      const end = line ? Math.min(line.at + line.text.split(/\s+/).length / 2.3 + 1.2, next ? next.at - 0.15 : Infinity) : 0;
      cap.textContent = line && t < end ? line.text : '';
      cap.style.opacity = line && t < end ? String(Math.min(prog(t, line.at - 0.1, line.at + 0.25), 1 - prog(t, end - 0.25, end))) : '0';
    }
    const bar = document.getElementById('progress');
    if (bar) bar.style.width = `${(t / window.DURATION) * 100}%`;
  }

  window.kit = { clamp, ease, prog, lerp, rand, base };
})();
