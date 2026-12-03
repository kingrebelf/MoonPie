/** Virtual pet: whatever you do to Mochi becomes a feeling, an energy level and a kindness verdict; friendship adds up. */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Heart, Send } from 'lucide-react';
import { Button, Input } from '../../components/core';
import { choiceOf, missing, MissingNote, scoreOf, Why, yesOf, type DemoProps } from './common';

const NEEDS = ['feeling', 'energy', 'kind'] as const;
const LINE: Record<string, string> = { happy: 'Mochi purrs and wiggles.', scared: 'Mochi hides behind its tail.', angry: 'Mochi puffs up and growls!', sleepy: 'Mochi curls up and yawns.', hungry: 'Mochi stares at the food bowl.', curious: 'Mochi tilts its head.' };
const BODY: Record<string, string> = { happy: '#b9a2ff', scared: '#c9c6e6', angry: '#ff8f8f', sleepy: '#a7b4e8', hungry: '#ffc58f', curious: '#9fe0d0' };

function Face({ feeling }: { feeling: string }) {
  switch (feeling) {
    case 'happy':
      return <g><path d="M78 92 q8 -9 16 0 M126 92 q8 -9 16 0" className="pet-line" /><path d="M95 112 q15 14 30 0" className="pet-line" /><circle cx="72" cy="108" r="7" fill="#ff8fb8" opacity=".6" /><circle cx="148" cy="108" r="7" fill="#ff8fb8" opacity=".6" /></g>;
    case 'scared':
      return <g><circle cx="86" cy="92" r="11" fill="#fff" /><circle cx="134" cy="92" r="11" fill="#fff" /><circle cx="86" cy="93" r="3" fill="#222" /><circle cx="134" cy="93" r="3" fill="#222" /><path d="M96 120 q7 -6 14 0 q7 6 14 0" className="pet-line" /><path d="M156 70 q5 10 0 14 q-5 -4 0 -14" fill="#7cc8ff" /></g>;
    case 'angry':
      return <g><path d="M74 80 l22 8 M146 80 l-22 8" className="pet-line pet-thick" /><circle cx="86" cy="96" r="5" fill="#222" /><circle cx="134" cy="96" r="5" fill="#222" /><path d="M95 122 q15 -10 30 0" className="pet-line" /></g>;
    case 'sleepy':
      return <g><path d="M76 96 q10 6 20 0 M124 96 q10 6 20 0" className="pet-line" /><ellipse cx="110" cy="118" rx="6" ry="4" fill="#5a4a6a" /></g>;
    case 'hungry':
      return <g><circle cx="86" cy="92" r="9" fill="#fff" /><circle cx="134" cy="92" r="9" fill="#fff" /><circle cx="88" cy="90" r="4" fill="#222" /><circle cx="136" cy="90" r="4" fill="#222" /><ellipse cx="110" cy="120" rx="12" ry="9" fill="#5a3030" /><path d="M118 126 q2 10 -2 14" stroke="#7cc8ff" strokeWidth="3" fill="none" /></g>;
    default:
      return <g><circle cx="86" cy="92" r="10" fill="#fff" /><circle cx="136" cy="90" r="14" fill="#fff" /><circle cx="89" cy="92" r="4" fill="#222" /><circle cx="140" cy="90" r="6" fill="#222" /><path d="M100 118 h20" className="pet-line" /><text x="160" y="62" fontSize="26" fontWeight="800" fill="#ffe08a">?</text></g>;
  }
}

