/**
 * Command a game hero: what the player types becomes one of five actions (OpenJev's yes/no answers, the strongest
 * wins), and the game's own code walks, fights and drinks. Autopilot turns it round: the game describes the scene in
 * words, OpenJev reads it, and three rules pick the move.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import clsx from 'clsx';
import { Bot, Heart, RotateCcw, Send } from 'lucide-react';
import { Button, Input, Switch } from '../../components/core';
import { dungeonOrder } from '../model';
import { missing, MissingNote, pc, yesOf, type DemoProps } from './common';

type Action = 'attack' | 'potion' | 'exit' | 'flee' | 'wait';
const ACTIONS: readonly Action[] = ['attack', 'potion', 'exit', 'flee', 'wait'];
const ACTION_WORD: Record<Action, string> = { attack: 'Attack', potion: 'Heal', exit: 'Escape', flee: 'Run away', wait: 'Wait' };
/** Below this the hero does not guess. */
const SURE_ENOUGH = 0.3;

interface Pt { x: number; y: number }
interface Fx { id: number; x: number; y: number; text: string; tone: 'hit' | 'heal' | 'info' }
interface LogLine { id: number; text: string; tone?: 'good' | 'bad' }
interface Game {
  map: number;
  walls: Set<string>;
  w: number;
  h: number;
  hero: Pt & { hp: number; face: 1 | -1 };
  gob: Pt & { hp: number; alive: boolean };
  potion: Pt | null;
  exit: Pt;
  turn: number;
  status: 'play' | 'won' | 'lost';
  intent: { action: Action; left: number } | null;
  bubble: string | null;
}

const MAPS = [
  ['H..#....E', '...#..#..', '.........', '.P...G...', '..#...#..', '....#....'],
  ['E....#..H', '.##..#...', '.....G...', '...#.....', '.P.#..##.', '.........'],
  ['.....P...', '.##...##.', 'H...G...E', '.##...##.', '.........', '....#....'],
];
const HERO_MAX = 3;
const GOB_MAX = 4;
const key = (p: Pt) => `${p.x},${p.y}`;
const dist = (a: Pt, b: Pt) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const DIRS: readonly Pt[] = [{ x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: 1 }, { x: 0, y: -1 }];

export function newGame(map: number): Game {
  const rows = MAPS[map % MAPS.length]!;
  const walls = new Set<string>();
  let hero: Pt = { x: 0, y: 0 };
  let gob: Pt = { x: 0, y: 0 };
  let potion: Pt | null = null;
  let exit: Pt = { x: 0, y: 0 };
  rows.forEach((row, y) => [...row].forEach((c, x) => {
    if (c === '#') walls.add(`${x},${y}`);
    else if (c === 'H') hero = { x, y };
    else if (c === 'G') gob = { x, y };
    else if (c === 'P') potion = { x, y };
    else if (c === 'E') exit = { x, y };
  }));
  return { map, walls, w: rows[0]!.length, h: rows.length, hero: { ...hero, hp: HERO_MAX, face: 1 }, gob: { ...gob, hp: GOB_MAX, alive: true }, potion, exit, turn: 0, status: 'play', intent: null, bubble: null };
}

const free = (g: Game, p: Pt, blockGob = true) => p.x >= 0 && p.y >= 0 && p.x < g.w && p.y < g.h && !g.walls.has(key(p)) && !(blockGob && g.gob.alive && p.x === g.gob.x && p.y === g.gob.y);

