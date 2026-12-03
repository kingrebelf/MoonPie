/**
 * Pure helpers of the voice-profile dialog (voice-profile.tsx): labels for recordings and their checks, the singing
 * range in words, why training is not possible yet, the guided session's steps and the request of one take. Every
 * server call goes through main (`studio.voiceProfile`, `studio.voiceSampleAdd`, `studio.voiceTrain`, …).
 */
import type { VoiceGuideStep, VoiceLibraryEntry, VoiceModelInfo, VoiceProfile, VoiceProfileSummary, VoiceRange, VoiceSample } from '@moonpie/shared';
import type { VoiceSampleAddInput } from '../../../shared/media';

export const TASK_TEXT: Record<VoiceSample['task'], string> = {
  read: 'read sentence',
  free: 'free speech',
  scale: 'scale',
  sustain: 'held note',
  verse: 'sung verse',
  upload: 'upload',
  legacy: 'first recording',
};

/** Recordings can be added to a clone the caller may change (their own, or any as an admin). */
export function hasRecordings(entry: Pick<VoiceLibraryEntry, 'type' | 'owner'>): boolean {
  return entry.type === 'clone' && entry.owner !== 'shared';
}

/** The saved-voices row of a voice profile: "profile · 6 recordings · B3–F#5 · model". */
export function profileLine(p: Pick<VoiceProfileSummary, 'kept' | 'range' | 'model'>): string {
  const parts = [`profile · ${p.kept} recording${p.kept === 1 ? '' : 's'}`];
  if (p.range) parts.push(`${p.range.lowest_note}–${p.range.highest_note}${p.range.estimated ? ' (est.)' : ''}`);
  if (p.model === 'ready') parts.push('voice model');
  else if (p.model === 'training') parts.push('training…');
  return parts.join(' · ');
}

export function secondsText(s: number): string {
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${Math.round(s - m * 60)} s`;
}

/** "Singing · held note · 5.2 s". */
export function sampleLabel(s: Pick<VoiceSample, 'kind' | 'task' | 'seconds'>): string {
  return `${s.kind === 'singing' ? 'Singing' : 'Speech'} · ${TASK_TEXT[s.task] ?? s.task} · ${secondsText(s.seconds)}`;
}

export type QualityTone = 'ok' | 'warn' | 'bad' | 'unchecked';

/** How a recording fared in the checks: a problem that makes it a poor reference, a warning, fine, or not checked. */
export function qualityTone(s: Pick<VoiceSample, 'status' | 'quality'>): QualityTone {
  if (s.status === 'unchecked' || !s.quality) return 'unchecked';
  if (s.quality.issues.some((i) => i.level === 'bad')) return 'bad';
  if (s.quality.issues.length) return 'warn';
  return 'ok';
}

export function qualityText(s: Pick<VoiceSample, 'status' | 'quality'>): string {
  if (s.status === 'unchecked' || !s.quality) return 'not checked';
  return `quality ${Math.round(s.quality.score * 100)}%`;
}

/** "B3 to F#5, comfortable C4 to C#5 · soprano", with how it was measured. */
export function rangeText(r: Pick<VoiceRange, 'lowest_note' | 'highest_note' | 'tessitura_low_note' | 'tessitura_high_note' | 'voice_type' | 'estimated' | 'source'> | null): string {
  if (!r) return 'Not measured yet: sing a scale, a few held notes and a verse.';
  const how = r.estimated ? ' (estimated from your speaking voice: sing to measure it)' : r.source === 'combined' ? ' (from singing and speech)' : '';
  return `${r.lowest_note} to ${r.highest_note}, comfortable ${r.tessitura_low_note} to ${r.tessitura_high_note} · ${r.voice_type}${how}`;
}

/** Notes from C2 to C7 as a 0..1 position, for the range bar. */
export function notePosition(midi: number): number {
  return Math.max(0, Math.min(1, (midi - 36) / 60));
}

export function modelText(m: Pick<VoiceModelInfo, 'state' | 'steps' | 'audio_seconds' | 'stale' | 'error' | 'samples'>): string {
  switch (m.state) {
    case 'training':
      return 'Training on the server…';
    case 'ready':
      return `Trained on ${m.samples ?? '?'} recordings${m.audio_seconds ? ` (${secondsText(m.audio_seconds)})` : ''}${m.steps ? `, ${m.steps} steps` : ''}; used when songs are sung in this voice.${m.stale ? ' Recordings changed since: train again to include them.' : ''}`;
    case 'failed':
      return `The last training failed${m.error ? `: ${m.error}` : ''}.`;
    default:
      return 'No voice model yet. Songs are sung from your recordings without one; a model makes them closer to you.';
  }
}

/** Why the Train button is off, or null when it may be pressed. */
export function trainBlockReason(p: Pick<VoiceProfile, 'readiness' | 'model' | 'limits' | 'speech_seconds' | 'singing_seconds'>, incognito: boolean): string | null {
  if (incognito) return 'Training is off while the Studio is incognito.';
  if (p.model.state === 'training') return 'A training is already running.';
  if (!p.readiness.can_train) {
    const kept = p.speech_seconds + p.singing_seconds;
    if (kept < p.limits.train_min_seconds) return `Training needs ${p.limits.train_min_seconds} s of kept recordings (now ${Math.round(kept)} s).`;
    return 'This server cannot train voice models (the voice-swap worker is not installed).';
  }
  return null;
}

/** The guided session's steps; singing steps only when the person wants the voice to sing too. */
export function guideSteps(steps: readonly VoiceGuideStep[], singing: boolean): VoiceGuideStep[] {
  return steps.filter((s) => singing || s.kind === 'speech');
}

/** How far along the session is: steps done (recorded or skipped) out of all. */
export function guideProgress(steps: readonly VoiceGuideStep[], done: ReadonlySet<string>): { done: number; total: number; requiredLeft: number } {
  return { done: steps.filter((s) => done.has(s.id)).length, total: steps.length, requiredLeft: steps.filter((s) => !s.optional && !done.has(s.id)).length };
}

/** The request of one take: a guided step's kind, task and sentence, or a plain upload's kind. */
export function sampleRequest(voiceId: string, audio: VoiceSampleAddInput['audio'], how: { step?: VoiceGuideStep | null; kind?: VoiceSample['kind']; source: 'upload' | 'recording' }): VoiceSampleAddInput {
  const step = how.step ?? null;
  const kind = step?.kind ?? how.kind ?? 'speech';
  const req: VoiceSampleAddInput = { id: voiceId, kind, task: step ? (step.task === 'legacy' ? 'upload' : step.task) : how.source === 'upload' ? 'upload' : kind === 'singing' ? 'verse' : 'free', source: how.source, audio };
  if (step?.task === 'read' && step.text) req.expected_text = step.text;
  return req;
}

/** The longest a guided take may run: the suggested length with room to spare (at least 15 s, at most 2 min). */
export function takeLimit(step: Pick<VoiceGuideStep, 'seconds'> | null): number {
  return Math.min(120, Math.max(15, Math.round((step?.seconds ?? 30) * 2.5)));
}

/** Recordings in the order they are listed: speech first, then singing, newest last. */
export function sortSamples(samples: readonly VoiceSample[]): VoiceSample[] {
  return [...samples].sort((a, b) => (a.kind === b.kind ? a.created_at - b.created_at : a.kind === 'speech' ? -1 : 1));
}
