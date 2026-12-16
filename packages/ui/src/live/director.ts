/**
 * Live mode's director: two dialogues at once. The talker (the character) has a short spoken conversation with the
 * user and steers the worker (a normal agent session with every tool) through `@@` lines; the narrator, a decision
 * model, chooses when the character speaks up about the work; the memory keeper keeps what is learned about the user.
 *
 * No React and no browser APIs here: the apps hand in a `LiveBackend` (models, the worker, memory) and a `LiveVoice`
 * (speech out), and subscribe to `state`. Speed matters more than anything: replies stream into the voice a few
 * words at a time, word whiskers ("mm", "hmm, let me think") fill every wait so there is no dead air, and an interruption stops the voice at once
 * and cancels everything in flight.
 */
import { MEMORY_KEEPER_SYSTEM, hello, vocalText, narratorSystem, talkerSystem, tuneAttitude, type Attitude, type Mood, type Persona, type TalkerContext } from './personas';
import { callTitle, newCallId, type CallLine, type CallStore, type SavedCall } from './calls';
import { TalkParser, parseNarration, type DirectiveOp, type TalkOut } from './protocol';
import { WorkLog, shouldNarrate, type WorkItem, type WorkerEvent } from './work';

/** Picking an earlier call back up. */
function welcomeBack(p: Persona): string {
  return p.attitude.warmth >= 60 ? `Welcome back! Picking up right where we left off.` : p.attitude.bluntness >= 70 ? `You're back. Right, where were we.` : `Back again. Let's carry on where we left off.`;
}

/** Word whisker timing (ms after the user's words arrive). */
const WHISKER_ACK_MS = 1200;
const WHISKER_THINK_MS = 2600;
/** "Still on it": once after this long, and once more after as long again. Then quiet. */
const WHISKER_HOLD_MS = 6000;
/** No second sound this soon after one: fillers never stack. */
const WHISKER_SPACING_MS = 1200;
/** At most one "mm-hm" this often while the user talks. */
const BACK_EVERY_MS = 12000;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  maxTokens: number;
  temperature: number;
  signal: AbortSignal;
  /** Called with each piece of the answer as it streams (leave out for a whole answer). */
  onDelta?: (delta: string) => void;
}

export interface MemoryFact {
  name: string;
  fact: string;
}

export interface LiveBackend {
  /** A chat completion with the conversation model (thinking off). Resolves with the whole answer. */
  chat(req: ChatRequest): Promise<string>;
  worker: {
    /** Start a new task (a new agent session the first time, with `WORKER_BRIEF` as its standing instructions; a new message after that). */
    start(brief: string): Promise<void>;
    /** More details for the task running now (steering). */
    add(text: string): Promise<void>;
    stop(): Promise<void>;
    answer(requestId: string, answer: string): Promise<void>;
    permission(requestId: string, allow: boolean, note?: string): Promise<void>;
    /** Harness events of the worker, plus `run_started` / `run_finished` ({ status, final_text }). */
    subscribe(listener: (e: WorkerEvent) => void): () => void;
    /** Where it works, in words ("project Live mode on the server"). */
    place(): string;
    /** Where the user can watch the worker's own transcript (null: nowhere yet). */
    link(): string | null;
  };
  memory: {
    /** Remembered facts about this user, most useful first. */
    recall(): Promise<string[]>;
    save(facts: MemoryFact[]): Promise<number>;
  };
  /** The signed-in user's name, if known. */
  user(): Promise<string | null>;
  /** Where calls are kept for the call list (none: calls are not kept). */
  calls?: CallStore;
}

export type VoiceEvent = { type: 'start'; text: string; mood: Mood; filler: boolean } | { type: 'idle' };

export interface LiveVoice {
  /** Queue a piece of speech; it plays as soon as the ones before it are done. */
  say(text: string, mood: Mood): void;
  /** A word whisker at once (from the cache when there is one); dropped when anything is already playing. */
  filler(text: string, mood?: Mood): void;
  /** Stop mid-word keeping everything queued (true), or carry on from there (false). Optional. */
  hold?(on: boolean): void;
  /** Turn the voice down (the user may be starting to talk) or back up. Optional. */
  duck?(on: boolean): void;
  /** Only whiskers are playing, no real answer: a new answer may start without cutting them. */
  readonly whiskering: boolean;
  /** Stop speaking now and forget everything queued. */
  stop(): void;
  readonly speaking: boolean;
  onEvent(listener: (e: VoiceEvent) => void): () => void;
}

export type LivePhase = 'off' | 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking';

export interface LiveLine {
  id: number;
  who: 'you' | 'them';
  text: string;
  mood?: Mood;
  /** Cut off by the user before it was all said. */
  cut?: boolean;
}

