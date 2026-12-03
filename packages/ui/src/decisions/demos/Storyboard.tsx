/** Storyboard a script: a line of screenplay becomes a framed, lit comic panel; each run adds a panel to the strip. */
import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import clsx from 'clsx';
import { choiceOf, missing, MissingNote, Why, yesOf, type Answers, type DemoProps } from './common';

const NEEDS = ['shot', 'mood', 'lighting', 'sound'] as const;
const SKY: Record<string, [string, string]> = { night: ['#070b24', '#1b2350'], day: ['#6cc0ff', '#dff3ff'], alarm: ['#2a0006', '#5a0610'], sunset: ['#ff9a5a', '#5b2a6b'] };
const SHOT_WORD: Record<string, string> = { wide: 'Wide shot', medium: 'Medium shot', close_up: 'Close-up', low_angle: 'Low angle' };

/** The slug line, the speaker and the line, read from the script with plain text rules. */
export function scriptParts(text: string): { slug: string; speaker: string | null; line: string | null } {
  const slug = /^((?:INT|EXT)\.[^.]+)\./.exec(text)?.[1] ?? '';
  const m = /([A-Z]{2,})(?:\s*\([^)]*\))?:\s*"([^"]+)"/.exec(text);
  return { slug, speaker: m?.[1] ?? null, line: m?.[2] ?? null };
}

function sfxWord(text: string): string {
  if (/alarm|siren/i.test(text)) return 'WEE-OO!';
  if (/explo|blast|bomb/i.test(text)) return 'KA-BOOM!';
  if (/crash|smash/i.test(text)) return 'CRASH!';
  return 'BANG!';
}

function Figure({ x, y, s, flip, tone }: { x: number; y: number; s: number; flip?: boolean; tone: string }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${flip ? -s : s} ${s})`} fill={tone}>
      <circle cx="0" cy="-62" r="16" />
      <path d="M-30 0 Q-30 -40 0 -42 Q30 -40 30 0 Z" />
    </g>
  );
}

export function Panel({ answers, state, small }: { answers: Answers; state: string; small?: boolean }) {
  const shot = choiceOf(answers, 'shot')?.value ?? 'medium';
  const mood = choiceOf(answers, 'mood')?.value ?? 'calm';
  const light = choiceOf(answers, 'lighting')?.value ?? 'day';
  const sound = (yesOf(answers, 'sound') ?? 0) >= 0.5;
  const { slug, speaker, line } = scriptParts(state);
  const [top, bottom] = SKY[light] ?? SKY.day!;
  const ink = light === 'day' ? '#1d2233' : '#05060c';
  const id = `sb${Math.abs([...state].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7))}${small ? 's' : ''}`;
  return (
    <svg viewBox="0 0 480 270" className={clsx('sb-panel', small && 'is-small')} role="img" aria-label={`${SHOT_WORD[shot]}, ${mood}, ${light} light`}>
      <defs>
        <linearGradient id={`${id}-sky`} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={top} /><stop offset="100%" stopColor={bottom} /></linearGradient>
        <radialGradient id={`${id}-vig`} cx="50%" cy="50%" r="70%"><stop offset="55%" stopColor="#000" stopOpacity="0" /><stop offset="100%" stopColor="#000" stopOpacity={mood === 'tense' || mood === 'sad' ? 0.75 : 0.35} /></radialGradient>
      </defs>
      <rect width="480" height="270" fill={`url(#${id}-sky)`} />
      {light === 'night' && [[40, 30], [120, 60], [300, 25], [420, 70], [380, 20], [200, 45]].map(([x, y], i) => <circle key={i} cx={x} cy={y} r="1.6" fill="#fff" opacity=".8" />)}
      {light === 'sunset' && <circle cx="380" cy="190" r="46" fill="#ffd27a" opacity=".85" />}
      {light === 'day' && shot === 'wide' && <circle cx="400" cy="50" r="24" fill="#fff6b0" />}
      {shot === 'wide' && (
        <g>
          <path d="M0 210 Q120 180 240 205 T480 200 V270 H0 Z" fill={ink} opacity=".85" />
          <Figure x={210} y={212} s={0.35} tone={ink} />
          <Figure x={240} y={212} s={0.32} tone={ink} flip />
        </g>
      )}
      {shot === 'medium' && (
        <g>
          <rect y="236" width="480" height="34" fill={ink} opacity=".6" />
          <Figure x={150} y={290} s={2.1} tone={ink} />
          <Figure x={340} y={290} s={2} tone={ink} flip />
        </g>
      )}
      {shot === 'close_up' && <Figure x={300} y={360} s={4.3} tone={ink} />}
      {shot === 'low_angle' && (
        <g>
          {[-60, -20, 20, 60].map((a) => <line key={a} x1="240" y1="270" x2={240 + a * 6} y2="0" stroke="#fff" strokeOpacity=".12" strokeWidth="2" />)}
          <g transform="rotate(-6 240 270)"><path d="M168 270 L206 132 Q240 112 274 132 L312 270 Z" fill={ink} /><rect x="230" y="108" width="20" height="18" fill={ink} /><circle cx="240" cy="92" r="27" fill={ink} /></g>
        </g>
      )}
      {mood === 'action' && Array.from({ length: 14 }, (_v, i) => {
        const a = (i / 14) * Math.PI * 2;
        return <line key={i} x1={240 + Math.cos(a) * 150} y1={135 + Math.sin(a) * 110} x2={240 + Math.cos(a) * 320} y2={135 + Math.sin(a) * 260} stroke="#fff" strokeOpacity=".35" strokeWidth="3" />;
      })}
      {mood === 'sad' && <rect width="480" height="270" fill="#2b4d8f" opacity=".22" />}
      {mood === 'happy' && <rect width="480" height="270" fill="#ffcf6a" opacity=".14" />}
      {light === 'alarm' && <motion.rect width="480" height="270" fill="#ff0a1e" animate={{ opacity: [0.05, 0.3, 0.05] }} transition={{ repeat: Infinity, duration: 1.1 }} />}
      <rect width="480" height="270" fill={`url(#${id}-vig)`} />
      {slug && !small && (
        <g>
          <rect x="10" y="10" width={Math.min(300, slug.length * 7.6 + 16)} height="22" fill="#fffbe6" stroke="#111" strokeWidth="2" />
          <text x="18" y="26" fontSize="12" fontWeight="800" fill="#111" fontFamily="var(--mp-font-mono, monospace)">{slug}</text>
        </g>
      )}
      {line && !small && (
        <g>
          <path d={`M60 ${shot === 'close_up' ? 70 : 60} h${Math.min(300, line.length * 7 + 40)} v46 h-${Math.min(300, line.length * 7 + 40) - 60} l-16 18 l2 -18 h-${44} Z`} fill="#fff" stroke="#111" strokeWidth="2" />
          <text x="74" y={shot === 'close_up' ? 90 : 80} fontSize="11" fontWeight="800" fill="#555">{speaker}</text>
          <text x="74" y={shot === 'close_up' ? 106 : 96} fontSize="13" fontStyle="italic" fill="#111">{line.length > 40 ? `${line.slice(0, 40)}…` : line}</text>
        </g>
      )}
      {sound && (
        <motion.g initial={{ scale: 0.3, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: 'spring', stiffness: 300, damping: 12 }} style={{ transformOrigin: '390px 215px' }}>
          <path d="M390 170 l12 22 l26 -10 l-10 24 l26 10 l-26 10 l10 24 l-26 -10 l-12 22 l-12 -22 l-26 10 l10 -24 l-26 -10 l26 -10 l-10 -24 l26 10 Z" fill="#ffe04a" stroke="#111" strokeWidth="2" />
          <text x="390" y="222" textAnchor="middle" fontSize="15" fontWeight="900" fill="#d0151f" transform="rotate(-8 390 222)">{small ? '!' : sfxWord(state)}</text>
        </motion.g>
      )}
      <rect width="480" height="270" fill="none" stroke="#111" strokeWidth={small ? 6 : 5} />
    </svg>
  );
}

