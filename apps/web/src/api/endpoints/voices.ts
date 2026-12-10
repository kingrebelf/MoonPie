/**
 * The voice library (`/v1/audio/voices*`, scope `voice`): built-in voices, the caller's clones and blends (shared
 * with the avatar), and their samples. `GET /v1/audio/voices` is the OpenAI-dialect list; the rest is Moon-Pie.
 */
import type { VoiceScript, VoiceScriptRequest, VoiceBlendRequest, VoiceCloneRequest, VoiceCreated, VoiceGuideStep, VoiceLibraryEntry, VoiceList, VoicePatch, VoiceProfile, VoiceProfileLimits, VoiceSample, VoiceSampleKind, VoiceSampleTask, VoiceTrainRequest } from '@moonpie/shared';
import { requestRaw } from '../http';
import { del, get, patch, post, sig } from './core';
import type { CallOptions } from './core';

const BASE = '/v1/audio/voices';
const enc = encodeURIComponent;

/** A clone from a file or a browser recording: sent as multipart (field `file`) so large files are not base64'd. */
export interface VoiceCloneUpload extends Omit<VoiceCloneRequest, 'audio' | 'from_job' | 'from_call'> {
  file: Blob;
  filename: string;
}

export function cloneForm(input: VoiceCloneUpload): FormData {
  const form = new FormData();
  form.append('file', input.file, input.filename);
  form.append('name', input.name);
  form.append('consent', input.consent ? 'true' : 'false');
  if (input.description) form.append('description', input.description);
  if (input.language) form.append('language', input.language);
  if (input.tags?.length) form.append('tags', input.tags.join(','));
  if (input.source) form.append('source', input.source);
  return form;
}

/** One recording for a voice profile (multipart, field `file`). */
export interface VoiceSampleUpload {
  file: Blob;
  filename: string;
  kind: VoiceSampleKind;
  task?: VoiceSampleTask;
  expected_text?: string | null;
  source?: 'upload' | 'recording';
  denoise?: 'auto' | 'on' | 'off';
}

export function sampleForm(input: VoiceSampleUpload): FormData {
  const form = new FormData();
  form.append('file', input.file, input.filename);
  form.append('kind', input.kind);
  if (input.task) form.append('task', input.task);
  if (input.expected_text) form.append('expected_text', input.expected_text);
  if (input.source) form.append('source', input.source);
  if (input.denoise) form.append('denoise', input.denoise);
  return form;
}

export const voices = {
  list: async (o?: CallOptions): Promise<VoiceList> => {
    const res = await requestRaw('GET', BASE, { ...sig(o), dialect: 'openai' });
    return (await res.json()) as VoiceList;
  },
  get: (id: string, o?: CallOptions) => get<VoiceLibraryEntry>(`${BASE}/${enc(id)}`, o),
  /** A clone from an upload or a recording (multipart). 201 with the entry and advice about the sample. */
  clone: (input: VoiceCloneUpload) => post<VoiceCreated>(BASE, cloneForm(input)),
  /** A clone from a stretch of an earlier job or from an avatar call (JSON). */
  cloneFrom: (body: VoiceCloneRequest) => post<VoiceCreated>(BASE, body),
  blend: (body: VoiceBlendRequest) => post<VoiceLibraryEntry>(`${BASE}/blends`, body),
  update: (id: string, body: VoicePatch) => patch<VoiceLibraryEntry>(`${BASE}/${enc(id)}`, body),
  remove: (id: string) => del<{ id: string; deleted: boolean }>(`${BASE}/${enc(id)}`),
  /** Voice profiles: many checked recordings per voice (docs/VOICE-PROFILES.md). */
  profiles: {
    guide: (o?: CallOptions) => get<{ steps: VoiceGuideStep[]; limits: VoiceProfileLimits }>(`${BASE}/guide`, o),
    create: (body: { name: string; description?: string; language?: string; tags?: string[]; consent: boolean }) => post<VoiceProfile>(`${BASE}/profiles`, body),
    get: (id: string, o?: CallOptions) => get<VoiceProfile>(`${BASE}/${enc(id)}/profile`, o),
    /** Check, clean and keep one recording (the voice worker answers in a few seconds). */
    addSample: (id: string, input: VoiceSampleUpload) => post<VoiceSample & { warnings: string[] }>(`${BASE}/${enc(id)}/samples`, sampleForm(input)),
    updateSample: (id: string, sid: string, body: { keep?: boolean; kind?: VoiceSampleKind; task?: VoiceSampleTask }) => patch<VoiceSample>(`${BASE}/${enc(id)}/samples/${enc(sid)}`, body),
    removeSample: (id: string, sid: string) => del<{ id: string; deleted: boolean }>(`${BASE}/${enc(id)}/samples/${enc(sid)}`),
    train: (id: string, body: VoiceTrainRequest = {}) => post<{ job_id: string; status: string; voice: string; model: VoiceProfile['model'] }>(`${BASE}/${enc(id)}/train`, body),
    removeModel: (id: string, target: 'singing' | 'speech' = 'singing') => del<{ id: string; deleted: boolean }>(`${BASE}/${enc(id)}/model${target === 'speech' ? '?target=speech' : ''}`),
    /** The chat model writes lines to read in the guided session (docs/VOICE-PROFILES.md "Speech voice models"). */
    script: (body: VoiceScriptRequest, o?: CallOptions) => post<VoiceScript>(`${BASE}/scripts`, body, o),
    sampleUrl: (id: string, sid: string) => `${BASE}/${enc(id)}/samples/${enc(sid)}/audio`,
  },
  urls: {
    sample: (id: string) => `${BASE}/${enc(id)}/sample`,
    preview: (id: string) => `${BASE}/${enc(id)}/preview`,
  },
};
