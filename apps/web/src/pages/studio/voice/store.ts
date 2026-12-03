/**
 * Takes: the lines spoken in this visit, shared by the form (side panel) and the takes board (main column). A batch
 * is one press of "Speak it": 1 to 4 takes of the same settings with different seeds, made side by side.
 */
import { useSyncExternalStore } from 'react';
import type { SpeechRequest, VoiceEngine } from '@moonpie/shared';
import { api, getActiveIncognito } from '../../../api';
import { errorText } from '../util';
import { LIVE_RATE, PcmPlayer, base64ToBytes, pcmToWav } from './live';
import { dropIncognitoNarrations } from './narrations';
import type { VoiceControls, VoicePick } from '@moonpie/ui/studio';

export interface Take {
  key: string;
  seed: number | null;
  status: 'running' | 'done' | 'failed';
  request: SpeechRequest;
  voice: VoicePick;
  engine: VoiceEngine;
  /** The form as it was, so "Tweak" can load it back. */
  controls: VoiceControls;
  audio: Blob | null;
  jobId: string | null;
  error: string | null;
  kept: boolean;
  /** Spoken with "play as it generates": the audio plays while it is made; `liveSeconds` have arrived so far. */
  live?: boolean;
  liveSeconds?: number;
}

export interface Batch {
  id: string;
  text: string;
  takes: Take[];
  at: number;
  /** The incognito session the batch was spoken in (null: an ordinary one). Shown only while that session is on. */
  incognito: string | null;
}

interface State {
  batches: Batch[];
  /** Settings to load into the form (from "Tweak"); `nonce` changes each time. */
  load: { nonce: number; take: Take } | null;
}

let state: State = { batches: [], load: null };
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const fn of listeners) fn();
};
const set = (next: Partial<State>): void => {
  state = { ...state, ...next };
  emit();
};
let seq = 0;

