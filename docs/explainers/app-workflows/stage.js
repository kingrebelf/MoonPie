// The stage the app explainers of this set share (agents, fleets, schedules, workflows, api): an intro, a run of
// screenshots from the mock app with a camera that moves over them, and an outro. Built on engine.js, kept beside
// each scene so a folder is whole. The scene calls
//   stage({ duration, intro: { to, draw(t) }, shots: [...], outro: { from, draw(t) } })
// where a shot is { from, to, n, src, size, focus, ring, ringAt, caption, note }:
//   size    the picture's own pixels ([1920, 1350] unless given)
//   focus   the rectangle the camera settles on, or a list of { at: 0..1, rect } to move between
//   ring    a rectangle to highlight (from ringAt, 0..1 of the shot)
//   note    { at: 0..1, html }: a drawn callout over the picture, for something the mock app cannot show
// It starts only when every picture has loaded, so no frame is drawn with a picture missing.
(() => {
  const { shot, span, ease, $ } = window.kit;
  // A fixed sprinkle of stars (the same every frame).
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  $('#stars').innerHTML = Array.from({ length: 70 }, () => `<i style="left:${(rnd() * 1280).toFixed(0)}px;top:${(rnd() * 720).toFixed(0)}px;opacity:${(0.15 + rnd() * 0.5).toFixed(2)}"></i>`).join('');

  window.stage = ({ duration, intro, shots, outro }) => {
    const frame = $('#frame');
    const layers = shots.map((s) => {
      const layer = document.createElement('div');
      layer.className = 'layer';
      layer.innerHTML = `<img alt="" src="${s.src}"><div class="ring"></div>${s.note ? `<div class="note">${s.note.html}</div>` : ''}`;
      frame.append(layer);
      return layer;
    });
    const first = shots[0].from;
    const last = shots[shots.length - 1].to;
    const start = () => window.explainer({
      duration,
      parts: [
        { el: '#intro', from: 0, to: intro.to, draw: (_p, t) => intro.draw(t) },
        { el: '#shots', from: first, to: last, draw: (_p, _t, abs) => {
          const i = Math.max(0, shots.findIndex((x) => abs < x.to));
          const s = shots[i] ?? shots[shots.length - 1];
          const p = span(abs, s.from, s.to);
          // Each picture and its words fade in with the shot and out before the next.
          const fade = Math.min(ease(span(abs, s.from, s.from + 0.5)), 1 - ease(span(abs, s.to - 0.4, s.to)));
          layers.forEach((layer, k) => { layer.style.opacity = String(layer === layers[shots.indexOf(s)] ? fade : 0); layer.style.visibility = k === shots.indexOf(s) ? 'visible' : 'hidden'; });
          const layer = layers[shots.indexOf(s)];
          shot(layer, { src: s.src, size: s.size ?? [1920, 1350], focus: s.focus, p, ring: s.ring, ringAt: s.ringAt ?? 0.4 });
          const note = layer.querySelector('.note');
          if (note) { const q = ease(span(p, s.note.at, s.note.at + 0.1)); note.style.opacity = String(q); note.style.transform = `translateY(${(1 - q) * 16}px)`; }
          for (const id of ['#caption', '#step']) $(id).style.opacity = String(fade);
          $('#caption').innerHTML = s.caption;
          $('#step').textContent = s.n;
        } },
        { el: '#outro', from: outro.from, to: duration + 0.5, draw: (_p, t) => outro.draw(t) },
      ],
    });
    const pictures = [...frame.querySelectorAll('img')];
    Promise.all(pictures.map((img) => (img.complete ? null : new Promise((ok) => { img.onload = ok; img.onerror = ok; })))).then(start);
  };
})();