export interface LiveState {
  phase: LivePhase;
  /** This call's id in the call list. */
  callId: string;
  persona: Persona;
  mood: Mood;
  /** What the character is saying right now. */
  caption: string;
  lines: LiveLine[];
  work: WorkItem[];
  running: boolean;
  ask: WorkLog['ask'];
  permission: WorkLog['permission'];
  userName: string | null;
  memories: number;
  /** A problem to show (the model could not be reached, ...). */
  error: string | null;
  /** How long the last reply took to its first spoken word, ms. */
  firstWordMs: number | null;
  /** Keep working without asking: approve the agent's requests, except risky ones. */
  autoApprove: boolean;
  /** The character's attitude dials now. */
  attitude: Attitude;
  /** Goes up each time the character acknowledges the user with a small sound: the face nods. */
  nods: number;
}

export interface DirectorOptions {
  persona: Persona;
  backend: LiveBackend;
  voice: LiveVoice;
  /** Carry on an earlier call: its transcript is the start of this conversation. */
  resume?: SavedCall | null;
  /** Keep this call in the call list (off for incognito). */
  keepCall?: boolean;
  /** Told when the call is saved (so the list can show it). */
  onSaved?: (call: SavedCall) => void;
  /** 0 quiet .. 2 chatty: how often the character comments on the work. */
  chattiness?: number;
  /** Approve the agent's requests without asking, except risky ones (the user can also turn this on by asking). */
  autoApprove?: boolean;
  /** The attitude dials to start with (the persona's own defaults when not given). */
  attitude?: Attitude;
  /** Told when the dials change by asking ("funnier, 10% more serious"), so the screen can show and keep them. */
  onAttitude?: (attitude: Attitude) => void;
  /** Told when the user turns auto-approve on or off by asking (so the screen can remember it). */
  onAutoApprove?: (on: boolean) => void;
  /** Remember things about the user (off in incognito). */
  remember?: boolean;
  now?: () => number;
}

const HISTORY = 18;
const KEEP_EVERY = 6;

/** Shortest stretch of speech (seconds) that gets an "I heard you" sound before its words are known. */
const ACK_MIN_SECONDS = 0.7;

/**
 * What the speech-to-text makes of a noise rather than words: nothing, punctuation, a sound in brackets
 * ("[coughing]", "(clears throat)"), a lone "hm"/"uh"/"ahem", or the phrases Whisper invents for silence.
 */
const NOISE_WORDS = new Set(['hm', 'hmm', 'hmmm', 'mm', 'mmm', 'uh', 'um', 'umm', 'er', 'erm', 'ah', 'ahem', 'eh', 'oh', 'huh', 'you', 'cough', 'ha', 'thank you', 'thanks for watching', 'thank you for watching', 'bye']);
/**
 * What a listener says while the other person is talking, without wanting the floor: "yeah", "uh-huh", "okay",
 * "right" ... Said over the character, these do not stop it.
 */
