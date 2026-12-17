import { describe, expect, it, vi } from 'vitest';
import { LiveDirector, parseFacts, type ChatRequest, type LiveBackend, type LiveVoice, type VoiceEvent } from '../src/live/director';
import { BLINK_CLOSE, BLINK_HOLD, BLINK_OPEN, FRAME, MOOD_FRAME, PhotoRig, blinkCurve } from '../src/live/photo';
import { FaceMorph, decodeFlows, encodeFlow, farApart, type FaceData } from '../src/live/morph';
import { MOODS, PERSONAS, allWhiskers, personaById, talkerSystem } from '../src/live/personas';
import { TalkParser, parseNarration, parseTalk } from '../src/live/protocol';
import { SpeechGate, pcmFrom, toWav } from '../src/live/voice';
import { WorkLog, shouldNarrate } from '../src/live/work';
import { callPersona, callTitle, localCallStore, newCallId } from '../src/live/calls';
import { tuneAttitude } from '../src/live/personas';

describe('talk protocol', () => {
  it('cuts the first words off early so the voice can start', () => {
    const p = new TalkParser();
    const out = [...p.feed('[happy] Oh nice, '), ...p.feed('a dragon game. Tell me'), ...p.feed(' more about the art style.')];
    expect(out).toEqual([{ type: 'say', text: 'Oh nice, a dragon game.', mood: 'happy' }]);
    const tail = p.end();
    expect(tail).toEqual([{ type: 'say', text: 'Tell me more about the art style.', mood: 'happy' }]);
  });

  it('a tag split across deltas still sets the mood', () => {
    const p = new TalkParser();
    const out = [...p.feed('[sur'), ...p.feed('prised] What? '), ...p.end()];
    expect(out).toEqual([{ type: 'say', text: 'What?', mood: 'surprised' }]);
  });

  it('changes mood mid-reply on a new piece', () => {
    const out = parseTalk('[laugh] Ha, no way. [thinking] Okay, which engine?');
    expect(out.map((o) => (o.type === 'say' ? `${o.mood}:${o.text}` : o.op))).toEqual(['laugh:Ha, no way.', 'thinking:Okay, which engine?']);
  });

  it('never speaks directives, and parses them', () => {
    const out = parseTalk("[smirk] On it, boss.\n@@start: Build a snake game in one HTML file.\nUse arrows.\n@@remember: Ben likes retro games\n");
    const said = out.filter((o) => o.type === 'say').map((o) => (o as { text: string }).text).join(' ');
    expect(said).toBe('On it, boss.');
    expect(out.filter((o) => o.type === 'directive')).toEqual([
      { type: 'directive', op: 'start', arg: 'Build a snake game in one HTML file.\nUse arrows.' },
      { type: 'directive', op: 'remember', arg: 'Ben likes retro games' },
    ]);
  });

  it('handles @@ split over deltas and unknown ops', () => {
    const p = new TalkParser();
    const out = [...p.feed('[happy] Sure. @'), ...p.feed('@add: make it blue\n@@dance: no'), ...p.end()];
    expect(out).toEqual([
      { type: 'say', text: 'Sure.', mood: 'happy' },
      { type: 'directive', op: 'add', arg: 'make it blue' },
    ]);
    expect(parseTalk('Done.\n@@stop\nthanks')).toContainEqual({ type: 'directive', op: 'stop', arg: '' });
  });

  it('cuts a long run of words without punctuation', () => {
    const p = new TalkParser();
    const out = [...p.feed('one two three four five six seven eight nine ten eleven '), ...p.end()];
    expect(out.length).toBeGreaterThanOrEqual(1);
    expect(out.map((o) => (o.type === 'say' ? o.text : '')).join(' ')).toBe('one two three four five six seven eight nine ten eleven');
  });

  it('cuts a run of words in front of a joining word, and never at "e.g."', () => {
    const p = new TalkParser();
    const out = p.feed('I think we should probably go with the dark theme ');
    expect(out[0]).toMatchObject({ type: 'say', text: 'I think we should probably go' });
    const says = parseTalk('[neutral] Okay. Use a format, e.g. a PNG file, for that.').filter((o) => o.type === 'say').map((o) => (o.type === 'say' ? o.text : ''));
    expect(says.some((t) => /e\.g\.$/.test(t))).toBe(false);
  });

  it('narration: SKIP is silence', () => {
    expect(parseNarration('SKIP', 'neutral')).toBeNull();
    expect(parseNarration(' skip. ', 'neutral')).toBeNull();
    expect(parseNarration('[excited] The logo is ready!', 'neutral')?.[0]).toEqual({ type: 'say', text: 'The logo is ready!', mood: 'excited' });
  });
});