export function StoryboardDemo({ answers, state, stamp }: DemoProps) {
  const [strip, setStrip] = useState<{ answers: Answers; state: string; id: number }[]>([]);
  const seen = useRef(stamp);
  useEffect(() => {
    if (!answers || stamp === seen.current || missing(answers, NEEDS).length) return;
    seen.current = stamp;
    setStrip((s) => [...s.filter((p) => p.state !== state), { answers, state, id: stamp }].slice(-5));
  }, [stamp, answers, state]);
  if (!answers) return <p className="dd-wait">Run it: the panel is drawn from the answers.</p>;
  const shot = choiceOf(answers, 'shot');
  const mood = choiceOf(answers, 'mood');
  const light = choiceOf(answers, 'lighting');
  const sound = yesOf(answers, 'sound');
  return (
    <div className="sb" data-testid="demo-storyboard">
      <motion.div key={stamp} className="sb-main" initial={{ opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }}>
        <Panel answers={answers} state={state} />
      </motion.div>
      <div className="sb-whys">
        <Why name="shot" value={shot && SHOT_WORD[shot.value]} p={shot?.p} />
        <Why name="mood" value={mood?.value} p={mood?.p} />
        <Why name="lighting" value={light?.value} p={light?.p} />
        {sound !== null && <Why name="sound" value={sound >= 0.5 ? 'yes' : 'no'} p={sound} />}
      </div>
      {strip.length > 1 && (
        <div className="sb-strip" aria-label="Storyboard so far">
          {strip.map((p, i) => (
            <figure key={p.id}>
              <Panel answers={p.answers} state={p.state} small />
              <figcaption>{i + 1}. {scriptParts(p.state).slug || p.state.slice(0, 24)}</figcaption>
            </figure>
          ))}
        </div>
      )}
      <MissingNote names={missing(answers, NEEDS)} />
    </div>
  );
}
