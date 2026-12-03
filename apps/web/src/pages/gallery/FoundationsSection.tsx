import { useEffect, useLayoutEffect, useState, type CSSProperties } from 'react';
import { motion } from 'motion/react';
import { RotateCcw } from 'lucide-react';
import { Button, IconGpu, IconQueue, IconSwap, IconTokens, KindBadge, NightSky, PageTransition, Reveal, Stagger, StaggerItem, Switch, springs } from '@moonpie/ui';
import { SpecGrid, Specimen, Sub, useInView } from './kit';

const SPACE = ['1', '2', '3', '4', '5', '6', '8', '10', '12', '16'] as const;
const RADII = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', 'pill'] as const;
const SHADOWS = ['--mp-shadow-1', '--mp-shadow-2', '--mp-shadow-3', '--mp-glow-violet', '--mp-glow-gold'] as const;
const EASES = [
  { token: '--mp-ease-out', use: 'Default. Entrances, hovers, anything that responds to you' },
  { token: '--mp-ease-in-out', use: 'Loops and ambient drift' },
  { token: '--mp-ease-spring', use: 'Small overshoot for toggles and pops' },
] as const;
const DURS = [
  { token: '--mp-dur-1', use: 'Hover, press' },
  { token: '--mp-dur-2', use: 'Toggles, small reveals' },
  { token: '--mp-dur-3', use: 'Panels, meters' },
  { token: '--mp-dur-4', use: 'Large moves, page-level' },
] as const;
const CONTROLS = ['--mp-control-h-sm', '--mp-control-h', '--mp-control-h-lg'] as const;
const LAYERS = ['--mp-z-nav', '--mp-z-drawer', '--mp-z-dialog', '--mp-z-popover', '--mp-z-toast'] as const;

function useRootTokens(names: readonly string[]): Record<string, string> {
  const [map, setMap] = useState<Record<string, string>>({});
  const key = names.join(',');
  useLayoutEffect(() => {
    const cs = getComputedStyle(document.documentElement);
    setMap(Object.fromEntries(key.split(',').map((n) => [n, cs.getPropertyValue(n).trim()])));
  }, [key]);
  return map;
}

/** Plot of a cubic-bezier timing function in a unit box (y may overshoot for the spring curve). */
function Curve({ value }: { value: string }) {
  const m = /cubic-bezier\(([^)]+)\)/.exec(value);
  const nums = (m?.[1] ?? '').split(',').map((n) => parseFloat(n));
  const [x1, y1, x2, y2] = nums.length === 4 && nums.every(Number.isFinite) ? (nums as [number, number, number, number]) : [0, 0, 1, 1];
  const X = (x: number) => 8 + x * 64;
  const Y = (y: number) => 62 - y * 44;
  return (
    <svg viewBox="0 0 80 72" width={80} height={72} className="gal-curve" role="img" aria-label={`Timing curve ${value}`}>
      <path d={`M${X(0)} ${Y(0)}H${X(1)}M${X(0)} ${Y(1)}H${X(1)}`} className="gal-curve__grid" />
      <path d={`M${X(0)} ${Y(0)}L${X(x1)} ${Y(y1)}M${X(1)} ${Y(1)}L${X(x2)} ${Y(y2)}`} className="gal-curve__handle" />
      <path d={`M${X(0)} ${Y(0)}C${X(x1)} ${Y(y1)} ${X(x2)} ${Y(y2)} ${X(1)} ${Y(1)}`} className="gal-curve__line" />
      <circle cx={X(x1)} cy={Y(y1)} r={2.2} className="gal-curve__dot" />
      <circle cx={X(x2)} cy={Y(y2)} r={2.2} className="gal-curve__dot" />
    </svg>
  );
}

