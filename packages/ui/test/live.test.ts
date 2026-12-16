import { describe, expect, it, vi } from 'vitest';
import { LiveDirector, parseFacts, type ChatRequest, type LiveBackend, type LiveVoice, type VoiceEvent } from '../src/live/director';
import { FRAME, MOOD_FRAME, PhotoRig } from '../src/live/photo';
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
    const out = p.feed('one two three four five six seven eight nine ');
    expect(out.length).toBe(1);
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
      expect(p.backstory.length).toBeGreaterThan(100);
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
    // Every frame moves a little (no step bigger than ~8 %), and it arrives in about a quarter second.
    for (let i = 1; i < seen.length; i++) expect((seen[i] as number) - (seen[i - 1] as number)).toBeLessThan(0.09);
    expect(top(f)).toBe(FRAME.smile);
    expect(f.weights[FRAME.smile]).toBeCloseTo(1, 2);
  });

  it('opens the mouth continuously with the voice, changes shape per syllable, and closes after', () => {
    const f = rig(0.3);
    f.settle('neutral');
    let last = 0;
    for (let i = 0; i < 12; i++) {
      f.step(1 / 60, 0.9);
      expect(f.mouth).toBeGreaterThanOrEqual(last);
      expect(f.mouth - last).toBeLessThan(0.5);
      last = f.mouth;
    }
    expect(f.mouth).toBeGreaterThan(0.8);
    expect(f.visemes[3]).toBeGreaterThan(0.2); // loud: some wide "ah", never all of it
    expect(f.visemes[3]).toBeLessThan(0.4);
    // Syllables: the sound dips and rises again; the vowel shape changes.
    const shapes = new Set<number>();
    for (let s = 0; s < 8; s++) {
      for (let i = 0; i < 8; i++) f.step(1 / 60, 0.05);
      for (let i = 0; i < 8; i++) f.step(1 / 60, 0.3);
      shapes.add([0, 1, 2].reduce((best, v) => ((f.visemes[v] as number) > (f.visemes[best] as number) ? v : best), 0));
    }
    expect(shapes.size).toBeGreaterThan(1);
    for (let i = 0; i < 40; i++) f.step(1 / 60, 0);
    expect(f.mouth).toBeLessThan(0.02);
  });

  it('a laughing face mostly keeps its own open-mouthed photo while talking', () => {
    const f = rig(0.5);
    f.settle('laugh');
    for (let i = 0; i < 20; i++) f.step(1 / 60, 0.8);
    expect(top(f)).toBe(FRAME.laugh);
    expect(f.mouth).toBeLessThan(0.4);
  });

  it('blinks every few seconds, closing and opening over several frames', () => {
    const f = rig(0.5);
    f.settle('neutral');
    let blinks = 0;
    let partial = 0;
    let was = false;
    for (let i = 0; i < 60 * 12; i++) {
      f.step(1 / 60, 0);
      const shut = f.blink > 0.9;
      if (shut && !was) blinks += 1;
      if (f.blink > 0.05 && f.blink < 0.95) partial += 1;
      was = shut;
    }
    expect(blinks).toBeGreaterThanOrEqual(2);
    expect(blinks).toBeLessThanOrEqual(6);
    expect(partial).toBeGreaterThan(blinks * 3);
  });

  it('a resting face is never frozen: faint expressions pass over it', () => {
    let n = 0;
    const f = new PhotoRig(undefined, () => ((n = (n * 9301 + 49297) % 233280) / 233280));
    f.settle('neutral');
    let mixed = 0;
    for (let i = 0; i < 60 * 20; i++) {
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
    let ended = -1;
    for (let i = 0; i < 60 && ended < 0; i++) if (g.feed(0.003, 20, false) === 'end') ended = i;
    expect(ended * 20).toBeGreaterThanOrEqual(580);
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
    expect(seen.join(',')).toBe('start,pause,pause,end');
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
    await vi.advanceTimersByTimeAsync(350);
    expect(rook.whiskers.ack).toContain(voice.fillers[0]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(rook.whiskers.think).toContain(voice.fillers[1]);
    await vi.advanceTimersByTimeAsync(2800);
    expect(rook.whiskers.hold).toContain(voice.fillers[2]);
    (release as unknown as () => void)();
    await vi.advanceTimersByTimeAsync(10_000);
    // Once the answer speaks, the whiskers stop.
    expect(voice.fillers.length).toBe(3);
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
    expect(pip.whiskers.ack).toContain(voice.fillers[1]);
    d.userSaid('hello');
    await vi.advanceTimersByTimeAsync(400);
    // The ack was already said while the words were being transcribed: no second one.
    expect(voice.fillers.length).toBe(2);
    d.chattiness = 0;
    await vi.advanceTimersByTimeAsync(6000);
    voice.flush();
    d.bargeIn();
    d.paused();
    expect(voice.fillers.length).toBe(2);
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
