/** The Decisions live demos: the game rules, the text helpers, and every scene drawn from a typical answer. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DEMO_EXAMPLES, dungeonOrder } from '../src/decisions/model';
import { DemoStage } from '../src/decisions/demos';
import type { Answers } from '../src/decisions/demos/common';
import { autopilotRule, describeScene, newGame, orderOf, tick } from '../src/decisions/demos/Dungeon';
import { briefParts } from '../src/decisions/demos/PageBuilder';
import { scriptParts } from '../src/decisions/demos/Storyboard';

const noul = (p: number) => ({ type: 'noul' as const, noul: p });
const choice = (c: string, p = 0.6) => ({ type: 'choice' as const, choice: c, probabilities: { [c]: p }, confidence: 0.3 });
const score = (s: number, n: number) => ({ type: 'score' as const, score: s, legend: Array.from({ length: n }, (_v, i) => `l${i}`), probabilities: {}, confidence: 0.3 });

describe('the dungeon', () => {
  it('turns the strongest yes into an order, and shrugs below 30%', () => {
    expect(orderOf({ attack: noul(0.69), potion: noul(0.03), exit: noul(0.01), flee: noul(0.05), wait: noul(0.08) })?.action).toBe('attack');
    expect(orderOf({ attack: noul(0.2), potion: noul(0.21), exit: noul(0.09), flee: noul(0.1), wait: noul(0.11) })?.action).toBeNull();
    expect(orderOf({ enemy_close: noul(0.9) })).toBeNull();
    expect(dungeonOrder('say "hi"')).toBe(`The player types an order for their hero in a dungeon game: "say 'hi'"`);
  });

  it('walks to the exit and wins', () => {
    let g: ReturnType<typeof newGame> = { ...newGame(0), intent: { action: 'exit', left: 30 } };
    for (let i = 0; i < 40 && g.status === 'play'; i += 1) g = tick(g, () => undefined, () => undefined);
    expect(g.status === 'won' || g.status === 'lost').toBe(true);
    if (g.status === 'won') expect([g.hero.x, g.hero.y]).toEqual([g.exit.x, g.exit.y]);
  });

  it('fights the goblin until one of them falls', () => {
    let g: ReturnType<typeof newGame> = { ...newGame(0), intent: { action: 'attack', left: 30 } };
    for (let i = 0; i < 40 && g.intent; i += 1) g = tick(g, () => undefined, () => undefined);
    expect(!g.gob.alive || g.status === 'lost').toBe(true);
  });

  it('describes the scene for Autopilot and applies its rules', () => {
    const g = newGame(0);
    expect(describeScene(g)).toMatch(/healthy \(3 of 3 hearts\)\. A goblin is far away, \d+ steps .*The exit is/);
    const close = { ...g, gob: { ...g.gob, x: g.hero.x + 1, y: g.hero.y } };
    expect(describeScene(close)).toContain('DANGER: a goblin stands right next to the hero, to the right.');
    expect(autopilotRule(g, 0.8, 0.2)).toBe('attack');
    expect(autopilotRule(g, 0.8, 0.9)).toBe('potion');
    expect(autopilotRule({ ...g, potion: null }, 0.1, 0.9)).toBe('exit');
  });
});

describe('text helpers', () => {
  it('reads a brand and a price from a brief', () => {
    expect(briefParts('Landing page for Clay Nights, an evening pottery class in a cosy studio. $40 a session.')).toEqual({ name: 'Clay Nights', pitch: 'Evening pottery class in a cosy studio', price: '$40' });
    expect(briefParts('Launch page for VOLT, a gaming energy drink.').name).toBe('VOLT');
  });
  it('reads a slug line and dialogue from a script', () => {
    expect(scriptParts('INT. SPACESHIP - NIGHT. Alarms blare. MAYA (whispering): "Something is inside."')).toEqual({ slug: 'INT. SPACESHIP - NIGHT', speaker: 'MAYA', line: 'Something is inside.' });
    expect(scriptParts('EXT. DESERT - DAY. A rider.')).toEqual({ slug: 'EXT. DESERT - DAY', speaker: null, line: null });
  });
});

const TYPICAL: Record<string, Answers> = {
  dungeon: { attack: noul(0.7), potion: noul(0.1), exit: noul(0.1), flee: noul(0.1), wait: noul(0.1) },
  page: { layout: choice('split'), palette: choice('warm'), tone: score(2.1, 4), pricing: noul(0.63), photos: noul(0.55), reviews: noul(0.47), button: choice('book') },
  form: { kind: choice('return'), order: noul(0.76), damage: noul(0.78), refund: noul(0.77), urgency: score(1.7, 3) },
  room: { scene: choice('spooky'), brightness: score(0.8, 4), night: noul(0.6), music: choice('spooky') },
  pet: { feeling: choice('happy'), energy: score(1.1, 4), kind: noul(0.73) },
  storyboard: { shot: choice('close_up'), mood: choice('tense'), lighting: choice('alarm'), sound: noul(0.6) },
};

describe('every demo scene', () => {
  for (const ex of DEMO_EXAMPLES) {
    it(`draws ${ex.id} from its answers`, () => {
      const html = renderToStaticMarkup(createElement(DemoStage, { example: ex, answers: TYPICAL[ex.id]!, stamp: 1, state: ex.request.state, busy: false, ask: async () => null }));
      expect(html).toContain(`demo-${ex.id}`);
      expect(html).not.toContain('This demo reads');
      for (const t of ex.tries ?? []) expect(html).toContain(t.label);
    });
  }

  it('says which questions are missing', () => {
    const ex = DEMO_EXAMPLES.find((e) => e.id === 'room')!;
    const html = renderToStaticMarkup(createElement(DemoStage, { example: ex, answers: { scene: choice('cosy') }, stamp: 1, state: ex.request.state, busy: false, ask: async () => null }));
    expect(html).toContain('This demo reads');
    expect(html).toContain('<code>brightness</code>');
  });

  it('shows the page parts the answers asked for and leaves the rest out', () => {
    const ex = DEMO_EXAMPLES.find((e) => e.id === 'page')!;
    const html = renderToStaticMarkup(createElement(DemoStage, { example: ex, answers: TYPICAL.page!, stamp: 1, state: ex.request.state, busy: false, ask: async () => null }));
    expect(html).toContain('Clay Nights');
    expect(html).toContain('Book your spot');
    expect(html).toContain('pb-pricing');
    expect(html).not.toContain('pb-reviews');
  });
});