describe('work log and the decision gate', () => {
  it('folds harness events into a feed and weighs them', () => {
    const log = new WorkLog();
    log.apply({ type: 'run_started' });
    log.apply({ type: 'tool_call_started', toolCallId: 't1', name: 'write_file', summary: 'Write index.html', args: {} });
    expect(log.items[0]?.state).toBe('running');
    log.apply({ type: 'tool_call_finished', toolCallId: 't1', name: 'write_file', ok: true, output: '' });
    expect(log.items[0]?.state).toBe('ok');
    expect(log.unsaid).toBeGreaterThan(3);
    log.apply({ type: 'todo_updated', todos: [{ content: 'Board', status: 'pending' }, { content: 'Snake', status: 'pending' }] });
    log.apply({ type: 'todo_updated', todos: [{ content: 'Board', status: 'completed' }, { content: 'Snake', status: 'in_progress' }] });
    expect(log.items.at(-1)?.title).toBe('Done: Board');
    expect(log.summary()).toContain('[x] Board');
  });

  it('a question for the user makes the narrator speak at once', () => {
    const log = new WorkLog();
    log.apply({ type: 'run_started' });
    log.apply({ type: 'ask_user', requestId: 'q1', question: 'Dark or light theme?', options: ['Dark', 'Light'] });
    const g = shouldNarrate({ now: 10_000, busy: false, lastSpoke: 0, lastHeard: 0, running: true, unsaid: log.unsaid, finishedUnsaid: false, needsUserUnsaid: log.needsUserUnsaid, chattiness: 1 });
    expect(g).toMatchObject({ ask: true, must: true });
    expect(log.summary()).toContain('WAITING FOR THE USER');
    log.apply({ type: 'ask_user_resolved', requestId: 'q1' });
    expect(log.ask).toBeNull();
  });

  it('never talks over anyone, never fills silence for its own sake, and waits for an answer', () => {
    const base = { now: 100_000, busy: false, lastSpoke: 99_000, lastHeard: 0, running: true, unsaid: 5, finishedUnsaid: false, needsUserUnsaid: false, chattiness: 1 };
    expect(shouldNarrate({ ...base, busy: true, finishedUnsaid: true }).ask).toBe(false);
    expect(shouldNarrate(base).ask).toBe(false);
    expect(shouldNarrate({ ...base, lastSpoke: 80_000 }).ask).toBe(false);
    expect(shouldNarrate({ ...base, lastSpoke: 70_000 }).ask).toBe(true);
    expect(shouldNarrate({ ...base, lastSpoke: 70_000, chattiness: 0 }).ask).toBe(false);
    // A little progress is never a reason to talk into the silence.
    expect(shouldNarrate({ ...base, unsaid: 1, lastSpoke: 0 }).ask).toBe(false);
    // A question is on the table: wait, unless the user must know something now.
    expect(shouldNarrate({ ...base, unsaid: 20, lastSpoke: 0, awaitingAnswer: true }).ask).toBe(false);
    expect(shouldNarrate({ ...base, lastSpoke: 0, awaitingAnswer: true, needsUserUnsaid: true }).must).toBe(true);
    expect(shouldNarrate({ ...base, running: false, finishedUnsaid: true, lastSpoke: 90_000 })).toMatchObject({ ask: true, must: true });
  });
});

describe('personas', () => {
  it('are unique, complete and speak in moods the face knows', () => {
    expect(new Set(PERSONAS.map((p) => p.id)).size).toBe(PERSONAS.length);
    expect(PERSONAS.length).toBeGreaterThanOrEqual(5);
    for (const p of PERSONAS) {
      expect(MOODS).toContain(p.resting);
      for (const kind of ['ack', 'think', 'hold', 'back'] as const) expect(p.whiskers[kind].length).toBeGreaterThan(0);
      expect(p.phrases.length).toBeGreaterThan(0);
      // Whiskers are cached as audio, so they must be short.
      for (const w of allWhiskers(p)) expect(w.split(/\s+/).length).toBeLessThanOrEqual(6);
      // Tone only: no life story anywhere a model could pick it up and run with it.
      expect(Object.keys(p)).not.toContain('backstory');
      // The "I heard you" sounds are said before the words are known, so none of them agrees or disagrees.
      for (const w of p.whiskers.ack) expect(w).toMatch(/^(Mm|Hm|Huh|Ooh|Oh|Heh|Mm-hm)[.!]$/);
    }
    expect(personaById('nope').id).toBe(PERSONAS[0]?.id);
    expect(Object.keys(MOOD_FRAME).sort()).toEqual([...MOODS].sort());
  });

  it('the talker prompt carries who the user is, what is remembered and the work', () => {
    const s = talkerSystem({ persona: personaById('rook'), userName: 'Ben', memories: ['Runs a GPU server called Max'], work: 'Status: idle.', place: 'project X', now: new Date(0) });
    expect(s).toContain('You are Rook');
    expect(s).toContain('talking with Ben');
    expect(s).toContain('GPU server called Max');
    expect(s).toContain('@@start:');
    expect(s).toContain('Never invent facts');
    expect(s).not.toMatch(/demolition|monastery|detective|mission-control|Kaboom|gremlin/i);
  });
});

