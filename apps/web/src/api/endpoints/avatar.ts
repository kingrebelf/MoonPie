/**
 * The avatar (`/v1/avatars/*`, scope `avatar`): power, looks, voices, presets and the live turn. The same operations
 * the legacy page called under `/avatar/api/*`; on this surface errors have the Moon-Pie shape. The turn answers
 * with a binary frame stream (see `pages/avatar/lib/tlv.ts`), so it is handed out as the raw `Response`.
 */
import type { AvatarPower, AvatarPreset, AvatarState, AvatarVoices, InterpretOptions, InterpretRequest } from '@moonpie/shared';
import { requestRaw } from '../http';
import { del, get, post, sig } from './core';
import type { CallOptions } from './core';

const BASE = '/v1/avatars';
const enc = encodeURIComponent;

/** What a turn may carry: exactly one of `text`, `audio`, `say` or `greet`. */
export interface AvatarTurnRequest {
  session: string;
  settings: Record<string, unknown>;
  /** Frame of the idle loop on screen, so the talking picture continues from it. */
  cursor?: number;
  /** Typed words. */
  text?: string;
  /** Spoken words: base64 PCM, signed 16-bit little endian, mono, 16 kHz. */
  audio?: string;
  /** Up to 3 camera pictures (base64 JPEG) for a careful look. */
  images?: string[];
  /** Speak exactly this, without asking the language model. */
  say?: string;
  /** Greet the user in character. */
  greet?: boolean;
  /** Interpreter mode: translate what was said (`text` or `audio`) instead of answering it. */
  interpret?: InterpretRequest;
}

function upload(file: Blob, filename: string, name: string): FormData {
  const form = new FormData();
  form.append('file', file, filename);
  form.append('name', name);
  return form;
}

export const avatar = {
  /** The settings the server understands: groups of fields, and their defaults. */
  schema: <S = { groups: unknown[]; defaults: Record<string, unknown> }>(o?: CallOptions) => get<S>(`${BASE}/schema`, o),
  state: (o?: CallOptions) => get<AvatarState>(`${BASE}/state`, o),
  /** Interpreter: the languages each kind of voice speaks and what each stage costs. */
  interpretOptions: (o?: CallOptions) => get<InterpretOptions>(`${BASE}/interpret`, o),
  /** 503 with one sentence when the avatar model is not installed on this server. */
  power: (on: boolean) => post<AvatarPower>(`${BASE}/power`, { on }),
  presets: (o?: CallOptions) => get<{ presets: AvatarPreset[] }>(`${BASE}/presets`, o),
  /** Saving under an existing name replaces that preset. */
  savePreset: (name: string, settings: Record<string, unknown>) => post<AvatarPreset>(`${BASE}/presets`, { name, settings }),
  deletePreset: (id: string) => del<{ ok: boolean }>(`${BASE}/presets/${enc(id)}`),
  voices: (o?: CallOptions) => get<AvatarVoices>(`${BASE}/voices`, o),
  /** A voice sample from a recording (5 to 20 s of speech; at most 40 MB). */
  addVoice: (file: Blob, filename: string, name: string) => post<{ id: string; name: string }>(`${BASE}/voices`, upload(file, filename, name)),
  /** A voice sample from what the user said into the microphone during this conversation. */
  voiceFromCall: (session: string, name: string) => post<{ id: string; name: string }>(`${BASE}/voices/from-call`, { session, name }),
  deleteVoice: (id: string) => del<{ ok: boolean }>(`${BASE}/voices/${enc(id)}`),
  /** A new look from a still picture or a short clip of one person (at most 120 MB). */
  addLook: (file: Blob, filename: string, name: string) => post<{ id: string }>(`${BASE}/looks`, upload(file, filename, name)),
  deleteLook: (id: string) => del<{ ok: boolean }>(`${BASE}/looks/${enc(id)}`),
  /** Prepare a look for talking (needs the avatar on). `{status: "busy"}` when another look is being prepared. */
  prepareLook: (id: string, body: { chin?: number; expressions?: boolean; force?: boolean }) => post<{ status: string }>(`${BASE}/looks/${enc(id)}/prepare`, body),
  posterUrl: (id: string) => `${BASE}/looks/${enc(id)}/poster`,
  idleUrl: (id: string, variant: string) => `${BASE}/looks/${enc(id)}/idle?variant=${enc(variant)}`,
  /** One camera picture for a background glance. `{ok: false}` when the avatar does not look right now. */
  observe: (body: { session: string; settings: Record<string, unknown>; image: string }, o?: CallOptions) => post<{ ok: boolean }>(`${BASE}/observe`, body, o),
  /** Forget the conversation of this session. */
  reset: (session: string) => post<{ ok: boolean }>(`${BASE}/reset`, { session }),
  /** One exchange. Resolves when the stream opens; aborting the signal is how the user interrupts. */
  turn: (body: AvatarTurnRequest, o?: CallOptions): Promise<Response> => requestRaw('POST', `${BASE}/turn`, { ...sig(o), body, headers: { Accept: '*/*' } }),
};
