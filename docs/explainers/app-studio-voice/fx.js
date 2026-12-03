// What the app explainer scenes share on top of kit.js (scripts/explainer/README.md). Everything is drawn from t.
//
//   <div class="shot" id="s1" data-shot="make" data-crop="0,80,700,420" style="left:40px; top:90px; width:760px">
//       A screenshot from shots/<name>.jpg, cropped to x,y,w,h of the screenshot (CSS pixels) and scaled to the width.
//       data-pan="12:80,15:400"   scrolls the crop's y between those seconds.
//       data-swap="make@14.5"     cross-fades to another screenshot of the same page at that second (several: a@1,b@2).
//   <div class="ring" data-on="s1:script" data-ring="12,15">     a gold ring around a mark of shots/coords.js
//   <div class="cursor" data-path="12:s1:script,13:s1:make">     the pointer travels between marks (or 12:640:300)
//   <span data-type="12,15" data-text="...">                     typed out between those seconds
//   <div data-grow="12,15">                                      width 0 to 100% (data-max for less)
//   <span data-count="12,15,0,100,0">                            a number counting from..to with decimals
//   <div data-show="12,15">                                      plain fade in at 12 and out at 15 (no rise)
window.fx = (function () {
  const { clamp, ease, prog, lerp, rand } = kit;
  const all = (sel) => [...document.querySelectorAll(sel)];
  const nums = (s) => s.split(',').map(Number);
  const shots = new Map();

  function setup() {
    const stars = document.getElementById('stars');
    for (let i = 0; stars && i < 70; i++) {
      const s = document.createElement('i');
      s.style.left = `${rand(i, 1) * 1280}px`;
      s.style.top = `${rand(i, 2) * 720}px`;
      s.style.opacity = String(0.15 + rand(i, 3) * 0.5);
      stars.appendChild(s);
    }
    for (const el of all('.shot[data-shot]')) {
      const names = [el.dataset.shot, ...(el.dataset.swap ? el.dataset.swap.split(',').map((x) => x.split('@')[0]) : [])];
      const at = el.dataset.swap ? el.dataset.swap.split(',').map((x) => Number(x.split('@')[1])) : [];
      const src = window.COORDS[el.dataset.shot];
      const crop = el.dataset.crop ? nums(el.dataset.crop) : [0, 0, src._w, src._h];
      const width = parseFloat(el.style.width);
      const scale = width / crop[2];
      el.style.height = `${crop[3] * scale}px`;
      const imgs = names.map((name, i) => {
        const img = document.createElement('img');
        img.src = `shots/${name}.jpg`;
        img.style.cssText = `position:absolute; left:${-crop[0] * scale}px; width:${window.COORDS[name]._w * scale}px; max-width:none; opacity:${i ? 0 : 1}`;
        el.appendChild(img);
        return img;
      });
      const pan = el.dataset.pan ? el.dataset.pan.split(',').map((x) => x.split(':').map(Number)) : null;
      shots.set(el.id, { el, crop, scale, imgs, at, pan, left: parseFloat(el.style.left), top: parseFloat(el.style.top), y: crop[1] });
    }
  }

  /** Where a mark of a screenshot is on the stage now: [x, y, w, h]. */
  function where(ref) {
    const [id, key] = ref.split(':');
    const s = shots.get(id);
    // "shot/key" reads the mark from another screenshot of the same page (a state the shot swaps to).
    const [name, mark] = key.includes('/') ? key.split('/') : [s.el.dataset.shot, key];
    const b = window.COORDS[name]?.[mark];
    if (!b) throw new Error(`no mark ${ref}`);
    return [s.left + (b[0] - s.crop[0]) * s.scale, s.top + (b[1] - s.y) * s.scale, b[2] * s.scale, b[3] * s.scale];
  }

  function point(t, spec) {
    const p = spec.split(':');
    if (p.length === 3 && !Number.isNaN(Number(p[1]))) return [Number(p[0]), Number(p[1]), Number(p[2])];
    const [x, y, w, h] = where(`${p[1]}:${p[2]}`);
    return [Number(p[0]), x + w * 0.5, y + h * 0.6];
  }

  function draw(t) {
    kit.base(t);
    for (const s of shots.values()) {
      if (s.pan) {
        let y = s.pan[0][1];
        for (let i = 1; i < s.pan.length; i++) y = lerp(y, s.pan[i][1], ease(prog(t, s.pan[i - 1][0], s.pan[i][0])));
        s.y = y;
      }
      s.imgs.forEach((img, i) => {
        img.style.top = `${-s.y * s.scale}px`;
        // Each picture fades in over the one before, which goes once the next one is fully there (it may be taller).
        const shown = i ? prog(t, s.at[i - 1], s.at[i - 1] + 0.35) : 1;
        const covered = i < s.imgs.length - 1 && t >= s.at[i] + 0.35;
        img.style.opacity = covered ? '0' : String(shown);
      });
    }
    for (const e of all('[data-ring]')) {
      const [a, b] = nums(e.dataset.ring);
      e.style.opacity = String(Math.min(prog(t, a, a + 0.3), 1 - prog(t, b, b + 0.3)));
      if (e.dataset.on) {
        const pad = Number(e.dataset.pad ?? 5);
        const [x, y, w, h] = where(e.dataset.on);
        e.style.left = `${x - pad}px`;
        e.style.top = `${y - pad}px`;
        e.style.width = `${w + pad * 2}px`;
        e.style.height = `${h + pad * 2}px`;
      }
    }
    for (const e of all('[data-show]')) {
      const [a, b] = nums(e.dataset.show);
      e.style.opacity = String(Math.min(prog(t, a, a + 0.35), b ? 1 - prog(t, b, b + 0.35) : 1));
    }
    for (const e of all('[data-type]')) {
      const [a, b] = nums(e.dataset.type);
      e.textContent = e.dataset.text.slice(0, Math.floor(prog(t, a, b) * e.dataset.text.length));
    }
    for (const e of all('[data-grow]')) {
      const [a, b] = nums(e.dataset.grow);
      e.style.width = `${ease(prog(t, a, b)) * Number(e.dataset.max ?? 100)}%`;
    }
    for (const e of all('[data-count]')) {
      const [a, b, from, to, dec] = nums(e.dataset.count);
      e.textContent = lerp(from, to, ease(prog(t, a, b))).toFixed(dec || 0);
    }
    for (const e of all('.cursor[data-path]')) {
      const pts = e.dataset.path.split(',').map((spec) => point(t, spec));
      let [, x, y] = pts[0];
      for (let i = 1; i < pts.length; i++) {
        const p = ease(prog(t, pts[i - 1][0], pts[i][0]));
        x = lerp(x, pts[i][1], p);
        y = lerp(y, pts[i][2], p);
      }
      e.style.left = `${x}px`;
      e.style.top = `${y}px`;
      const end = pts[pts.length - 1][0];
      e.style.opacity = String(Math.min(prog(t, pts[0][0] - 0.3, pts[0][0]), 1 - prog(t, end + 0.5, end + 0.8)));
    }
  }

  return { setup, draw, where, all };
})();