describe('photo face', () => {
  const top = (rig: PhotoRig) => rig.layers()[0]?.frame;
  const rig = (r: number) => new PhotoRig(undefined, () => r);

  it('cross-fades to the mood photo smoothly, never in one jump', () => {
    const f = rig(0.99);
    f.setMood('happy');
    const seen: number[] = [];
    for (let i = 0; i < 40; i++) {
      f.step(1 / 60, 0);
      seen.push(f.weights[FRAME.smile] as number);
      // Always between two photos at most, and their shares add up to 1.
      expect(f.layers().length).toBeLessThanOrEqual(2);
      expect(Array.from(f.weights).reduce((n, v) => n + v, 0)).toBeCloseTo(1, 5);
    }
    // Every frame moves a little (eased: slow, quicker, slow), and it arrives in a little over half a second.
    for (let i = 1; i < seen.length; i++) expect((seen[i] as number) - (seen[i - 1] as number)).toBeLessThan(0.08);
    expect((seen[1] as number) - (seen[0] as number)).toBeLessThan(0.03);
    expect(top(f)).toBe(FRAME.smile);
    expect(f.weights[FRAME.smile]).toBeCloseTo(1, 2);
  });

  it('holds an expression: a flurry of mood changes does not make the face flicker', () => {
    const f = rig(0.99);
    f.settle('neutral');
    f.setMood('happy');
    for (let i = 0; i < 6; i++) f.step(1 / 60, 0);
    // Asked for other faces a tenth of a second later: happy stays until it has been held a while.
    f.setMood('sad');
    for (let i = 0; i < 12; i++) {
      f.step(1 / 60, 0);
      expect(f.layers().length).toBeLessThanOrEqual(2);
    }
    expect(f.weights[FRAME.sad]).toBe(0);
    for (let i = 0; i < 60; i++) f.step(1 / 60, 0);
    expect(top(f)).toBe(FRAME.sad);
    // "Thinking" for a moment only (a quick answer) never shows at all.
    f.setMood('thinking');
    for (let i = 0; i < 18; i++) f.step(1 / 60, 0);
    f.setMood('sad');
    for (let i = 0; i < 30; i++) f.step(1 / 60, 0);
    expect(f.weights[FRAME.thinking]).toBe(0);
    // A laugh is sudden: it starts at once (as soon as any change under way has been hurried to its end).
    for (let i = 0; i < 40; i++) f.step(1 / 60, 0);
    f.setMood('laugh');
    f.step(1 / 60, 0);
    f.step(1 / 60, 0);
    expect(f.weights[FRAME.laugh]).toBeGreaterThan(0);
    // Wanted elsewhere mid-change: never a third face, the change is hurried and the next one follows.
    f.setMood('angry');
    let most = 0;
    for (let i = 0; i < 120; i++) {
      f.step(1 / 60, 0);
      most = Math.max(most, f.layers().length);
    }
    expect(most).toBeLessThanOrEqual(2);
    expect(top(f)).toBe(FRAME.angry);
  });

  it('the head does not shake with the syllables, the jaw follows them, and it nods when asked', () => {
    const f = rig(0.5);
    f.settle('neutral');
    let headStep = 0;
    let jawRange = [1, 0];
    let lastY = 0;
    for (let i = 0; i < 240; i++) {
      // Syllables at 5 a second.
      f.step(1 / 60, i % 12 < 6 ? 0.8 : 0.05);
      if (i > 60) {
        headStep = Math.max(headStep, Math.abs(f.head.y - lastY));
        jawRange = [Math.min(jawRange[0] as number, f.jaw), Math.max(jawRange[1] as number, f.jaw)];
      }
      lastY = f.head.y;
    }
    // Under a twentieth of a character row per frame (the face is ~97 rows tall).
    expect(headStep * 97).toBeLessThan(0.05);
    expect((jawRange[1] as number) - (jawRange[0] as number)).toBeGreaterThan(0.5);
    for (let i = 0; i < 120; i++) f.step(1 / 60, 0);
    const rest = f.head.y;
    f.nod();
    let dip = 0;
    for (let i = 0; i < 30; i++) {
      f.step(1 / 60, 0);
      dip = Math.max(dip, f.head.y - rest);
    }
    expect(dip).toBeGreaterThan(0.004);
  });

  it('takes the mouth shape from the sound when it is known', () => {
    const f = rig(0.5);
    f.settle('neutral');
    for (let i = 0; i < 20; i++) f.step(1 / 60, 0.6, { vowel: 3 });
    expect(f.visemes[3]).toBeGreaterThan(0.9);
    for (let i = 0; i < 20; i++) f.step(1 / 60, 0.6, { vowel: 2 });
    expect(f.visemes[2]).toBeGreaterThan(0.9);
  });

  it('shows one mouth shape at a time while talking, changes it per syllable, and closes after', () => {
    const f = rig(0.3);
    f.settle('neutral');
    let last = 0;
    for (let i = 0; i < 12; i++) {
      f.step(1 / 60, 0.9);
      expect(f.mouth).toBeGreaterThanOrEqual(last);
      expect(f.mouth - last).toBeLessThan(0.5);
      last = f.mouth;
    }
    expect(f.mouth).toBeGreaterThan(0.95);
    // Never two mouth shapes half-and-half for long (that is the double mouth): one shape dominates.
    const shapes = new Set<number>();
    for (let s = 0; s < 8; s++) {
      for (let i = 0; i < 8; i++) f.step(1 / 60, 0.05);
      for (let i = 0; i < 8; i++) f.step(1 / 60, 0.3);
      expect(Math.max(...f.visemes)).toBeGreaterThan(0.9);
      shapes.add([0, 1, 2, 3].reduce((best, v) => ((f.visemes[v] as number) > (f.visemes[best] as number) ? v : best), 0));
    }
    expect(shapes.size).toBeGreaterThan(1);
    for (let i = 0; i < 90; i++) f.step(1 / 60, 0);
    expect(f.mouth).toBeLessThan(0.02);
  });

  it('a laughing face mostly keeps its own open-mouthed photo while talking', () => {
    const f = rig(0.5);
    f.settle('laugh');
    for (let i = 0; i < 20; i++) f.step(1 / 60, 0.8);
    expect(top(f)).toBe(FRAME.laugh);
    expect(f.mouth).toBeLessThan(0.05);
  });

  it('blinks every few seconds, closing and opening over several frames', () => {
    let n = 7;
    const f = new PhotoRig(undefined, () => ((n = (n * 9301 + 49297) % 233280) / 233280));
    f.settle('neutral');
    let blinks = 0;
    let partial = 0;
    let was = false;
    for (let i = 0; i < 60 * 30; i++) {
      f.step(1 / 60, 0);
      const shut = f.blink > 0.9;
      if (shut && !was) blinks += 1;
      if (f.blink > 0.05 && f.blink < 0.95) partial += 1;
      was = shut;
    }
    expect(blinks).toBeGreaterThanOrEqual(4);
    expect(blinks).toBeLessThanOrEqual(20);
    expect(partial).toBeGreaterThan(blinks * 3);
  });

  it('a resting face is never frozen: faint expressions pass over it', () => {
    let n = 0;
    const f = new PhotoRig(undefined, () => ((n = (n * 9301 + 49297) % 233280) / 233280));
    f.settle('neutral');
    let mixed = 0;
    for (let i = 0; i < 60 * 40; i++) {
      f.step(1 / 60, 0);
      if ((f.weights[FRAME.neutral] as number) < 0.95) mixed += 1;
    }
    expect(mixed).toBeGreaterThan(60);
  });
});

