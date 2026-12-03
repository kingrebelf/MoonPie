// Small helpers shared by the app explainer scenes of Monitor, Incidents, Job queue, Chat and Memory
// (scripts/explainer/README.md; each folder has its own copy). The first part is the kit of the Foley and Lyric
// Video scenes; the second adds screenshots with a camera. Everything is computed from t in window.seek, so any
// frame can be drawn alone.
(function () {
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const ease = (x) => { x = clamp(x); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; };
  const prog = (t, a, b) => clamp((t - a) / (b - a));
  const lerp = (a, b, p) => a + (b - a) * p;
  /** A repeatable pseudo-random number for index i (stars). */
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
    // Marks and layers on screenshots: on from data-on to data-off, no movement.
    for (const e of document.querySelectorAll('[data-on]')) {
      const a = Number(e.dataset.on);
      const off = e.dataset.off ? Number(e.dataset.off) : null;
      e.style.opacity = String(prog(t, a, a + 0.3) * (off === null ? 1 : 1 - prog(t, off, off + 0.3)));
    }
    for (const h of document.querySelectorAll('.hero img')) h.style.transform = `scale(${1.02 + 0.07 * ease(prog(t, 0, 7))})`;
    const cap = document.getElementById('cap');
    if (cap && window.NARRATION) {
      const line = [...window.NARRATION].reverse().find((n) => t >= n.at - 0.1);
      const next = line ? window.NARRATION[window.NARRATION.indexOf(line) + 1] : null;
      const end = line ? Math.min(line.at + line.text.length / 15 + 1.0, next ? next.at - 0.15 : Infinity) : 0;
      cap.textContent = line && t < end ? line.text : '';
      cap.style.opacity = line && t < end ? String(Math.min(prog(t, line.at - 0.1, line.at + 0.25), 1 - prog(t, end - 0.25, end))) : '0';
    }
    const bar = document.getElementById('progress');
    if (bar) bar.style.width = `${(t / window.DURATION) * 100}%`;
  }

  function stars(n = 70) {
    const box = document.getElementById('stars');
    for (let i = 0; i < n; i++) {
      const s = document.createElement('i');
      s.style.left = `${rand(i, 1) * 1280}px`;
      s.style.top = `${rand(i, 2) * 720}px`;
      s.style.opacity = String(0.15 + rand(i, 3) * 0.5);
      box.appendChild(s);
    }
  }

  // ---- Screenshots with a camera ------------------------------------------------------------------------------
  // <div class="shot" data-img="shots/a.jpg" style="left; top; width; height"> (data-w: the screenshot's width in its
  // own pixels when it is not 1032) gets a "world": the screenshot at
  // the shot's width, more screenshots laid over it (<img data-src data-on>), rings (<i class="ring" data-r="a.key"
  // data-on data-off>) placed from shots/rects.js, and a cursor. kit.cam moves the world: a push in on one thing.
  const SHOT_W = 1032; // a screenshot's width in its own pixels (rects.js uses them)
  function shots() {
    for (const shot of document.querySelectorAll('.shot[data-img]')) {
      const w = shot.clientWidth;
      const s = w / Number(shot.dataset.w || SHOT_W);
      const world = document.createElement('div');
      world.className = 'world';
      world.style.width = `${w}px`;
      world.style.height = `${shot.clientHeight}px`;
      const img = document.createElement('img');
      img.src = shot.dataset.img;
      img.style.width = `${w}px`;
      world.appendChild(img);
      for (const child of [...shot.children]) {
        if (child.dataset.src) { child.src = child.dataset.src; child.style.width = `${w}px`; }
        if (child.dataset.r) {
          const r = rect(child.dataset.r);
          const pad = Number(child.dataset.pad ?? 4);
          child.style.cssText += `;position:absolute;left:${r[0] * s - pad}px;top:${r[1] * s - pad}px;width:${r[2] * s + pad * 2}px;height:${r[3] * s + pad * 2}px`;
        }
        world.appendChild(child);
      }
      shot.appendChild(world);
      shot.kit = { world, s, w, h: shot.clientHeight };
    }
  }
  /** A rect of rects.js ("shot.key", optionally "shot.key+dx,dy,dw,dh"), or "x,y,w,h" in screenshot pixels. */
  function rect(key) {
    if (/^[\d.,\s-]+$/.test(key)) return key.split(',').map(Number);
    const [name, adjust] = key.split('+');
    const r = (window.RECTS || {})[name];
    if (!r) throw new Error(`no rect ${name}`);
    const d = adjust ? adjust.split(',').map(Number) : [0, 0, 0, 0];
    return [r[0] + d[0], r[1] + d[1], r[2] + (d[2] || 0), r[3] + (d[3] || 0)];
  }
  /** Where the camera is for one key: { r: a rect (none = the whole shot), z: zoom (none = fit the rect) }. */
  function view(shot, key) {
    const { s, w, h } = shot.kit;
    if (!key || !key.r) return { x: 0, y: 0, z: 1 };
    const r = rect(key.r);
    const z = key.z ?? clamp(0.8 * Math.min(w / (r[2] * s), h / (r[3] * s)), 1, 2.1);
    const cx = (r[0] + r[2] / 2) * s;
    const cy = (r[1] + r[3] / 2) * s;
    return { x: clamp(w / 2 - cx * z, w - w * z, 0), y: clamp(h / 2 - cy * z, h - h * z, 0), z };
  }
  /** Move the camera of a shot through keys [{ at, r?, z? }]: each move takes `dur` seconds and ends at `at`. */
  function cam(id, t, keys, dur = 1.0) {
    const shot = document.getElementById(id);
    let v = view(shot, keys[0]);
    for (let i = 1; i < keys.length; i++) {
      const to = view(shot, keys[i]);
      const p = ease(prog(t, keys[i].at - dur, keys[i].at));
      v = { x: lerp(v.x, to.x, p), y: lerp(v.y, to.y, p), z: lerp(v.z, to.z, p) };
    }
    shot.kit.world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.z})`;
  }
  /** Move a cursor (an element inside the shot) through points [{ at, r, click? }] (rect centres), arriving at
   *  each `at`; shown from `from` until `until`. The element with id `<id>-click` pulses where a click lands. */
  function cursor(id, shotId, t, points, from, until) {
    const el = document.getElementById(id);
    const { s } = document.getElementById(shotId).kit;
    const at = (p) => { const r = rect(p.r); return [(r[0] + r[2] / 2) * s, (r[1] + r[3] / 2) * s]; };
    let pos = at(points[0]);
    for (let i = 1; i < points.length; i++) {
      const to = at(points[i]);
      const p = ease(prog(t, points[i].at - 0.8, points[i].at));
      pos = [lerp(pos[0], to[0], p), lerp(pos[1], to[1], p)];
    }
    el.style.left = `${pos[0]}px`;
    el.style.top = `${pos[1]}px`;
    el.style.opacity = String(Math.min(prog(t, from, from + 0.3), 1 - prog(t, until, until + 0.3)));
    const pulse = document.getElementById(`${id}-click`);
    if (pulse) {
      const hit = [...points].reverse().find((p) => p.click && t >= p.at);
      const k = hit ? prog(t, hit.at, hit.at + 0.5) : 1;
      const where = hit ? at(hit) : pos;
      pulse.style.left = `${where[0]}px`;
      pulse.style.top = `${where[1]}px`;
      pulse.style.opacity = String(hit && k < 1 ? 1 - k : 0);
      pulse.style.transform = `scale(${0.4 + k})`;
    }
  }

  window.kit = { clamp, ease, prog, lerp, rand, base, stars, shots, cam, cursor, rect };
})();
