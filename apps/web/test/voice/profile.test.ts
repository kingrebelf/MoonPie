import { describe, expect, it } from 'vitest';
import { VOICE_GUIDE, computeVoiceRange } from '@moonpie/shared';
import type { VoiceLibraryEntry, VoiceProfile, VoiceSample } from '@moonpie/shared';
import { sampleForm } from '../../src/api/endpoints/voices';
import { guideSteps, keyboard, keyboardSpan, nextStep, profileMeta, rangeSummary, scoreText, scoreTone, seconds, stepMaxSeconds, taskLabel, trainBlocker } from '../../src/pages/studio/voice/profile-model';
import { singerNote } from '../../src/pages/studio/music';

// The voice-profile dialog's pure parts (ProfileDialog.tsx) and the Music page's singer note.
const quality = (score: number, issues: VoiceSample['quality'] extends infer Q ? (Q extends { issues: infer I } ? I : never) : never = []) => ({ score, snr_db: 30, noise_db: -60, clipping: 0, peak_db: -3, loudness_db: -20, seconds: 5, voiced_seconds: 5, denoised: false, trimmed_seconds: 0, issues });

describe('voice profile helpers', () => {
  it('labels samples and their quality', () => {
    expect(taskLabel({ task: 'read', kind: 'speech' })).toBe('Read sentence');
    expect(taskLabel({ task: 'upload', kind: 'singing' })).toBe('Singing');
    expect(taskLabel({ task: 'sustain', kind: 'singing' })).toBe('Held note');
    expect([scoreTone({ quality: quality(0.95), status: 'ready' }), scoreTone({ quality: quality(0.6), status: 'ready' }), scoreTone({ quality: quality(0.2), status: 'ready' })]).toEqual(['ok', 'warn', 'danger']);
    expect(scoreTone({ quality: quality(0.9, [{ code: 'clipping', level: 'bad', message: '' }]), status: 'ready' })).toBe('danger');
    expect(scoreTone({ quality: null, status: 'unchecked' })).toBe('neutral');
    expect([scoreText({ quality: quality(0.87), status: 'ready' }), scoreText({ quality: null, status: 'unchecked' })]).toEqual(['87%', 'not checked']);
    expect([seconds(4.25), seconds(42), seconds(130)]).toEqual(['4.3 s', '42 s', '2 min 10 s']);
  });

  it('draws the range on a keyboard that fits the voice', () => {
    const range = computeVoiceRange([{ kind: 'singing', keep: true, seconds: 20, pitch: { median_hz: 300, histogram: [[59, 1], [60, 3], [62, 1], [64, 3], [67, 2], [69, 1], [72, 1], [74, 0.5], [76, 0.5], [78, 0.5]] } }])!;
    expect(keyboardSpan(range)).toEqual([36, 84]);
    expect(keyboardSpan({ lowest_midi: 30, highest_midi: 90 })).toEqual([24, 96]);
    const keys = keyboard(range);
    const at = (m: number) => keys.find((k) => k.midi === m)!;
    expect([at(58).range, at(59).range, at(78).range, at(79).range]).toEqual([false, true, true, false]);
    expect(at(60)).toMatchObject({ comfort: true, heat: 1, label: 'C4', black: false });
    expect(at(61).black).toBe(true);
    expect(keyboard(null).every((k) => !k.range)).toBe(true);
    expect(rangeSummary(range)).toMatch(/^B3–F#5, comfortable C4–.* · (Alto|Soprano)$/);
    expect(rangeSummary({ ...range, estimated: true })).toMatch(/guessed from speech/);
    expect(rangeSummary(null)).toBe('No range yet');
  });

  it('walks the guided session', () => {
    const speechOnly = guideSteps(false);
    expect(speechOnly.every((s) => s.kind === 'speech')).toBe(true);
    expect(guideSteps(true)).toHaveLength(VOICE_GUIDE.length);
    expect(guideSteps(true).map((s) => s.id)).toEqual(expect.arrayContaining(['scale', 'sustain-low', 'verse']));
    expect(nextStep(guideSteps(true), new Set(['read-1', 'read-2']))).toBe(2);
    expect(nextStep(speechOnly, new Set(speechOnly.map((s) => s.id)))).toBe(speechOnly.length);
    expect([stepMaxSeconds({ seconds: 6 }), stepMaxSeconds({ seconds: 30 }), stepMaxSeconds({ seconds: 60 })]).toEqual([18, 90, 120]);
  });

  it('says why a voice model cannot be trained yet', () => {
    const base = { readiness: { speech: 'good', singing: 'basic', can_train: false, advice: [] }, model: { state: 'none' }, limits: { train_min_seconds: 60 }, speech_seconds: 20, singing_seconds: 10 } as unknown as VoiceProfile;
    expect(trainBlocker(base)).toBe('Needs 60 s of kept recordings (now 30 s).');
    expect(trainBlocker({ ...base, speech_seconds: 50, singing_seconds: 20 })).toMatch(/no voice-swap worker/);
    expect(trainBlocker({ ...base, readiness: { ...base.readiness, can_train: true } })).toBeNull();
    expect(trainBlocker({ ...base, model: { ...base.model, state: 'training' } })).toMatch(/Training/);
  });

  it('describes a profile voice in the picker and on the Music page', () => {
    const entry = { id: 'v1', type: 'clone', name: 'Ann', profile: { samples: 6, kept: 5, speech_seconds: 41, singing_seconds: 63, sings: true, range: { lowest_note: 'B3', highest_note: 'F#5', tessitura_low_note: 'C4', tessitura_high_note: 'C#5', voice_type: 'soprano', estimated: false }, model: 'ready' } } as unknown as VoiceLibraryEntry;
    expect(profileMeta(entry)).toBe('5 recordings · 41 s speech · 63 s singing · B3–F#5 · voice model');
    expect(profileMeta({ ...entry, profile: undefined })).toBeNull();
    expect(singerNote(entry)).toBe('Sings from its own singing · range B3–F#5 · trained voice model.');
    expect(singerNote({ ...entry, profile: undefined })).toMatch(/one speech recording/);
    expect(singerNote({ ...entry, profile: { ...entry.profile!, sings: false, range: { ...entry.profile!.range!, estimated: true }, model: 'none' } })).toBe('Sings from speech only (no sung recordings yet) · range B3–F#5 (guessed).');
  });

  it('sends a recording as multipart with its kind, task and sentence', () => {
    const form = sampleForm({ file: new Blob(['x']), filename: 'take.webm', kind: 'singing', task: 'scale', source: 'recording', expected_text: null });
    expect(form.get('kind')).toBe('singing');
    expect(form.get('task')).toBe('scale');
    expect(form.get('source')).toBe('recording');
    expect(form.get('expected_text')).toBeNull();
    expect((form.get('file') as File).name).toBe('take.webm');
  });
});