describe('morphing in-betweens', () => {
  // A tiny face: 16 x 16 photos on a 4 x 4 flow grid. Photo 1 is photo 0 moved 4 px to the right (a bright bar).
  const w = 16;
  const h = 16;
  const bar = (at: number): Uint8Array => {
    const c = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = at; x < at + 3; x++) c[y * w + x] = 200;
    return c;
  };
  const flow = (dx: number): Float32Array => {
    const f = new Float32Array(4 * 4 * 2);
    for (let i = 0; i < 16; i++) f[i * 2] = dx;
    return f;
  };
  const face: FaceData = { w, h, gw: 4, gh: 4, cells: [bar(4), bar(8), bar(4)], flows: [flow(0), flow(4), flow(0)] };
  const row = (out: Uint8Array): number[] => Array.from(out.slice(8 * w, 9 * w));
  const centre = (r: number[]): number => r.reduce((n, v, x) => n + v * x, 0) / r.reduce((n, v) => n + v, 0);

  it('goes by way of the neutral photo between two expressions that are far apart', () => {
    // Two photos whose bars sit on either side of the neutral one: further from each other than from neutral.
    const far: FaceData = { w, h, gw: 4, gh: 4, cells: [bar(8), bar(12), bar(4)], flows: [flow(0), flow(4), flow(-4)] };
    expect(farApart(far, 1, 2)).toBe(true);
    expect(farApart(far, 0, 1)).toBe(false);
    expect(farApart(face, 1, 1)).toBe(false);
    const m = new FaceMorph(far);
    const out = new Uint8Array(w * h);
    // Half-way the shape is the neutral one and so is the picture: the neutral photo exactly, not a mix of the two.
    m.render({ from: 1, to: 2, amount: 0.5, via: true }, out);
    expect(Array.from(out)).toEqual(Array.from(far.cells[0] as Uint8Array));
    m.render({ from: 1, to: 2, amount: 1, via: true }, out);
    expect(Array.from(out)).toEqual(Array.from(far.cells[2] as Uint8Array));
  });

  it('is the photo itself at either end, and one moved bar (not two faded ones) in between', () => {
    const m = new FaceMorph(face);
    const out = new Uint8Array(w * h);
    m.render({ from: 0, to: 1, amount: 0 }, out);
    expect(Array.from(out)).toEqual(Array.from(face.cells[0] as Uint8Array));
    m.render({ from: 0, to: 1, amount: 1 }, out);
    expect(Array.from(out)).toEqual(Array.from(face.cells[1] as Uint8Array));
    m.render({ from: 0, to: 1, amount: 0.5 }, out);
    const mid = row(out);
    // Half-way the bar is half-way (x 6..8), at full brightness: a dissolve would show two bars at 100.
    expect(centre(mid)).toBeCloseTo(7, 0);
    expect(Math.max(...mid)).toBeGreaterThan(190);
    expect(mid.filter((v) => v > 40).length).toBeLessThanOrEqual(4);
    expect(m.lastFace).toEqual([0, 1]);
  });

  it('moves the mouth area only, toward the mouth-shape photo', () => {
    const m = new FaceMorph(face);
    const out = new Uint8Array(w * h);
    m.render({ from: 0, to: 0, amount: 0, mouths: [{ frame: 1, amount: 1 }], mouth: { x: 0.5, y: 0.5, rx: 0.3, ry: 0.15 } }, out);
    // In the middle rows the bar has moved right; at the top it has not.
    expect(centre(row(out))).toBeGreaterThan(6.3);
    expect(centre(Array.from(out.slice(0, w)))).toBeCloseTo(5, 0);
    expect(m.lastFace).toEqual([0]);
  });

  it('slides the eyelid down with the blink', () => {
    // Photo 2 is the "eyes shut" photo: dark everywhere. The lid covers more of the eye the more the eye is shut.
    const shut: FaceData = { ...face, cells: [new Uint8Array(w * h).fill(200), bar(8), new Uint8Array(w * h).fill(20)] };
    const m = new FaceMorph(shut);
    const lids = [{ x: 0.5, rx: 0.3, top: 0.4, lash: 0.7 }];
    const covered = (blink: number): number => {
      const out = new Uint8Array(w * h);
      m.render({ from: 0, to: 0, amount: 0, blink, blinkFrame: 2, lids }, out);
      let n = 0;
      for (let y = 0; y < h; y++) if ((out[y * w + 8] as number) < 110) n += 1;
      return n;
    };
    expect(covered(0)).toBe(0);
    expect(covered(0.5)).toBeGreaterThan(0);
    expect(covered(1)).toBeGreaterThan(covered(0.5));
  });

  it('reads flows back from their picture', () => {
    const f = new Float32Array(4 * 4 * 2);
    for (let i = 0; i < f.length; i++) f[i] = Math.sin(i) * 9;
    const { bytes, scale } = encodeFlow(f);
    // As an atlas of two photos side by side (the first is the neutral one: no flow).
    const rgba = new Uint8ClampedArray(8 * 4 * 4).fill(128);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
      rgba[(y * 8 + 4 + x) * 4] = bytes[(y * 4 + x) * 2] as number;
      rgba[(y * 8 + 4 + x) * 4 + 1] = bytes[(y * 4 + x) * 2 + 1] as number;
    }
    const back = decodeFlows(rgba, 8, 4, 4, [0, scale], 2);
    expect(Array.from(back[0] as Float32Array).every((v) => v === 0)).toBe(true);
    for (let i = 0; i < f.length; i++) expect(Math.abs((back[1] as Float32Array)[i]! - (f[i] as number))).toBeLessThan(scale / 127);
  });

  it('a blink takes about a third of a second: quick down, slower up', () => {
    expect(BLINK_CLOSE + BLINK_HOLD + BLINK_OPEN).toBeGreaterThan(0.3);
    expect(BLINK_CLOSE + BLINK_HOLD + BLINK_OPEN).toBeLessThan(0.5);
    expect(BLINK_OPEN).toBeGreaterThan(BLINK_CLOSE * 1.5);
    expect(blinkCurve(BLINK_CLOSE + BLINK_HOLD / 2)).toBe(1);
    expect(blinkCurve(BLINK_CLOSE / 2)).toBeLessThan(0.5);
    expect(blinkCurve(10)).toBe(0);
  });
});

