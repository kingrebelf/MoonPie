/** Smart home scene: four answers light, shade and score a living room. */
import { AnimatePresence, motion } from 'motion/react';
import { Blinds, Lightbulb, Music2, Sun } from 'lucide-react';
import { choiceOf, missing, MissingNote, scoreOf, Why, yesOf, type DemoProps } from './common';

const NEEDS = ['scene', 'brightness', 'night', 'music'] as const;
const GLOW: Record<string, string> = { cosy: '#ffb34d', daylight: '#fff6d8', spooky: '#ff2a3a', party: '#c04dff', sleep: '#333' };
const SCENE_WORD: Record<string, string> = { cosy: 'Cosy warm', daylight: 'Daylight', spooky: 'Spooky red', party: 'Party colours', sleep: 'Off' };
const MUSIC_WORD: Record<string, string> = { none: 'Silence', calm: 'Soft and calm', upbeat: 'Upbeat party mix', spooky: 'Eerie soundscape', romantic: 'Slow love songs' };
const LEVEL = ['Off', 'Dim', 'Medium', 'Bright'];

export function RoomDemo({ answers }: DemoProps) {
  if (!answers) return <p className="dd-wait">Run it: the room follows the answers.</p>;
  const scene = choiceOf(answers, 'scene');
  const bright = scoreOf(answers, 'brightness');
  const night = yesOf(answers, 'night') ?? 0;
  const music = choiceOf(answers, 'music');
  const s = scene?.value ?? 'cosy';
  const glow = GLOW[s] ?? '#ffb34d';
  const b = s === 'sleep' ? 0 : bright?.frac ?? 0.5;
  const isNight = night >= 0.5;
  const party = s === 'party';
  const notes = music && music.value !== 'none';
  return (
    <div className="rm" data-testid="demo-room">
      <svg className="rm-scene" viewBox="0 0 560 300" role="img" aria-label={`Living room: ${SCENE_WORD[s]}, ${LEVEL[Math.round(b * 3)]}, blinds ${isNight ? 'closed' : 'open'}`}>
        <defs>
          <radialGradient id="rm-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor={glow} stopOpacity={0.85 * b + 0.05} />
            <stop offset="100%" stopColor={glow} stopOpacity="0" />
          </radialGradient>
          <linearGradient id="rm-sky" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={isNight ? '#0b1236' : '#5fb4ff'} />
            <stop offset="100%" stopColor={isNight ? '#2a2f6b' : '#cdeaff'} />
          </linearGradient>
        </defs>
        <rect width="560" height="300" fill="#2b2533" />
        <motion.rect width="560" height="220" animate={{ fill: s === 'daylight' ? '#e9e1d4' : '#3a3242' }} transition={{ duration: 0.6 }} />
        <rect y="220" width="560" height="80" fill="#4a3b2f" />
        {/* window */}
        <g transform="translate(60 40)">
          <rect width="150" height="120" rx="4" fill="url(#rm-sky)" />
          {isNight ? (
            <>
              <circle cx="110" cy="30" r="12" fill="#f3efd2" />
              {[[20, 20], [50, 45], [80, 15], [30, 70], [130, 80]].map(([x, y], i) => <circle key={i} cx={x} cy={y} r="1.4" fill="#fff" opacity=".8" />)}
            </>
          ) : (
            <circle cx="40" cy="35" r="16" fill="#ffd84a" />
          )}
          <motion.rect width="150" fill="#cbbfa9" animate={{ height: isNight ? 120 : 14 }} transition={{ type: 'spring', stiffness: 90, damping: 16 }} />
          {Array.from({ length: 12 }, (_v, i) => (
            <motion.line key={i} x1="0" x2="150" stroke="#a99c86" strokeWidth="1" animate={{ y1: isNight ? i * 10 + 5 : Math.min(i, 1) * 7 + 3, y2: isNight ? i * 10 + 5 : Math.min(i, 1) * 7 + 3, opacity: isNight || i < 2 ? 1 : 0 }} />
          ))}
          <rect width="150" height="120" rx="4" fill="none" stroke="#1d1922" strokeWidth="6" />
        </g>
        {/* sofa */}
        <g transform="translate(220 150)">
          <rect x="0" y="30" width="210" height="60" rx="14" fill="#6c4f7e" />
          <rect x="10" y="0" width="190" height="50" rx="14" fill="#7d5f90" />
          <rect x="-8" y="25" width="30" height="65" rx="10" fill="#5d4370" />
          <rect x="188" y="25" width="30" height="65" rx="10" fill="#5d4370" />
        </g>
        {/* lamp and its light */}
        <circle cx="490" cy="80" r="150" fill="url(#rm-glow)" />
        <g transform="translate(470 60)">
          <rect x="18" y="30" width="4" height="160" fill="#1f1a24" />
          <rect x="4" y="186" width="32" height="6" rx="3" fill="#1f1a24" />
          <path d="M0 30 L8 0 H32 L40 30 Z" fill={b > 0 ? glow : '#555'} opacity={0.5 + 0.5 * b} />
        </g>
        {party && (
          <g>
            {['#c04dff', '#2ad1ff', '#ff4d9a', '#ffd84a'].map((c, i) => (
              <motion.circle key={c} r="60" fill={c} opacity="0.18" animate={{ cx: [100 + i * 120, 160 + i * 90, 100 + i * 120], cy: [60, 140, 60] }} transition={{ repeat: Infinity, duration: 2 + i * 0.4 }} />
            ))}
          </g>
        )}
        {/* speaker and notes */}
        <g transform="translate(150 190)">
          <rect width="36" height="50" rx="6" fill="#1f1a24" />
          <circle cx="18" cy="16" r="7" fill="#3a3242" /><circle cx="18" cy="36" r="10" fill="#3a3242" />
        </g>
        <AnimatePresence>
          {notes && [0, 1, 2].map((i) => (
            <motion.g key={`${music!.value}${i}`} initial={{ opacity: 0, y: 0, x: 0 }} animate={{ opacity: [0, 1, 0], y: [0, -60, -95], x: [0, -8 + i * 8, 8 - i * 4] }} exit={{ opacity: 0 }}
              transition={{ repeat: Infinity, duration: music!.value === 'upbeat' ? 1.1 : 2.6, delay: i * 0.5 }}>
              <text x={160 + i * 14} y={186} fontSize="20" fill={music!.value === 'spooky' ? '#9cff9c' : music!.value === 'romantic' ? '#ff8fb8' : '#ffe08a'}>♪</text>
            </motion.g>
          ))}
        </AnimatePresence>
        {/* the room's darkness */}
        <motion.rect width="560" height="300" fill="#05030a" animate={{ opacity: (1 - b) * (isNight ? 0.78 : 0.35) }} transition={{ duration: 0.6 }} style={{ pointerEvents: 'none' }} />
        {s === 'spooky' && <motion.rect width="560" height="300" fill="#ff0022" animate={{ opacity: [0.04, 0.12, 0.04] }} transition={{ repeat: Infinity, duration: 2.4 }} />}
      </svg>
      <div className="rm-devices">
        <div className="rm-dev"><Lightbulb size={16} /><span><b>{SCENE_WORD[s]}</b><Why name="scene" value={s} p={scene?.p} /></span></div>
        <div className="rm-dev"><Sun size={16} /><span><b>{LEVEL[Math.round(b * 3)]}</b>{bright && <Why name="brightness" value={bright.score.toFixed(1)} />}</span></div>
        <div className="rm-dev"><Blinds size={16} /><span><b>Blinds {isNight ? 'closed' : 'open'}</b><Why name="night" value={isNight ? 'yes' : 'no'} p={night} /></span></div>
        <div className="rm-dev"><Music2 size={16} /><span><b>{MUSIC_WORD[music?.value ?? 'none']}</b><Why name="music" value={music?.value} p={music?.p} /></span></div>
      </div>
      <MissingNote names={missing(answers, NEEDS)} />
    </div>
  );
}
