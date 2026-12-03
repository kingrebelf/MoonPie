// Writes packages/ui/src/motion/circuit.svg, the faint circuit-board tile behind the pages (NightSky). Deterministic:
// node scripts/build-circuit.mjs [seed] > ../../packages/ui/src/motion/circuit.svg   (the committed tile uses seed 47)
const S = 384, G = 16, N = S / G;
let seed = Number(process.argv[2] ?? 47);
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const used = new Set();
const key = (x, y) => `${x},${y}`;
const lines = [];
function cellsOf(pts) {
  const out = [];
  for (let i = 1; i < pts.length; i++) {
    let [x, y] = pts[i - 1]; const [tx, ty] = pts[i];
    const dx = Math.sign(tx - x), dy = Math.sign(ty - y);
    out.push([x, y]);
    while (x !== tx || y !== ty) { x += dx; y += dy; out.push([x, y]); }
  }
  return out;
}
function tryAdd(group) {
  const all = group.flatMap(cellsOf);
  for (const [x, y] of all) {
    if (x < 1 || y < 1 || x > N - 1 || y > N - 1) return false;
    for (const [a, b] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) if (used.has(key(x + a, y + b))) return false;
  }
  all.forEach(([x, y]) => used.add(key(x, y)));
  lines.push(...group);
  return true;
}
for (let tries = 0; tries < 2000 && lines.length < 34; tries++) {
  const k = 1 + Math.floor(rnd() * 4); // lines in the bus
  const L1 = 2 + Math.floor(rnd() * 5), D = 1 + Math.floor(rnd() * 4), L3 = 1 + Math.floor(rnd() * 5);
  const x0 = Math.floor(rnd() * N), y0 = Math.floor(rnd() * N);
  // Canonical bus: down, jog down-right, down. Then one of 8 orientations.
  const o = Math.floor(rnd() * 8);
  const tf = ([x, y]) => { let p = [x, y]; if (o & 1) p = [-p[0], p[1]]; if (o & 2) p = [p[0], -p[1]]; if (o & 4) p = [p[1], p[0]]; return [x0 + p[0], y0 + p[1]]; };
  const group = [];
  for (let i = 0; i < k; i++) {
    const a = [i, 0], b = [i, L1 + k - i], c = [i + D, L1 + k - i + D], d = [i + D, L1 + k + D + L3];
    group.push([a, b, c, d].map(tf));
  }
  tryAdd(group);
}
const P = (p) => `${p[0] * G} ${p[1] * G}`;
const path = lines.map((t) => `M${P(t[0])}` + t.slice(1).map((p) => `L${P(p)}`).join('')).join('');
const r = 2.4;
const pads = lines.flatMap((t) => [t[0], t[t.length - 1]]).map(([x, y]) => `M${x * G - r} ${y * G}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0-${2 * r} 0`).join('');
process.stdout.write(`<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}"><g fill="none" stroke="#000" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/><path d="${pads}"/></g></svg>\n`);