export function useTakes(): State {
  return useSyncExternalStore((fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, () => state, () => state);
}

export function getTakes(): State {
  return state;
}

const patchTake = (key: string, change: Partial<Take>): void => {
  set({ batches: state.batches.map((b) => ({ ...b, takes: b.takes.map((t) => (t.key === key ? { ...t, ...change } : t)) })) });
};

/** Speak one take (or speak it again in place). The seed the server used comes back in `X-MoonPie-Seed`. */
async function speak(key: string, request: SpeechRequest, incognito: string | null): Promise<void> {
  try {
    const answer = await api.studio.speech(request, { incognito });
    patchTake(key, { status: 'done', audio: answer.audio, jobId: answer.jobId, seed: answer.seed ?? request.seed ?? null, error: null });
  } catch (e) {
    patchTake(key, { status: 'failed', error: errorText(e) });
  }
}

const players = new Map<string, PcmPlayer>();
const streams = new Map<string, AbortController>();

/** Stop the live playback of a take (another take replaces it, or it is spoken again). */
export function stopLive(key?: string): void {
  for (const [k, player] of players) {
    if (key !== undefined && k !== key) continue;
    player.stop();
    players.delete(k);
  }
}

/** Stop a live take altogether: its playback and the stream that is still arriving (the take card's Stop). */
export function cancelLive(key: string): void {
  streams.get(key)?.abort();
  stopLive(key);
}

/**
 * "Play as it generates": the same request as a stream of raw PCM (`stream_format: "sse"`), played as it arrives and
 * kept as a WAV when it is done. The take then says WAV: other formats are made again with the same seed.
 */
async function speakLive(key: string, request: SpeechRequest, incognito: string | null): Promise<void> {
  stopLive();
  const chunks: Uint8Array[] = [];
  let player: PcmPlayer | null = null;
  let rate = LIVE_RATE;
  let jobId: string | null = null;
  let seed: number | null = null;
  const ctl = new AbortController();
  streams.set(key, ctl);
  try {
    for await (const event of api.studio.speechStream({ ...request, response_format: 'pcm' }, { incognito, signal: ctl.signal })) {
      if (event.type === 'speech.audio.delta') {
        if (!player) {
          rate = event.sample_rate || LIVE_RATE;
          player = new PcmPlayer(rate);
          players.set(key, player);
        }
        const bytes = base64ToBytes(event.audio);
        chunks.push(bytes);
        player.push(bytes);
        patchTake(key, { liveSeconds: Math.round(player.queued * 10) / 10 });
      } else if (event.type === 'speech.audio.done') {
        jobId = event.job_id;
        seed = event.seed;
      } else if (event.type === 'error') throw new Error(event.error.message);
    }
    if (!chunks.length) throw new Error('No audio came back.');
    patchTake(key, { status: 'done', audio: pcmToWav(chunks, rate), jobId, seed: seed ?? request.seed ?? null, request: { ...request, response_format: 'wav' }, error: null });
  } catch (e) {
    stopLive(key);
    patchTake(key, { status: 'failed', error: ctl.signal.aborted ? 'Stopped before it was finished.' : errorText(e) });
  } finally {
    if (streams.get(key) === ctl) streams.delete(key);
  }
}

/** Start a batch: one request per seed, all at once. Resolves when every take has an answer. `live` (one take only): play it as it is made. */
export async function runBatch(text: string, voice: VoicePick, engine: VoiceEngine, controls: VoiceControls, requests: SpeechRequest[], incognito: string | null = getActiveIncognito(), options: { live?: boolean } = {}): Promise<Batch> {
  seq += 1;
  const id = `b${seq}`;
  const live = options.live === true && requests.length === 1;
  const takes: Take[] = requests.map((request, i) => ({ key: `${id}-${i}`, seed: request.seed ?? null, status: 'running', request, voice, engine, controls, audio: null, jobId: null, error: null, kept: false, ...(live ? { live: true, liveSeconds: 0 } : {}) }));
  const batch: Batch = { id, text, takes, at: Date.now(), incognito };
  // Kept takes of older batches stay; at most 6 batches are remembered.
  set({ batches: [batch, ...state.batches].slice(0, 6) });
  await Promise.all(takes.map((t) => (live ? speakLive(t.key, t.request, incognito) : speak(t.key, t.request, incognito))));
  return state.batches.find((b) => b.id === id) ?? batch;
}

/** The same settings again with a new seed, in the take's place. */
export function regenerate(take: Take, seed: number): Promise<void> {
  const request = { ...take.request, seed };
  stopLive(take.key);
  patchTake(take.key, { status: 'running', request, seed, audio: null, jobId: null, error: null, kept: false, live: false });
  const batch = state.batches.find((b) => b.takes.some((t) => t.key === take.key));
  return speak(take.key, request, batch?.incognito ?? null);
}

/**
 * Mark the best take; it is starred in the history too. When the server did not take the star the mark is put back,
 * so "Kept" is never shown for a take that is not kept, and the promise resolves to false.
 */
export async function keep(take: Take, on = true): Promise<boolean> {
  patchTake(take.key, { kept: on });
  if (!take.jobId) return true;
  try {
    await api.jobs.update(take.jobId, { favorite: on });
    return true;
  } catch {
    patchTake(take.key, { kept: !on });
    return false;
  }
}

export function loadIntoForm(take: Take): void {
  set({ load: { nonce: (state.load?.nonce ?? 0) + 1, take } });
}

export function dismissBatch(id: string): void {
  set({ batches: state.batches.filter((b) => b.id !== id) });
}

/** Forget the takes of an incognito session (it ended: its audio is gone from the server too). */
export function dropIncognitoTakes(session: string): void {
  dropIncognitoNarrations(session);
  const kept = state.batches.filter((b) => b.incognito !== session);
  if (kept.length !== state.batches.length) set({ batches: kept });
}

/** Test helper: forget everything. */
export function resetTakes(): void {
  for (const ctl of streams.values()) ctl.abort();
  streams.clear();
  stopLive();
  state = { batches: [], load: null };
  emit();
}
