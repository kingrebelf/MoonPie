/**
 * Live mode's director: two dialogues at once. The talker (the character) has a short spoken conversation with the
 * user and steers the worker (a normal agent session with every tool) through `@@` lines; the narrator, a decision
 * model, chooses when the character speaks up about the work; the memory keeper keeps what is learned about the user.
 *
 * No React and no browser APIs here: the apps hand in a `LiveBackend` (models, the worker, memory) and a `LiveVoice`
 * (speech out), and subscribe to state. Stream complete thoughts and stop immediately on interruption.
 */
import { meetingBrevity, meetingPrompt, meetingSpeech, trimMeetingReply, tooLong, pauseRequested, planMeeting, readMeeting, type Floor, type Meeting, type Step } from './meeting';
import { personaById, MEMORY_KEEPER_SYSTEM, hello, narratorSystem, talkerSystem, tuneAttitude, type Attitude, type Mood, type Persona, type TalkerContext } from './personas';
import { handoff, noTools, researchBrief } from './delegation';
import { callTitle, newCallId, type CallLine, type CallStore, type SavedCall } from './calls';
import { TalkParser, parseNarration, type DirectiveOp, type Vocal, type TalkOut } from './protocol';
import { WorkLog, shouldNarrate, type WorkItem, type WorkerEvent } from './work';

/** Picking an earlier call back up. */
function welcomeBack(p: Persona): string {
  return p.attitude.warmth >= 60 ? `Welcome back! Picking up right where we left off.` : p.attitude.bluntness >= 70 ? `You're back. Right, where were we.` : `Back again. Let's carry on where we left off.`;
}

/** Leave space for a real reply. Only acknowledge a genuinely slow response, once. */
const THINK_MS = 2700;
/** At most one "mm-hm" this often while the user talks. */
const BACK_EVERY_MS = 12000;