/** The first step on a shortest path from `from` to any goal cell (breadth-first). Null when none is reachable. */
function stepToward(g: Game, from: Pt, goals: Pt[], blockGob = true): Pt | null {
  const want = new Set(goals.map(key));
  if (want.has(key(from))) return null;
  const prev = new Map<string, string>();
  const queue: Pt[] = [from];
  prev.set(key(from), '');
  while (queue.length) {
    const cur = queue.shift()!;
    for (const d of DIRS) {
      const nx = { x: cur.x + d.x, y: cur.y + d.y };
      const k = key(nx);
      if (prev.has(k) || !free(g, nx, blockGob)) continue;
      prev.set(k, key(cur));
      if (want.has(k)) {
        let step = k;
        while (prev.get(step) !== key(from)) step = prev.get(step)!;
        const [x, y] = step.split(',').map(Number);
        return { x: x!, y: y! };
      }
      queue.push(nx);
    }
  }
  return null;
}

/** "3 steps up and to the left". */
function where(from: Pt, to: Pt): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const parts = [dy < 0 ? 'up' : dy > 0 ? 'down' : '', dx < 0 ? 'to the left' : dx > 0 ? 'to the right' : ''].filter(Boolean);
  const n = Math.abs(dx) + Math.abs(dy);
  return `${n} step${n === 1 ? '' : 's'} ${parts.join(' and ')}`;
}

/** The scene in words, for Autopilot. */
export function describeScene(g: Game): string {
  const hurt = g.hero.hp <= 1;
  const gob = !g.gob.alive
    ? 'The goblin is dead. No enemies are near.'
    : dist(g.hero, g.gob) === 1
      ? `DANGER: a goblin stands right next to the hero, ${where(g.hero, g.gob).replace(/^1 step /, '')}.`
      : `A goblin is far away, ${where(g.hero, g.gob)}.`;
  const potion = g.potion ? `A potion lies ${where(g.hero, g.potion)}.` : 'There are no potions left.';
  return `The hero is ${hurt ? 'badly hurt' : g.hero.hp === HERO_MAX ? 'healthy' : 'fine'} (${g.hero.hp} of ${HERO_MAX} hearts). ${gob} ${potion} The exit is ${where(g.hero, g.exit)}.`;
}

export const SENSES = {
  enemy_close: { type: 'noul', instructions: 'Is a goblin right next to the hero?' },
  hurt: { type: 'noul', instructions: 'Is the hero badly hurt?' },
} as const;

/** Autopilot's three rules over what OpenJev read. */
export function autopilotRule(g: Game, enemyClose: number, hurt: number): Action {
  if (hurt >= 0.5 && g.potion) return 'potion';
  if (enemyClose >= 0.5 && g.gob.alive) return 'attack';
  return 'exit';
}

/** The strongest action, or null when none reaches `SURE_ENOUGH`. */
export function orderOf(answers: DemoProps['answers']): { action: Action | null; p: number; all: [Action, number][] } | null {
  const all = ACTIONS.map((a) => [a, yesOf(answers, a)] as const).filter((x): x is readonly [Action, number] => x[1] !== null).map((x) => [x[0], x[1]] as [Action, number]);
  if (all.length < ACTIONS.length) return null;
  all.sort((a, b) => b[1] - a[1]);
  const [best, p] = all[0]!;
  return { action: p >= SURE_ENOUGH ? best : null, p, all };
}