describe('ears', () => {
  it('starts on speech quickly, ignores a click and ends after a pause', () => {
    const g = new SpeechGate(600);
    for (let i = 0; i < 50; i++) expect(g.feed(0.003, 20, false)).toBeNull();
    expect(g.feed(0.2, 20, false)).toBeNull(); // one click
    for (let i = 0; i < 10; i++) g.feed(0.003, 20, false);
    let started = -1;
    for (let i = 0; i < 20 && started < 0; i++) if (g.feed(0.1, 20, false) === 'start') started = i;
    expect(started).toBeGreaterThanOrEqual(0);
    expect(started * 20).toBeLessThanOrEqual(200);
    // A whole sentence ends after the full pause.
    for (let i = 0; i < 100; i++) g.feed(0.1, 20, false);
    let ended = -1;
    for (let i = 0; i < 60 && ended < 0; i++) if (g.feed(0.003, 20, false) === 'end') ended = i;
    expect(ended * 20).toBeGreaterThanOrEqual(580);
    expect(g.noise).toBe(false);
  });

  it('tells talk from a cough, and answers a short answer sooner', () => {
    const g = new SpeechGate(750);
    for (let i = 0; i < 50; i++) g.feed(0.003, 20, false);
    // A cough: 200 ms of sound. It starts (the character turns its voice down) but is never "speech".
    const seen: string[] = [];
    for (let i = 0; i < 10; i++) seen.push(g.feed(0.2, 20, false) ?? '');
    let ended = -1;
    for (let i = 0; i < 60 && ended < 0; i++) {
      const c = g.feed(0.003, 20, false);
      if (c) seen.push(c);
      if (c === 'end') ended = i;
    }
    expect(seen.filter(Boolean)).toEqual(['start', 'end']);
    expect(ended * 20).toBeLessThanOrEqual(420);
    // How long there was sound, not sound plus the silence after it.
    expect(g.voicedMs).toBeLessThan(260);
    // "Yes, do that": 0.6 s. It is speech, and it ends sooner than a long sentence would.
    for (let i = 0; i < 20; i++) g.feed(0.003, 20, false);
    const said: string[] = [];
    for (let i = 0; i < 30; i++) said.push(g.feed(0.2, 20, false) ?? '');
    expect(said.filter(Boolean)).toEqual(['start', 'speech']);
    ended = -1;
    for (let i = 0; i < 60 && ended < 0; i++) if (g.feed(0.003, 20, false) === 'end') ended = i;
    expect(ended * 20).toBeGreaterThanOrEqual(460);
    expect(ended * 20).toBeLessThan(600);
  });

  it('needs a louder voice while the character talks (echo guard)', () => {
    const g = new SpeechGate();
    for (let i = 0; i < 50; i++) g.feed(0.004, 20, true);
    for (let i = 0; i < 30; i++) expect(g.feed(0.018, 20, true)).toBeNull();
  });

  it('reports one breath pause inside longer speech (for "mm-hm"), then the end', () => {
    const g = new SpeechGate(650);
    for (let i = 0; i < 20; i++) g.feed(0.003, 20, false);
    const seen: string[] = [];
    const run = (rms: number, n: number) => {
      for (let i = 0; i < n; i++) {
        const c = g.feed(rms, 20, false);
        if (c) seen.push(c);
      }
    };
    run(0.1, 150); // 3 s: too early for mm-hm
    run(0.003, 25);
    run(0.1, 150); // 6.5 s in
    run(0.003, 25); // pause
    run(0.1, 20);
    run(0.003, 40); // a breath, then the end
    expect(seen.join(',')).toBe('start,speech,pause,pause,end');
  });

  it('writes a 16 kHz WAV and reads raw PCM', () => {
    const wav = toWav([new Float32Array(48000)], 48000);
    expect(wav.size).toBe(44 + 16000 * 2);
    const pcm = pcmFrom(new Int16Array([1, -2, 3]).buffer);
    expect(Array.from(pcm.samples)).toEqual([1, -2, 3]);
    expect(pcm.rate).toBe(24000);
  });
});

