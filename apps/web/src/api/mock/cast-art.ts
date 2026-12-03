/**
 * Pictures for the mock's Cast and Showrunner: small storybook drawings made from the words, so a character sheet
 * shows the same figure from four sides and a storyboard shows scenes, without an image model. Pure functions of
 * their arguments (the same words give the same picture).
 */
import type { CastSlot } from '@moonpie/shared';

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const pick = <T>(list: readonly T[], n: number): T => list[n % list.length] as T;
const has = (text: string, words: RegExp): boolean => words.test(text);

interface Palette { body: string; shade: string; trim: string; skin: string; bg1: string; bg2: string }

function palette(seed: number, robot: boolean): Palette {
  const hue = seed % 360;
  return robot
    ? { body: `hsl(${200 + (seed % 40)} 14% 68%)`, shade: `hsl(${200 + (seed % 40)} 16% 48%)`, trim: `hsl(${(hue + 30) % 60 + 20} 78% 58%)`, skin: '#ffd76a', bg1: `hsl(${(hue + 200) % 360} 42% 86%)`, bg2: `hsl(${(hue + 230) % 360} 46% 74%)` }
    : { body: `hsl(${hue} 52% 52%)`, shade: `hsl(${hue} 50% 38%)`, trim: `hsl(${(hue + 150) % 360} 60% 60%)`, skin: pick(['#f2c7a5', '#d9a47c', '#a9714b', '#7a4b30', '#f6d6bd'], seed >> 3), bg1: `hsl(${(hue + 180) % 360} 40% 88%)`, bg2: `hsl(${(hue + 200) % 360} 42% 76%)` };
}

/**
 * One view of a character: a toy-like figure whose colours, hat and build come from the words that describe it. The
 * four slots draw the same figure from the front (close), the side, behind and the front (whole body).
 */
