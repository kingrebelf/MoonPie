// Shared by the five studio explainers (Images, 3D, Sound, Music, Video); each folder keeps its own copy.
// On top of kit.js (sections, data-at): attributes that are all computed from t, so any frame can be drawn alone.
//   <i class="ring" data-on="7" data-off="9">            a highlight shown between two seconds
//   <i class="ring" data-box="x,y,w,h" ...> inside .pan  placed in the screenshot's own pixels
//   <div class="pan" data-pan="a,b,y0,y1">               a tall screenshot scrolled from y0 to y1 (stage px) between a and b
//   <span data-type="a,b" data-text="...">               text typed between a and b
//   <div class="fill" data-fill="a,b">                   a bar filled between a and b
//   <div data-show="a,b">                                shown (no movement) between a and b
(function () {
  const { clamp, ease, prog, rand } = window.kit;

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

  function apply(t) {
    window.kit.base(t);
    for (const p of document.querySelectorAll('[data-pan]')) {
      const [a, b, y0, y1] = p.dataset.pan.split(',').map(Number);
      p.style.transform = `translateY(${y0 + (y1 - y0) * ease(prog(t, a, b))}px)`;
    }
    for (const r of document.querySelectorAll('.ring[data-on]')) {
      const a = Number(r.dataset.on);
      const b = Number(r.dataset.off);
      r.style.opacity = String(Math.min(prog(t, a, a + 0.3), 1 - prog(t, b, b + 0.3)));
      if (r.dataset.box) {
        const img = r.parentElement.querySelector('img');
        const k = img && img.naturalWidth ? img.clientWidth / img.naturalWidth : 0;
        const [x, y, w, h] = r.dataset.box.split(',').map(Number);
        r.style.left = `${x * k}px`;
        r.style.top = `${y * k}px`;
        r.style.width = `${w * k}px`;
        r.style.height = `${h * k}px`;
      }
    }
    for (const e of document.querySelectorAll('[data-type]')) {
      const [a, b] = e.dataset.type.split(',').map(Number);
      const text = e.dataset.text;
      const n = Math.floor(prog(t, a, b) * text.length);
      e.innerHTML = text.slice(0, n).replace(/\n/g, '<br>') + (t >= a && t < b + 0.6 ? '<i class="caret"></i>' : '');
    }
    for (const e of document.querySelectorAll('[data-fill]')) {
      const [a, b] = e.dataset.fill.split(',').map(Number);
      e.style.width = `${ease(prog(t, a, b)) * 100}%`;
    }
    for (const e of document.querySelectorAll('[data-show]')) {
      const [a, b] = e.dataset.show.split(',').map(Number);
      e.style.opacity = String(Math.min(prog(t, a, a + 0.4), 1 - prog(t, b, b + 0.4)));
    }
  }

  /** The worked example of the Images and 3D explainers: a tin toy robot. `view`: front, side or back. */
  function robot(view = 'front', { shadow = true } = {}) {
    const tin = '#9fb4cf';
    const dark = '#5d6f8c';
    const red = '#e2604a';
    const gold = '#f2bd6b';
    const ground = shadow ? '<ellipse cx="100" cy="226" rx="58" ry="8" fill="rgba(0,0,0,0.35)"/>' : '';
    if (view === 'side') {
      return `<svg viewBox="0 0 200 240">${ground}
        <rect x="97" y="18" width="5" height="26" fill="${dark}"/><circle cx="99.5" cy="16" r="7" fill="${red}"/>
        <rect x="72" y="42" width="56" height="54" rx="10" fill="${tin}"/><rect x="72" y="42" width="14" height="54" rx="7" fill="${dark}" opacity="0.35"/>
        <circle cx="122" cy="64" r="7" fill="${gold}"/><rect x="118" y="80" width="10" height="6" fill="${dark}"/>
        <rect x="92" y="96" width="16" height="8" fill="${dark}"/>
        <rect x="68" y="104" width="64" height="76" rx="10" fill="${tin}"/><rect x="68" y="104" width="16" height="76" rx="8" fill="${dark}" opacity="0.35"/>
        <rect x="118" y="116" width="14" height="36" rx="4" fill="${red}"/>
        <rect x="52" y="134" width="18" height="8" fill="${dark}"/><circle cx="44" cy="138" r="12" fill="none" stroke="${gold}" stroke-width="6"/>
        <rect x="90" y="110" width="22" height="50" rx="10" fill="${dark}"/><circle cx="101" cy="166" r="10" fill="${red}"/>
        <rect x="88" y="180" width="24" height="34" rx="6" fill="${dark}"/><rect x="84" y="208" width="42" height="14" rx="6" fill="${tin}"/>
      </svg>`;
    }
    const back = view === 'back';
    return `<svg viewBox="0 0 200 240">${ground}
      <rect x="97" y="18" width="5" height="26" fill="${dark}"/><circle cx="99.5" cy="16" r="7" fill="${red}"/>
      <rect x="56" y="42" width="88" height="54" rx="12" fill="${tin}"/>
      ${back
        ? `<rect x="70" y="54" width="60" height="30" rx="6" fill="none" stroke="${dark}" stroke-width="3"/><circle cx="64" cy="50" r="2.5" fill="${dark}"/><circle cx="136" cy="50" r="2.5" fill="${dark}"/><circle cx="64" cy="88" r="2.5" fill="${dark}"/><circle cx="136" cy="88" r="2.5" fill="${dark}"/>`
        : `<circle cx="80" cy="64" r="10" fill="#1a1838"/><circle cx="120" cy="64" r="10" fill="#1a1838"/><circle cx="80" cy="64" r="6" fill="${gold}"/><circle cx="120" cy="64" r="6" fill="${gold}"/><rect x="82" y="80" width="36" height="8" rx="3" fill="${dark}"/><path d="M90 80v8M100 80v8M110 80v8" stroke="${tin}" stroke-width="2"/>`}
      <rect x="88" y="96" width="24" height="8" fill="${dark}"/>
      <rect x="28" y="110" width="20" height="56" rx="9" fill="${dark}"/><rect x="152" y="110" width="20" height="56" rx="9" fill="${dark}"/>
      <circle cx="38" cy="172" r="10" fill="${red}"/><circle cx="162" cy="172" r="10" fill="${red}"/>
      <rect x="48" y="104" width="104" height="76" rx="12" fill="${tin}"/>
      ${back
        ? `<circle cx="100" cy="140" r="9" fill="${dark}"/><circle cx="100" cy="140" r="18" fill="none" stroke="${gold}" stroke-width="6"/><rect x="60" y="114" width="80" height="56" rx="6" fill="none" stroke="${dark}" stroke-width="2" opacity="0.6"/>`
        : `<rect x="62" y="116" width="76" height="36" rx="6" fill="${red}"/><circle cx="80" cy="134" r="10" fill="#1a1838"/><path d="M80 134l6-7" stroke="${gold}" stroke-width="3" stroke-linecap="round"/><rect x="100" y="126" width="30" height="5" rx="2" fill="#ffd9c9"/><rect x="100" y="137" width="20" height="5" rx="2" fill="#ffd9c9"/><circle cx="68" cy="166" r="4" fill="${gold}"/><circle cx="84" cy="166" r="4" fill="${dark}"/><circle cx="100" cy="166" r="4" fill="${dark}"/>`}
      <rect x="62" y="180" width="26" height="34" rx="6" fill="${dark}"/><rect x="112" y="180" width="26" height="34" rx="6" fill="${dark}"/>
      <rect x="54" y="208" width="40" height="14" rx="6" fill="${tin}"/><rect x="106" y="208" width="40" height="14" rx="6" fill="${tin}"/>
    </svg>`;
  }

  /** Fills `el` with n waveform bars; returns draw(level(i, n) -> 0..1, playedShare). */
  function bars(el, n = 48) {
    for (let i = 0; i < n; i++) el.appendChild(document.createElement('i'));
    return (level, played = 1) => {
      [...el.children].forEach((bar, i) => {
        bar.style.height = `${clamp(level(i, n), 0.04, 1) * 100}%`;
        bar.style.opacity = i / n <= played ? '1' : '0.4';
      });
    };
  }

  window.studio = { stars, apply, robot, bars };
})();