/** A voice that "plays" each piece at once and reports idle on `flush`. */
class FakeVoice implements LiveVoice {
  said: { text: string; mood: string }[] = [];
  fillers: string[] = [];
  speaking = false;
  whiskering = false;
  stops = 0;
  holds: boolean[] = [];
  canHold = false;
  get hold(): ((on: boolean) => void) | undefined {
    return this.canHold ? (on) => void this.holds.push(on) : undefined;
  }
  ducked = false;
  duck(on: boolean): void {
    this.ducked = on;
  }
  private l = new Set<(e: VoiceEvent) => void>();
  say(text: string, mood: never): void {
    this.said.push({ text, mood });
    this.speaking = true;
    this.l.forEach((f) => f({ type: 'start', text, mood, filler: false }));
  }
  filler(text: string): void {
    this.fillers.push(text);
  }
  stop(): void {
    this.stops += 1;
    this.speaking = false;
  }
  flush(): void {
    this.speaking = false;
    this.l.forEach((f) => f({ type: 'idle' }));
  }
  onEvent(f: (e: VoiceEvent) => void): () => void {
    this.l.add(f);
    return () => this.l.delete(f);
  }
}

function fakeBackend(replies: string[]) {
  const calls: ChatRequest[] = [];
  const worker = { started: [] as string[], added: [] as string[], answers: [] as string[], permissions: [] as string[], listener: null as null | ((e: never) => void) };
  const saved: { name: string; fact: string }[] = [];
  const backend: LiveBackend = {
    async chat(req) {
      calls.push(req);
      const text = replies.shift() ?? 'SKIP';
      if (req.onDelta) for (const piece of text.match(/.{1,7}/gs) ?? []) req.onDelta(piece);
      return text;
    },
    worker: {
      start: async (b) => void worker.started.push(b),
      add: async (t) => void worker.added.push(t),
      stop: async () => undefined,
      answer: async (_id, a) => void worker.answers.push(a),
      permission: async (id, allow) => void worker.permissions.push(`${id}:${allow}`),
      subscribe: (l) => {
        worker.listener = l as never;
        return () => undefined;
      },
      place: () => 'test project',
      link: () => null,
    },
    memory: { recall: async () => ['Likes dark themes'], save: async (f) => (saved.push(...f), f.length) },
    user: async () => 'Ben',
  };
  return { backend, calls, worker, saved };
}