export function FoundationsSection({ reduce }: { reduce: boolean }) {
  const tokens = useRootTokens([...EASES.map((e) => e.token), ...DURS.map((d) => d.token), ...SPACE.map((s) => `--mp-s-${s}`), ...RADII.map((r) => `--mp-r-${r}`), ...CONTROLS, ...LAYERS]);
  const [ref, inView] = useInView<HTMLDivElement>('0px');
  const [on, setOn] = useState(false);
  const [auto, setAuto] = useState(true);
  const [keys, setKeys] = useState({ page: 0, stagger: 0, reveal: 0 });

  // Ping-pong the duration bars and spring dots while they are on screen.
  useEffect(() => {
    if (!inView || !auto || reduce) return;
    const id = window.setInterval(() => setOn((v) => !v), 1700);
    return () => window.clearInterval(id);
  }, [inView, auto, reduce]);

  const bump = (k: keyof typeof keys) => setKeys((s) => ({ ...s, [k]: s[k] + 1 }));
  const replay = (k: keyof typeof keys) => (
    <Button size="sm" variant="ghost" icon={<RotateCcw size={13} aria-hidden />} onClick={() => bump(k)}>Replay</Button>
  );

  return (
    <>
      <SpecGrid min={300}>
        <Specimen name="--mp-s-*" note="4 px grid" layout="stack">
          <div className="gal-space">
            {SPACE.map((s) => (
              <div key={s} className="gal-space__row">
                <code>{`s-${s}`}</code>
                <span className="gal-space__bar" style={{ width: `var(--mp-s-${s})` }} />
                <span className="mp-num mp-muted">{tokens[`--mp-s-${s}`]}</span>
              </div>
            ))}
          </div>
        </Specimen>
        <Specimen name="--mp-r-*" note="soft, marshmallowy corners" layout="row">
          <div className="gal-radii">
            {RADII.map((r) => (
              <div key={r} className="gal-radius">
                <span style={{ borderRadius: `var(--mp-r-${r})` }} />
                <code>{`r-${r}`}</code>
                <span className="mp-num mp-muted">{tokens[`--mp-r-${r}`] === '999px' ? 'full' : tokens[`--mp-r-${r}`]}</span>
              </div>
            ))}
          </div>
        </Specimen>
        <Specimen name="--mp-control-h-* · --mp-z-*" layout="stack">
          <div className="gal-controls">
            {CONTROLS.map((c) => (
              <span key={c} style={{ height: `var(${c})` }}>
                <code>{c.replace('--mp-', '')}</code>
                <i className="mp-num">{tokens[c]}</i>
              </span>
            ))}
          </div>
          <ol className="gal-layers">
            {LAYERS.map((z, i) => (
              <li key={z} style={{ '--i': i } as CSSProperties}>
                <code>{z.replace('--mp-z-', '')}</code>
                <span className="mp-num">{tokens[z]}</span>
              </li>
            ))}
          </ol>
        </Specimen>
        <Specimen name="--mp-shadow-* · --mp-glow-*" note="depth comes from shadow, emphasis from glow" span="full" layout="row">
          <div className="gal-shadows">
            {SHADOWS.map((s) => (
              <div key={s} className="gal-shadow" style={{ boxShadow: `var(${s})` }}>
                <code>{s.replace('--mp-', '')}</code>
                <span>{s.includes('glow') ? 'Selected, focused, live' : s.endsWith('1') ? 'Resting cards' : s.endsWith('2') ? 'Raised, hover' : 'Dialogs, popovers'}</span>
              </div>
            ))}
          </div>
        </Specimen>
      </SpecGrid>

      <Sub title="Motion" note="Transform and opacity only. Everything here stops under reduced motion; try the toggle in the bar above">
        <Switch checked={auto} onChange={setAuto} label="Loop demos" />
      </Sub>
      <div ref={ref}>
        <SpecGrid min={300}>
          <Specimen name="--mp-ease-*" note="easing curves" span={2} layout="stack">
            <div className="gal-eases">
              {EASES.map((e) => (
                <div key={e.token} className="gal-ease">
                  <Curve value={tokens[e.token] ?? ''} />
                  <div className="gal-ease__body">
                    <div className="gal-ease__meta">
                      <code>{e.token.replace('--mp-', '')}</code>
                      <span className="mp-mono mp-muted">{(tokens[e.token] ?? '').replace('cubic-bezier', '')}</span>
                    </div>
                    <div className="gal-track" aria-hidden>
                      <span className="gal-track__dot" style={{ animationTimingFunction: `var(${e.token})`, animationPlayState: inView && auto ? 'running' : 'paused' }} />
                    </div>
                    <span className="gal-ease__use">{e.use}</span>
                  </div>
                </div>
              ))}
            </div>
          </Specimen>
          <Specimen name="--mp-dur-*" note="durations" layout="stack"
            actions={<Button size="sm" variant="ghost" icon={<RotateCcw size={13} aria-hidden />} onClick={() => setOn((v) => !v)}>Play</Button>}>
            <div className="gal-durs">
              {DURS.map((d) => (
                <div key={d.token} className="gal-dur">
                  <div className="gal-dur__meta">
                    <code>{d.token.replace('--mp-', '')}</code>
                    <span className="mp-num">{tokens[d.token]}</span>
                    <span className="gal-dur__use">{d.use}</span>
                  </div>
                  <div className="gal-dur__track" aria-hidden>
                    <span style={{ transform: `scaleX(${on ? 1 : 0.04})`, transitionDuration: `var(${d.token})` }} />
                  </div>
                </div>
              ))}
            </div>
          </Specimen>
          <Specimen name="springs" note="motion/react transitions" layout="stack"
            actions={<Button size="sm" variant="ghost" icon={<RotateCcw size={13} aria-hidden />} onClick={() => setOn((v) => !v)}>Play</Button>}>
            <div className="gal-springs">
              {(Object.keys(springs) as (keyof typeof springs)[]).map((name) => (
                <div key={name} className="gal-spring">
                  <div className="gal-dur__meta">
                    <code>{`springs.${name}`}</code>
                    <span className="mp-num mp-muted">{springs[name].stiffness} / {springs[name].damping}</span>
                  </div>
                  <div className="gal-spring__track" aria-hidden>
                    <motion.span className="gal-spring__dot" animate={{ x: on ? 172 : 0 }} transition={springs[name]} />
                  </div>
                </div>
              ))}
            </div>
          </Specimen>
          <Specimen name="NightSky" note="local · canvas starfield and aurora" span={2} layout="flush">
            <div className="gal-sky">
              <NightSky local density={26} />
              <div className="gal-sky__copy">
                <span className="mp-eyebrow">Page backdrop</span>
                <span className="mp-display">Stars at 20 frames a second, aurora on the compositor.</span>
                <span>It pauses when the tab is hidden and draws one still frame under reduced motion.</span>
              </div>
            </div>
          </Specimen>
          <Specimen name="PageTransition" note="fade and lift on route change" layout="flush" actions={replay('page')}>
            <div className="gal-stagebox">
              <PageTransition key={keys.page} className="gal-minipage">
                <span className="mp-eyebrow">Monitor</span>
                <span className="mp-display gal-minipage__title">Pool overview</span>
                <span className="gal-minipage__line" />
                <span className="gal-minipage__line gal-minipage__line--short" />
                <div className="gal-minipage__cards"><i /><i /><i /></div>
              </PageTransition>
            </div>
          </Specimen>
          <Specimen name="Stagger · StaggerItem" note="lists arrive one by one" layout="flush" actions={replay('stagger')}>
            <div className="gal-stagebox">
              <Stagger key={keys.stagger} className="gal-stagger">
                {[
                  { icon: <IconGpu size={22} />, t: 'GPU pool', s: 'Four cards' },
                  { icon: <IconQueue size={22} />, t: 'Queues', s: 'By model' },
                  { icon: <IconSwap size={22} />, t: 'Swaps', s: 'Last hour' },
                  { icon: <IconTokens size={22} />, t: 'Tokens', s: 'Per second' },
                  { icon: <KindBadge kind="image" size={22} title="" />, t: 'Images', s: 'Studio' },
                  { icon: <KindBadge kind="sound" size={22} title="" />, t: 'Sound', s: 'Studio' },
                ].map((it) => (
                  <StaggerItem key={it.t} className="gal-stagger__item">
                    {it.icon}
                    <span><b>{it.t}</b><i>{it.s}</i></span>
                  </StaggerItem>
                ))}
              </Stagger>
            </div>
          </Specimen>
          <Specimen name="Reveal" note="once, when scrolled into view" layout="flush" actions={replay('reveal')}>
            <div className="gal-stagebox">
              <div key={keys.reveal} className="gal-reveals">
                {[0, 0.12, 0.24].map((d) => (
                  <Reveal key={d} delay={d} className="gal-reveal">
                    <span className="mp-num">{`delay ${d.toFixed(2)} s`}</span>
                  </Reveal>
                ))}
              </div>
            </div>
          </Specimen>
        </SpecGrid>
      </div>
    </>
  );
}
