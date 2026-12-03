/** Pure helpers of the voice-profile dialog (ProfileDialog.tsx): labels, the range keyboard, the guided session. */
import { VOICE_GUIDE, midiToNote } from '@moonpie/shared';
import type { VoiceGuideStep, VoiceLibraryEntry, VoiceProfile, VoiceRange, VoiceSample, VoiceSampleTask } from '@moonpie/shared';

export const TASK_LABELS: Record<VoiceSampleTask, string> = {
  read: 'Read sentence',
  free: 'Free speech',
  scale: 'Scale',
  sustain: 'Held note',
  verse: 'Verse',
  upload: 'Upload',
  legacy: 'First recording',
};

export function taskLabel(sample: Pick<VoiceSample, 'task' | 'kind'>): string {
  if (sample.task === 'upload' || sample.task === 'free') return sample.kind === 'singing' ? 'Singing' : TASK_LABELS[sample.task];
  return TASK_LABELS[sample.task];
}

/** Badge tone of a quality score (unchecked samples are neutral). */
export function scoreTone(sample: Pick<VoiceSample, 'quality' | 'status'>): 'ok' | 'warn' | 'danger' | 'neutral' {
  if (!sample.quality || sample.status === 'unchecked') return 'neutral';
  if (sample.quality.issues.some((i) => i.level === 'bad')) return 'danger';
  if (sample.quality.score >= 0.8) return 'ok';
  return sample.quality.score >= 0.5 ? 'warn' : 'danger';
}

export function scoreText(sample: Pick<VoiceSample, 'quality' | 'status'>): string {
  if (!sample.quality || sample.status === 'unchecked') return 'not checked';
  return `${Math.round(sample.quality.score * 100)}%`;
}

export function seconds(s: number): string {
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${Math.round(s - m * 60)} s`;
}

/** The keyboard drawn under the range: C2 (36) to C6 (84), widened to fit the voice. */
export function keyboardSpan(range: Pick<VoiceRange, 'lowest_midi' | 'highest_midi'> | null): [number, number] {
  const low = Math.min(36, range ? Math.floor(range.lowest_midi / 12) * 12 : 36);
  const high = Math.max(84, range ? Math.ceil((range.highest_midi + 1) / 12) * 12 : 84);
  return [low, high];
}

export interface KeyboardKey {
  midi: number;
  black: boolean;
  /** Inside the whole range, inside the comfortable part, how much was sung on it (0..1). */
  range: boolean;
  comfort: boolean;
  heat: number;
  label: string | null;
}

export function keyboard(range: VoiceRange | null): KeyboardKey[] {
  const [low, high] = keyboardSpan(range);
  const most = Math.max(0, ...(range?.histogram ?? []).map(([, s]) => s));
  const time = new Map(range?.histogram ?? []);
  const keys: KeyboardKey[] = [];
  for (let midi = low; midi <= high; midi += 1) {
    const pc = ((midi % 12) + 12) % 12;
    keys.push({
      midi,
      black: [1, 3, 6, 8, 10].includes(pc),
      range: !!range && midi >= range.lowest_midi && midi <= range.highest_midi,
      comfort: !!range && midi >= range.tessitura_low_midi && midi <= range.tessitura_high_midi,
      heat: most > 0 ? Math.min(1, (time.get(midi) ?? 0) / most) : 0,
      label: pc === 0 ? midiToNote(midi) : null,
    });
  }
  return keys;
}

export const VOICE_TYPE_LABELS: Record<VoiceRange['voice_type'], string> = { bass: 'Bass', baritone: 'Baritone', tenor: 'Tenor', alto: 'Alto', soprano: 'Soprano' };

export function rangeSummary(range: Pick<VoiceRange, 'lowest_note' | 'highest_note' | 'tessitura_low_note' | 'tessitura_high_note' | 'voice_type' | 'estimated'> | null | undefined): string {
  if (!range) return 'No range yet';
  return `${range.lowest_note}–${range.highest_note}, comfortable ${range.tessitura_low_note}–${range.tessitura_high_note} · ${VOICE_TYPE_LABELS[range.voice_type]}${range.estimated ? ' (guessed from speech)' : ''}`;
}

/** The short line under a voice in the picker. */
export function profileMeta(entry: VoiceLibraryEntry): string | null {
  const p = entry.profile;
  if (!p) return null;
  const parts = [`${p.kept} recording${p.kept === 1 ? '' : 's'}`];
  if (p.speech_seconds) parts.push(`${Math.round(p.speech_seconds)} s speech`);
  if (p.singing_seconds) parts.push(`${Math.round(p.singing_seconds)} s singing`);
  if (p.range) parts.push(`${p.range.lowest_note}–${p.range.highest_note}${p.range.estimated ? '?' : ''}`);
  if (p.model === 'ready') parts.push('voice model');
  return parts.join(' · ');
}

export const READINESS_LABELS: Record<string, string> = {
  none: 'Not yet',
  basic: 'Basic',
  good: 'Good',
  great: 'Great',
  from_speech: 'From speech only',
};

/** The guided session: which steps are left, given the samples already made in it (by step id). */
export function nextStep(steps: readonly VoiceGuideStep[], done: ReadonlySet<string>, from = 0): number {
  for (let i = from; i < steps.length; i += 1) if (!done.has((steps[i] as VoiceGuideStep).id)) return i;
  return steps.length;
}

/** Steps of the session a person chose: speech only, or speech and singing. */
export function guideSteps(withSinging: boolean, steps: readonly VoiceGuideStep[] = VOICE_GUIDE): VoiceGuideStep[] {
  return steps.filter((s) => withSinging || s.kind === 'speech');
}

/** How long the recorder may run for a step: three times the suggested length, 15 to 120 s. */
export function stepMaxSeconds(step: Pick<VoiceGuideStep, 'seconds'>): number {
  return Math.max(15, Math.min(120, step.seconds * 3));
}

/** Why training is not offered, or null. */
export function trainBlocker(profile: Pick<VoiceProfile, 'readiness' | 'model' | 'limits' | 'speech_seconds' | 'singing_seconds'>): string | null {
  if (profile.model.state === 'training') return 'Training now…';
  if (profile.readiness.can_train) return null;
  const kept = profile.speech_seconds + profile.singing_seconds;
  if (kept < profile.limits.train_min_seconds) return `Needs ${profile.limits.train_min_seconds} s of kept recordings (now ${Math.round(kept)} s).`;
  return 'This server has no voice-swap worker to train with.';
}