describe('director', () => {
  it('greets, talks, starts the worker and keeps the conversation', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend, worker, calls } = fakeBackend(['[smirk] A snake game. Fine. [thinking] Walls or wrap-around?\n@@start: Make a snake game in one HTML file.\n']);
    const d = new LiveDirector({ persona: personaById('rook'), backend, voice });
    await d.start();
    expect(voice.said[0]?.text).toContain('Rook');
    voice.flush();
    d.userSaid('make me a snake game');
    await vi.advanceTimersByTimeAsync(50);
    expect(worker.started).toEqual(['Make a snake game in one HTML file.']);
    expect(voice.said.map((s) => s.text)).toContain('Walls or wrap-around?');
    expect(calls[0]?.messages[0]?.content).toContain('talking with Ben');
    expect(calls[0]?.messages[0]?.content).toContain('Likes dark themes');
    const state = d.getState();
    expect(state.lines.map((l) => l.who)).toEqual(['them', 'you', 'them']);
    expect(state.work.some((w) => w.backstage && w.title.startsWith('Brief:'))).toBe(true);
    await d.stop();
    vi.useRealTimers();
  });

  it('fills a slow answer with word whiskers: mm, then hmm, then hold lines, never dead air', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend } = fakeBackend([]);
    let release: (() => void) | null = null;
    const rook = personaById('rook');
    const d = new LiveDirector({ persona: rook, backend, voice });
    await d.start();
    voice.flush();
    backend.chat = (req) =>
      new Promise((resolve) => {
        release = () => {
          req.onDelta?.('[happy] Got it.');
          resolve('[happy] Got it.');
        };
      });
    d.userSaid('build me a thing');
    // A normal answer arrives within a second: nothing is said to fill that.
    await vi.advanceTimersByTimeAsync(1000);
    expect(voice.fillers.length).toBe(0);
    await vi.advanceTimersByTimeAsync(300);
    expect(rook.whiskers.ack).toContain(voice.fillers[0]);
    await vi.advanceTimersByTimeAsync(1400);
    expect(rook.whiskers.think).toContain(voice.fillers[1]);
    await vi.advanceTimersByTimeAsync(3400);
    expect(rook.whiskers.hold).toContain(voice.fillers[2]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(voice.fillers.length).toBe(4);
    // After two "still on it"s it waits quietly.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(voice.fillers.length).toBe(4);
    (release as unknown as () => void)();
    await vi.advanceTimersByTimeAsync(10_000);
    // Once the answer speaks, the whiskers stop.
    expect(voice.fillers.length).toBe(4);
    expect(voice.said.at(-1)?.text).toBe('Got it.');
    backend.chat = async () => 'SKIP';
    await d.stop();
    vi.useRealTimers();
  });

  it('says mm the moment you stop talking and mm-hm when you pause, without taking the floor', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend } = fakeBackend(['[happy] Sure.']);
    const pip = personaById('pip');
    const d = new LiveDirector({ persona: pip, backend, voice });
    await d.start();
    voice.flush();
    d.bargeIn();
    d.paused();
    expect(pip.whiskers.back).toContain(voice.fillers[0]);
    d.paused();
    expect(voice.fillers.length).toBe(1);
    expect(d.getState().phase).toBe('hearing');
    d.heard();
    // No sound when you stop (the answer itself comes within a few hundred ms): a nod instead.
    expect(voice.fillers.length).toBe(1);
    expect(d.getState().nods).toBe(2);
    d.heardWords('hello');
    await vi.advanceTimersByTimeAsync(400);
    expect(voice.fillers.length).toBe(1);
    d.chattiness = 0;
    await vi.advanceTimersByTimeAsync(6000);
    voice.flush();
    d.bargeIn();
    d.paused();
    expect(voice.fillers.length).toBe(1);
    await d.stop();
    vi.useRealTimers();
  });

  it('keeps working without asking when told to, but still asks about risky actions', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend, worker } = fakeBackend(['[happy] Got it, I will stop bugging you.\n@@auto: on\n@@allow\n']);
    const d = new LiveDirector({ persona: personaById('rook'), backend, voice });
    await d.start();
    voice.flush();
    const emit = worker.listener as unknown as (e: object) => void;
    emit({ type: 'run_started' });
    emit({ type: 'permission_requested', requestId: 'p1', tool: 'bash', summary: 'run npm test', dangerous: false });
    expect(worker.permissions).toEqual([]);
    expect(d.getState().permission?.requestId).toBe('p1');
    d.userSaid('just keep going, stop asking me');
    await vi.advanceTimersByTimeAsync(50);
    expect(d.getState().autoApprove).toBe(true);
    expect(worker.permissions).toContain('p1:true');
    emit({ type: 'permission_resolved', requestId: 'p1' });
    emit({ type: 'permission_requested', requestId: 'p2', tool: 'bash', summary: 'npm run build', dangerous: false });
    expect(worker.permissions).toContain('p2:true');
    emit({ type: 'permission_resolved', requestId: 'p2' });
    emit({ type: 'permission_requested', requestId: 'p3', tool: 'bash', summary: 'rm -rf build', dangerous: true });
    expect(worker.permissions).not.toContain('p3:true');
    expect(d.getState().permission?.requestId).toBe('p3');
    backend.chat = async () => 'SKIP';
    await d.stop();
    vi.useRealTimers();
  });

  it('stops at once when the user barges in and marks the line as cut off', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend } = fakeBackend([]);
    const d = new LiveDirector({ persona: personaById('pip'), backend, voice });
    await d.start();
    expect(voice.speaking).toBe(true);
    d.bargeIn();
    expect(voice.stops).toBeGreaterThan(0);
    expect(d.getState().phase).toBe('hearing');
    expect(d.getState().lines[0]?.cut).toBe(true);
    await d.stop();
    vi.useRealTimers();
  });

  it('a cough does not cancel the answer; real talk does', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend } = fakeBackend([]);
    const d = new LiveDirector({ persona: personaById('sage'), backend, voice });
    await d.start();
    voice.flush();
    let release: (() => void) | null = null;
    backend.chat = (req) =>
      new Promise((resolve) => {
        release = () => {
          req.onDelta?.('[neutral] Blue it is.');
          resolve('[neutral] Blue it is.');
        };
      });
    d.userSaid('make it blue');
    await vi.advanceTimersByTimeAsync(100);
    const stops = voice.stops;
    // A cough while it thinks: the voice is turned down, nothing is cancelled.
    d.stir();
    expect(voice.ducked).toBe(true);
    d.heardNothing();
    expect(voice.ducked).toBe(false);
    expect(voice.stops).toBe(stops);
    (release as unknown as () => void)();
    await vi.advanceTimersByTimeAsync(50);
    expect(voice.said.at(-1)?.text).toBe('Blue it is.');
    // Real talk stops it.
    d.stir();
    d.bargeIn();
    expect(voice.stops).toBeGreaterThan(stops);
    expect(d.getState().lines.at(-1)?.cut).toBe(true);
    backend.chat = async () => 'SKIP';
    await d.stop();
    vi.useRealTimers();
  });

  it('does not answer half a sentence: words heard while the user is talking again wait for the rest', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend, calls } = fakeBackend(['[happy] Done.']);
    const d = new LiveDirector({ persona: personaById('pip'), backend, voice });
    await d.start();
    voice.flush();
    d.stir();
    d.bargeIn();
    d.heard(2);
    // They only paused: they are talking again when the first half comes back as text.
    d.stir();
    d.bargeIn();
    d.heardWords('I want a website');
    await vi.advanceTimersByTimeAsync(50);
    expect(calls.length).toBe(0);
    expect(d.getState().phase).toBe('hearing');
    d.heard(2);
    d.heardWords('with a dark theme');
    await vi.advanceTimersByTimeAsync(50);
    expect(calls.length).toBe(1);
    expect(d.getState().lines.filter((l) => l.who === 'you').map((l) => l.text)).toEqual(['I want a website with a dark theme']);
    backend.chat = async () => 'SKIP';
    await d.stop();
    vi.useRealTimers();
  });

  it('"yeah" said over the character does not stop it; real words do; half a sentence waits for the rest', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    voice.canHold = true;
    const { backend, calls } = fakeBackend(['[happy] Blue, got it.']);
    const d = new LiveDirector({ persona: personaById('pip'), backend, voice });
    await d.start();
    // The greeting is playing. The user says "yeah" over it.
    const stops = voice.stops;
    d.stir();
    d.bargeIn();
    expect(voice.holds).toEqual([true]);
    expect(voice.stops).toBe(stops);
    d.heard(0.6);
    d.heardWords('Yeah.');
    expect(voice.holds).toEqual([true, false]);
    expect(voice.stops).toBe(stops);
    expect(calls.length).toBe(0);
    expect(d.getState().lines[0]?.cut).toBeUndefined();
    // A cough over it: the same.
    d.stir();
    d.bargeIn();
    d.heardNothing();
    expect(voice.holds).toEqual([true, false, true, false]);
    // Real words: it stops for good and answers them.
    d.stir();
    d.bargeIn();
    d.heard(1.5);
    d.heardWords('Wait, make it blue and');
    expect(voice.stops).toBeGreaterThan(stops);
    expect(d.getState().lines[0]?.cut).toBe(true);
    // ... but "and" is not the end of a sentence: no answer yet.
    await vi.advanceTimersByTimeAsync(500);
    expect(calls.length).toBe(0);
    d.stir();
    d.bargeIn();
    d.heard(1);
    d.heardWords('a bit bigger.');
    await vi.advanceTimersByTimeAsync(50);
    expect(calls.length).toBe(1);
    expect(d.getState().lines.filter((l) => l.who === 'you').map((l) => l.text)).toEqual(['Wait, make it blue and a bit bigger.']);
    // Left hanging, it answers what there is after a moment.
    voice.flush();
    d.heard(1);
    d.heardWords('and also the');
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls.length).toBe(2);
    backend.chat = async () => 'SKIP';
    await d.stop();
    vi.useRealTimers();
  });

  it('asks one question and stops, and leaves no empty line when cut off before a word', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend, worker } = fakeBackend(['[thinking] Really? Okay. What colour do you want it? And how big should it be? I can also add a logo.\n@@start: a poster\n']);
    const d = new LiveDirector({ persona: personaById('vesper'), backend, voice });
    await d.start();
    voice.flush();
    d.userSaid('make a poster');
    await vi.advanceTimersByTimeAsync(50);
    const said = voice.said.map((x) => x.text).join(' ');
    expect(said).toContain('Really?');
    expect(said).toContain('What colour do you want it?');
    expect(said).not.toContain('how big');
    expect(said).not.toContain('logo');
    // The brief still goes to the worker.
    expect(worker.started).toEqual(['a poster']);
    voice.flush();
    // Cut off while thinking, before any word: no empty line is left for the model to see.
    backend.chat = () => new Promise(() => undefined);
    d.userSaid('blue');
    await vi.advanceTimersByTimeAsync(20);
    d.bargeIn();
    expect(d.getState().lines.every((l) => l.text.trim().length > 0)).toBe(true);
    backend.chat = async () => 'SKIP';
    await d.stop();
    vi.useRealTimers();
  });

  it('announces the finish through the narrator and updates memory', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend, worker, saved } = fakeBackend(['[happy] Sure thing!\n@@start: do it\n', '{"facts":[{"name":"likes-snake","fact":"Ben likes snake games"}]}', '[excited] Your snake game is done, it is in index.html!']);
    const d = new LiveDirector({ persona: personaById('pip'), backend, voice });
    await d.start();
    voice.flush();
    d.userSaid('snake game please');
    await vi.advanceTimersByTimeAsync(10);
    voice.flush();
    worker.listener?.({ type: 'run_started' } as never);
    worker.listener?.({ type: 'run_finished', status: 'completed', final_text: 'Made index.html' } as never);
    await vi.advanceTimersByTimeAsync(3000);
    expect(saved.map((s) => s.fact)).toContain('Ben likes snake games');
    expect(voice.said.map((s) => s.text).join(' ')).toContain('Your snake game is done');
    await d.stop();
    vi.useRealTimers();
  });

  it('reads the memory keeper JSON', () => {
    expect(parseFacts('```json\n{"facts":[{"name":"role","fact":"Ben builds AI servers"}]}\n```')).toEqual([{ name: 'live-role', fact: 'Ben builds AI servers' }]);
    expect(parseFacts('nothing')).toEqual([]);
  });
});