export function PetDemo({ answers, stamp, ask, busy }: DemoProps) {
  const [friendship, setFriendship] = useState(50);
  const [text, setText] = useState('');
  const seen = useRef(stamp);
  const feeling = choiceOf(answers, 'feeling');
  const energy = scoreOf(answers, 'energy');
  const kind = yesOf(answers, 'kind');
  useEffect(() => {
    if (stamp === seen.current || kind === null) return;
    seen.current = stamp;
    setFriendship((f) => Math.max(0, Math.min(100, Math.round(f + (kind - 0.5) * 40))));
  }, [stamp, kind]);
  const f = feeling?.value ?? 'curious';
  const e = energy ? Math.round(energy.score) : 1;
  const bounce = [2, 4, 10, 18][e] ?? 4;
  const speed = [3.2, 2, 0.9, 0.42][e] ?? 2;
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (text.trim()) void ask(text.trim());
    setText('');
  };
  return (
    <div className="pet" data-testid="demo-pet">
      <div className="pet-stage">
        <svg viewBox="0 0 220 190" className="pet-svg" role="img" aria-label={`Mochi feels ${f}`}>
          <ellipse cx="110" cy="176" rx="62" ry="8" fill="#000" opacity=".25" />
          <motion.g
            key={`${stamp}`}
            animate={f === 'scared' ? { x: [-2, 2, -2] } : { y: [0, -bounce, 0] }}
            transition={{ repeat: Infinity, duration: f === 'scared' ? 0.12 : speed, ease: 'easeInOut' }}
          >
            <path d="M52 70 L60 30 L84 58 Z M168 70 L160 30 L136 58 Z" fill={BODY[f]} />
            <motion.ellipse cx="110" cy="108" rx="66" ry="62" animate={{ fill: BODY[f] }} transition={{ duration: 0.4 }} />
            <ellipse cx="110" cy="132" rx="38" ry="26" fill="#fff" opacity=".22" />
            <Face feeling={f} />
          </motion.g>
          {f === 'sleepy' && [0, 1, 2].map((i) => (
            <motion.g key={i} animate={{ opacity: [0, 1, 0], x: [0, 12 + i * 6], y: [0, -30 - i * 10] }} transition={{ repeat: Infinity, duration: 2.4, delay: i * 0.8 }}>
              <text x={160} y={60} fontSize={14 + i * 4} fontWeight="800" fill="#cfd8ff">z</text>
            </motion.g>
          ))}
          {f === 'hungry' && <motion.g animate={{ y: [0, -4, 0] }} transition={{ repeat: Infinity, duration: 1.4 }}><circle cx="186" cy="40" r="18" fill="#fff" opacity=".9" /><circle cx="186" cy="40" r="10" fill="#c98a4b" /><circle cx="182" cy="37" r="1.6" fill="#5a3517" /><circle cx="189" cy="43" r="1.6" fill="#5a3517" /></motion.g>}
        </svg>
        <AnimatePresence>
          {(kind ?? 0) >= 0.5 && [0, 1, 2, 3].map((i) => (
            <motion.span key={`${stamp}-${i}`} className="pet-heart" style={{ left: `${30 + i * 13}%` }} initial={{ opacity: 0, y: 0 }} animate={{ opacity: [0, 1, 0], y: -90 }} exit={{ opacity: 0 }} transition={{ duration: 1.8, delay: i * 0.25 }}>
              <Heart size={18} fill="currentColor" />
            </motion.span>
          ))}
        </AnimatePresence>
      </div>
      <div className="pet-side">
        <h4>Mochi</h4>
        <AnimatePresence mode="wait">
          <motion.p key={`${stamp}${f}`} className="pet-line-text" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>{answers ? LINE[f] : 'Do something to Mochi.'}</motion.p>
        </AnimatePresence>
        <div className="pet-meter">
          <span>Friendship</span>
          <span className="pet-meter__track"><motion.span animate={{ width: `${friendship}%` }} transition={{ type: 'spring', stiffness: 120, damping: 20 }} /></span>
          <b>{friendship}</b>
        </div>
        {answers && (
          <div className="pet-whys">
            <Why name="feeling" value={feeling?.value} p={feeling?.p} />
            {energy && <Why name="energy" value={['asleep', 'calm', 'lively', 'hyper'][e]} />}
            {kind !== null && <Why name="kind" value={kind >= 0.5 ? 'yes' : 'no'} p={kind} />}
          </div>
        )}
        <form className="pet-do" onSubmit={submit}>
          <Input size="sm" value={text} onChange={(ev) => setText(ev.target.value)} placeholder="You give Mochi a bath…" aria-label="Do something to Mochi" />
          <Button size="sm" type="submit" variant="primary" icon={<Send size={13} />} loading={busy} disabled={!text.trim()}>Do it</Button>
        </form>
      </div>
      <MissingNote names={missing(answers, NEEDS)} />
    </div>
  );
}
