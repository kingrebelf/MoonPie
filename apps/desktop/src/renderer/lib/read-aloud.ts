/**
 * The read-aloud player: one message at a time in the whole window. The answer is cleaned up for speech
 * (`speakableText`), cut into pieces (`speechChunks`), and each piece is fetched from main (`voice.readAloud`) while
 * the one before it plays, so a long answer starts quickly and plays without gaps. Starting another message, or
 * pressing stop, ends the one playing.
 *
 * The class takes its side effects as functions so tests can drive it without a browser; `readAloudPlayer` is the
 * window's own.
 */
import { speakableText, speechChunks, type VoiceTarget } from '../../shared/voice-io';
import { call } from './ipc';

export type ReadAloudPhase = 'idle' | 'loading' | 'playing';
export interface ReadAloudState {
  /** The message being read (any key the caller picks), or null. */
  id: string | null;
  phase: ReadAloudPhase;
  /** The piece playing now (0-based) and how many there are. */
  part: number;
  parts: number;
  /** The message was longer than the player reads; only the start is read. */
  truncated: boolean;
}

export interface ReadAloudDeps {
  /** One piece of text as a playable URL. */
  fetchPart(text: string, target: VoiceTarget): Promise<string>;
  /** Play a URL to the end; resolves early when `signal` aborts. */
  play(url: string, signal: AbortSignal): Promise<void>;
  revoke(url: string): void;
}

const IDLE: ReadAloudState = { id: null, phase: 'idle', part: 0, parts: 0, truncated: false };

export class ReadAloudPlayer {
  private state: ReadAloudState = IDLE;
  private readonly subs = new Set<() => void>();
  private ctl: AbortController | null = null;

  constructor(private readonly deps: ReadAloudDeps) {}

  get = (): ReadAloudState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  };

  private set(next: ReadAloudState): void {
    this.state = next;
    for (const fn of this.subs) fn();
  }

  /** Stop whatever is being read. */
  stop(): void {
    this.ctl?.abort();
    this.ctl = null;
    if (this.state.phase !== 'idle') this.set(IDLE);
  }

  /** Start reading `markdown` as message `id`, or stop it when that message is the one being read. */
  async toggle(id: string, markdown: string, target: VoiceTarget = {}): Promise<void> {
    if (this.state.id === id && this.state.phase !== 'idle') return this.stop();
    return this.read(id, markdown, target);
  }

  /** Read `markdown` from the start (stopping anything else). Throws when the server could not make the speech. */
  async read(id: string, markdown: string, target: VoiceTarget = {}): Promise<void> {
    this.stop();
    const { chunks, truncated } = speechChunks(speakableText(markdown));
    if (chunks.length === 0) return;
    const ctl = new AbortController();
    this.ctl = ctl;
    const live = () => this.ctl === ctl && !ctl.signal.aborted;
    this.set({ id, phase: 'loading', part: 0, parts: chunks.length, truncated });
    const fetches: Promise<string>[] = [];
    const fetchAt = (i: number) => {
      fetches[i] ??= this.deps.fetchPart(chunks[i]!, target);
      // A piece fetched ahead and never played (stopped, failed) must not leak its URL or an unhandled rejection.
      fetches[i]!.catch(() => undefined);
      return fetches[i]!;
    };
    try {
      for (let i = 0; i < chunks.length; i++) {
        if (!live()) return;
        if (i > 0) this.set({ ...this.state, phase: 'loading', part: i });
        const url = await fetchAt(i);
        if (i + 1 < chunks.length) void fetchAt(i + 1);
        if (!live()) return this.deps.revoke(url);
        this.set({ ...this.state, phase: 'playing', part: i });
        try {
          await this.deps.play(url, ctl.signal);
        } finally {
          this.deps.revoke(url);
        }
      }
    } catch (err) {
      if (live()) {
        this.ctl = null;
        this.set(IDLE);
        throw err;
      }
      return;
    } finally {
      // Pieces fetched ahead that will not play now.
      for (const p of fetches.slice(1)) void p.then((u) => (live() ? undefined : this.deps.revoke(u)), () => undefined);
    }
    if (live()) {
      this.ctl = null;
      this.set(IDLE);
    }
  }
}

/** Play a URL in an `<audio>` element to its end (or until stopped). */
function playInBrowser(url: string, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const audio = new Audio(url);
    const done = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      audio.pause();
      audio.removeAttribute('src');
      done();
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort);
    audio.onended = done;
    audio.onerror = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('The speech could not be played.'));
    };
    audio.play().catch((e: unknown) => {
      signal.removeEventListener('abort', onAbort);
      reject(e instanceof Error ? e : new Error('The speech could not be played.'));
    });
  });
}

let player: ReadAloudPlayer | null = null;

/** The window's player (made on first use, so importing this file in tests needs no browser). */
export function windowReadAloudPlayer(): ReadAloudPlayer {
  if (player) return player;
  player = new ReadAloudPlayer({
    fetchPart: async (text, target) => {
      const res = await call('voice.readAloud', { text, ...target });
      return URL.createObjectURL(new Blob([res.data as BlobPart], { type: res.mime || 'audio/mpeg' }));
    },
    play: playInBrowser,
    revoke: (url) => URL.revokeObjectURL(url),
  });
  return player;
}