describe('live calls', () => {
  it('names the character in the id and keeps calls newest first', async () => {
    const id = newCallId('rook');
    expect(id.startsWith('live_rook-')).toBe(true);
    expect(callPersona(id)).toBe('rook');
    expect(callPersona('live_abc')).toBeNull();
    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) } as unknown as Storage;
    const store = localCallStore('k', storage);
    await store.save({ id: 'a', title: 't', persona: 'pip', createdAt: 1, updatedAt: 1, lines: [] });
    await store.save({ id: 'b', title: callTitle([{ who: 'you', text: 'fix the build' }], 'Pip'), persona: 'pip', createdAt: 2, updatedAt: 2, lines: [{ who: 'you', text: 'fix the build' }] });
    expect((await store.list()).map((c) => c.id)).toEqual(['b', 'a']);
    expect((await store.load('b'))?.title).toBe('fix the build');
    await store.remove('a');
    expect((await store.list()).length).toBe(1);
  });

  it('turns attitude dials from spoken words', () => {
    const rook = personaById('rook').attitude;
    expect(tuneAttitude(rook, 'humour up 10%', rook).humour).toBe(Math.min(100, rook.humour + 10));
    expect(tuneAttitude(rook, 'polite filter down 20%', rook).bluntness).toBe(Math.min(100, rook.bluntness + 20));
  });
});

describe('noises are not sentences', () => {
  it('ignores coughs, throat clears and lone fillers', async () => {
    const { isNoise } = await import('../src/live/director');
    for (const t of ['', '...', '[coughing]', '(clears throat)', '*cough*', 'Hm.', 'Ahem.', 'Thank you.', 'you']) expect(isNoise(t)).toBe(true);
    for (const t of ['Hmm, what about the logs?', 'yes', 'no', 'go on', 'Thank you, that worked']) expect(isNoise(t)).toBe(false);
  });
});
