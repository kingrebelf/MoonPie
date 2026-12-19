import { describe, expect, it, vi } from 'vitest';
import { LiveDirector, isBackchannel, looksUnfinished, parseFacts, type ChatRequest, type LiveBackend, type LiveVoice, type VoiceEvent } from '../src/live/director';
import { initialMeeting, meetingSpeech, pauseRequested, planMeeting, readMeeting, type Meeting } from '../src/live/meeting';
import { handoff } from '../src/live/delegation';
import { project } from '../src/live/portrait';
import { LANDMARKS, TRIANGLES } from '../src/live/faces/landmarks';
import { spokenForm, phraseGap, trimSpeech, SpeechTrack } from '../src/live/speech';
import { MOOD_PROSODY } from '../src/live/voice';
import { FRAME, MOOD_FRAME, PhotoRig } from '../src/live/photo';
import { MOODS, PERSONAS, allWhiskers, personaById, talkerSystem } from '../src/live/personas';
import { CLIPS, reactionBank } from '../src/live/reactions';
import { TalkParser, parseNarration, parseTalk, VOCALS, type Vocal } from '../src/live/protocol';
import { LiveSpeaker, SpeechGate, pcmFrom, toWav, voiceRequest } from '../src/live/voice';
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
    expect(p.feed('I think we should probably go with the dark theme ')).toEqual([]);
    const out = p.feed('and keep the letters big ');
    expect(out[0]).toMatchObject({ type: 'say', text: 'I think we should probably go with the dark theme' });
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
    expect(log.items[0]).toMatchObject({ state: 'info', title: 'Started working on it' });
    const tool = log.items.find((entry) => entry.kind === 'tool');
    expect(tool?.state).toBe('running');
    log.apply({ type: 'tool_call_finished', toolCallId: 't1', name: 'write_file', ok: true, output: '' });
    expect(tool?.state).toBe('ok');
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
      for (const kind of ['think', 'back'] as const) expect(p.whiskers[kind].length).toBeGreaterThan(0);
      expect(allWhiskers(p).length).toBeLessThanOrEqual(3);
      // Whiskers are cached as audio, so they must be short.
      for (const w of allWhiskers(p)) expect(w.split(/\s+/).length).toBeLessThanOrEqual(6);
      // Tone only: no life story anywhere a model could pick it up and run with it.
      expect(Object.keys(p)).not.toContain('backstory');
      expect(LANDMARKS[p.id]).toHaveLength(32);
      for (const mood of MOODS) expect(MOOD_PROSODY[mood].speed).toBeGreaterThan(0);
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
    for (let i = 0; i < 20; i++) {
      f.step(1 / 60, 0);
      seen.push(f.weights[FRAME.smile] as number);
    }
    // Every frame moves a little (eased: slow, quicker, slow), and it arrives in about a fifth of a second.
    for (let i = 1; i < seen.length; i++) expect((seen[i] as number) - (seen[i - 1] as number)).toBeLessThan(0.14);
    expect((seen[1] as number) - (seen[0] as number)).toBeLessThan(0.06);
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
    for (let i = 0; i < 12; i++) f.step(1 / 60, 0);
    expect(f.weights[FRAME.sad]).toBe(0);
    for (let i = 0; i < 60; i++) f.step(1 / 60, 0);
    expect(top(f)).toBe(FRAME.sad);
    // "Thinking" for a moment only (a quick answer) never shows at all.
    f.setMood('thinking');
    for (let i = 0; i < 18; i++) f.step(1 / 60, 0);
    f.setMood('sad');
    for (let i = 0; i < 30; i++) f.step(1 / 60, 0);
    expect(f.weights[FRAME.thinking]).toBe(0);
    // A laugh is sudden: at once.
    f.setMood('laugh');
    f.step(1 / 60, 0);
    expect(f.weights[FRAME.laugh]).toBeGreaterThan(0);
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

  it('a laughing face keeps the laugh and articulates while talking', () => {
    const f = rig(0.5);
    f.settle('laugh');
    for (let i = 0; i < 20; i++) f.step(1 / 60, 0.8);
    expect(top(f)).toBe(FRAME.laugh);
    expect(f.mouth).toBeGreaterThan(0.95);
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
    expect(ended * 20).toBeGreaterThanOrEqual(500);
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
  ducked = false;
  duck(on: boolean): void {
    this.ducked = on;
  }
  canHold = false;
  holds: boolean[] = [];
  get hold(): ((on: boolean) => boolean) | undefined {
    return this.canHold ? (on) => (this.holds.push(on), true) : undefined;
  }
  private l = new Set<(e: VoiceEvent) => void>();
  say(text: string, mood: never): void {
    this.said.push({ text, mood });
    this.speaking = true;
    this.l.forEach((f) => f({ type: 'start', text, mood, filler: false }));
  }
  reactions: Vocal[] = [];
  react(cue: Vocal): void {
    this.reactions.push(cue);
    this.speaking = true;
    this.l.forEach((f) => f({ type: 'start', ...VOCALS[cue], filler: false }));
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

  it('waits for the answer and uses at most one short filler on a slow turn', async () => {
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
    await vi.advanceTimersByTimeAsync(2500);
    expect(voice.fillers).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    expect(rook.whiskers.think).toContain(voice.fillers[0]);
    await vi.advanceTimersByTimeAsync(20_000);
    (release as unknown as () => void)();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(voice.fillers).toHaveLength(1);
    expect(voice.said.at(-1)?.text).toBe('Got it.');
    backend.chat = async () => 'SKIP';
    await d.stop();
    vi.useRealTimers();
  });

  it('acknowledges a pause once, then leaves room for the reply', async () => {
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
    expect(voice.fillers).toHaveLength(1);
    expect(d.getState().nods).toBe(1);
    d.heardWords('hello');
    await vi.advanceTimersByTimeAsync(400);
    expect(voice.fillers).toHaveLength(1);
    d.chattiness = 0;
    await vi.advanceTimersByTimeAsync(13000);
    voice.flush();
    d.bargeIn();
    d.paused();
    d.heard(1);
    expect(d.getState().nods).toBe(2);
    expect(voice.fillers).toHaveLength(1);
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

  it('"yeah" said over the character does not stop it; real words do; half a sentence waits for the rest', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    voice.canHold = true;
    const { backend, calls } = fakeBackend(['[happy] Blue, got it.']);
    const d = new LiveDirector({ persona: personaById('pip'), backend, voice });
    await d.start();
    expect(voice.speaking).toBe(true);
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
    // A cough over it: the same.
    d.stir();
    d.bargeIn();
    d.heardNothing();
    expect(voice.holds).toEqual([true, false, true, false]);
    expect(d.getState().phase).toBe('speaking');
    // Real words: it stops for good.
    d.stir();
    d.bargeIn();
    d.heard(1.5);
    d.heardWords('Wait, make it blue and');
    expect(voice.stops).toBeGreaterThan(stops);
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
    backend.chat = async () => 'SKIP';
    await d.stop();
    vi.useRealTimers();
  });

  it('knows a listener\'s "yeah" from a turn, and half a sentence from a whole one', () => {
    for (const t of ['Yeah.', 'uh-huh', 'Okay!', 'mm-hm', '[coughs]']) expect(isBackchannel(t)).toBe(true);
    for (const t of ['Yeah, but make it blue', 'stop', 'no']) expect(isBackchannel(t)).toBe(false);
    for (const t of ['I want it blue and', 'so the thing is,', 'maybe...']) expect(looksUnfinished(t)).toBe(true);
    for (const t of ['Make it blue.', 'What time is it?', 'the blue one']) expect(looksUnfinished(t)).toBe(false);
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

describe('Live performance', () => {
  it('tags on short spoken beats override idle dwell, even for thinking', () => {
    for (const rate of [30, 60, 120]) {
      const rig = new PhotoRig(undefined, () => 0.95);
      rig.setMood('happy');
      for (let i = 0; i < rate * 0.3; i++) rig.step(1 / rate, 0.2, { speaking: true });
      rig.setMood('thinking');
      for (let i = 0; i < rate * 0.25; i++) rig.step(1 / rate, 0.1, { speaking: true });
      expect(rig.weights[FRAME.thinking]).toBeCloseTo(1, 2);
      rig.setMood('neutral');
      for (let i = 0; i < rate * 0.4; i++) rig.step(1 / rate, 0);
      expect(rig.weights[FRAME.thinking]).toBeCloseTo(1, 2);
    }
  });

  it('releases a brief wink even if the tag lasts an entire sentence', () => {
    const rig = new PhotoRig();
    rig.setMood('wink');
    for (let i = 0; i < 10; i++) rig.step(1 / 30, 0.2, { speaking: true });
    expect(rig.weights[FRAME.wink]).toBeGreaterThan(0.98);
    for (let i = 0; i < 32; i++) rig.step(1 / 30, 0.2, { speaking: true });
    expect(rig.weights[FRAME.smirk]).toBeGreaterThan(0.98);
  });

  it('keeps all 192 heads connected as the lids, jaw and lips move', () => {
    for (const poses of Object.values(LANDMARKS)) {
      const rig = new PhotoRig();
      const p = new Float32Array(poses[0]!.length);
      for (let f = 0; f < poses.length; f++) {
        rig.weights.fill(0);
        rig.weights[f] = 1;
        for (const v of [-1, 0, 1, 2, 3]) {
          rig.visemes.fill(0);
          if (v >= 0) rig.visemes[v] = 1;
          rig.mouth = rig.blink = v < 0 ? 0 : 1;
          rig.jaw = v < 1 ? 0 : 1;
          project(rig, poses, p);
          let min = Infinity;
          for (let n = 0; n < TRIANGLES.length; n += 3) {
            const a = TRIANGLES[n]! * 3, b = TRIANGLES[n + 1]! * 3, c = TRIANGLES[n + 2]! * 3;
            const area = (p[b]! - p[a]!) * (p[c+1]! - p[a+1]!) - (p[c]! - p[a]!) * (p[b+1]! - p[a+1]!);
            min = Math.min(min, area);
          }
          expect(min).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it('expands pronunciation only for synthesis and keeps natural phrases together', () => {
    const text = 'Dr. Lee, try MoonPie at 30 FPS and 60 Hz.';
    expect(parseTalk(text)).toEqual([{ type: 'say', mood: 'neutral', text }]);
    expect(spokenForm(text)).toBe('Dr. Lee, try Moon Pie at 30 frames per second and 60 hertz.');
    expect(spokenForm('8 GB of VRAM, 3.5 GHz, 1 ms, v0.5.6.')).toBe('8 gigabytes of vee ram, 3.5 gigahertz, 1 millisecond, version 0 point 5 point 6.');
    expect(phraseGap('For example,')).toBe(0);
    expect(phraseGap('That works.')).toBeGreaterThan(0);
    const p = new TalkParser();
    const items = [...p.feed('[warm] That worked. *si'), ...p.feed('ghs* [smile] Finally.'), ...p.end()];
    expect(items.map((o) => o.type === 'say' && o.mood)).toEqual(['tender', 'weary', 'happy']);
  });

  it('trims only the outer padding, keeping a soft consonant and a pause', () => {
    const samples = new Int16Array(24000);
    samples.fill(4000, 2400, 4800);
    samples.fill(80, 14400, 16800);
    const pcm = trimSpeech({ samples, rate: 24000 });
    expect(pcm.samples.length).toBe(16800 - 2400 + 11 * 240);
    expect(pcm.samples[0]).toBe(0);
    expect(pcm.samples.at(-1700)).toBe(80);
    const track = new SpeechTrack(pcm.samples, pcm.rate);
    expect(track.level(0.07)).toBeGreaterThan(0.5);
    expect(track.level(0.3)).toBe(0);
    expect(track.vowel(0.3)).toBe(0);
    expect(track.level(2)).toBe(0);
  });

  it('recovers once from streamed tool XML without speaking it or duplicating work', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend, worker, calls } = fakeBackend(['<tool_call>\n<function=write_file>\n@@start: wrong', '[determined] I’ll start with the timer.\n@@start: Make a timer.']);
    const d = new LiveDirector({ persona: personaById('sage'), backend, voice, remember: false });
    await d.start();
    voice.flush();
    d.userSaid('Make me a timer.');
    await vi.advanceTimersByTimeAsync(20);
    expect(calls.length).toBe(2);
    expect(worker.started).toEqual(['Make a timer.']);
    expect(voice.said.at(-1)?.text).toBe('I’ll start with the timer.');
    expect(voice.said.some((s) => s.text.includes('function'))).toBe(false);
    await d.stop();
    vi.useRealTimers();
  });
});

describe('Live under load', () => {
  it('keeps captions and history if neither the server nor the device can speak', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('speechSynthesis', undefined);
    const persona = personaById('rook');
    const { backend } = fakeBackend(['[smirk] Still here. [happy] Loud and clear.']);
    const voice = new LiveSpeaker(persona, () => new Promise(() => {}));
    const d = new LiveDirector({ persona, backend, voice, remember: false });
    try {
      await d.start();
      d.userSaid('Hello?');
      await vi.advanceTimersByTimeAsync(4550);
      expect(d.getState().caption).toBe('Still here.');
      await vi.advanceTimersByTimeAsync(3000);
      expect(d.getState().lines.at(-1)?.text).toBe('Still here. Loud and clear.');
      expect(d.getState().phase).toBe('listening');
    } finally {
      await d.stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('discards a stalled transcription and cancels the underlying request', async () => {
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      const cancelled = vi.fn();
      const run = (signal: AbortSignal) => new Promise<string>(() => signal.addEventListener('abort', cancelled));
      const words = voiceRequest(parent.signal, 500, run);
      await vi.advanceTimersByTimeAsync(501);
      expect(await words).toBeNull();
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(await voiceRequest(parent.signal, 500, async () => 'Next')).toBe('Next');
      const pending = voiceRequest(parent.signal, 500, run);
      parent.abort();
      expect(await pending).toBeNull();
      expect(cancelled).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not restart a call that was ended while memory loaded', async () => {
    const voice = new FakeVoice();
    const { backend } = fakeBackend([]);
    const d = new LiveDirector({ persona: personaById('sage'), backend, voice });
    const starting = d.start();
    await d.stop();
    await starting;
    expect(d.getState().phase).toBe('off');
    expect(voice.said).toHaveLength(0);
    await d.stop();
    expect(voice.stops).toBe(1);
  });
});

it('answers a spoken opinion or chat-only turn without dispatching a duplicate job', async () => {
  vi.useFakeTimers();
  const voice = new FakeVoice();
  const { backend, worker } = fakeBackend([
    '[smirk] Captain Crumbs.\n@@start: invent five names',
    '[happy] Aye, captain.\n@@add: write a story',
    '[determined] A wheel with a bite taken out of it.\n@@start: create a logo',
  ]);
  backend.user = async () => 'owner';
  const d = new LiveDirector({ persona: personaById('rook'), backend, voice, remember: false });
  try {
    await d.start();
    expect(voice.said[0]?.text).not.toContain('owner');
    voice.flush();
    d.heardWords('What would you name a pirate mouse?');
    await vi.advanceTimersByTimeAsync(20);
    expect(voice.said.at(-1)?.text).toBe('Captain Crumbs.');
    expect(worker.started).toHaveLength(0);
    voice.flush();
    d.userSaid('Just chatting. I bet he loves cheese.');
    await vi.advanceTimersByTimeAsync(20);
    expect(worker.started).toHaveLength(0);
    expect(worker.added).toHaveLength(0);
    voice.flush();
    d.userSaid('What would you call his ship? Also create a logo for it.');
    await vi.advanceTimersByTimeAsync(20);
    expect(worker.started).toEqual(['create a logo']);
  } finally {
    await d.stop();
    vi.useRealTimers();
  }
});

it('listens again after every short spoken answer even if the stream ends after playback', async () => {
  vi.useFakeTimers();
  const voice = new FakeVoice();
  const { backend } = fakeBackend([]);
  const d = new LiveDirector({ persona: personaById('rook'), backend, voice, remember: false });
  let n = 0;
  backend.chat = async (req) => {
    const line = '[smirk] Another name for the diner? [happy] Number ' + ++n + '.\n@@';
    req.onDelta?.(line);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return line;
  };
  try {
    await d.start();
    voice.flush();
    for (let turn = 1; turn <= 4; turn++) {
      d.stir();
      d.bargeIn();
      d.heard(1);
      d.heardWords('What would you name the diner?');
      await vi.advanceTimersByTimeAsync(10);
      expect(voice.said.at(-1)?.text).toBe('Number ' + turn + '.');
      voice.flush();
      await vi.advanceTimersByTimeAsync(600);
      expect(d.getState().phase).toBe('listening');
      expect(d.getState().caption).toBe('');
      expect(d.getState().lines.at(-1)?.text).toContain('Number ' + turn);
    }
  } finally {
    await d.stop();
    vi.useRealTimers();
  }
});

describe('performed reactions', () => {
  it('uses cues for streamed stage directions and legacy breath spellings without touching abbreviations', () => {
    const parser = new TalkParser();
    const text = 'Hhhhh. Right. [gasps] HTTP is up. *sighs* (chuckles) H H H. Hhhaaah.';
    const out = [...[...text].flatMap((letter) => parser.feed(letter)), ...parser.end()];
    expect(out.filter((o) => o.type === 'say').map((o) => o.vocal ?? o.text))
      .toEqual(['sigh', 'Right.', 'gasp', 'HTTP is up.', 'sigh', 'chuckle', 'sigh', 'sigh']);
    expect(parseTalk('[laugh] Really?')[0]).toMatchObject({ text: 'Really?', mood: 'laugh' });
  });

  it('provides real audio for every character and every reaction', async () => {
    for (const persona of PERSONAS) {
      const bank = await reactionBank(persona.id);
      for (const key of [...Object.values(CLIPS), 'exhale', 'back'] as const) {
        const data = atob(bank[key]);
        expect(data.slice(0, 3)).toBe('ID3');
        expect(data.length).toBeGreaterThan(800);
      }
    }
  });

  it('sends only actual dialogue to the speech engine and displays accessible captions', async () => {
    vi.useFakeTimers();
    const voice = new FakeVoice();
    const { backend } = fakeBackend(['[sigh] Right. [gasp] Wait. [chuckle] Okay.']);
    const d = new LiveDirector({ persona: personaById('rook'), backend, voice, remember: false });
    try {
      await d.start();
      voice.flush();
      d.userSaid('That was me clearing my throat.');
      await vi.advanceTimersByTimeAsync(10);
      expect(voice.reactions).toEqual(['sigh', 'gasp', 'chuckle']);
      expect(voice.said.slice(1).map((line) => line.text)).toEqual(['Right.', 'Wait.', 'Okay.']);
      expect(d.getState().lines.at(-1)?.text).toBe('[sighs] Right. [gasps] Wait. [chuckles] Okay.');
    } finally {
      await d.stop();
      vi.useRealTimers();
    }
  });

  it('never spells a cue in browser fallback and stops it on interruption', async () => {
    vi.useFakeTimers();
    const synth = { speak: vi.fn(), cancel: vi.fn(), getVoices: () => [{ localService: true, lang: 'en-US', name: 'David' }] };
    vi.stubGlobal('speechSynthesis', synth);
    vi.stubGlobal('SpeechSynthesisUtterance', class {});
    const fetchSpeech = vi.fn(async () => null);
    const speaker = new LiveSpeaker(personaById('rook'), fetchSpeech);
    const events: VoiceEvent[] = [];
    speaker.onEvent((e) => events.push(e));
    try {
      speaker.react('sigh');
      speaker.react('gasp');
      await vi.advanceTimersByTimeAsync(100);
      speaker.stop();
      await vi.advanceTimersByTimeAsync(1000);
      expect(events).toEqual([{ type: 'start', text: '[sighs]', mood: 'weary', filler: false }]);
      expect(synth.speak).not.toHaveBeenCalled();
      expect(fetchSpeech).not.toHaveBeenCalled();
    } finally {
      speaker.close();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

it('handles an explicit request to stop locally, even while the agent is starting', async () => {
  vi.useFakeTimers();
  const voice = new FakeVoice();
  const { backend, calls, worker } = fakeBackend(['[happy] Starting.\n@@start: make a timer', '[sigh] Fine.\n@@start: stop all the work']);
  const stop = vi.fn(async () => undefined);
  backend.worker.stop = stop;
  backend.worker.start = async (text) => {
    worker.started.push(text);
    await new Promise((resolve) => setTimeout(resolve, 200));
  };
  const d = new LiveDirector({ persona: personaById('rook'), backend, voice, remember: false });
  try {
    await d.start();
    voice.flush();
    d.userSaid('Make a timer');
    await vi.advanceTimersByTimeAsync(30);
    expect(d.getState().work.some((item) => item.title === 'Started working on it')).toBe(false);
    d.heardWords("Nothing for right now. Let's stop all the work.");
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toHaveLength(1);
    expect(stop).toHaveBeenCalledOnce();
    expect(worker.started).toEqual(['make a timer']);
    expect(worker.added).toHaveLength(0);
    expect(voice.reactions).toHaveLength(0);
  } finally {
    await d.stop();
    vi.useRealTimers();
  }
});

it('ignores a brief isolated throat-clear transcript but keeps intentional speech and typing', async () => {
  const voice = new FakeVoice();
  const { backend, calls } = fakeBackend(['Hello.', 'Hey.', 'Hi.']);
  const d = new LiveDirector({ persona: personaById('rook'), backend, voice, remember: false });
  try {
    await d.start();
    voice.flush();
    d.heardWords('E aí', 0.36, 'en-US');
    d.heardWords('(clears throat)', 0.46, 'en-US');
    d.heardWords('Hhhhh.', 0.35, 'en-US');
    expect(calls).toHaveLength(0);
    d.heardWords('E aí?', 0.42, 'pt-BR');
    d.heardWords('E aí, tudo bem?', 1.4, 'en-US');
    d.userSaid('E aí');
    expect(calls).toHaveLength(3);
  } finally {
    await d.stop();
  }
});

describe('Live research and direct text', () => {
  const request = "Hey Rook, I'm wondering if you can look up a website for me and see what's available. I'm looking at era.ca and they have on that page, there's an electronics shop and they usually sell like used servers and stuff. Can you see if you can find an ML350 Gen 9 server? Is there one available? If so, can you link it?";
  const retry = "Don't you have access to tools at a background agent? Can't you just set the background agent on this?";

  it('hands an inventory lookup to the worker once even if the speaker would refuse', async () => {
    const { backend, worker, calls } = fakeBackend(["[bored] I can't browse."]);
    const voice = new FakeVoice();
    const d = new LiveDirector({ persona: personaById('rook'), backend, voice, remember: false });
    await d.start();
    try {
      d.userSaid(request);
      expect(worker.started).toHaveLength(1);
      expect(worker.started[0]).toContain(request);
      expect(worker.started[0]).toContain('web_fetch');
      expect(voice.said.at(-1)?.text).toContain('listing');
      await Promise.resolve();
      d.userSaid(retry);
      expect(worker.started).toHaveLength(1);
      expect(worker.added).toEqual([]);
      expect(calls).toHaveLength(0);
    } finally { await d.stop(); }
  });

  it('recovers a denied request from the previous user message, including an older saved call', async () => {
    const { backend, worker } = fakeBackend([]);
    const d = new LiveDirector({ persona: personaById('rook'), backend, voice: new FakeVoice(), remember: false,
      resume: { id: 'live_rook-old', title: 'Research', persona: 'rook', createdAt: 1, updatedAt: 1, lines: [
        { who: 'you', text: request }, { who: 'them', text: 'Check it yourself.' },
      ] } });
    await d.start();
    try {
      d.userSaid(retry);
      expect(worker.started[0]).toContain('ML350 Gen 9');
      expect(worker.started[0]).not.toContain('yourself');
    } finally { await d.stop(); }
  });

  it('handles spoken domains, plain capability questions and explicit boundaries', () => {
    expect(handoff('Could you check shop dot ca for a new keyboard?')?.kind).toBe('lookup');
    expect(handoff('Search online for museums in Calgary')?.kind).toBe('lookup');
    expect(handoff('Can you browse the web?')?.kind).toBe('capability');
    for (const s of ["Don't look up that website", 'How do I search online?', 'Just brainstorming, find a name for my website', 'I already checked the website.', 'I love era.ca', 'Find a name for my website', 'Look up my local files']) {
      expect(handoff(s, request)).toBeNull();
    }
    expect(handoff(retry, 'Stop all the work.')).toBeNull();
  });

  it('continues an older voice-only history as text while preserving explicit no-tools instructions', async () => {
    const { backend, worker } = fakeBackend(['[happy] Sure.\\n@@start: wrong']);
    const voice = new FakeVoice();
    const d = new LiveDirector({ persona: personaById('rook'), backend, voice, remember: false,
      resume: { id: 'live_rook-old', title: 'Chat', persona: 'rook', createdAt: 1, updatedAt: 1, lines: [
        { who: 'you', text: 'What about a blue door?' }, { who: 'them', text: 'A navy blue one.' },
      ] } });
    await d.start(true);
    try {
      d.userSaid('No tools, just chatting.');
      await Promise.resolve();
      expect(worker.started).toEqual([]);
      expect(voice.said).toEqual([]);
      d.userSaid('Give me matching colors for it');
      expect(worker.started[0]).toContain('navy blue');
      expect(worker.started[0]).toContain('Do not execute earlier requests');
    } finally { await d.stop(); }
  });

  it('keeps full agent answers in history and switches to and from voice without a new worker', async () => {
    const { backend, worker, calls } = fakeBackend(['[happy] Hi again.']);
    const voice = new FakeVoice();
    const data = new Map<string, string>();
    backend.calls = localCallStore('live-test', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) } as unknown as Storage);
    backend.sessionId = () => 'session1';
    const d = new LiveDirector({ persona: personaById('rook'), backend, voice, remember: false });
    await d.start(true);
    const result = 'Verified.\n\n'.repeat(80) + '[Source](https://store.example.com/item)';
    try {
      d.userSaid('Explain this file.');
      expect(worker.started).toEqual(['Explain this file.']);
      worker.listener?.({ type: 'run_started' } as never);
      worker.listener?.({ type: 'run_finished', status: 'completed', final_text: result } as never);
      expect(d.getState().lines.at(-1)).toMatchObject({ agent: true, text: result });
      expect(voice.said).toEqual([]);
      expect(calls).toEqual([]);
      d.setTextOnly(false);
      d.userSaid('Hello there');
      await Promise.resolve();
      expect(voice.said.at(-1)?.text).toContain('Hi again');
      d.setTextOnly(true);
      d.userSaid('Tell me more');
      expect(worker.started.at(-1)).toBe('Tell me more');
    } finally { await d.stop(); }
    const call = await backend.calls.load(d.getState().callId);
    expect(call?.lines.find((l) => l.agent)?.text).toBe(result);
    expect(call?.sessionId).toBe('session1');
  });
});

it('queues simultaneous web permissions and keeps a follow-up from approving or stopping the run', async () => {
  const { backend, worker, calls, saved } = fakeBackend(['[happy] Fine.\\n@@stop\\n@@allow']);
  const stop = vi.fn(async () => undefined);
  backend.worker.stop = stop;
  const voice = new FakeVoice();
  const d = new LiveDirector({ persona: personaById('rook'), backend, voice });
  await d.start();
  try {
    d.userSaid('Can you find a server in stock at era.ca?');
    const emit = worker.listener as unknown as (e: object) => void;
    emit({ type: 'run_started' });
    for (const tool of ['web_fetch', 'web_search']) emit({ type: 'permission_requested', requestId: tool, tool, summary: tool });
    d.userSaid("Don't you have access to tools at a background agent? Can't you just set the background agent on this?");
    expect(calls).toHaveLength(0);
    expect(worker.started).toHaveLength(1);
    expect(worker.permissions).toHaveLength(0);
    expect(stop).not.toHaveBeenCalled();
    expect(d.getState().pendingCount).toBe(2);
    expect(d.getState().permission?.requestId).toBe('web_fetch');
    d.decide(true, 'web_fetch');
    emit({ type: 'permission_resolved', requestId: 'web_fetch' });
    d.decide(true, 'web_fetch');
    expect(worker.permissions).toEqual(['web_fetch:true']);
    expect(d.getState().permission?.requestId).toBe('web_search');
    d.userSaid('No');
    expect(worker.permissions).toEqual(['web_fetch:true', 'web_search:false']);
    emit({ type: 'permission_resolved', requestId: 'web_search', decision: 'deny' });
    expect(d.getState().pendingCount).toBe(0);
    emit({ type: 'run_finished', status: 'completed', final_text: 'Checked the source.' });
  } finally { await d.stop(); }
  expect(saved).toEqual([]);
  expect(calls).toEqual([]);
});

it('does not write a duplicate remembered preference under a new name after a task', async () => {
  const { backend, saved } = fakeBackend(['[happy] Okay.', '{"facts":[{"name":"new-slug","fact":"Likes dark themes."}]}']);
  const d = new LiveDirector({ persona: personaById('rook'), backend, voice: new FakeVoice() });
  await d.start();
  d.userSaid('What about another theme?');
  await Promise.resolve();
  await d.stop();
  expect(saved).toEqual([]);
});

describe('Live meetings', () => {
  const room = (): Meeting => ({ mode: 'discussion', members: [
    { id: 'rook', role: 'Critic', model: 'critical' },
    { id: 'pip', role: 'Supporter', model: 'support' },
    { id: 'sage', role: 'Second opinion', model: '' },
  ] });
  const ids = (text: string) => planMeeting(room(), text).map((s) => s.member.id);

  it('routes a name, a role, a pair and a natural consensus request', () => {
    expect(ids('Rook, what do you think of Pip’s approach?')).toEqual(['rook']);
    expect(ids('And the critic, please?')).toEqual(['rook']);
    expect(ids('Your opinion, Sage?')).toEqual(['sage']);
    expect(ids('Pip and Sage, what do you think?')).toEqual(['pip', 'sage']);
    expect(ids('Here is an idea. Can Rook and Sage hash it out?')).toEqual(['rook', 'sage', 'rook', 'sage']);
    expect(ids("Well, here's my idea. Why don't you two hash it out and come to a consensus?")).toEqual(['rook', 'pip', 'rook', 'pip']);
    expect(ids('Pip and Sage, hash it out.')).toEqual(['pip', 'sage', 'pip', 'sage']);
    expect(planMeeting(room(), 'Next idea', '', 'rook').map((t) => t.kind)).toEqual(['open', 'optional', 'optional']);
    expect(planMeeting(room(), 'Next idea', '', 'rook')[0]?.member.id).toBe('pip');
    expect(planMeeting(room(), 'Everyone weigh in.').map((t) => t.kind)).toEqual(['open', 'respond', 'respond']);
    expect(pauseRequested('Hang on a second.')).toBe(true);
    expect(pauseRequested('Should we stop selling these?')).toBe(false);
  });

  it('validates stored members and never performs a scripted second voice or tools', () => {
    const m = initialMeeting();
    expect(readMeeting({ members: [m.members[0], m.members[0], { id: 'unknown' }] })).toBeNull();
    expect(readMeeting({ members: [...m.members, { id: 'unknown' }], mode: 'bad' })).toEqual(m);
    expect(meetingSpeech('Rook: [thinking] Start small.\nPip: I disagree.', m.members[0]!).map((o) => o.text)).toEqual(['Start small.']);
    expect(meetingSpeech('[neutral] PASS.', m.members[0]!)).toEqual([]);
    expect(meetingSpeech('@@start: spend money', m.members[0]!)).toEqual([]);
    expect(meetingSpeech('<tool_call>run</tool_call>', m.members[0]!)).toEqual([]);
  });

  it('keeps roles, model choices, speaker context and the summary across a saved meeting', async () => {
    const { backend, calls, worker, saved } = fakeBackend(['[thinking] Measure returns.', '[happy] Pilot ten.', '[neutral] Try five.', '[smirk] Five works.', '[neutral] We agree on five.']);
    let stored = '';
    backend.calls = localCallStore('test', { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; } } as unknown as Storage);
    const d = new LiveDirector({ backend, persona: personaById('rook'), voice: new FakeVoice(), meeting: room() });
    await d.start(true);
    d.userSaid('A pencil rental. Hash it out.');
    await vi.waitFor(() => expect(d.getState().floor).toBeNull());
    expect(calls.map((r) => r.model)).toEqual(['critical', 'support', undefined, 'critical', undefined]);
    expect(calls[1]?.messages[0]?.content).toContain('Measure returns.');
    expect(calls[4]?.messages[0]?.content).toContain('Five works.');
    expect(d.getState().lines.at(-1)).toMatchObject({ persona: 'sage', role: 'Second opinion', conclusion: true });
    await d.stop();
    expect(worker.started).toEqual([]);
    expect(saved).toEqual([]);
    const id = (await backend.calls.list())[0]!.id;
    expect(id.startsWith('live_meeting-')).toBe(true);
    const resume = await backend.calls.load(id);
    expect(resume?.meeting).toEqual(room());
    const resumed = new LiveDirector({ backend, persona: personaById('rook'), voice: new FakeVoice(), resume });
    await resumed.start(true);
    expect(resumed.getState().lines.at(-1)).toMatchObject({ persona: 'sage', conclusion: true });
    resumed.userSaid('Pip, anything else?');
    expect(calls.at(-1)?.model).toBe('support');
    await resumed.stop();
  });

  it('hands off audio only on idle, cancels a pending response on interruption, and lets the user redirect', async () => {
    const { backend, worker, calls } = fakeBackend(['[happy] First.', '[thinking] Second.', '[smirk] Never say this.', '[happy] New answer.']);
    const voice = new FakeVoice();
    let selected = '';
    Object.assign(voice, { selectPersona: (p: { id: string }) => { selected = p.id; } });
    const d = new LiveDirector({ backend, persona: personaById('rook'), voice, meeting: room() });
    await d.start();
    d.userSaid('Everyone weigh in.');
    await vi.waitFor(() => expect(calls.length).toBe(2));
    expect(selected).toBe('rook');
    expect(voice.said.map((s) => s.text)).toEqual(['First.']);
    voice.flush();
    await vi.waitFor(() => expect(calls.length).toBe(3));
    expect(selected).toBe('pip');
    d.bargeIn();
    expect(calls[2]?.signal.aborted).toBe(true);
    expect(d.getState().lines.at(-1)).toMatchObject({ persona: 'pip', cut: true });
    d.userSaid('Sage, just your opinion.', true);
    await vi.waitFor(() => expect(voice.said.length).toBe(3));
    expect(selected).toBe('sage');
    expect(voice.said.map((s) => s.text)).toEqual(['First.', 'Second.', 'New answer.']);
    voice.flush();
    await vi.waitFor(() => expect(d.getState().phase).toBe('listening'));
    d.userSaid('Stop talking.');
    expect(calls.length).toBe(4);
    expect(worker.started).toEqual([]);
    await d.stop();
  });

  it('respects explicit short turns without chopping a sentence mid-word', async () => {
    const { backend, calls } = fakeBackend(['[neutral] Count missing umbrellas. This is why.', '[happy] Count every umbrella that failed to return.', '[happy] Count missing umbrellas.']);
    const d = new LiveDirector({ backend, voice: new FakeVoice(), persona: personaById('rook'), meeting: room() });
    await d.start(true);
    d.userSaid('Rook, one short sentence.');
    await vi.waitFor(() => expect(d.getState().floor).toBeNull());
    expect(d.getState().lines.at(-1)?.text).toBe('Count missing umbrellas.');
    d.userSaid('Pip, in three words or fewer.');
    await vi.waitFor(() => expect(d.getState().floor).toBeNull());
    expect(d.getState().lines.at(-1)?.text).toBe('Count missing umbrellas.');
    expect(calls.map((c) => c.model)).toEqual(['critical', 'support', 'support']);
    await d.stop();
  });

  it('allows a participant to pass and only sends human-directed work to the agent', async () => {
    const { backend, worker, calls } = fakeBackend(['[thinking] One point.\n@@start: do something', 'PASS', '[happy] Another.', '[neutral] Yes.']);
    const d = new LiveDirector({ backend, voice: new FakeVoice(), persona: personaById('rook'), meeting: room() });
    await d.start(true);
    d.userSaid('My plan is to rent umbrellas.');
    await vi.waitFor(() => expect(d.getState().floor).toBeNull());
    expect(d.getState().lines.map((l) => l.persona)).toEqual([undefined, 'rook', 'sage']);
    expect(worker.started).toEqual([]);
    d.address('pip');
    d.userSaid('Good idea?');
    await vi.waitFor(() => expect(d.getState().floor).toBeNull());
    expect(d.getState().lines.at(-1)?.persona).toBe('pip');
    expect(d.getState().target).toBe('');
    d.address('agent');
    d.userSaid('Draft an outline.');
    await vi.waitFor(() => expect(worker.started).toHaveLength(1));
    expect(calls.length).toBe(4);
    await d.stop();
  });

  it('does not claim consensus after a missing voice or publish late replies after a mode change', async () => {
    const { backend, calls } = fakeBackend(['[happy] First.', 'PASS']);
    const d = new LiveDirector({ backend, voice: new FakeVoice(), persona: personaById('rook'), meeting: initialMeeting() });
    await d.start(true);
    d.userSaid('Hash it out.');
    await vi.waitFor(() => expect(d.getState().floor).toBeNull());
    expect(calls).toHaveLength(2);
    expect(d.getState().error).toContain('Pip');
    expect(d.getState().lines.some((l) => l.conclusion)).toBe(false);
    let finish!: (result: string) => void;
    backend.chat = () => new Promise((resolve) => { finish = resolve; });
    d.userSaid('Pip, second try?');
    d.setMeeting(null);
    finish('[happy] Late reply.');
    await Promise.resolve();
    await Promise.resolve();
    expect(d.getState().lines.at(-1)?.who).toBe('you');
    await d.stop();
  });
});
