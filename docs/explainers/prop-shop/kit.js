// A small kit for explainer scenes (scripts/explainer/README.md): everything on screen is computed from the time `t`
// that the renderer passes to `window.seek(t)`. Used by the Prop Shop and Share Slices scenes.
//
//   Kit.init({ duration, captions, marks, shots, onSeek })
//     captions: [{ at, text }]            the narration lines, shown as subtitles
//     marks:    { name: { x, y, w, h } }  where things are in the 1280 x 720 screenshots (shots/marks.js)
//     shots:    [{ img, from, to, cams: [{ t, on, zoom }], rings: [{ on, from, to, pad }], cursor: [{ t, on, click }] }]
//               `on` is a mark name, a box { x, y, w, h } or nothing (the whole picture)
//   Elements with data-in / data-out (seconds) fade and rise in and out; data-type="start,charsPerSecond" types its text.
(() => {
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const ease = (x) => { x = clamp(x); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; };
  const lerp = (a, b, p) => a + (b - a) * p;
  const FRAME = { w: 992, h: 558 };
  const SHOT = { w: 1280, h: 720 };

  function init(config) {
    const { duration, captions = [], marks = {}, shots = [], onSeek } = config;
    window.DURATION = duration;
    const stage = document.getElementById('stage');
    const frame = document.createElement('div');
    frame.className = 'frame';
    stage.appendChild(frame);
    const box = (on) => (typeof on === 'string' ? marks[on] : on) ?? { x: 0, y: 0, w: SHOT.w, h: SHOT.h };

    /** The camera for a box at a zoom: scale and offset of the 1280 x 720 picture inside the frame, kept inside it. */
    const camera = (cam) => {
      const b = box(cam.on);
      const s = (FRAME.w / SHOT.w) * (cam.zoom ?? 1);
      const x = clamp(FRAME.w / 2 - (b.x + b.w / 2) * s, FRAME.w - SHOT.w * s, 0);
      const y = clamp(FRAME.h / 2 - (b.y + b.h / 2) * s, FRAME.h - SHOT.h * s, 0);
      return { s, x, y };
    };

    const built = shots.map((shot) => {
      const el = document.createElement('div');
      el.className = 'shot';
      const cam = document.createElement('div');
      cam.className = 'cam';
      const img = document.createElement('img');
      img.src = shot.img;
      cam.appendChild(img);
      const rings = (shot.rings ?? []).map((ring) => {
        const b = box(ring.on);
        const pad = ring.pad ?? 8;
        const r = document.createElement('div');
        r.className = 'ring';
        Object.assign(r.style, { left: `${b.x - pad}px`, top: `${b.y - pad}px`, width: `${b.w + pad * 2}px`, height: `${b.h + pad * 2}px` });
        if (ring.label) {
          const tag = document.createElement('span');
          tag.textContent = ring.label;
          r.appendChild(tag);
        }
        cam.appendChild(r);
        return { el: r, ...ring };
      });
      let cursor = null;
      if (shot.cursor?.length) {
        cursor = document.createElement('div');
        cursor.className = 'cursor';
        cam.appendChild(cursor);
      }
      el.appendChild(cam);
      frame.appendChild(el);
      return { ...shot, el, cam, rings, cursorEl: cursor, cams: (shot.cams ?? [{ t: shot.from }]).map((c) => ({ t: c.t, ...camera(c) })) };
    });

    const timed = [...document.querySelectorAll('[data-in]')].map((el) => ({ el, from: Number(el.dataset.in), to: Number(el.dataset.out ?? 1e9), still: el.dataset.still !== undefined }));
    const typed = [...document.querySelectorAll('[data-type]')].map((el) => {
      const [start, cps] = el.dataset.type.split(',').map(Number);
      const text = el.textContent;
      return { el, start, cps, text };
    });
    const caption = document.getElementById('caption');
    const bar = document.getElementById('bar');
    const fade = (t, from, to, inS = 0.45, outS = 0.35) => ease((t - from) / inS) * (1 - ease((t - (to - outS)) / outS));

    window.seek = (t) => {
      for (const item of timed) {
        const a = fade(t, item.from, item.to);
        item.el.style.opacity = a.toFixed(3);
        if (!item.still) item.el.style.transform = `translateY(${((1 - ease((t - item.from) / 0.45)) * 16).toFixed(2)}px)`;
        item.el.style.visibility = a > 0.001 ? 'visible' : 'hidden';
      }
      for (const item of typed) {
        const n = Math.floor(clamp((t - item.start) * item.cps, 0, item.text.length));
        item.el.textContent = item.text.slice(0, n);
        item.el.dataset.caret = n < item.text.length && t >= item.start ? '1' : '0';
      }
      let frameAlpha = 0;
      for (const shot of built) {
        const a = fade(t, shot.from, shot.to, 0.5, 0.4);
        frameAlpha = Math.max(frameAlpha, a);
        shot.el.style.opacity = a.toFixed(3);
        shot.el.style.visibility = a > 0.001 ? 'visible' : 'hidden';
        if (a <= 0.001) continue;
        let i = 0;
        while (i < shot.cams.length - 1 && shot.cams[i + 1].t <= t) i += 1;
        const a0 = shot.cams[i];
        const a1 = shot.cams[Math.min(i + 1, shot.cams.length - 1)];
        // Arrive at each camera position a little before its time and rest there.
        const p = a1 === a0 ? 0 : ease((t - (a1.t - 1.1)) / 1.1);
        const from = i > 0 || t >= a0.t ? a0 : a0;
        shot.cam.style.transform = `translate(${lerp(from.x, a1.x, p).toFixed(2)}px, ${lerp(from.y, a1.y, p).toFixed(2)}px) scale(${lerp(from.s, a1.s, p).toFixed(4)})`;
        for (const ring of shot.rings) {
          const ra = fade(t, ring.from, ring.to, 0.3, 0.3);
          ring.el.style.opacity = ra.toFixed(3);
          ring.el.style.transform = `scale(${(1 + 0.025 * Math.sin((t - ring.from) * 5)).toFixed(4)})`;
        }
        if (shot.cursorEl) {
          const path = shot.cursor;
          let k = 0;
          while (k < path.length - 1 && path[k + 1].t <= t) k += 1;
          const c0 = path[k];
          const c1 = path[Math.min(k + 1, path.length - 1)];
          const q = c1 === c0 ? 0 : ease((t - (c1.t - 0.9)) / 0.9);
          const b0 = box(c0.on);
          const b1 = box(c1.on);
          const cx = lerp(b0.x + b0.w * 0.5, b1.x + b1.w * 0.5, q);
          const cy = lerp(b0.y + b0.h * 0.6, b1.y + b1.h * 0.6, q);
          const click = path.reduce((m, c) => (c.click && t >= c.t && t < c.t + 0.45 ? Math.max(m, 1 - (t - c.t) / 0.45) : m), 0);
          shot.cursorEl.style.transform = `translate(${cx.toFixed(1)}px, ${cy.toFixed(1)}px) scale(${(1 - click * 0.25).toFixed(3)})`;
          shot.cursorEl.style.opacity = t >= path[0].t - 0.3 ? '1' : '0';
          shot.cursorEl.dataset.click = click > 0 ? '1' : '0';
        }
      }
      frame.style.opacity = frameAlpha.toFixed(3);
      if (caption) {
        let line = null;
        for (const [i, c] of captions.entries()) {
          const end = c.until ?? (captions[i + 1]?.at ?? duration) - 0.25;
          if (t >= c.at && t < end) line = c;
        }
        caption.textContent = line ? line.text : '';
        caption.style.opacity = line ? '1' : '0';
      }
      if (bar) bar.style.width = `${(clamp(t / duration) * 100).toFixed(2)}%`;
      onSeek?.(t, { clamp, ease, lerp, fade });
    };
    window.seek(0);
  }

  window.Kit = { init, clamp, ease, lerp };
})();