export function characterSvg(look: string, slot: CastSlot, size = 512): string {
  const words = look.toLowerCase();
  const seed = hash(words || 'someone');
  const robot = has(words, /robot|tin|android|machine|metal/);
  const p = palette(seed, robot);
  const hat = has(words, /baker|chef|cook/) ? 'chef' : has(words, /captain|sailor|pirate/) ? 'cap' : has(words, /wizard|witch/) ? 'cone' : has(words, /hat|cap/) ? 'cap' : seed % 3 === 0 ? 'cap' : 'none';
  const tall = slot === 'portrait' || slot === 'side' ? 1 : 4 / 3;
  const w = size;
  const h = Math.round(size * tall);
  const close = slot === 'portrait' || slot === 'side';
  // The figure is drawn in a 200 x 300 box (head at the top) and placed: close views show head and shoulders.
  const scale = close ? w / 210 : h / 330;
  const tx = close ? w / 2 - 100 * scale : w / 2 - 100 * scale;
  const ty = close ? h * 0.2 : h * 0.06;
  const facing = slot === 'back' ? 'back' : slot === 'side' ? 'side' : 'front';
  const r = robot ? 10 : 46;
  const head = robot ? `<rect x="52" y="20" width="96" height="84" rx="${r}" fill="${p.body}" stroke="${p.shade}" stroke-width="4"/>` : `<ellipse cx="100" cy="64" rx="46" ry="48" fill="${p.skin}" stroke="${p.shade}" stroke-width="3"/>`;
  let face = '';
  if (facing === 'front') {
    face = robot
      ? `<circle cx="80" cy="58" r="11" fill="${p.skin}" stroke="${p.shade}" stroke-width="3"/><circle cx="120" cy="58" r="11" fill="${p.skin}" stroke="${p.shade}" stroke-width="3"/><rect x="76" y="82" width="48" height="8" rx="3" fill="${p.shade}"/>`
      : `<circle cx="82" cy="60" r="5" fill="#2a2233"/><circle cx="118" cy="60" r="5" fill="#2a2233"/><path d="M84 84 q16 ${seed % 2 ? 10 : -6} 32 0" fill="none" stroke="#2a2233" stroke-width="3" stroke-linecap="round"/>`;
  } else if (facing === 'side') {
    face = robot
      ? `<circle cx="124" cy="58" r="11" fill="${p.skin}" stroke="${p.shade}" stroke-width="3"/><rect x="118" y="82" width="30" height="8" rx="3" fill="${p.shade}"/><rect x="146" y="60" width="12" height="10" rx="2" fill="${p.shade}"/>`
      : `<circle cx="122" cy="60" r="5" fill="#2a2233"/><path d="M144 62 q14 6 2 16" fill="${p.skin}" stroke="${p.shade}" stroke-width="3"/><path d="M118 86 q12 6 22 0" fill="none" stroke="#2a2233" stroke-width="3" stroke-linecap="round"/>`;
  } else {
    face = robot ? `<rect x="70" y="40" width="60" height="40" rx="4" fill="none" stroke="${p.shade}" stroke-width="3"/><circle cx="100" cy="60" r="5" fill="${p.shade}"/>` : `<path d="M58 50 q42 -44 84 0 v30 q-42 26 -84 0z" fill="${p.shade}"/>`;
  }
  const hats: Record<string, string> = {
    chef: `<path d="M62 26 q-22 -34 14 -40 q24 -26 48 0 q36 6 14 40z" fill="#fffaf0" stroke="${p.shade}" stroke-width="3"/><rect x="62" y="20" width="76" height="14" rx="4" fill="#fffaf0" stroke="${p.shade}" stroke-width="3"/>`,
    cap: `<path d="M54 30 q46 -42 92 0z" fill="${p.trim}" stroke="${p.shade}" stroke-width="3"/><rect x="${facing === 'back' ? 60 : 96}" y="26" width="${facing === 'back' ? 80 : 64}" height="8" rx="4" fill="${p.shade}"/>`,
    cone: `<path d="M60 26 L100 -44 L140 26z" fill="${p.trim}" stroke="${p.shade}" stroke-width="3"/>`,
    none: robot ? `<line x1="100" y1="20" x2="100" y2="0" stroke="${p.shade}" stroke-width="4"/><circle cx="100" cy="-4" r="7" fill="${p.trim}"/>` : `<path d="M56 46 q44 -52 88 0 q-44 -18 -88 0z" fill="${p.shade}"/>`,
  };
  const torsoW = facing === 'side' ? 70 : 104;
  const torsoX = 100 - torsoW / 2;
  const torso = `<rect x="${torsoX}" y="112" width="${torsoW}" height="112" rx="${robot ? 10 : 26}" fill="${p.body}" stroke="${p.shade}" stroke-width="4"/>`;
  const apron = has(words, /baker|apron|chef/) && facing !== 'back' ? `<path d="M${torsoX + 14} 128 h${torsoW - 28} v84 q${-(torsoW - 28) / 2} 14 ${-(torsoW - 28)} 0z" fill="#fffaf0" opacity="0.92"/>` : '';
  const detail = facing === 'back'
    ? `<line x1="100" y1="124" x2="100" y2="214" stroke="${p.shade}" stroke-width="3" opacity="0.6"/>`
    : robot ? `<circle cx="${facing === 'side' ? 112 : 100}" cy="150" r="9" fill="${p.trim}" stroke="${p.shade}" stroke-width="3"/>` : `<circle cx="${facing === 'side' ? 112 : 100}" cy="146" r="4" fill="${p.trim}"/><circle cx="${facing === 'side' ? 112 : 100}" cy="168" r="4" fill="${p.trim}"/>`;
  const arms = facing === 'side'
    ? `<rect x="88" y="124" width="22" height="84" rx="10" fill="${p.shade}"/>`
    : `<rect x="${torsoX - 20}" y="120" width="22" height="86" rx="10" fill="${p.body}" stroke="${p.shade}" stroke-width="4"/><rect x="${torsoX + torsoW - 2}" y="120" width="22" height="86" rx="10" fill="${p.body}" stroke="${p.shade}" stroke-width="4"/>`;
  const legs = facing === 'side'
    ? `<rect x="86" y="222" width="28" height="66" rx="8" fill="${p.shade}"/><rect x="82" y="282" width="46" height="14" rx="6" fill="#2a2233"/>`
    : `<rect x="68" y="222" width="26" height="66" rx="8" fill="${p.shade}"/><rect x="106" y="222" width="26" height="66" rx="8" fill="${p.shade}"/><rect x="60" y="282" width="38" height="14" rx="6" fill="#2a2233"/><rect x="102" y="282" width="38" height="14" rx="6" fill="#2a2233"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    + `<defs><radialGradient id="g" cx="40%" cy="30%" r="90%"><stop offset="0" stop-color="${p.bg1}"/><stop offset="1" stop-color="${p.bg2}"/></radialGradient></defs>`
    + `<rect width="${w}" height="${h}" fill="url(#g)"/>`
    + `<ellipse cx="${w / 2}" cy="${close ? h * 1.02 : h * 0.95}" rx="${w * 0.34}" ry="${h * 0.04}" fill="#000" opacity="0.14"/>`
    + `<g transform="translate(${tx.toFixed(1)} ${ty.toFixed(1)}) scale(${scale.toFixed(3)})"><g transform="translate(0 44)">${legs}${torso}${apron}${detail}${arms}${head}${face}${hats[hat] as string}</g></g></svg>`;
}

/**
 * A storyboard picture: a storybook scene put together from what the prompt mentions (sea, lighthouse, boat, door,
 * moon, town, a figure), over a sky whose hour follows the words. `drift` (0 to 1) moves it a little, for "video".
 */
export function sceneSvg(prompt: string, seed: number, w: number, h: number, drift = 0): string {
  const words = prompt.toLowerCase();
  const s = hash(`${words}|${seed}`);
  const night = has(words, /night|moon|star|dark|sleep|midnight/);
  const dusk = !night && has(words, /dusk|evening|sunset|dawn|golden/);
  const sky = night ? ['#0d1030', '#27245c', '#4a3a7a'] : dusk ? ['#2b2a66', '#b0507a', '#ffb07a'] : ['#6fb7e8', '#bfe3f5', '#fdf3d6'];
  const indoor = has(words, /inside|kitchen|room|bakery|oven|indoors|workshop/);
  const sea = !indoor && (has(words, /sea|ocean|wave|boat|ship|harbour|harbor|lighthouse|shore|fog/) || s % 3 === 0);
  const horizon = h * (0.58 + (s % 9) / 100);
  const parts: string[] = [];
  parts.push(`<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${sky[0]}"/><stop offset="0.6" stop-color="${sky[1]}"/><stop offset="1" stop-color="${sky[2]}"/></linearGradient></defs>`);
  parts.push(`<rect width="${w}" height="${h}" fill="url(#sky)"/>`);
  if (indoor) {
    parts.push(`<rect width="${w}" height="${h}" fill="#3a2a2f"/><rect x="0" y="${h * 0.72}" width="${w}" height="${h * 0.28}" fill="#5a3f3a"/>`);
    parts.push(`<rect x="${w * 0.62}" y="${h * 0.14}" width="${w * 0.24}" height="${h * 0.3}" rx="8" fill="${night ? '#27245c' : '#bfe3f5'}" stroke="#2a2233" stroke-width="6"/>`);
    parts.push(`<rect x="${w * 0.08}" y="${h * 0.4}" width="${w * 0.3}" height="${h * 0.32}" rx="10" fill="#7a5a4a" stroke="#2a2233" stroke-width="5"/><rect x="${w * 0.13}" y="${h * 0.48}" width="${w * 0.2}" height="${h * 0.16}" rx="6" fill="#ffb347" opacity="0.9"/>`);
  } else {
    if (night || dusk || has(words, /moon|sun/)) {
      const mx = w * (0.18 + ((s >> 4) % 60) / 100) + drift * w * 0.02;
      const my = h * (0.16 + ((s >> 8) % 14) / 100);
      parts.push(`<circle cx="${mx}" cy="${my}" r="${h * 0.075}" fill="${night ? '#fff6d8' : '#ffe9a8'}" opacity="0.95"/>${night ? `<circle cx="${mx + h * 0.03}" cy="${my - h * 0.012}" r="${h * 0.062}" fill="${sky[0]}" opacity="0.55"/>` : ''}`);
    }
    if (night) for (let i = 0; i < 26; i += 1) parts.push(`<circle cx="${((s >> (i % 13)) * (i + 3) * 37) % w}" cy="${((s >> (i % 7)) * (i + 5) * 53) % Math.round(horizon * 0.8)}" r="${1 + (i % 3) * 0.6}" fill="#fff" opacity="${0.4 + (i % 5) * 0.12}"/>`);
    if (!sea) {
      parts.push(`<path d="M0 ${horizon} q${w * 0.25} ${-h * 0.2} ${w * 0.5} ${-h * 0.04} t${w * 0.5} ${-h * 0.03} V${h} H0z" fill="${night ? '#1c2a4a' : '#5f9b62'}"/>`);
      parts.push(`<path d="M0 ${horizon + h * 0.1} q${w * 0.3} ${-h * 0.1} ${w * 0.6} 0 t${w * 0.4} 0 V${h} H0z" fill="${night ? '#16203a' : '#4b8050'}"/>`);
    } else {
      parts.push(`<rect x="0" y="${horizon}" width="${w}" height="${h - horizon}" fill="${night ? '#16254d' : dusk ? '#3c4a86' : '#3f8fc4'}"/>`);
      for (let i = 0; i < 5; i += 1) parts.push(`<path d="M${-40 + drift * 40 + (i % 2) * 30} ${horizon + (i + 1) * (h - horizon) / 6} q20 -8 40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0 t40 0" fill="none" stroke="#fff" stroke-width="2" opacity="${0.12 + i * 0.03}"/>`);
    }
    if (has(words, /town|village|harbour|harbor|houses|street/)) {
      for (let i = 0; i < 7; i += 1) {
        const x = w * (0.04 + i * 0.07);
        const hh = h * (0.08 + ((s >> i) % 5) / 60);
        parts.push(`<rect x="${x}" y="${horizon - hh}" width="${w * 0.055}" height="${hh}" fill="${night ? '#0f1730' : '#6b5a6e'}"/><rect x="${x + w * 0.02}" y="${horizon - hh * 0.6}" width="${w * 0.014}" height="${hh * 0.2}" fill="#ffd76a" opacity="${night || dusk ? 0.9 : 0.3}"/>`);
      }
    }
    if (has(words, /lighthouse|lamp|beacon|tower/)) {
      const x = w * (0.66 + ((s >> 3) % 16) / 100);
      const top = horizon - h * 0.42;
      parts.push(`<path d="M${x - w * 0.09} ${horizon + h * 0.05} q${w * 0.09} ${-h * 0.09} ${w * 0.2} 0z" fill="${night ? '#0f1730' : '#4b4458'}"/>`);
      parts.push(`<path d="M${x - w * 0.028} ${horizon} L${x - w * 0.018} ${top} h${w * 0.036} L${x + w * 0.028} ${horizon}z" fill="#f4efe6" stroke="#2a2233" stroke-width="3"/>`);
      parts.push(`<rect x="${x - w * 0.02}" y="${top + h * 0.12}" width="${w * 0.04}" height="${h * 0.05}" fill="#c8453a"/><rect x="${x - w * 0.024}" y="${top + h * 0.26}" width="${w * 0.048}" height="${h * 0.05}" fill="#c8453a"/>`);
      parts.push(`<rect x="${x - w * 0.024}" y="${top - h * 0.05}" width="${w * 0.048}" height="${h * 0.05}" fill="#ffd76a" stroke="#2a2233" stroke-width="3"/><path d="M${x - w * 0.03} ${top - h * 0.05} L${x} ${top - h * 0.1} L${x + w * 0.03} ${top - h * 0.05}z" fill="#c8453a" stroke="#2a2233" stroke-width="3"/>`);
      if (night || dusk) parts.push(`<path d="M${x} ${top - h * 0.025} L${x - w * (0.5 - drift * 0.1)} ${top - h * 0.14} L${x - w * (0.5 - drift * 0.1)} ${top + h * 0.1}z" fill="#ffe9a8" opacity="0.22"/>`);
    }
    if (has(words, /boat|ship|sail|raft/)) {
      const x = w * (0.22 + ((s >> 5) % 20) / 100) + drift * w * 0.03;
      const y = horizon + h * 0.12;
      parts.push(`<path d="M${x - w * 0.06} ${y} h${w * 0.12} l${-w * 0.02} ${h * 0.04} h${-w * 0.08}z" fill="#7a4b30" stroke="#2a2233" stroke-width="3"/><line x1="${x}" y1="${y}" x2="${x}" y2="${y - h * 0.14}" stroke="#2a2233" stroke-width="3"/><path d="M${x} ${y - h * 0.14} L${x + w * 0.05} ${y - h * 0.02} H${x}z" fill="#fffaf0" stroke="#2a2233" stroke-width="2"/>`);
    }
    if (has(words, /fog|mist/)) for (let i = 0; i < 4; i += 1) parts.push(`<rect x="${-w * 0.1 + drift * w * 0.04 * (i + 1)}" y="${horizon - h * 0.12 + i * h * 0.07}" width="${w * 1.3}" height="${h * 0.06}" rx="${h * 0.03}" fill="#fff" opacity="0.16"/>`);
  }
  if (has(words, /door|knock/)) {
    const x = w * 0.44;
    parts.push(`<rect x="${x}" y="${h * 0.34}" width="${w * 0.14}" height="${h * 0.5}" rx="${w * 0.02}" fill="#7a4b30" stroke="#2a2233" stroke-width="4"/><circle cx="${x + w * 0.115}" cy="${h * 0.6}" r="${h * 0.012}" fill="#ffd76a"/>`);
  }
  if (has(words, /\b(robot|tin|keeper|captain|girl|boy|man|woman|figure|pip|biscuit|he|she)\b/)) {
    const robot = has(words, /\b(robot|tin|pip|biscuit)\b/);
    const x = w * (0.3 + ((s >> 6) % 14) / 100) + drift * w * 0.015;
    const base = indoor ? h * 0.86 : Math.min(h * 0.92, horizon + h * 0.22);
    const u = h * 0.07;
    const body = robot ? '#aab3bd' : `hsl(${s % 360} 52% 52%)`;
    parts.push(`<ellipse cx="${x}" cy="${base}" rx="${u * 0.9}" ry="${u * 0.18}" fill="#000" opacity="0.2"/>`);
    parts.push(`<rect x="${x - u * 0.55}" y="${base - u * 2.2}" width="${u * 1.1}" height="${u * 1.5}" rx="${robot ? u * 0.12 : u * 0.4}" fill="${body}" stroke="#2a2233" stroke-width="3"/>`);
    parts.push(robot ? `<rect x="${x - u * 0.5}" y="${base - u * 3.2}" width="${u}" height="${u * 0.9}" rx="${u * 0.1}" fill="${body}" stroke="#2a2233" stroke-width="3"/><circle cx="${x - u * 0.2}" cy="${base - u * 2.8}" r="${u * 0.12}" fill="#ffd76a"/><circle cx="${x + u * 0.2}" cy="${base - u * 2.8}" r="${u * 0.12}" fill="#ffd76a"/><line x1="${x}" y1="${base - u * 3.2}" x2="${x}" y2="${base - u * 3.6}" stroke="#2a2233" stroke-width="3"/><circle cx="${x}" cy="${base - u * 3.65}" r="${u * 0.1}" fill="#c8453a"/>`
      : `<circle cx="${x}" cy="${base - u * 2.7}" r="${u * 0.5}" fill="#f2c7a5" stroke="#2a2233" stroke-width="3"/>`);
    parts.push(`<rect x="${x - u * 0.4}" y="${base - u * 0.75}" width="${u * 0.3}" height="${u * 0.75}" fill="#4a4f5a"/><rect x="${x + u * 0.1}" y="${base - u * 0.75}" width="${u * 0.3}" height="${u * 0.75}" fill="#4a4f5a"/>`);
  }
  // A paper grain and a soft frame, so the pictures read as one storybook.
  parts.push(`<rect width="${w}" height="${h}" fill="#fff5dc" opacity="0.05"/><rect x="3" y="3" width="${w - 6}" height="${h - 6}" fill="none" stroke="#000" stroke-width="6" opacity="0.08"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join('')}</svg>`;
}

/** A "clip" of a shot for the mock: its scene with a slow push in (SMIL), standing in for a video. */
export function sceneClipSvg(prompt: string, seed: number, w: number, h: number, seconds: number): string {
  const still = sceneSvg(prompt, seed, w, h, 0.5);
  const inner = still.slice(still.indexOf('>') + 1, still.lastIndexOf('</svg>'));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><g>${inner}<animateTransform attributeName="transform" type="scale" values="1;1.08;1" dur="${Math.max(2, seconds * 2)}s" repeatCount="indefinite" additive="sum"/><animateTransform attributeName="transform" type="translate" values="0 0;${-w * 0.04} ${-h * 0.04};0 0" dur="${Math.max(2, seconds * 2)}s" repeatCount="indefinite" additive="sum"/></g></svg>`;
}