/** One game step: the hero follows its intent, then the goblin (every other turn). Pure: returns a new game. */
export function tick(g0: Game, fx: (f: Omit<Fx, 'id'>) => void, log: (l: Omit<LogLine, 'id'>) => void): Game {
  const g: Game = { ...g0, hero: { ...g0.hero }, gob: { ...g0.gob }, turn: g0.turn + 1, intent: g0.intent && { ...g0.intent } };
  const it = g.intent;
  if (!it || g.status !== 'play') return g0;
  const move = (to: Pt | null) => {
    if (!to) return false;
    if (to.x !== g.hero.x) g.hero.face = to.x > g.hero.x ? 1 : -1;
    g.hero.x = to.x;
    g.hero.y = to.y;
    return true;
  };
  let done = false;
  if (it.action === 'attack') {
    if (!g.gob.alive) done = true;
    else if (dist(g.hero, g.gob) === 1) {
      g.gob.hp -= 1;
      g.hero.face = g.gob.x >= g.hero.x ? 1 : -1;
      fx({ x: g.gob.x, y: g.gob.y, text: '-1', tone: 'hit' });
      if (g.gob.hp <= 0) {
        g.gob.alive = false;
        log({ text: 'The goblin is defeated!', tone: 'good' });
        g.bubble = 'Victory!';
        done = true;
      }
    } else if (!move(stepToward(g, g.hero, DIRS.map((d) => ({ x: g.gob.x + d.x, y: g.gob.y + d.y })).filter((p) => free(g, p))))) done = true;
  } else if (it.action === 'potion') {
    if (!g.potion) {
      g.bubble = 'No potions left!';
      done = true;
    } else {
      move(stepToward(g, g.hero, [g.potion]));
      if (g.hero.x === g.potion.x && g.hero.y === g.potion.y) {
        const healed = Math.min(HERO_MAX, g.hero.hp + 2) - g.hero.hp;
        g.hero.hp += healed;
        g.potion = null;
        fx({ x: g.hero.x, y: g.hero.y, text: healed ? `+${healed}` : 'full', tone: 'heal' });
        log({ text: `Drank the potion${healed ? ` (+${healed} hearts)` : ''}.`, tone: 'good' });
        done = true;
      }
    }
  } else if (it.action === 'exit') {
    if (!move(stepToward(g, g.hero, [g.exit]))) done = g.hero.x !== g.exit.x || g.hero.y !== g.exit.y;
    if (g.hero.x === g.exit.x && g.hero.y === g.exit.y) {
      g.status = 'won';
      log({ text: `Escaped in ${g.turn} turns!`, tone: 'good' });
      return g;
    }
  } else if (it.action === 'flee') {
    const options = DIRS.map((d) => ({ x: g.hero.x + d.x, y: g.hero.y + d.y })).filter((p) => free(g, p));
    const best = options.sort((a, b) => dist(b, g.gob) - dist(a, g.gob))[0];
    if (best && dist(best, g.gob) > dist(g.hero, g.gob)) move(best);
    it.left -= 1;
    done = it.left <= 0;
  } else {
    done = true;
  }
  if (it.action !== 'flee' && it.action !== 'wait') it.left -= 1;
  g.intent = done || it.left <= 0 ? null : it;

  // The goblin: every other turn it closes in or strikes.
  if (g.gob.alive && g.turn % 2 === 0) {
    if (dist(g.hero, g.gob) === 1) {
      g.hero.hp -= 1;
      fx({ x: g.hero.x, y: g.hero.y, text: '-1', tone: 'hit' });
      if (g.hero.hp <= 0) {
        g.status = 'lost';
        log({ text: 'The hero has fallen.', tone: 'bad' });
      }
    } else {
      const step = stepToward({ ...g, gob: { ...g.gob, alive: false } }, g.gob, [g.hero], false);
      if (step && !(step.x === g.hero.x && step.y === g.hero.y)) {
        g.gob.x = step.x;
        g.gob.y = step.y;
      }
    }
  }
  return g;
}

const CELL = 44;
const QUICK = ['Smack that goblin!', 'Grab the potion', 'Run away!', 'Get out of here', 'Hold on a second'];