// Keep explicit chat and requests for a spoken opinion on the call. A mixed
// request ("what would you call it, and build me a logo") may still need work.
function conversationOnly(text: string): boolean {
  if (noTools(text)) return true;
  const opinion = /\b(?:what (?:would|should) (?:you|we|I) (?:call|name|choose|pick)|what do you think (?:of|about|we should)|what['’]s your (?:take|opinion)|how do you feel about|any (?:ideas|suggestions) for)\b/i;
  const action = /\b(?:and|then|also|please|can you|could you|would you)\s+(?:please\s+)?(?:make|build|create|write|design|save|send|generate|edit|research|find|look up|check|run|change|update)\b/i;
  return opinion.test(text) && !action.test(text);
}

// The worker belongs to this Live call. A direct stop is a control, never a new brief.
function stopRequested(text: string): boolean {
  const words = text.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  return /^(?:(?:okay|ok|right|fine|nothing(?: for)?(?: right)? now|thats (?:all|enough)|lets|please|can you|could you|just) )*(?:stop|cancel|halt|end) (?:all )?(?:(?:the|this|that|your|our|current|background|ongoing|running) )*(?:work|tasks?|jobs?|working|everything|what youre doing)(?: for now| now| please| right now)*$/.test(words);
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  model?: string;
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
  configureModels?(voice: string, worker: string): void;
  sessionId?(): string | null;
  worker: {
    /** Start a new task (a new agent session the first time, with `WORKER_BRIEF` as its standing instructions; a new message after that). */
    start(brief: string, prior?: string): Promise<void>;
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
  /** Switch only when the previous member's audio is idle or cancelled. */
  selectPersona?(persona: Persona): void;
  /** Queue a piece of speech; it plays as soon as the ones before it are done. */
  say(text: string, mood: Mood): void;
  /** Play a nonverbal cue. Never pronounce a caption. */
  react(vocal: Vocal): void;
  /** A word whisker at once (from the cache when there is one); dropped when anything is already playing. */
  filler(text: string, mood?: Mood): void;
  /** Turn the voice down (the user may be starting to talk) or back up. Optional. */
  /** Stop mid-word keeping everything queued (true), or carry on from there (false); false when it cannot. Optional. */
  hold?(on: boolean): boolean;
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
  role?: string;
  conclusion?: boolean;
  id: number;
  who: 'you' | 'them';
  text: string;
  mood?: Mood;
  agent?: boolean;
  persona?: string;
  /** Cut off by the user before it was all said. */
  cut?: boolean;
}

export interface LiveState {
  floor: Floor | null;
  target: string;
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
  pendingCount: number;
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
  /** A listening nod without interrupting the user. */
  nods: number;
}

export interface DirectorOptions {
  meeting?: Meeting | null;
  target?: string;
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

/** Shortest stretch of speech (seconds) that gets a listening nod. */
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
  const t = text.toLowerCase().replace(/[\[(*][^\])*]*[\])*]/g, ' ').replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return !t || NOISE_WORDS.has(t) || /^(?:h{3,}|a+he+m+|clears? throat|throat clear(?:ing)?)$/.test(t);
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
  private meeting: Meeting | null;
  private target: string;
  private floor: Floor | null = null;
  private lastOpener = '';
  private lines: LiveLine[] = [];
  private lineSeq = 0;
  private memories: string[] = [];
  private userName: string | null = null;
  private turn: AbortController | null = null;
  private launching: Promise<void> | null = null;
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
  private lastWhisker = -Infinity;
  private lastBack = 0;
  /** The user may be starting to talk (a sound began) but it is not yet long enough to be words. */
  private stirring = false;
  /** Words heard while the user was already talking again: they go in front of what comes next. */
  private held = '';
  /** The voice was stopped mid-word because the user spoke over it; whether it carries on depends on what they said. */
  private onHold = false;
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the user stopped talking (for the time to the first spoken word). */
  private stoppedAt = 0;
  private awaitingFirstWord = false;
  private nods = 0;
  private readonly performed = new Map<number, string>();
  chattiness: number;
  remember: boolean;
  private autoApprove: boolean;
  private readonly callId: string;
  private readonly callCreated: number;
  private readonly keepCall: boolean;
  private readonly onSaved: ((c: SavedCall) => void) | undefined;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private textOnly = false;
  private lookupPending = false;
  private readonly transientTurns = new Set<number>();
  private readonly previousSession?: string;
  private savedLines = '';
  private savedSession: string | null = null;
  private saving: Promise<void> = Promise.resolve();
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
    this.meeting = readMeeting(o.meeting === undefined ? o.resume?.meeting : o.meeting);
    this.target = o.target ?? '';
    this.selectVoice();
    this.mood = o.persona.resting;
    this.chattiness = o.chattiness ?? 1;
    this.autoApprove = o.autoApprove ?? false;
    this.callId = o.resume?.id ?? newCallId(this.meeting ? 'meeting' : o.persona.id);
    if (o.resume?.sessionId) this.previousSession = o.resume.sessionId;
    this.callCreated = o.resume?.createdAt ?? this.now();
    this.keepCall = o.keepCall ?? true;
    this.onSaved = o.onSaved;
    for (const l of o.resume?.lines ?? []) {
      const line: LiveLine = { id: ++this.lineSeq, who: l.who, text: l.text, ...(l.role ? { role: l.role } : {}), ...(l.conclusion ? { conclusion: true } : {}), ...(l.agent ? { agent: true } : {}), ...(l.persona ? { persona: l.persona } : {}), ...(l.cut ? { cut: true } : {}) };
      this.lines.push(line);
      if (l.persona) this.linePersona.set(line.id, l.persona);
    }
    this.keptThrough = this.lines.length;
    this.savedSession = this.previousSession ?? null;
    this.savedLines = JSON.stringify([this.callLines(), readMeeting(o.resume?.meeting)]);
    const lastAnswer = this.lines.findLast((line) => line.agent);
    if (lastAnswer) this.log.finalText = lastAnswer.text;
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
      floor: this.floor,
      target: this.target,
      phase: this.phase,
      persona: this.persona,
      mood: this.mood,
      caption: this.caption,
      lines: this.lines,
      work: this.log.items,
      running: this.log.running || this.launching !== null,
      ask: this.log.ask,
      permission: this.log.permission,
      pendingCount: this.log.pendingCount,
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
      .map((l) => ({ who: l.who, text: l.text, ...(l.role ? { role: l.role } : {}), ...(l.conclusion ? { conclusion: true } : {}), ...(l.cut ? { cut: true } : {}), ...(l.agent ? { agent: true } : l.who === 'them' ? { persona: l.persona ?? this.linePersona.get(l.id) ?? this.persona.id } : {}) }));
  }

  /** Save the call for the call list a moment after its transcript changed (and at once when it ends). */
  private persist(now = false): void {
    const store = this.backend.calls;
    if (!store || !this.keepCall) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const run = (): void => {
      const lines = this.callLines();
      const json = JSON.stringify([lines, this.meeting]);
      const sessionId = this.backend.sessionId?.() ?? this.previousSession ?? null;
      if ((json === this.savedLines && sessionId === this.savedSession) || !lines.some((l) => l.who === 'you')) return;
      this.savedLines = json;
      this.savedSession = sessionId;
      const call: SavedCall = { ...(this.meeting ? { meeting: this.meeting } : {}), ...(sessionId ? { sessionId } : {}), id: this.callId, title: callTitle(lines, this.persona.name), persona: this.persona.id, attitude: this.attitude, createdAt: this.callCreated, updatedAt: this.now(), lines };
      // Serialize writes so a slow save cannot erase a newer worker answer.
      this.saving = this.saving.then(() => store.save(call)).then(() => this.onSaved?.(call), () => {
        if (json === this.savedLines) {
          this.savedLines = '';
          this.error = 'Couldn’t save Live history. Your conversation is still visible here.';
          this.snapshot = this.build();
          for (const listener of this.listeners) listener();
        }
      });
    };
    if (now) run();
    else this.saveTimer = setTimeout(run, 1500);
  }

  private changed(): void {
    for (const l of this.lines) if (l.who === 'them' && !this.linePersona.has(l.id)) this.linePersona.set(l.id, l.persona ?? this.persona.id);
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

  async start(textOnly = false): Promise<void> {
    this.textOnly = textOnly;
    this.setPhase('starting');
    this.off.push(this.backend.worker.subscribe((e) => this.onWork(e)));
    this.off.push(this.voice.onEvent((e) => this.onVoice(e)));
    const [user, memories] = await Promise.all([this.backend.user().catch(() => null), this.remember ? this.backend.memory.recall().catch(() => []) : Promise.resolve([])]);
    if (this.phase === 'off') return; // Hung up while user or memory was loading.
    // Administrative account labels sound unnatural as names.
    this.userName = user && !/^(owner|admin|administrator|user|guest)$/i.test(user.trim()) ? user : null;
    this.memories = memories;
    this.timer = setInterval(() => this.tick(), 400);
    this.setPhase('listening');
    if (textOnly || this.meeting) return;
    const back = this.lines.some((l) => l.who === 'you');
    this.speak([{ type: 'say', text: back ? welcomeBack(this.persona) : hello(this.persona, this.userName), mood: this.persona.resting === 'bored' ? 'smirk' : 'happy' }]);
  }

  /** Switching the microphone and speaker does not end the agent session. */
  setTextOnly(on: boolean): void {
    this.interrupt();
    this.textOnly = on;
    this.stirring = this.hearing = false;
    this.held = '';
    this.voice.duck?.(false);
    this.setPhase('listening');
    this.log.markSaid();
    this.changed();
  }

  /** Leave: stop talking, keep what was learned. The worker keeps going on its own. */
  async stop(): Promise<void> {
    if (this.phase === 'off') return;
    this.interrupt();
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const f of this.off.splice(0)) f();
    this.setPhase('off');
    this.persist(true);
    await Promise.all([this.saving, this.keep(true)]);
  }

  private selectVoice(): void {
    const member = this.floor?.id ?? this.meeting?.members[0]?.id;
    this.voice.selectPersona?.(member ? personaById(member) : this.persona);
  }

  setMeeting(value: Meeting | null): void {
    this.interrupt();
    this.meeting = readMeeting(value);
    this.target = '';
    this.lastOpener = '';
    this.selectVoice();
    this.changed();
  }

  address(id: string): void {
    if (!this.meeting) return;
    if (this.floor) this.interrupt();
    this.target = id === 'agent' || this.meeting.members.some((m) => m.id === id) ? id : '';
    this.changed();
  }

  /** Change character mid-conversation: the new one picks up the same conversation and work. */
  setPersona(persona: Persona, attitude?: Attitude): void {
    this.interrupt();
    this.persona = persona;
    this.selectVoice();
    this.attitude = { ...(attitude ?? persona.attitude) };
    this.mood = persona.resting;
    this.changed();
    if (!this.textOnly && this.phase !== 'off' && this.phase !== 'starting') this.speak([{ type: 'say', text: `${persona.name} here. I'm listening.`, mood: 'listening' }]);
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
   * turns out they only said "yeah" or coughed, it carries on from where it stopped; real words cancel it
   * (`heardWords`). In a meeting, and with a voice that cannot be held, it simply stops.
   */
  bargeIn(): void {
    this.stirring = false;
    this.hearing = true;
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    const talking = this.voice.speaking && !this.voice.whiskering && !this.meeting;
    if (talking && !this.onHold && this.voice.hold?.(true)) this.onHold = true;
    else if (!this.onHold) this.interrupt();
    this.voice.duck?.(false);
    this.setPhase('hearing');
  }

  /** Carry on from where the voice was stopped: the user did not take the floor after all. */
  private carryOn(): void {
    if (!this.onHold) return;
    this.onHold = false;
    this.voice.hold?.(false);
    this.setPhase(this.voice.speaking ? 'speaking' : this.turn ? 'thinking' : 'listening');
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

  /** Give the user a visual acknowledgement during transcription. Avoid reacting out loud
   * before we know whether they just shared a joke or bad news. */
  heard(seconds = Infinity): void {
    if (this.phase === 'off') return;
    this.hearing = false;
    this.stoppedAt = this.now();
    // A cough, a throat clear or a single "hm" is not a sentence: wait for the words before reacting at all.
    if (seconds < ACK_MIN_SECONDS) return;
    if (this.now() - this.lastBack > 1500) {
      this.nods += 1;
      this.changed();
    }
  }

  /**
   * The words of what the user just said aloud. When they are already talking again (they only paused), nothing is
   * answered yet: these words wait and go in front of the rest.
   */
  heardWords(text: string, voicedSeconds = Infinity, language = ''): void {
    const said = text.trim();
    // Whisper can invent an isolated Portuguese greeting from a brief throat clear.
    // Leave typed text, longer speech and Portuguese calls alone.
    const shortNoise = voicedSeconds < 0.8 && /^e\s+a[ií][.!?…]*$/i.test(said) &&
      !/^pt\b/i.test(language) && !this.lines.some((l) => l.who === 'you' && /[ãõç]|\b(?:você|obrigad[oa]|bom dia|tudo bem)\b/i.test(l.text));
    if (!said || shortNoise || isNoise(said)) {
      if (this.hearing) return;
      return this.heardNothing();
    }
    if (this.hearing) {
      // Still talking. Real words spoken over the character do cancel what it was saying.
      if (this.onHold && !isBackchannel(said)) {
        this.interrupt();
        this.setPhase('hearing');
      }
      if (!this.onHold) this.held = this.held ? `${this.held} ${said}` : said;
      return;
    }
    if (this.onHold) {
      // Said over the character: "yeah" and the like are not a turn, it carries on. Anything else is an interruption.
      if (isBackchannel(said) && !this.held) return this.carryOn();
      this.interrupt();
    }
    // "I want it blue and" is not finished: wait a moment for the rest instead of answering half a thought.
    if (looksUnfinished(said) && !this.meeting) {
      this.held = this.held ? `${this.held} ${said}` : said;
      if (this.heldTimer) clearTimeout(this.heldTimer);
      this.heldTimer = setTimeout(() => {
        this.heldTimer = null;
        if (this.hearing || !this.held) return;
        const all = this.held;
        this.held = '';
        this.userSaid(all, true);
      }, UNFINISHED_WAIT_MS);
      if (this.phase === 'hearing') this.setPhase('listening');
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

  private whisker(kind: keyof Persona['whiskers']): void {
    if (this.meeting || this.textOnly || this.voice.speaking || this.chattiness <= 0 || this.now() - this.lastWhisker < BACK_EVERY_MS) return;
    const text = this.persona.whiskers[kind][0];
    if (!text) return;
    this.lastWhisker = this.now();
    this.voice.filler(text, kind === 'back' ? 'listening' : 'thinking');
    if (kind === 'back') {
      this.nods += 1;
      this.changed();
    }
  }

  /** Stop the character now: its voice, its reply being written, its comment about the work. */
  interrupt(keepWhiskers = false): void {
    this.onHold = false;
    this.turn?.abort();
    this.turn = null;
    this.floor = null;
    this.narration?.abort();
    this.narration = null;
    const wasSpeaking = this.voice.speaking && !this.voice.whiskering;
    if (!(keepWhiskers && this.voice.whiskering)) this.voice.stop();
    if (this.speakingLine && wasSpeaking) this.speakingLine.cut = true;
    // A reply stopped before its first word was said leaves nothing behind.
    if (this.speakingLine && !this.speakingLine.text) this.lines = this.lines.filter((l) => l !== this.speakingLine);
    this.speakingLine = null;
    this.selectVoice();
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
    if (!said || (spoken && isNoise(said))) return this.heardNothing();
    if (this.held) {
      said = `${this.held} ${said}`;
      this.held = '';
    }
    if (!spoken) this.stoppedAt = this.now();
    this.awaitingFirstWord = true;
    // A listening sound can finish while the next reply is generated.
    this.interrupt(!this.meeting);
    this.lastHeard = this.now();
    this.heardSinceKeep += 1;
    const previous = this.lines.findLast((line) => line.who === 'you')?.text;
    this.lines.push({ id: ++this.lineSeq, who: 'you', text: said });
    this.error = null;
    this.setPhase('thinking');
    const turnId = this.lineSeq;
    if (this.meeting) {
      // A debate, its fictional premises and the other members' opinions are not personal memories.
      this.transientTurns.add(turnId);
      if (pauseRequested(said)) return this.setPhase('listening');
    }
    if (stopRequested(said)) {
      this.transientTurns.add(turnId);
      const active = this.log.running || this.launching !== null;
      this.stopWork();
      if (this.textOnly) return this.setPhase('listening');
      this.speak([{ type: 'say', mood: 'neutral', text: active ? 'Okay, stopping the work now.' : "Okay. I'll leave it there." }]);
      return;
    }
    if ((this.textOnly || this.meeting) && this.log.ask) {
      this.answer(said);
      return this.setPhase('listening');
    }
    const respond = (text: string): void => {
      this.transientTurns.add(turnId);
      if (!this.textOnly) return this.speak([{ type: 'say', mood: 'thinking', text }]);
      this.lines.push({ id: ++this.lineSeq, who: 'them', text });
      this.setPhase('listening');
    };
    // A question about the worker cannot grant, deny, replace or interrupt a pending action.
    const p = this.log.permission;
    if (p) {
      this.log.needsUserUnsaid = false;
      const words = said.toLowerCase().replace(/[’']/g, '').replace(/[^a-z]+/g, ' ').trim();
      if (/^(?:just )?(?:keep going|keep working)(?: stop asking me| without asking| dont ask(?: me)?)$/.test(words)) {
        this.setAutoApprove(true);
        return respond('I’ll keep going and check with you about risky steps.');
      }
      const yes = /^(?:yes|yeah|yep|sure|ok|okay|allow|approve|go ahead|do it)(?: please| go ahead| it| that| once)?$/.test(words);
      const no = /^(?:no|nope|refuse|deny|dont|dont do it|do not allow)(?: please| it| that)?$/.test(words);
      if (yes || no) {
        this.decide(yes, p.requestId);
        return respond(yes ? 'Okay, I’ll allow that step.' : 'Okay, I’ll refuse that step.');
      }
      return respond(this.lookupPending ? 'The agent is waiting for permission to check the web. Please review the request in the chat.' : 'The agent needs your permission for the step shown in the chat.');
    }
    if (this.meeting && this.target !== 'agent') {
      const target = this.target;
      this.target = '';
      void this.discuss(this.meeting, said, target);
      return;
    }
    if (this.meeting) this.target = '';
    const route = !this.log.ask && !conversationOnly(said) ? handoff(said, previous) : null;
    if (route) {
      this.transientTurns.add(turnId);
      if (route.kind === 'capability') return respond('Yes. I can ask the background agent to use its tools and check public websites for you.');
      if (route.kind === 'clarify') return respond('What would you like me to give the background agent?');
      if (route.kind === 'lookup') {
        if (route.retry && (this.lookupPending || this.log.running || this.launching)) return respond('The agent’s already checking. I’ll put the result here.');
        this.lookupPending = true;
        void this.direct(this.log.running ? 'add' : 'start', researchBrief(route.request));
        if (this.textOnly) return this.setPhase('listening');
        return respond(/\b(?:stock|available|shop|listing|store)\b/i.test(route.request)
          ? 'I’ll check the listing and get you a direct link if it’s there.'
          : 'I’ll check the source and put the links here.');
      }
    }
    if (this.meeting && noTools(said)) return void this.discuss(this.meeting, said, '');
    if ((this.textOnly || this.meeting) && !noTools(said)) {
      // A pre-agent voice transcript may be opened for its first direct text follow-up.
      const earlier = !this.meeting && !this.backend.sessionId?.() && !this.previousSession && !this.backend.worker.link() && !this.launching
        ? this.lines.slice(0, -1).slice(-8) : [];
      const context = earlier.some((l) => l.who === 'you')
        ? earlier.map((l) => [l.who === 'you' ? 'user' : 'assistant', l.text.slice(0, 600)]) : [];
      const message = context.length ? said + '\n\nPrior Live dialogue for context only. Do not execute earlier requests or reuse past permissions.\n' + JSON.stringify(context) : said;
      void this.direct(this.log.running ? 'add' : 'start', message);
      return this.setPhase('listening');
    }
    void this.reply();
  }

  /** Approve or refuse the worker's request from a button. */
  decide(allow: boolean, requestId?: string): void {
    const p = this.log.permission;
    if (!p || (requestId && p.requestId !== requestId) || this.decided.has(p.requestId)) return;
    this.decided.add(p.requestId);
    void this.backend.worker.permission(p.requestId, allow).catch((e: unknown) => {
      this.decided.delete(p.requestId);
      this.fail(e);
    });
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
    void this.stopWorker().catch((e: unknown) => this.fail(e));
  }

  private async stopWorker(): Promise<void> {
    // A start can still be acquiring its session id when the user interrupts it.
    if (this.launching) await this.launching;
    await this.backend.worker.stop();
  }

  private async launch(brief: string): Promise<void> {
    // Two quick messages must never create two worker sessions.
    if (this.launching) {
      await this.launching;
      return this.backend.worker.add(brief);
    }
    const pending = this.backend.worker.start(brief, this.previousSession);
    this.launching = pending;
    this.changed();
    try {
      await pending;
    } finally {
      if (this.launching === pending) this.launching = null;
      if (this.phase === 'off') this.persist(true);
      else this.changed();
    }
  }

  // ---- the talker ---------------------------------------------------------------------------------------------------

  private context(): TalkerContext {
    return { persona: this.persona, userName: this.userName, memories: this.memories, work: this.log.summary(), place: this.backend.worker.place(), now: new Date(this.now()), autoApprove: this.autoApprove, attitude: this.attitude };
  }

  private history(): ChatMessage[] {
    const recent = this.lines.filter((l) => !l.agent && !l.role).slice(-HISTORY);
    const out: ChatMessage[] = [];
    for (const l of recent) {
      const content = l.who === 'them' ? `${this.performed.get(l.id) ?? l.text}${l.cut ? ' — (the user cut you off here)' : ''}` : l.text;
      const role = l.who === 'you' ? 'user' : 'assistant';
      const last = out[out.length - 1];
      if (last && last.role === role) last.content += `\n${content}`;
      else out.push({ role, content });
    }
    if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: '(The call started.)' });
    return out;
  }

  private waitForSilence(signal: AbortSignal): Promise<void> {
    if (this.textOnly || !this.voice.speaking || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        off();
        signal.removeEventListener('abort', done);
        resolve();
      };
      const off = this.voice.onEvent((e) => { if (e.type === 'idle') done(); });
      signal.addEventListener('abort', done, { once: true });
    });
  }

  private async discuss(meeting: Meeting, input: string, target: string): Promise<void> {
    const steps = planMeeting(meeting, input, target, this.lastOpener);
    if (steps.length > 1) this.lastOpener = steps[0]!.member.id;
    const abort = new AbortController();
    this.turn = abort;
    const history = this.callLines();
    const limit = meetingBrevity(input);
    const prepare = async (step: Step, i: number) => {
      try {
        const request: ChatRequest = {
          ...(step.member.model ? { model: step.member.model } : {}),
          messages: [
            { role: 'system', content: meetingPrompt(meeting, step, input, history, i) },
            { role: 'user', content: input },
          ],
          maxTokens: step.kind === 'conclude' ? 240 : 180,
          temperature: step.kind === 'conclude' ? 0.35 : 0.76,
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(45_000)]),
        };
        const raw = await this.backend.chat(request);
        const outs = trimMeetingReply(meetingSpeech(raw, step.member), limit);
        if (tooLong(outs, limit.words) && !request.signal.aborted) {
          // One short rewrite is preferable to cutting the voice off mid-thought.
          const rewrite = await this.backend.chat({
            ...request, temperature: 0.2,
            messages: [...request.messages, { role: 'assistant', content: raw },
              { role: 'user', content: `Shorten your answer to ${limit.words} words or fewer. Keep the key point only. No explanation.` }],
          }).catch(() => '');
          const shorter = trimMeetingReply(meetingSpeech(rewrite, step.member), limit);
          if (shorter.length && !tooLong(shorter, limit.words)) return shorter;
        }
        return outs;
      } catch {
        // Prefetch may settle after a barge-in. Only the current turn can publish the result.
        return null;
      }
    };
    try {
      let next = prepare(steps[0]!, 0);
      let missing = false;
      for (const [i, step] of steps.entries()) {
        if (abort.signal.aborted) return;
        const { member, kind } = step;
        this.floor = { id: member.id, kind, index: i + 1, total: steps.length };
        this.selectVoice();
        this.mood = 'thinking';
        this.phase = 'thinking';
        this.changed();
        const outs = await next;
        if (abort.signal.aborted) return;
        if (outs?.length) {
          history.push({ who: 'them', persona: member.id, role: member.role, text: outs.map((o) => o.text).join(' ') });
          this.speak(outs);
        } else if (!outs || kind !== 'optional') {
          missing = true;
          this.error = `${personaById(member.id).name} couldn’t respond. Check their model or try again.`;
          this.changed();
        }
        // Prepare one reply during playback. Only text that reaches the speaker enters the saved transcript.
        const following = steps[i + 1];
        const incomplete = missing && (following?.kind === 'revisit' || following?.kind === 'conclude');
        if (!incomplete && following && !abort.signal.aborted) next = prepare(following, i + 1);
        await this.waitForSilence(abort.signal);
        if (abort.signal.aborted) return;
        this.speakingLine = null;
        if (incomplete) break;
      }
    } catch (e) {
      if (!abort.signal.aborted) this.fail(e);
    } finally {
      if (this.turn === abort) {
        this.turn = null;
        this.floor = null;
        this.speakingLine = null;
        this.selectVoice();
        this.setPhase('listening');
      }
    }
  }

  private async reply(): Promise<void> {
    const abort = new AbortController();
    const input = this.lines.at(-1)?.text ?? '';
    const chatOnly = conversationOnly(input);
    this.turn = abort;
    let spoke = false;
    const waiting = setTimeout(() => {
      if (!spoke && !abort.signal.aborted && !this.hearing && !this.stirring) this.whisker('think');
    }, THINK_MS);
    // A character may echo a question before answering it. Keep the answer,
    // but don't turn a request for clarification into a list of questions.
    let opening = chatOnly || /\?\s*$/.test(input);
    let asked = false;
    let sentenceWords = 0;
    const fallback = this.mood === 'listening' || this.mood === 'thinking' ? 'neutral' : this.mood;
    const handle = (outs: TalkOut[]): void => {
      if (abort.signal.aborted) return;
      const keep: TalkOut[] = [];
      for (const o of outs) {
        if (o.type !== 'say') {
          // A streamed model answer must never manufacture consent or cancel a task.
          if (!chatOnly && o.op !== 'allow' && o.op !== 'deny' &&
              (o.op !== 'stop' || /\b(?:stop|cancel|halt|abort)\b/i.test(input)) &&
              (o.op !== 'auto' || /\b(?:without asking|stop asking|don['’]?t ask|ask me first|auto.?approv)/i.test(input))) keep.push(o);
          continue;
        }
        if (asked) continue;
        spoke = true;
        keep.push(o);
        if (o.vocal) continue;
        sentenceWords += (o.text.match(/\S+/g) ?? []).length;
        if (!opening && /\?["')\]]?$/.test(o.text) && sentenceWords >= 4) asked = true;
        if (/[.!?…]["')\]]?$/.test(o.text)) {
          opening = false;
          sentenceWords = 0;
        }
      }
      this.speak(keep);
    };
    try {
      const system = talkerSystem(this.context()) + (chatOnly ? '\nThis turn is conversation only. Answer it yourself in spoken words. No @@ lines.' : '');
      const history = this.history();
      for (let attempt = 0; attempt < 2; attempt++) {
        const parser = new TalkParser(fallback);
        const retry = attempt > 0;
        const format = !retry ? '' : chatOnly ? '\nGive a direct one-sentence answer with a [mood].' : '\nThe last draft was unusable. Return one spoken sentence with a [mood] and, for work, a plain @@start: or @@add: line. No XML, code or tool calls.';
        await this.backend.chat({
          messages: [{ role: 'system', content: system + format }, ...history],
          maxTokens: this.attitude.talk > 70 ? 520 : 360,
          temperature: retry ? 0.35 : this.log.permission || this.log.ask ? 0.45 : 0.82,
          signal: abort.signal,
          onDelta: (delta) => handle(parser.feed(delta)),
        });
        if (abort.signal.aborted) return;
        const tail = parser.end().filter((piece) => !chatOnly || piece.type === 'say');
        // Retry only before any words or actions. Never replay a side effect or read a tool call aloud.
        if (parser.invalid || (!spoke && !tail.length)) {
          if (!spoke && !retry) continue;
          this.fail(new Error('The voice model did not return a spoken response. Please try again.'));
          break;
        }
        handle(tail);
        break;
      }
    } catch (e) {
      if (!abort.signal.aborted) this.fail(e);
    } finally {
      clearTimeout(waiting);
      if (this.turn === abort) this.turn = null;
      // The reply is over and nothing is being said: its line is closed, so the next thing said is a line of its own.
      if (!abort.signal.aborted && !this.voice.speaking) {
        if (this.speakingLine && !this.speakingLine.text) this.lines = this.lines.filter((l) => l !== this.speakingLine);
        this.speakingLine = null;
        // Short audio can finish before the stream sends its final metadata.
        // In that order the idle event still saw a live turn and showed Thinking.
        if (this.phase === 'thinking') this.setPhase('listening');
      }
    }
    if (this.remember && this.heardSinceKeep >= KEEP_EVERY) void this.keep(false);
  }

  /** Say pieces and carry out directives. */
  private speak(outs: TalkOut[]): void {
    for (const o of outs) {
      if (o.type === 'say') {
        if (!this.speakingLine) {
          const member = this.meeting?.members.find((m) => m.id === this.floor?.id) ?? this.meeting?.members[0];
          this.speakingLine = { id: ++this.lineSeq, who: 'them', persona: member?.id ?? this.persona.id,
            ...(member ? { role: member.role } : {}), ...(this.floor?.kind === 'conclude' ? { conclusion: true } : {}), text: '', mood: o.mood };
          this.lines.push(this.speakingLine);
        }
        if (this.textOnly) {
          this.speakingLine.text = (this.speakingLine.text + ' ' + o.text).trim();
          this.changed();
        } else if (o.vocal) this.voice.react(o.vocal);
        else this.voice.say(o.text, o.mood);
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
          await this.launch(arg);
          return;
        case 'add':
          if (!arg) return;
          this.backstage(`More details: ${arg}`, 'brief');
          if (this.log.running) await w.add(arg);
          else await this.launch(arg);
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
          await this.stopWorker();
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
        // The model sees the performed beats on the next turn. Nonverbal cues have accessible captions.
        const id = this.speakingLine.id;
        const previous = this.performed.get(id);
        const tag = previous && this.speakingLine.mood === e.mood ? '' : `[${e.mood}] `;
        this.performed.set(id, (previous ? previous + ' ' : '') + tag + e.text);
        for (const old of this.performed.keys()) if (old <= id - HISTORY) this.performed.delete(old);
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
    this.mood = this.hearing ? 'listening' : this.turn ? 'thinking' : 'neutral';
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
    void this.backend.worker.permission(p.requestId, true).catch((e: unknown) => {
      this.decided.delete(p.requestId);
      this.fail(e);
    });
  }

  private onWork(e: WorkerEvent): void {
    const item = this.log.apply(e, this.now());
    if (e.type === 'run_finished') {
      this.lookupPending = false;
      if (item?.kind === 'done' && this.log.finalText) {
        this.lines.push({ id: ++this.lineSeq, who: 'them', agent: true, text: this.log.finalText });
      }
    }
    if (e.type === 'permission_requested' || e.type === 'permission_resolved') this.approveIfSafe();
    if (e.type === 'run_finished' && this.remember) void this.keep(false);
    if (item || e.type === 'run_started' || e.type === 'run_finished' || e.type.endsWith('_resolved')) this.changed();
  }

  /** The character's last line asked the user something, and the user has not spoken since. */
  private awaitingAnswer(): boolean {
    const last = this.lines[this.lines.length - 1];
    return !!last && last.who === 'them' && /\?\s*$/.test(last.text);
  }

  private tick(): void {
    if (this.phase === 'off' || this.narration || this.textOnly || this.floor) return;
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
    if (this.log.permission && this.log.needsUserUnsaid) {
      this.log.markSaid();
      const text = this.lookupPending
        ? 'Can I use the web for this? You can review each request in the chat.'
        : 'I need your okay for the next step. Can you check the request in the chat?';
      this.speak([{ type: 'say', mood: 'thinking', text }]);
      return;
    }
    if (this.lookupPending && !this.log.ask) return;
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
    const fresh = this.lines.slice(this.keptThrough).filter((l) => !l.agent && !l.role && !this.transientTurns.has(l.id));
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
    // Models occasionally return a remembered preference with a new slug.
    const normalize = (fact: string) => fact.toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.?!]+$/, '');
    const seen = new Set(this.memories.map(normalize));
    facts = facts.filter(({ fact }) => {
      const key = normalize(fact);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!facts.length) return;
    const saved = await this.backend.memory.save(facts);
    if (!saved) return;
    for (const f of facts) if (!this.memories.includes(f.fact)) this.memories.unshift(f.fact);
    this.log.add({ kind: 'memory', state: 'ok', title: `Remembered: ${facts.map((f) => f.fact).join(' · ')}`, weight: 0 });
    this.changed();
  }

  private fail(e: unknown): void {
    if (!this.log.running) this.lookupPending = false;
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
