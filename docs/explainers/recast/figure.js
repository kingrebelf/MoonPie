/*
 * A cartoon person drawn from joints, for the Recast explainer: the same joints draw the original actor, the pose
 * skeleton the model follows, and the new character. Everything is a function of time, so a frame can be drawn
 * for any t (scene.html) and the clip used in the app screenshots is the same drawing (make-assets.mjs).
 */
(function (root) {
  const TAU = Math.PI * 2;
  const mix = (a, b, k) => a + (b - a) * k;

  /** Joints of a person waving and talking, in a 400 x 400 box (feet near y = 372). */
  function joints(t) {
    const sway = Math.sin(t * 1.3) * 7;
    const bob = Math.sin(t * 2.6) * 2.5;
    const wave = Math.sin(t * 5.2);
    const raise = 0.5 + 0.5 * Math.sin(t * 0.9 - 0.6); // the right arm goes up and comes down again
    const cx = 200 + sway;
    const neck = [cx, 150 + bob];
    const head = [cx + sway * 0.25, 108 + bob];
    const rs = [cx - 44, 160 + bob];
    const ls = [cx + 44, 160 + bob];
    const re = [mix(rs[0] - 16, rs[0] - 46, raise), mix(rs[1] + 56, rs[1] - 22, raise)];
    const rw = [mix(re[0] + 6, re[0] - 10 + wave * 22, raise), mix(re[1] + 52, re[1] - 56, raise)];
    const le = [ls[0] + 18 + Math.sin(t * 1.7) * 4, ls[1] + 56];
    const lw = [le[0] - 8 + Math.sin(t * 1.7 + 1) * 10, le[1] + 50];
    const rh = [cx - 26, 262 + bob * 0.4];
    const lh = [cx + 26, 262 + bob * 0.4];
    const rk = [rh[0] - 4 - sway * 0.3, 318];
    const lk = [lh[0] + 4 - sway * 0.3, 318];
    const ra = [176, 372];
    const la = [226, 372];
    const mouth = 0.5 + 0.5 * Math.sin(t * 11) * Math.sin(t * 2.3 + 1); // talking
    return { head, neck, rs, ls, re, le, rw, lw, rh, lh, rk, lk, ra, la, mouth: Math.max(0, mouth), cx };
  }

  const line = (a, b, color, width) => `<line x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${b[0].toFixed(1)}" y2="${b[1].toFixed(1)}" stroke="${color}" stroke-width="${width}" stroke-linecap="round"/>`;
  const dot = (p, r, color) => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${r}" fill="${color}"/>`;
  const poly = (pts, color) => `<polygon points="${pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}" fill="${color}"/>`;

  const LOOKS = {
    // The person in the source video: a grey suit, no hair.
    original: { skin: '#e8b996', top: '#6f7a94', topDark: '#59637b', legs: '#3b4257', shoes: '#22263a', hair: null, coat: false },
    // The new character: red hair, a green raincoat.
    recast: { skin: '#f3c9a8', top: '#2f9d74', topDark: '#237a5a', legs: '#4a3f70', shoes: '#2a2140', hair: '#d9482b', coat: true },
  };

  /** The person as SVG markup (no <svg> element), for joints `j`. */
  function person(j, who) {
    const c = LOOKS[who];
    const out = [];
    // legs and shoes
    out.push(line(j.rh, j.rk, c.legs, 24), line(j.rk, j.ra, c.legs, 21), line(j.lh, j.lk, c.legs, 24), line(j.lk, j.la, c.legs, 21));
    out.push(`<ellipse cx="${j.ra[0] - 6}" cy="${j.ra[1] + 6}" rx="19" ry="9" fill="${c.shoes}"/>`, `<ellipse cx="${j.la[0] + 6}" cy="${j.la[1] + 6}" rx="19" ry="9" fill="${c.shoes}"/>`);
    // far arm, torso, near arm
    out.push(line(j.ls, j.le, c.topDark, 22), line(j.le, j.lw, c.topDark, 19), dot(j.lw, 11, c.skin));
    const hem = c.coat ? 34 : 8;
    out.push(poly([[j.rs[0] - 8, j.rs[1] - 8], [j.ls[0] + 8, j.ls[1] - 8], [j.lh[0] + 14 + (c.coat ? 10 : 0), j.lh[1] + hem], [j.rh[0] - 14 - (c.coat ? 10 : 0), j.rh[1] + hem]], c.top));
    if (c.coat) out.push(line([j.cx, j.neck[1] + 6], [j.cx, j.rh[1] + hem], c.topDark, 3), dot([j.cx, j.neck[1] + 40], 3.5, '#f2e9c9'), dot([j.cx, j.neck[1] + 74], 3.5, '#f2e9c9'));
    else out.push(poly([[j.cx - 9, j.neck[1] - 2], [j.cx + 9, j.neck[1] - 2], [j.cx, j.neck[1] + 34]], '#e9edf5'), poly([[j.cx - 4, j.neck[1] + 2], [j.cx + 4, j.neck[1] + 2], [j.cx + 3, j.neck[1] + 40], [j.cx, j.neck[1] + 46], [j.cx - 3, j.neck[1] + 40]], '#b9483f'));
    out.push(line(j.rs, j.re, c.top, 22), line(j.re, j.rw, c.top, 19), dot(j.rw, 11, c.skin));
    // neck and head
    out.push(line(j.neck, [j.head[0], j.head[1] + 26], c.skin, 16));
    if (c.hair) out.push(`<ellipse cx="${j.head[0]}" cy="${j.head[1] + 4}" rx="39" ry="42" fill="${c.hair}"/>`);
    out.push(`<ellipse cx="${j.head[0]}" cy="${j.head[1]}" rx="30" ry="34" fill="${c.skin}"/>`);
    if (c.hair) out.push(`<path d="M ${j.head[0] - 31} ${j.head[1] - 4} Q ${j.head[0] - 22} ${j.head[1] - 42} ${j.head[0] + 6} ${j.head[1] - 34} Q ${j.head[0] + 30} ${j.head[1] - 30} ${j.head[0] + 31} ${j.head[1] - 2} Q ${j.head[0] + 10} ${j.head[1] - 22} ${j.head[0] - 31} ${j.head[1] - 4} Z" fill="${c.hair}"/>`);
    else out.push(`<path d="M ${j.head[0] - 30} ${j.head[1] - 2} Q ${j.head[0] - 34} ${j.head[1] + 10} ${j.head[0] - 29} ${j.head[1] + 12}" stroke="#8b8fa3" stroke-width="5" fill="none" stroke-linecap="round"/><path d="M ${j.head[0] + 30} ${j.head[1] - 2} Q ${j.head[0] + 34} ${j.head[1] + 10} ${j.head[0] + 29} ${j.head[1] + 12}" stroke="#8b8fa3" stroke-width="5" fill="none" stroke-linecap="round"/>`);
    out.push(dot([j.head[0] - 11, j.head[1] - 3], 3.4, '#2a2140'), dot([j.head[0] + 11, j.head[1] - 3], 3.4, '#2a2140'));
    out.push(`<ellipse cx="${j.head[0]}" cy="${j.head[1] + 15}" rx="${7 + j.mouth * 2}" ry="${1.6 + j.mouth * 6}" fill="#7a2b33"/>`);
    return out.join('');
  }

  const BODY = [
    ['neck', 'rs', '#ff0000'], ['neck', 'ls', '#ff5500'], ['rs', 're', '#ffaa00'], ['re', 'rw', '#ffff00'], ['ls', 'le', '#aaff00'], ['le', 'lw', '#55ff00'],
    ['neck', 'rh', '#00ff00'], ['rh', 'rk', '#00ff55'], ['rk', 'ra', '#00ffaa'], ['neck', 'lh', '#00ffff'], ['lh', 'lk', '#00aaff'], ['lk', 'la', '#0055ff'], ['neck', 'head', '#0000ff'],
  ];

  /** The motion guide: the OpenPose-style skeleton of the same joints (body, a fan of hand bones, face dots). */
  function skeleton(j, opacity) {
    const out = [`<g opacity="${opacity === undefined ? 1 : opacity}">`];
    for (const [a, b, color] of BODY) out.push(line(j[a], j[b], color, 7));
    for (const key of ['neck', 'rs', 'ls', 're', 'le', 'rw', 'lw', 'rh', 'lh', 'rk', 'lk', 'ra', 'la']) out.push(dot(j[key], 5.5, '#ffffff'));
    for (const [wrist, elbow] of [['rw', 're'], ['lw', 'le']]) {
      const angle = Math.atan2(j[wrist][1] - j[elbow][1], j[wrist][0] - j[elbow][0]);
      for (let f = 0; f < 5; f += 1) {
        const a = angle + (f - 2) * 0.32;
        const tip = [j[wrist][0] + Math.cos(a) * 20, j[wrist][1] + Math.sin(a) * 20];
        out.push(line(j[wrist], tip, `hsl(${f * 62}, 100%, 60%)`, 2.6), dot(tip, 2.4, '#3355ff'));
      }
    }
    // face points: jaw, brows, eyes, nose, and a mouth that opens with the speech
    const h = j.head;
    for (let i = 0; i < 13; i += 1) {
      const a = Math.PI * (0.08 + (0.84 * i) / 12);
      out.push(dot([h[0] + Math.cos(a) * 29, h[1] + 4 + Math.sin(a) * 31], 1.9, '#ffffff'));
    }
    for (const side of [-1, 1]) {
      for (let i = 0; i < 4; i += 1) out.push(dot([h[0] + side * (6 + i * 4.5), h[1] - 12 - Math.sin((i / 3) * Math.PI) * 3], 1.8, '#ffffff'));
      for (let i = 0; i < 6; i += 1) out.push(dot([h[0] + side * 11 + Math.cos((i / 6) * TAU) * 4.5, h[1] - 3 + Math.sin((i / 6) * TAU) * 2.4], 1.6, '#ffffff'));
    }
    for (let i = 0; i < 4; i += 1) out.push(dot([h[0], h[1] - 4 + i * 4], 1.7, '#ffffff'));
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * TAU;
      out.push(dot([h[0] + Math.cos(a) * (7 + j.mouth * 2), h[1] + 15 + Math.sin(a) * (1.6 + j.mouth * 6)], 1.7, '#ffffff'));
    }
    out.push('</g>');
    return out.join('');
  }

  /** The room both versions share: wall, window, floor, a plant. `id` makes the gradient ids unique. */
  function room(id) {
    return `<defs><linearGradient id="wall${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2b2a5c"/><stop offset="1" stop-color="#3a2f66"/></linearGradient>`
      + `<linearGradient id="sky${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f6c98a"/><stop offset="1" stop-color="#e58aa0"/></linearGradient></defs>`
      + `<rect width="400" height="400" fill="url(#wall${id})"/>`
      + `<rect x="250" y="56" width="112" height="136" rx="6" fill="url(#sky${id})"/><rect x="250" y="56" width="112" height="136" rx="6" fill="none" stroke="#1d1b44" stroke-width="7"/><line x1="306" y1="56" x2="306" y2="192" stroke="#1d1b44" stroke-width="5"/><line x1="250" y1="124" x2="362" y2="124" stroke="#1d1b44" stroke-width="5"/>`
      + `<circle cx="282" cy="100" r="13" fill="#fff3d1" opacity="0.9"/>`
      + `<rect x="0" y="340" width="400" height="60" fill="#1b1a40"/><rect x="0" y="338" width="400" height="5" fill="#4b3f86"/>`
      + `<rect x="40" y="300" width="34" height="42" rx="5" fill="#b0683f"/><path d="M57 300 Q30 262 44 236 Q60 262 57 300 Z" fill="#3fa27a"/><path d="M57 300 Q84 266 74 238 Q56 262 57 300 Z" fill="#2f8763"/><path d="M57 302 Q52 268 58 246 Q64 270 57 302 Z" fill="#56c296"/>`;
  }

  /** One finished frame as a standalone SVG string: the room with the original person or the new character. */
  function frameSvg(t, who, size) {
    const j = joints(t);
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="${size || 400}" height="${size || 400}">${room('f')}${person(j, who)}</svg>`;
  }

  /** A portrait of the new character on a plain background (the reference picture). */
  function portraitSvg(size) {
    const j = joints(1.2);
    j.mouth = 0.15;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="40 30 320 370" width="${size || 320}" height="${Math.round(((size || 320) * 370) / 320)}"><rect x="40" y="30" width="320" height="370" fill="#f1ecdf"/>${person(j, 'recast')}</svg>`;
  }

  root.RecastFigure = { joints, person, skeleton, room, frameSvg, portraitSvg, LOOKS };
})(typeof window !== 'undefined' ? window : globalThis);