const BACKCHANNEL = new Set(['yeah', 'yep', 'yes', 'yup', 'uh huh', 'uh-huh', 'mm hm', 'mm-hm', 'mhm', 'mm hmm', 'mm-hmm', 'right', 'okay', 'ok', 'sure', 'i see', 'got it', 'oh', 'wow', 'nice', 'cool', 'true', 'exactly', 'alright', 'all right', 'oh okay', 'oh yeah', 'yeah yeah', 'okay okay', 'haha', 'ha ha', 'no way', 'really', 'gotcha', 'makes sense', 'interesting']);
export function isBackchannel(text: string): boolean {
  const t = text.toLowerCase().replace(/[^a-z' -]+/g, ' ').replace(/\s+/g, ' ').trim();
  return isNoise(text) || BACKCHANNEL.has(t);
}

/** Words a sentence does not end on: the speaker has more to say ("I want it to be blue and"). */
const TRAILING = new Set(['and', 'but', 'or', 'so', 'because', 'the', 'a', 'an', 'to', 'of', 'with', 'for', 'that', 'like', 'um', 'uh', 'if', 'when', 'then', 'my', 'your', 'is', 'are', 'was', 'i', 'in', 'on', 'at']);
export function looksUnfinished(text: string): boolean {
  const t = text.trim();
  if (/[.!?]["')\]]?$/.test(t) && !/\.\.\.$/.test(t)) return false;
  const last = t.toLowerCase().replace(/[^a-z' ]+/g, ' ').trim().split(' ').pop() ?? '';
  return /(,|\.\.\.|…|-)$/.test(t) || TRAILING.has(last);
}
/** How long to wait for the rest of an unfinished sentence before answering what there is. */
const UNFINISHED_WAIT_MS = 1400;

export function isNoise(text: string): boolean {
  const t = text.toLowerCase().replace(/[\[(*][^\])*]*[\])*]/g, ' ').replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return !t || NOISE_WORDS.has(t);
}

export class LiveDirector {
  private readonly backend: LiveBackend;
  private readonly voice: LiveVoice;
  private readonly now: () => number;
  private readonly log = new WorkLog();
  private readonly listeners = new Set<() => void>();
  private readonly off: (() => void)[] = [];
  private snapshot: LiveState;
  private persona: Persona;
  private lines: LiveLine[] = [];
  private lineSeq = 0;
  private memories: string[] = [];
  private userName: string | null = null;
  private turn: AbortController | null = null;
  private narration: AbortController | null = null;
  private keeper: Promise<void> | null = null;
  private keptThrough = 0;
  private heardSinceKeep = 0;
  private lastSpoke = 0;
  private lastHeard = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private phase: LivePhase = 'off';
  private mood: Mood;
  private caption = '';
  private error: string | null = null;
  private firstWordMs: number | null = null;
  /** The line the character is saying now (its text grows as pieces start). */
  private speakingLine: LiveLine | null = null;
  private hearing = false;
  /** When the last whisker was said (a whisker said while you finished talking counts for the reply's first one). */
  private lastWhisker = 0;
  private lastBack = 0;
  /** The user may be starting to talk (a sound began) but it is not yet long enough to be words. */
  private stirring = false;
  /** Words heard while the user was already talking again: they go in front of what comes next. */
  private held = '';
  /** An "I heard you" sound was said for the words on their way. */
  private acked = false;
  /** When the user stopped talking (for the time to the first spoken word). */
  private stoppedAt = 0;
  private awaitingFirstWord = false;
  /** The voice was stopped mid-word because the user spoke over it; whether it carries on depends on what they said. */
  private onHold = false;
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  private nods = 0;
  private readonly recentWhiskers: string[] = [];
  chattiness: number;
  remember: boolean;
  private autoApprove: boolean;
  private readonly callId: string;
  private readonly callCreated: number;
  private readonly keepCall: boolean;
  private readonly onSaved: ((c: SavedCall) => void) | undefined;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private savedLines = '';
  /** Which character said each of the character's lines. */
  private readonly linePersona = new Map<number, string>();
  private attitude: Attitude;
  private readonly onAttitude: ((a: Attitude) => void) | undefined;
  /** Requests already answered (a button, a directive or auto-approve), so none is answered twice. */
  private readonly decided = new Set<string>();
  private readonly onAutoApprove: ((on: boolean) => void) | undefined;

  constructor(o: DirectorOptions) {
    this.now = o.now ?? Date.now;
    this.backend = o.backend;
    this.voice = o.voice;
    this.persona = o.persona;
    this.mood = o.persona.resting;
    this.chattiness = o.chattiness ?? 1;
    this.autoApprove = o.autoApprove ?? false;
    this.callId = o.resume?.id ?? newCallId(o.persona.id);
    this.callCreated = o.resume?.createdAt ?? this.now();
    this.keepCall = o.keepCall ?? true;
    this.onSaved = o.onSaved;
    for (const l of o.resume?.lines ?? []) {
      const line: LiveLine = { id: ++this.lineSeq, who: l.who, text: l.text, ...(l.cut ? { cut: true } : {}) };
      this.lines.push(line);
      if (l.persona) this.linePersona.set(line.id, l.persona);
    }
    this.savedLines = JSON.stringify(this.callLines());
    this.attitude = { ...(o.attitude ?? o.persona.attitude) };
    this.onAttitude = o.onAttitude;
    this.onAutoApprove = o.onAutoApprove;
    this.remember = o.remember ?? true;
    this.snapshot = this.build();
  }

  // ---- state for the UI ------------------------------------------------------------------------------------------

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = (): LiveState => this.snapshot;

  private build(): LiveState {
    return {
      phase: this.phase,
      persona: this.persona,
      mood: this.mood,
      caption: this.caption,
      lines: this.lines,
      work: this.log.items,
      running: this.log.running,
      ask: this.log.ask,
      permission: this.log.permission,
      userName: this.userName,
      memories: this.memories.length,
      error: this.error,
      firstWordMs: this.firstWordMs,
      autoApprove: this.autoApprove,
      attitude: this.attitude,
      callId: this.callId,
      nods: this.nods,
    };
  }

  private callLines(): CallLine[] {
    return this.lines
      .filter((l) => l.text.trim())
      .map((l) => ({ who: l.who, text: l.text, ...(l.cut ? { cut: true } : {}), ...(l.who === 'them' ? { persona: this.linePersona.get(l.id) ?? this.persona.id } : {}) }));
  }

  /** Save the call for the call list a moment after its transcript changed (and at once when it ends). */
  private persist(now = false): void {
    const store = this.backend.calls;
    if (!store || !this.keepCall) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const run = (): void => {
      const lines = this.callLines();
      const json = JSON.stringify(lines);
      if (json === this.savedLines || !lines.some((l) => l.who === 'you')) return;
      this.savedLines = json;
      const call: SavedCall = { id: this.callId, title: callTitle(lines, this.persona.name), persona: this.persona.id, attitude: this.attitude, createdAt: this.callCreated, updatedAt: this.now(), lines };
      void store.save(call).then(() => this.onSaved?.(call), () => undefined);
    };
    if (now) run();
    else this.saveTimer = setTimeout(run, 1500);
  }

  private changed(): void {
    for (const l of this.lines) if (l.who === 'them' && !this.linePersona.has(l.id)) this.linePersona.set(l.id, this.persona.id);
    if (this.phase !== 'off') this.persist();
    this.lines = [...this.lines];
    this.log.items = [...this.log.items];
    this.snapshot = this.build();
    for (const l of this.listeners) l();
  }

  private setPhase(phase: LivePhase): void {
    if (this.phase === phase) return;
    this.phase = phase;
    if (phase === 'listening' || phase === 'hearing') this.mood = 'listening';
    if (phase === 'thinking') this.mood = 'thinking';
    this.changed();
  }

  // ---- lifecycle ---------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    this.setPhase('starting');
    this.off.push(this.backend.worker.subscribe((e) => this.onWork(e)));
    this.off.push(this.voice.onEvent((e) => this.onVoice(e)));
    const [user, memories] = await Promise.all([this.backend.user().catch(() => null), this.remember ? this.backend.memory.recall().catch(() => []) : Promise.resolve([])]);
    this.userName = user;
    this.memories = memories;
    this.timer = setInterval(() => this.tick(), 400);
    this.setPhase('listening');
    const back = this.lines.some((l) => l.who === 'you');
    this.speak([{ type: 'say', text: back ? welcomeBack(this.persona) : hello(this.persona, this.userName), mood: this.persona.resting === 'bored' ? 'smirk' : 'happy' }]);
  }

  /** Leave: stop talking, keep what was learned. The worker keeps going on its own. */
  async stop(): Promise<void> {
    this.interrupt();
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const f of this.off.splice(0)) f();
    this.setPhase('off');
    this.persist(true);
    await this.keep(true);
  }

  /** Change character mid-conversation: the new one picks up the same conversation and work. */
  setPersona(persona: Persona, attitude?: Attitude): void {
    this.interrupt();
    this.persona = persona;
    this.attitude = { ...(attitude ?? persona.attitude) };
    this.mood = persona.resting;
    this.changed();
    if (this.phase !== 'off' && this.phase !== 'starting') this.speak([{ type: 'say', text: hello(persona, this.userName), mood: 'happy' }]);
  }

  // ---- the user --------------------------------------------------------------------------------------------------

  /**
   * A sound started that may be the user talking. Not yet long enough to be words (it may be a cough): the voice is
   * turned down and the character listens, but nothing is cancelled until `bargeIn`.
   */
  stir(): void {
    if (this.phase === 'off') return;
    this.stirring = true;
    this.voice.duck?.(true);
  }

  /**
   * The user is talking. A character in the middle of saying something stops mid-word but loses nothing yet: if it
   * turns out they only said "yeah" or coughed, it carries on from where it stopped; real words cancel it (`heardWords`).
   */
  bargeIn(): void {
    this.stirring = false;
    this.hearing = true;
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    const talking = this.voice.speaking && !this.voice.whiskering;
    if (talking && this.voice.hold) {
      this.voice.hold(true);
      this.onHold = true;
    } else if (!this.onHold) this.interrupt();
    this.voice.duck?.(false);
    this.setPhase('hearing');
  }

  /** Carry on from where the voice was stopped: the user did not take the floor after all. */
  private carryOn(): void {
    if (!this.onHold) return;
    this.onHold = false;
    this.voice.hold?.(false);
    this.phase = this.voice.speaking ? 'speaking' : this.turn ? 'thinking' : 'listening';
    this.changed();
  }

  /** The user stopped talking without anything understood (a cough, noise): carry on as if nothing happened. */
  heardNothing(): void {
    this.hearing = false;
    this.stirring = false;
    this.voice.duck?.(false);
    if (this.onHold) return this.carryOn();
    if (this.held && !this.heldTimer) {
      const said = this.held;
      this.held = '';
      return this.userSaid(said);
    }
    if (this.phase === 'hearing') this.setPhase(this.voice.speaking && !this.voice.whiskering ? 'speaking' : this.turn ? 'thinking' : 'listening');
  }

  /**
   * The user stopped talking and their words are on the way to text: an "I heard you" sound at once, so the
   * transcription time is not dead air. `seconds` is how long they actually made sound.
   */
  heard(seconds = Infinity): void {
    if (this.phase === 'off') return;
    this.hearing = false;
    this.stoppedAt = this.now();
    // No sound here: people answer within a few hundred ms, and so does the character. A sound to fill the gap comes
    // only when the answer is slow (`reply`). The face nods instead, after a real sentence.
    if (seconds >= ACK_MIN_SECONDS && !this.onHold) {
      this.nods += 1;
      this.changed();
    }
  }

  /**
   * The words of what the user just said aloud. When they are already talking again (they only paused), nothing is
   * answered yet: these words wait and go in front of the rest.
   */
  heardWords(text: string): void {
    const said = text.trim();
    if (!said || isNoise(said)) {
      if (this.hearing) return;
      return this.heardNothing();
    }
    if (this.hearing) {
      // Still talking. Real words spoken over the character do cancel what it was saying.
      if (this.onHold && !isBackchannel(said)) {
        this.onHold = false;
        this.interrupt();
        this.setPhase('hearing');
      }
      if (!this.onHold || !isBackchannel(said)) this.held = this.held ? `${this.held} ${said}` : said;
      return;
    }
    if (this.onHold) {
      // Said over the character: "yeah" and the like are not a turn, it carries on. Anything else is an interruption.
      if (isBackchannel(said) && !this.held) return this.carryOn();
      this.onHold = false;
      this.interrupt();
    }
    // "I want it blue and" is not finished: wait a moment for the rest instead of answering half a thought.
    if (looksUnfinished(said)) {
      this.held = this.held ? `${this.held} ${said}` : said;
      if (this.heldTimer) clearTimeout(this.heldTimer);
      this.setPhase('listening');
      this.heldTimer = setTimeout(() => {
        this.heldTimer = null;
        if (this.hearing || !this.held) return;
        const all = this.held;
        this.held = '';
        this.userSaid(all, true);
      }, UNFINISHED_WAIT_MS);
      return;
    }
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    this.userSaid(said, true);
  }

  /** The user paused for breath mid-sentence: a quiet "mm-hm", like a real listener (not in Quiet mode). */
  paused(): void {
    if (this.phase === 'off' || this.chattiness <= 0 || this.voice.speaking) return;
    if (this.now() - this.lastBack < BACK_EVERY_MS) return;
    this.lastBack = this.now();
    this.whisker('back');
  }

  /** Say one of the character's word whiskers of this kind (never the same one twice running). */
  private whisker(kind: keyof Persona['whiskers'], mood?: Mood): boolean {
    if (this.voice.speaking) return false;
    const all = this.persona.whiskers[kind];
    if (!all.length) return false;
    const fresh = all.filter((w) => !this.recentWhiskers.includes(w));
    const pick = (fresh.length ? fresh : all)[Math.floor(Math.random() * (fresh.length || all.length))] as string;
    this.recentWhiskers.push(pick);
    if (this.recentWhiskers.length > 3) this.recentWhiskers.shift();
    this.lastWhisker = this.now();
    this.voice.filler(pick, mood ?? (kind === 'ack' || kind === 'back' ? 'listening' : 'thinking'));
    if (kind === 'ack' || kind === 'back') {
      this.nods += 1;
      this.changed();
    }
    return true;
  }

  /** Stop the character now: its voice, its reply being written, its comment about the work. */
  interrupt(keepWhiskers = false): void {
    this.onHold = false;
    this.turn?.abort();
    this.turn = null;
    this.narration?.abort();
    this.narration = null;
    const wasSpeaking = this.voice.speaking && !this.voice.whiskering;
    if (!(keepWhiskers && this.voice.whiskering)) this.voice.stop();
    if (this.speakingLine && wasSpeaking) this.speakingLine.cut = true;
    // A reply stopped before its first word was said leaves nothing behind.
    if (this.speakingLine && !this.speakingLine.text) this.lines = this.lines.filter((l) => l !== this.speakingLine);
    this.speakingLine = null;
    this.caption = '';
    if (this.phase === 'speaking' || this.phase === 'thinking') this.setPhase('listening');
    else this.changed();
  }

  /** Something the user said (or typed). */
  userSaid(text: string, spoken = false): void {
    let said = text.trim();
    this.hearing = false;
    this.stirring = false;
    this.voice.duck?.(false);
    if (!said || isNoise(said)) return this.heardNothing();
    if (this.held) {
      said = `${this.held} ${said}`;
      this.held = '';
    }
    if (!spoken) {
      this.stoppedAt = this.now();
      this.acked = false;
    }
    this.awaitingFirstWord = true;
    // A whisker that is playing ("mm", said when they stopped talking) carries on into the answer.
    this.interrupt(true);
    this.lastHeard = this.now();
    this.heardSinceKeep += 1;
    this.lines.push({ id: ++this.lineSeq, who: 'you', text: said });
    this.error = null;
    this.setPhase('thinking');
    void this.reply();
  }

  /** Approve or refuse the worker's request from a button. */
  decide(allow: boolean): void {
    const p = this.log.permission;
    if (!p || this.decided.has(p.requestId)) return;
    this.decided.add(p.requestId);
    void this.backend.worker.permission(p.requestId, allow).catch((e: unknown) => this.fail(e));
    this.backstage(allow ? `Approved: ${p.summary}` : `Refused: ${p.summary}`);
  }

  /** Answer the worker's question from a button. */
  answer(text: string): void {
    const a = this.log.ask;
    if (!a) return;
    void this.backend.worker.answer(a.requestId, text).catch((e: unknown) => this.fail(e));
    this.backstage(`Answered: ${text}`);
  }

  stopWork(): void {
    void this.backend.worker.stop().catch((e: unknown) => this.fail(e));
  }

  // ---- the talker ---------------------------------------------------------------------------------------------------

  private context(): TalkerContext {
    return { persona: this.persona, userName: this.userName, memories: this.memories, work: this.log.summary(), place: this.backend.worker.place(), now: new Date(this.now()), autoApprove: this.autoApprove, attitude: this.attitude };
  }

  private history(): ChatMessage[] {
    const recent = this.lines.slice(-HISTORY);
    const out: ChatMessage[] = [];
    for (const l of recent) {
      const content = l.who === 'them' ? `${l.text}${l.cut ? ' — (the user cut you off here)' : ''}` : l.text;
      const role = l.who === 'you' ? 'user' : 'assistant';
      const last = out[out.length - 1];
      if (last && last.role === role) last.content += `\n${content}`;
      else out.push({ role, content });
    }
    if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: '(The call started.)' });
    return out;
  }

  private async reply(): Promise<void> {
    const abort = new AbortController();
    this.turn = abort;
    let spoke = false;
    // No dead air: "mm" at once (unless one was just said), "hmm, let me think" when the first words take a moment,
    // then now and then "still chewing on it" while a slow model thinks.
    const whiskers: ReturnType<typeof setTimeout>[] = [];
    // One "I heard you" at most; and never two sounds close together.
    const acked = this.acked;
    this.acked = false;
    const spaced = (kind: keyof Persona['whiskers']) => (): void => {
      if (!abort.signal.aborted && !spoke && this.now() - this.lastWhisker >= WHISKER_SPACING_MS) this.whisker(kind);
    };
    if (!acked) whiskers.push(setTimeout(spaced('ack'), WHISKER_ACK_MS));
    whiskers.push(setTimeout(spaced('think'), WHISKER_THINK_MS));
    for (let i = 1; i <= 2; i++) whiskers.push(setTimeout(spaced('hold'), i * WHISKER_HOLD_MS));
    // One question at a time: once a real question has been asked, the rest of the reply is not said.
    let asked = false;
    let sentenceWords = 0;
    const parser = new TalkParser(this.mood === 'listening' || this.mood === 'thinking' ? this.persona.resting : this.mood);
    const handle = (outs: TalkOut[]): void => {
      if (abort.signal.aborted) return;
      const keep: TalkOut[] = [];
      for (const o of outs) {
        if (o.type !== 'say') {
          keep.push(o);
          continue;
        }
        if (asked) continue;
        spoke = true;
        keep.push(o);
        if (o.vocal) continue;
        sentenceWords += (o.text.match(/\S+/g) ?? []).length;
        if (/\?["')\]]?$/.test(o.text) && sentenceWords >= 4) asked = true;
        if (/[.!?…]["')\]]?$/.test(o.text)) sentenceWords = 0;
      }
      this.speak(keep);
    };
    try {
      await this.backend.chat({
        messages: [{ role: 'system', content: talkerSystem(this.context()) }, ...this.history()],
        maxTokens: 260,
        temperature: 0.6,
        signal: abort.signal,
        onDelta: (d) => handle(parser.feed(d)),
      });
      handle(parser.end());
    } catch (e) {
      if (!abort.signal.aborted) this.fail(e);
    } finally {
      for (const t of whiskers) clearTimeout(t);
      if (this.turn === abort) this.turn = null;
      // The reply is over and nothing is being said: its line is closed, so the next thing said is a line of its own.
      if (!abort.signal.aborted && !this.voice.speaking) {
        if (this.speakingLine && !this.speakingLine.text) this.lines = this.lines.filter((l) => l !== this.speakingLine);
        this.speakingLine = null;
      }
      if (!abort.signal.aborted && !spoke && !this.voice.speaking) this.setPhase('listening');
    }
    if (this.remember && this.heardSinceKeep >= KEEP_EVERY) void this.keep(false);
  }

  /** Say pieces and carry out directives. */
  private speak(outs: TalkOut[]): void {
    for (const o of outs) {
      if (o.type === 'say') {
        if (!this.speakingLine) {
          this.speakingLine = { id: ++this.lineSeq, who: 'them', text: '', mood: o.mood };
          this.lines.push(this.speakingLine);
        }
        this.voice.say(o.vocal ? vocalText(this.persona, o.vocal) : o.text, o.mood);
      } else void this.direct(o.op, o.arg);
    }
  }

  private async direct(op: DirectiveOp, arg: string): Promise<void> {
    const w = this.backend.worker;
    try {
      switch (op) {
        case 'start':
          if (!arg) return;
          this.backstage(`Brief: ${arg}`, 'brief');
          this.log.add({ kind: 'note', state: 'running', title: 'Started working on it', weight: 0 });
          this.changed();
          await w.start(arg);
          return;
        case 'add':
          if (!arg) return;
          this.backstage(`More details: ${arg}`, 'brief');
          if (this.log.running) await w.add(arg);
          else await w.start(arg);
          return;
        case 'answer': {
          const a = this.log.ask;
          this.backstage(`Answer: ${arg}`, 'brief');
          if (a) await w.answer(a.requestId, arg);
          else if (arg) await w.add(arg);
          return;
        }
        case 'allow':
        case 'deny': {
          const p = this.log.permission;
          if (!p || this.decided.has(p.requestId)) return;
          this.decided.add(p.requestId);
          this.backstage(`${op === 'allow' ? 'Approved' : 'Refused'}: ${p.summary || p.tool}${arg ? ` (${arg})` : ''}`, 'brief');
          await w.permission(p.requestId, op === 'allow', arg || undefined);
          return;
        }
        case 'stop':
          this.backstage('Stop the work', 'brief');
          await w.stop();
          return;
        case 'tune':
          if (arg) this.setAttitude(tuneAttitude(this.attitude, arg, this.persona.attitude), true);
          return;
        case 'auto':
          this.setAutoApprove(!/^(off|no|false|stop)/i.test(arg));
          return;
        case 'remember':
          if (!arg || !this.remember) return;
          await this.saveFacts([{ name: slug(arg), fact: arg }]);
          return;
      }
    } catch (e) {
      this.fail(e);
    }
  }

  private backstage(title: string, kind: 'brief' | 'note' = 'note'): void {
    this.log.add({ kind, state: 'info', title, weight: 0, backstage: true });
    this.changed();
  }

  // ---- the voice -----------------------------------------------------------------------------------------------------

  private onVoice(e: VoiceEvent): void {
    if (e.type === 'start') {
      // A "mm-hm" while the user is still talking: the face nods along, but they still hold the floor.
      if (e.filler && (this.hearing || this.stirring)) {
        this.mood = e.mood;
        this.changed();
        return;
      }
      this.mood = e.mood;
      this.caption = e.text;
      if (!e.filler && this.awaitingFirstWord) {
        this.awaitingFirstWord = false;
        this.firstWordMs = Math.max(0, this.now() - this.stoppedAt);
      }
      if (!e.filler && this.speakingLine) {
        this.speakingLine.text = this.speakingLine.text ? `${this.speakingLine.text} ${e.text}` : e.text;
        this.speakingLine.mood = e.mood;
      }
      this.phase = 'speaking';
      this.changed();
      return;
    }
    // idle: everything queued was said.
    this.lastSpoke = this.now();
    this.caption = '';
    if (this.speakingLine && !this.turn) this.speakingLine = null;
    if (this.speakingLine && !this.speakingLine.text) {
      this.lines = this.lines.filter((l) => l !== this.speakingLine);
      this.speakingLine = null;
    }
    this.mood = this.persona.resting;
    if (this.phase === 'speaking') this.phase = this.hearing ? 'hearing' : this.turn ? 'thinking' : 'listening';
    this.changed();
  }

  // ---- the worker and the narrator ---------------------------------------------------------------------------------

  /** Set the attitude dials (from the sliders, or when the user asks for it out loud). */
  setAttitude(attitude: Attitude, said = false): void {
    const before = this.attitude;
    this.attitude = { ...attitude };
    if (said) {
      const changes = (Object.keys(attitude) as (keyof Attitude)[]).filter((k) => attitude[k] !== before[k]).map((k) => `${k} ${before[k]} -> ${attitude[k]}`);
      if (changes.length) this.backstage(`Attitude: ${changes.join(', ')}`);
      this.onAttitude?.(this.attitude);
    }
    this.changed();
  }

  /** Keep working without asking (risky actions are still asked). */
  setAutoApprove(on: boolean): void {
    if (this.autoApprove === on) return;
    this.autoApprove = on;
    this.onAutoApprove?.(on);
    this.backstage(on ? 'Keep working without asking: on (risky actions are still asked)' : 'Keep working without asking: off');
    if (on) this.approveIfSafe();
    this.changed();
  }

  /** With auto-approve on, a request that is not risky is approved at once and never interrupts the conversation. */
  private approveIfSafe(): void {
    const p = this.log.permission;
    if (!this.autoApprove || !p || p.dangerous || this.decided.has(p.requestId)) return;
    this.decided.add(p.requestId);
    this.log.needsUserUnsaid = false;
    this.backstage(`Approved without asking: ${p.summary || p.tool}`);
    void this.backend.worker.permission(p.requestId, true).catch((e: unknown) => this.fail(e));
  }

  private onWork(e: WorkerEvent): void {
    const item = this.log.apply(e, this.now());
    if (e.type === 'permission_requested') this.approveIfSafe();
    if (e.type === 'run_finished' && this.remember) void this.keep(false);
    if (item || e.type === 'run_started' || e.type === 'run_finished' || e.type.endsWith('_resolved')) this.changed();
  }

  /** The character's last line asked the user something, and the user has not spoken since. */
  private awaitingAnswer(): boolean {
    const last = this.lines[this.lines.length - 1];
    return !!last && last.who === 'them' && /\?\s*$/.test(last.text);
  }

  private tick(): void {
    if (this.phase === 'off' || this.narration) return;
    const busy = this.voice.speaking || this.turn !== null || this.hearing || this.stirring || this.onHold || this.held !== '' || this.phase === 'hearing';
    const gate = shouldNarrate({
      now: this.now(),
      busy,
      lastSpoke: this.lastSpoke,
      lastHeard: this.lastHeard,
      running: this.log.running,
      unsaid: this.log.unsaid,
      finishedUnsaid: this.log.finishedUnsaid,
      needsUserUnsaid: this.log.needsUserUnsaid,
      chattiness: this.chattiness,
      awaitingAnswer: this.awaitingAnswer(),
    });
    if (!gate.ask) return;
    void this.narrate(gate.must, gate.reason);
  }

  private async narrate(must: boolean, reason: string): Promise<void> {
    const abort = new AbortController();
    this.narration = abort;
    const digest = this.log.digest() || '(no new steps)';
    const finished = this.log.finishedUnsaid;
    const ask = this.log.ask;
    const permission = this.log.permission;
    const needs = this.log.needsUserUnsaid;
    const unsaid = this.log.unsaid;
    const unsaidFrom = this.log.unsaidFrom;
    this.log.markSaid();
    // Cut off before anything was said (the user started talking): the news is still to be told.
    const restore = (): void => {
      this.log.finishedUnsaid ||= finished;
      this.log.needsUserUnsaid ||= needs;
      this.log.unsaid += unsaid;
      this.log.unsaidFrom = Math.min(this.log.unsaidFrom, unsaidFrom);
    };
    let reply = '';
    try {
      reply = await this.backend.chat({
        messages: [
          { role: 'system', content: narratorSystem(this.context(), reason) },
          ...this.history().slice(-6),
          { role: 'user', content: `(Not the user: a note from the background work.)\nSince you last spoke:\n${digest}${must ? '\nYou MUST say something now (do not answer SKIP).' : ''}` },
        ],
        maxTokens: 120,
        temperature: 0.8,
        signal: abort.signal,
      });
    } catch (e) {
      if (abort.signal.aborted) {
        restore();
        if (this.narration === abort) this.narration = null;
        return;
      }
      reply = '';
      if (!must) this.fail(e);
    }
    if (this.narration !== abort || abort.signal.aborted) return restore();
    this.narration = null;
    let outs = parseNarration(reply, this.persona.resting);
    this.log.add({ kind: 'note', state: 'info', title: outs ? `Spoke up (${reason})` : `Stayed quiet (${reason})`, weight: 0, backstage: true });
    if (!outs && must) {
      const fallback = ask ? `[thinking] Quick question: ${ask.question}` : permission ? `[worried] I need your okay to ${permission.summary || permission.tool}.` : finished ? `[happy] ${this.persona.done}` : '';
      outs = fallback ? parseNarration(fallback, this.persona.resting) : null;
    }
    if (!outs) return this.changed();
    this.lastSpoke = this.now();
    this.speak(outs);
    // A finished narration is its own line, not part of the next reply.
    this.changed();
  }

  // ---- memory --------------------------------------------------------------------------------------------------------

  private async keep(final: boolean): Promise<void> {
    if (!this.remember) return;
    if (this.keeper) return final ? this.keeper : undefined;
    const fresh = this.lines.slice(this.keptThrough);
    if (!fresh.some((l) => l.who === 'you')) return;
    this.keptThrough = this.lines.length;
    this.heardSinceKeep = 0;
    const talk = fresh.map((l) => `${l.who === 'you' ? 'USER' : this.persona.name.toUpperCase()}: ${l.text}`).join('\n');
    this.keeper = (async () => {
      try {
        const reply = await this.backend.chat({
          messages: [
            { role: 'system', content: MEMORY_KEEPER_SYSTEM },
            { role: 'user', content: `Already remembered:\n${this.memories.map((m) => `- ${m}`).join('\n') || '(nothing)'}\n\nUser's name: ${this.userName ?? 'unknown'}\n\nConversation:\n${talk}` },
          ],
          maxTokens: 400,
          temperature: 0.1,
          signal: AbortSignal.timeout(60_000),
        });
        const facts = parseFacts(reply);
        if (facts.length) await this.saveFacts(facts);
      } catch {
        // Memory is best effort: the conversation goes on.
      } finally {
        this.keeper = null;
      }
    })();
    return this.keeper;
  }

  private async saveFacts(facts: MemoryFact[]): Promise<void> {
    const saved = await this.backend.memory.save(facts);
    if (!saved) return;
    for (const f of facts) if (!this.memories.includes(f.fact)) this.memories.unshift(f.fact);
    this.log.add({ kind: 'memory', state: 'ok', title: `Remembered: ${facts.map((f) => f.fact).join(' · ')}`, weight: 0 });
    this.changed();
  }

  private fail(e: unknown): void {
    this.error = e instanceof Error ? e.message : String(e);
    if (this.phase === 'thinking') this.phase = 'listening';
    this.changed();
  }
}

export function slug(text: string): string {
  return (
    'live-' +
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .split('-')
      .slice(0, 6)
      .join('-')
  ).slice(0, 60);
}

/** The memory keeper's JSON (tolerates a fenced block or text around it). */
export function parseFacts(reply: string): MemoryFact[] {
  const at = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (at < 0 || end <= at) return [];
  try {
    const parsed = JSON.parse(reply.slice(at, end + 1)) as { facts?: { name?: unknown; fact?: unknown }[] };
    return (parsed.facts ?? [])
      .filter((f) => typeof f.fact === 'string' && f.fact.trim().length > 3)
      .slice(0, 8)
      .map((f) => {
        const fact = (f.fact as string).trim().slice(0, 400);
        const name = typeof f.name === 'string' && /^[a-z0-9][a-z0-9-]{1,50}$/.test(f.name) ? `live-${f.name}`.slice(0, 60) : slug(fact);
        return { name, fact };
      });
  } catch {
    return [];
  }
}