export function DungeonDemo({ answers, stamp, busy, ask }: DemoProps) {
  const [game, setGame] = useState<Game>(() => newGame(0));
  const [fx, setFx] = useState<Fx[]>([]);
  const [log, setLog] = useState<LogLine[]>([{ id: 0, text: 'Type an order below, pick one of the quick ones, or switch on Autopilot.' }]);
  const [order, setOrder] = useState('');
  const [auto, setAuto] = useState(false);
  const [senses, setSenses] = useState<{ enemy: number; hurt: number; rule: Action } | null>(null);
  const seq = useRef(1);
  const gameRef = useRef(game);
  gameRef.current = game;
  const lastStamp = useRef(stamp);

  const addFx = useCallback((f: Omit<Fx, 'id'>) => {
    const id = seq.current++;
    setFx((all) => [...all.slice(-6), { ...f, id }]);
    setTimeout(() => setFx((all) => all.filter((x) => x.id !== id)), 900);
  }, []);
  const addLog = useCallback((l: Omit<LogLine, 'id'>) => setLog((all) => [...all.slice(-5), { ...l, id: seq.current++ }]), []);

  // A new answer to the five action questions (from the order box, the quick orders or the playground's Run) is an order.
  useEffect(() => {
    if (stamp === lastStamp.current) return;
    lastStamp.current = stamp;
    const o = orderOf(answers);
    if (!o || gameRef.current.status !== 'play') return;
    if (!o.action) {
      setGame((g) => ({ ...g, intent: null, bubble: '???' }));
      addLog({ text: `Not sure what you mean (best guess ${o.all[0]![0]} ${pc(o.p)}). The hero shrugs.` });
      return;
    }
    const steps = o.action === 'flee' ? 3 : o.action === 'wait' ? 1 : 30;
    setGame((g) => ({ ...g, intent: { action: o.action!, left: steps }, bubble: `${ACTION_WORD[o.action!]}!` }));
    addLog({ text: `${ACTION_WORD[o.action]} (${pc(o.p)} sure)`, tone: 'good' });
  }, [stamp, answers, addLog]);

  // The game clock: one step every 380 ms while the hero has something to do.
  useEffect(() => {
    if (!game.intent || game.status !== 'play') return;
    const t = setTimeout(() => setGame((g) => tick(g, addFx, addLog)), 380);
    return () => clearTimeout(t);
  }, [game, addFx, addLog]);

  // Autopilot: describe, ask, apply one step, repeat.
  useEffect(() => {
    if (!auto || game.status !== 'play' || game.intent) return;
    let live = true;
    const t = setTimeout(async () => {
      const g = gameRef.current;
      const a = await ask(describeScene(g), SENSES);
      if (!live || !a) return;
      const enemy = yesOf(a, 'enemy_close') ?? 0;
      const hurt = yesOf(a, 'hurt') ?? 0;
      const rule = autopilotRule(gameRef.current, enemy, hurt);
      setSenses({ enemy, hurt, rule });
      setGame((cur) => tick({ ...cur, intent: { action: rule, left: 1 }, bubble: null }, addFx, addLog));
    }, 260);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [auto, game, ask, addFx, addLog]);

  const send = (text: string) => {
    const t = text.trim();
    if (!t || game.status !== 'play') return;
    setAuto(false);
    setGame((g) => ({ ...g, bubble: `"${t.length > 26 ? `${t.slice(0, 25)}…` : t}"` }));
    void ask(dungeonOrder(t));
    setOrder('');
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    send(order);
  };
  const restart = () => {
    setGame(newGame(game.map + 1));
    setSenses(null);
    setLog([{ id: seq.current++, text: 'A new dungeon. Give your first order.' }]);
  };

  const miss = missing(answers && !('enemy_close' in answers) ? answers : null, ACTIONS);
  const W = game.w * CELL;
  const H = game.h * CELL;
  return (
    <div className="dd-dungeon" data-testid="demo-dungeon">
      <div className="dd-dungeon__top">
        <span className="dd-hearts" aria-label={`${game.hero.hp} of ${HERO_MAX} hearts`}>
          {Array.from({ length: HERO_MAX }, (_v, i) => <Heart key={i} size={18} className={clsx(i < game.hero.hp && 'is-full')} />)}
        </span>
        <span className="dd-dungeon__gob">Goblin {game.gob.alive ? `${game.gob.hp}/${GOB_MAX}` : 'defeated'}</span>
        <span className="dd-dungeon__turn">turn {game.turn}</span>
        <label className="dd-auto">
          <Bot size={15} aria-hidden /> Autopilot
          <Switch checked={auto} onChange={setAuto} aria-label="Autopilot" disabled={game.status !== 'play'} />
        </label>
        <Button size="sm" variant="ghost" icon={<RotateCcw size={14} />} onClick={restart}>New dungeon</Button>
      </div>
      <div className="dd-board-wrap">
        <svg className="dd-board" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="The dungeon">
          <defs>
            <radialGradient id="dd-torch" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#ffcf7a" stopOpacity="0.28" />
              <stop offset="100%" stopColor="#ffcf7a" stopOpacity="0" />
            </radialGradient>
          </defs>
          {Array.from({ length: game.h }, (_v, y) => Array.from({ length: game.w }, (_w, x) => {
            const wall = game.walls.has(`${x},${y}`);
            return <rect key={`${x},${y}`} x={x * CELL} y={y * CELL} width={CELL} height={CELL} className={wall ? 'dd-wall' : (x + y) % 2 ? 'dd-floor' : 'dd-floor dd-floor--alt'} />;
          }))}
          {[...game.walls].map((k) => {
            const [x, y] = k.split(',').map(Number) as [number, number];
            return <path key={`b${k}`} className="dd-brick" d={`M${x * CELL} ${y * CELL + 15}h${CELL}M${x * CELL} ${y * CELL + 30}h${CELL}M${x * CELL + 22} ${y * CELL}v15M${x * CELL + 11} ${y * CELL + 15}v15M${x * CELL + 33} ${y * CELL + 15}v15M${x * CELL + 22} ${y * CELL + 30}v14`} />;
          })}
          {/* exit door */}
          <g transform={`translate(${game.exit.x * CELL} ${game.exit.y * CELL})`}>
            <path d="M9 40 V18 a13 13 0 0 1 26 0 V40 Z" className="dd-door" />
            <circle cx="29" cy="29" r="2" className="dd-door__knob" />
          </g>
          {/* potion */}
          <AnimatePresence>
            {game.potion && (
              <motion.g key="potion" initial={{ opacity: 0 }} animate={{ opacity: 1, y: [0, -3, 0] }} exit={{ opacity: 0, scale: 1.6 }} transition={{ y: { repeat: Infinity, duration: 1.6 } }}>
                <g transform={`translate(${game.potion.x * CELL} ${game.potion.y * CELL})`}>
                  <rect x="18" y="8" width="8" height="7" rx="1.5" className="dd-potion__neck" />
                  <path d="M14 18 h16 l3 6 a11 11 0 1 1 -22 0 Z" className="dd-potion" />
                  <circle cx="18" cy="26" r="2.5" fill="#fff" opacity=".55" />
                </g>
              </motion.g>
            )}
          </AnimatePresence>
          {/* goblin */}
          <motion.g animate={{ x: game.gob.x * CELL, y: game.gob.y * CELL, opacity: game.gob.alive ? 1 : 0.35 }} transition={{ type: 'spring', stiffness: 300, damping: 26 }}>
            <g className={clsx('dd-gob', !game.gob.alive && 'is-dead')}>
              <path d="M8 18 L2 10 L13 15 Z M36 18 L42 10 L31 15 Z" className="dd-gob__ear" />
              <ellipse cx="22" cy="27" rx="14" ry="13" className="dd-gob__body" />
              {game.gob.alive ? (
                <>
                  <circle cx="16" cy="23" r="3.2" fill="#fff" /><circle cx="28" cy="23" r="3.2" fill="#fff" />
                  <circle cx="16.5" cy="23.5" r="1.6" fill="#1a1a1a" /><circle cx="27.5" cy="23.5" r="1.6" fill="#1a1a1a" />
                  <path d="M15 32 q7 -4 14 0" stroke="#1a1a1a" strokeWidth="1.8" fill="none" />
                  <path d="M18 31 l1.5 3 l1.5 -3 M24 31 l1.5 3 l1.5 -3" fill="#fff" />
                </>
              ) : (
                <path d="M13 20 l6 6 M19 20 l-6 6 M25 20 l6 6 M31 20 l-6 6" stroke="#1a1a1a" strokeWidth="2" />
              )}
            </g>
          </motion.g>
          {/* hero */}
          <motion.g animate={{ x: game.hero.x * CELL, y: game.hero.y * CELL }} transition={{ type: 'spring', stiffness: 320, damping: 26 }}>
            <circle cx="22" cy="22" r="34" fill="url(#dd-torch)" />
            <g transform={`translate(22 0) scale(${game.hero.face} 1) translate(-22 0)`} className={clsx('dd-hero', game.status === 'lost' && 'is-dead')}>
              <path d="M12 40 v-12 a10 10 0 0 1 20 0 v12 Z" className="dd-hero__body" />
              <circle cx="22" cy="14" r="8" className="dd-hero__head" />
              <path d="M14 13 h16 v-2 a8 8 0 0 0 -16 0 Z" className="dd-hero__helm" />
              <circle cx="25" cy="15" r="1.4" fill="#1a1a1a" />
              <path d="M33 34 L41 12" className="dd-hero__sword" />
              <path d="M30 30 l6 2" className="dd-hero__guard" />
            </g>
          </motion.g>
          {/* floating numbers */}
          <AnimatePresence>
            {fx.map((f) => (
              <motion.g key={f.id} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: -14 }} exit={{ opacity: 0 }} transition={{ duration: 0.5 }}>
                <text x={f.x * CELL + 22} y={f.y * CELL + 10} textAnchor="middle" className={`dd-fx dd-fx--${f.tone}`}>{f.text}</text>
              </motion.g>
            ))}
          </AnimatePresence>
        </svg>
        <AnimatePresence>
          {game.bubble && game.status === 'play' && (
            <motion.div
              key={game.bubble}
              className="dd-bubble"
              style={{ left: `${((game.hero.x + 0.5) / game.w) * 100}%`, top: `${(game.hero.y / game.h) * 100}%` }}
              initial={{ opacity: 0, y: 6, scale: 0.9 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0 }}
            >
              {game.bubble}
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence>
          {game.status !== 'play' && (
            <motion.div className={clsx('dd-over', game.status === 'won' ? 'is-won' : 'is-lost')} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <b>{game.status === 'won' ? 'Escaped!' : 'Defeated'}</b>
              <span>{game.status === 'won' ? `${game.turn} turns, ${game.hero.hp} of ${HERO_MAX} hearts left` : 'The goblin wins this time.'}</span>
              <Button variant="gold" icon={<RotateCcw size={15} />} onClick={restart}>Play again</Button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
      <form className="dd-orders" onSubmit={onSubmit}>
        <Input value={order} onChange={(e) => setOrder(e.target.value)} placeholder="Tell the hero what to do, in any words…" aria-label="Order for the hero" disabled={game.status !== 'play'} data-testid="demo-dungeon-order" />
        <Button type="submit" variant="primary" icon={<Send size={14} />} loading={busy && !auto} disabled={!order.trim() || game.status !== 'play'}>Order</Button>
      </form>
      <div className="dd-tries">
        {QUICK.map((q) => (
          <button key={q} type="button" className="dd-try" onClick={() => send(q)} disabled={game.status !== 'play'}>{q}</button>
        ))}
      </div>
      {auto && senses && (
        <p className="dd-senses">
          <Bot size={14} aria-hidden /> Read the scene: goblin next to me <b>{pc(senses.enemy)}</b> · badly hurt <b>{pc(senses.hurt)}</b> → rule picks <b>{ACTION_WORD[senses.rule]}</b>
        </p>
      )}
      <ol className="dd-log" aria-live="polite">
        {log.map((l) => <li key={l.id} className={clsx(l.tone && `is-${l.tone}`)}>{l.text}</li>)}
      </ol>
      <MissingNote names={miss} />
    </div>
  );
}
