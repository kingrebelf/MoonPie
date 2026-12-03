// The timeline of an app explainer (scripts/explainer/render.mjs): everything is computed from t, so any frame can be
// drawn on its own. A scene calls `series({ duration, tag, intro, shots, outro })`:
//   intro  { to, title, sub, chips: [[label, small], ...] }             the title card, until `to` seconds
//   shots  [{ from, to, step, src, start?, focus, pan?, ring?, ringAt?, caption }]
//          a screenshot in a window frame. It opens on `start` (a rectangle in the picture's own pixels; the top of the
//          page when left out), moves in on `focus`, and may move on to `pan` in its second half. `ring` is a rectangle
//          to circle, from `ringAt` (0..1 through the shot).
//   outro  { from, title, cards: [[icon, heading, text, code], ...], foot }   where to go next
// Rectangles usually come from img/rects.js, which the screenshot script writes. Kept beside each scene so a folder is
// whole; the same file is in every app-* explainer.
(() => {
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const ease = (x) => { const c = clamp(x); return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2; };
  const lerp = (a, b, p) => a + (b - a) * p;
  const span = (t, a, b) => clamp((t - a) / (b - a));
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const SIZE = [1920, 1080];
  const TOP = [0, 0, 1920, 857];

  /** A rectangle around one or more others, with padding, kept inside the picture. */
  function around(rects, pad = 40) {
    const list = Array.isArray(rects[0]) ? rects : [rects];
    const x0 = Math.max(0, Math.min(...list.map((r) => r[0])) - pad);
    const y0 = Math.max(0, Math.min(...list.map((r) => r[1])) - pad);
    const x1 = Math.min(SIZE[0], Math.max(...list.map((r) => r[0] + r[2])) + pad);
    const y1 = Math.min(SIZE[1], Math.max(...list.map((r) => r[1] + r[3])) + pad);
    return [x0, y0, x1 - x0, y1 - y0];
  }

  function appear(node, t, at, dur = 0.6, rise = 18) {
    const p = ease(span(t, at, at + dur));
    node.style.opacity = String(p);
    node.style.transform = `translateY(${(1 - p) * rise}px)`;
  }

  window.series = ({ duration, tag, intro, shots, outro }) => {
    const body = document.body;
    // A fixed sprinkle of stars (the same every frame).
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    body.append(el('div', 'stars', Array.from({ length: 70 }, () => `<i style="left:${(rnd() * 1280).toFixed(0)}px;top:${(rnd() * 720).toFixed(0)}px;opacity:${(0.15 + rnd() * 0.5).toFixed(2)}"></i>`).join('')));
    body.append(el('div', 'brand', '<b></b>Moon-Pie'), el('div', 'tag', tag));

    const introEl = el('section', 'part', `<div class="center"><h1>${intro.title}</h1><p class="sub">${intro.sub}</p><div class="chips">${intro.chips.map(([a, b], i) => `${i ? '<span class="arrow">→</span>' : ''}<div class="chip">${a}<small>${b}</small></div>`).join('')}</div></div>`);
    const shotsEl = el('section', 'part', '<div class="step"></div><div class="frame"></div><div class="caption"></div>');
    const outroEl = el('section', 'part', `<div class="center" style="top: 96px"><h2>${outro.title}</h2></div><div class="cards n${outro.cards.length}">${outro.cards.map(([ico, h, p, code]) => `<div class="card"><div class="ico">${ico}</div><h3>${h}</h3><p>${p}</p>${code ? `<code>${code}</code>` : ''}</div>`).join('')}</div><div class="foot">${outro.foot ?? ''}</div>`);
    body.append(introEl, shotsEl, outroEl);
    const frame = shotsEl.querySelector('.frame');
    const stepEl = shotsEl.querySelector('.step');
    const capEl = shotsEl.querySelector('.caption');
    const imgs = shots.map((s) => { const img = el('img'); img.src = s.src; img.alt = ''; frame.append(img); return img; });
    const ring = el('div', 'ring');
    frame.append(ring);
    const W = 1120;
    const H = 500;
    const first = shots[0].from;
    const last = shots[shots.length - 1].to;

    const part = (node, t, from, to) => {
      const fade = Math.min(ease(span(t, from - 0.2, from + 0.25)), 1 - ease(span(t, to - 0.25, to + 0.2)));
      node.style.opacity = String(fade);
      node.style.visibility = fade > 0.001 ? 'visible' : 'hidden';
    };

    window.DURATION = duration;
    window.seek = (t) => {
      part(introEl, t, -1, intro.to);
      part(shotsEl, t, first, last);
      part(outroEl, t, outro.from, duration + 2);
      introEl.querySelectorAll('.chips > *').forEach((node, i) => appear(node, t, 1.5 + i * 0.24, 0.5, 14));
      outroEl.querySelectorAll('.card').forEach((node, i) => appear(node, t, outro.from + 0.7 + i * 0.7, 0.6, 24));
      appear(outroEl.querySelector('.foot'), t, outro.from + 0.9 + outro.cards.length * 0.7, 0.7, 14);

      const now = shots.find((s) => t < s.to) ?? shots[shots.length - 1];
      ring.style.opacity = '0';
      shots.forEach((s, i) => {
        const img = imgs[i];
        // Shots cross-fade over 0.5 s; each keeps moving a little so nothing is ever a still.
        const vis = Math.min(i === 0 ? 1 : ease(span(t, s.from - 0.25, s.from + 0.25)), i === shots.length - 1 ? 1 : 1 - ease(span(t, s.to - 0.25, s.to + 0.25)));
        img.style.opacity = String(vis);
        if (vis <= 0) return;
        const p = span(t, s.from, s.to);
        const a = s.start ?? TOP;
        const b = s.focus;
        const c = s.pan ?? s.focus;
        const q1 = ease(span(p, 0.04, 0.3));
        const q2 = ease(span(p, 0.52, 0.72));
        const r = a.map((v, k) => lerp(lerp(v, b[k], q1), c[k], q2));
        const scale = Math.min(W / r[2], H / r[3]) * (1 + 0.02 * p);
        let x = (W - r[2] * scale) / 2 - r[0] * scale;
        let y = (H - r[3] * scale) / 2 - r[1] * scale;
        // Keep the picture over the whole frame where it is large enough to.
        if (SIZE[0] * scale >= W) x = clamp(x, W - SIZE[0] * scale, 0);
        if (SIZE[1] * scale >= H) y = clamp(y, H - SIZE[1] * scale, 0);
        img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
        if (s === now && s.ring) {
          const at = s.ringAt ?? 0.36;
          const show = ease(span(p, at, at + 0.08)) * (1 - ease(span(p, (s.ringTo ?? 0.97) - 0.05, s.ringTo ?? 0.97)));
          ring.style.opacity = String(show * (0.8 + 0.2 * Math.sin(t * 5)));
          ring.style.left = `${x + s.ring[0] * scale - 7}px`;
          ring.style.top = `${y + s.ring[1] * scale - 7}px`;
          ring.style.width = `${s.ring[2] * scale + 14}px`;
          ring.style.height = `${s.ring[3] * scale + 14}px`;
        }
      });
      const fade = Math.min(ease(span(t, now.from + 0.1, now.from + 0.55)), 1 - ease(span(t, now.to - 0.4, now.to - 0.05)));
      capEl.style.opacity = String(fade);
      capEl.style.transform = `translateY(${(1 - ease(span(t, now.from + 0.1, now.from + 0.55))) * 10}px)`;
      capEl.innerHTML = now.caption;
      stepEl.style.opacity = String(fade);
      stepEl.textContent = now.step;
    };
    window.seek(0);
  };
  window.kit = { around, rect: (name) => { const r = window.RECTS?.[name]; if (!r) throw new Error(`no rectangle called ${name}`); return r; } };
})();
