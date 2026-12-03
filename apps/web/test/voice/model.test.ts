import { describe, expect, it } from 'vitest';
import { EMOTION_PRESETS } from '@moonpie/shared';
import {
  applyPreset, buildSpeechRequest, defaultControls, displayText, effectiveEngine, insertSnippet, markupSummary, matchingPreset, normaliseMix, presetChanges, resetAll, resetValue, seedsFor, setValue, validateBlend, validateClone, levelOf, recordingType,
} from '@moonpie/ui/studio';
import type { VoicePick } from '@moonpie/ui/studio';

const builtin: VoicePick = { kind: 'builtin', id: 'af_heart', label: 'Heart' };
const clone: VoicePick = { kind: 'clone', id: 'v0000abcd', label: 'Me' };
const blend: VoicePick = { kind: 'blend', id: 'b0000abcd', label: 'Mix' };

describe('presets', () => {
  it('apply every value of the preset and are recognised again', () => {
    const excited = EMOTION_PRESETS.find((p) => p.id === 'excited')!;
    const c = applyPreset(defaultControls(), 'excited');
    expect(c.preset).toBe('excited');
    for (const [k, v] of Object.entries(excited.values)) expect(c.values[k as keyof typeof c.values]).toBe(v);
    expect(matchingPreset(c, 'chatterbox')).toBe('excited');
  });

  it('turn custom when a slider moves, and back when it is reset', () => {
    const c = applyPreset(defaultControls(), 'calm');
    const moved = setValue(c, 'exaggeration', 0.9);
    expect(moved.preset).toBeNull();
    expect(resetValue(moved, 'exaggeration').values.exaggeration).toBe(0.5);
    const back = setValue(moved, 'exaggeration', 0.3);
    expect(back.preset).toBe('calm');
    expect(resetAll(back).preset).toBe('neutral');
    expect(resetAll(back).values).toEqual(defaultControls().values);
  });

  it('clamp values into the parameter range', () => {
    expect(setValue(defaultControls(), 'exaggeration', 9).values.exaggeration).toBe(1.5);
    expect(setValue(defaultControls(), 'pitch', -40).values.pitch).toBe(-8);
  });

  it('say honestly what changes on Kokoro (no emotion parameters)', () => {
    const onKokoro = presetChanges('excited', 'kokoro');
    expect(onKokoro).not.toContain('emotion intensity');
    expect(onKokoro).toEqual(expect.arrayContaining(['speed', 'pitch']));
    expect(presetChanges('excited', 'chatterbox')).toContain('emotion intensity');
  });
});

describe('engine', () => {
  it('picks Chatterbox for a clone and Kokoro for a blend whatever is chosen', () => {
    expect(effectiveEngine('auto', 'clone')).toBe('chatterbox');
    expect(effectiveEngine('kokoro', 'clone')).toBe('chatterbox');
    expect(effectiveEngine('chatterbox', 'blend')).toBe('kokoro');
    expect(effectiveEngine('auto', 'builtin')).toBe('kokoro');
    expect(effectiveEngine('chatterbox', 'builtin')).toBe('chatterbox');
  });

  it('sends only what the engine uses', () => {
    const c = applyPreset(defaultControls(), 'dramatic');
    const k = buildSpeechRequest('Hi.', builtin, c, 7);
    expect(k).toMatchObject({ input: 'Hi.', voice: 'af_heart', response_format: 'mp3', preset: 'dramatic', seed: 7, speed: 0.95 });
    expect(k).not.toHaveProperty('exaggeration');
    expect(k).not.toHaveProperty('engine');
    const x = buildSpeechRequest('Hi.', clone, c, 7);
    expect(x).toMatchObject({ voice: 'v0000abcd', exaggeration: 1.3, cfg_weight: 0.3, temperature: 0.9, top_p: 1, min_p: 0.05, repetition_penalty: 1.2 });
    expect(x).not.toHaveProperty('engine');
    const forced = buildSpeechRequest('Hi.', builtin, { ...c, engine: 'chatterbox' }, null);
    expect(forced.engine).toBe('chatterbox');
    expect(forced).not.toHaveProperty('seed');
  });

  it('sends the output settings only when they differ from the defaults', () => {
    const plain = buildSpeechRequest('Hi.', blend, { ...defaultControls(), language: 'b' }, 1);
    expect(plain).not.toHaveProperty('sample_rate');
    expect(plain).not.toHaveProperty('language');
    const out = buildSpeechRequest('Hi.', builtin, { ...defaultControls(), language: 'b', sampleRate: 48000, normalize: true, loudness: -14, trim: true, padMs: 400, markup: false, format: 'wav' }, 1);
    expect(out).toMatchObject({ language: 'b', sample_rate: 48000, normalize: true, loudness_lufs: -14, trim_silence: true, pad_ms: 400, markup: false, response_format: 'wav' });
  });
});

describe('takes', () => {
  it('get distinct seeds', () => {
    const seeds = seedsFor(4, 100);
    expect(new Set(seeds).size).toBe(4);
    expect(seeds[0]).toBe(100);
    expect(seedsFor(9, 1)).toHaveLength(4);
    expect(seedsFor(3, 2 ** 31 - 1).every((s) => s >= 0 && s < 2 ** 31)).toBe(true);
  });
});

describe('text helpers', () => {
  it('show a line without its markup (the takes panel)', () => {
    expect(displayText('Hello [pause 300ms] there, *really* [speed 1.2] fast [speed 1] <strong>now</strong> [laughter] ok.')).toBe('Hello there, really fast now ok.');
    expect(displayText('Plain words.')).toBe('Plain words.');
  });

  it('insert a pause at the caret with spaces around it', () => {
    const out = insertSnippet('Hello there.', 6, 6, 'pause');
    expect(out.text).toBe('Hello [pause 500ms] there.');
    expect(out.start).toBe(out.end);
  });

  it('wrap the selection in a speed change or emphasis', () => {
    expect(insertSnippet('say it slowly now', 4, 13, 'speed').text).toBe('say [speed 1.2] it slowly [speed 1] now');
    const e = insertSnippet('a big deal', 2, 5, 'emphasis');
    expect(e.text).toBe('a *big* deal');
    expect('a *big* deal'.slice(e.start, e.end)).toBe('big');
    expect(insertSnippet('', 0, 0, 'emphasis').text).toBe('*word*');
  });

  it('summarise the markup and warn where emphasis does nothing', () => {
    const k = markupSummary('Wait [pause 300ms] for *it*.', 'kokoro', 'a');
    expect(k).toMatchObject({ pauses: 1, emphasis: 1, warnings: [] });
    expect(k.plainLength).toBe('Wait for it.'.length);
    const x = markupSummary('Wait for *it* [pause 9s].', 'chatterbox', '');
    expect(x.warnings.some((w) => /Kokoro English/.test(w))).toBe(true);
    expect(x.warnings.some((w) => /at most 5 s/.test(w))).toBe(true);
  });
});

describe('cloning and blending forms', () => {
  const file = new Blob([new Uint8Array(1000)], { type: 'audio/wav' });
  it('require a name, a recording and the consent', () => {
    expect(validateClone({ name: '', description: '', language: '', tags: '', consent: false, file: null, seconds: null })).toEqual({ name: expect.any(String), file: expect.any(String), consent: expect.any(String) });
    expect(validateClone({ name: 'Me', description: '', language: '', tags: '', consent: false, file, seconds: null })).toEqual({ consent: expect.stringMatching(/right to use/) });
    expect(validateClone({ name: 'Me', description: '', language: '', tags: '', consent: true, file, seconds: 3 }).file).toMatch(/at least 5 seconds/);
    expect(validateClone({ name: 'Me', description: '', language: '', tags: '', consent: true, file, seconds: 12 })).toEqual({});
    expect(validateClone({ name: 'Me', description: '', language: '', tags: '', consent: true, file, seconds: null }, 5, 10).file).toMatch(/larger/);
  });

  it('normalise blend weights to shares that add up to 1', () => {
    const shares = normaliseMix([{ voice: 'af_heart', weight: 1 }, { voice: 'am_michael', weight: 1 }, { voice: 'bf_emma', weight: 1 }]);
    expect(shares.map((s) => s.weight)).toEqual([0.33, 0.33, 0.34]);
    expect(normaliseMix([{ voice: 'af_heart', weight: 0.75 }, { voice: 'am_michael', weight: 0.25 }]).map((s) => s.weight)).toEqual([0.75, 0.25]);
    expect(normaliseMix([{ voice: 'af_heart', weight: 0 }])).toEqual([]);
  });

  it('refuse a blend of one voice, the same voice twice or no name', () => {
    expect(validateBlend('', [{ voice: 'a', weight: 1 }, { voice: 'b', weight: 1 }])).toMatch(/name/);
    expect(validateBlend('x', [{ voice: 'a', weight: 1 }])).toMatch(/two/);
    expect(validateBlend('x', [{ voice: 'a', weight: 1 }, { voice: 'a', weight: 1 }])).toMatch(/different/);
    expect(validateBlend('x', [{ voice: 'a', weight: 1 }, { voice: 'b', weight: 0 }])).toMatch(/weight/);
    expect(validateBlend('x', [{ voice: 'a', weight: 1 }, { voice: 'b', weight: 0.5 }])).toBeNull();
  });
});

describe('recorder helpers', () => {
  it('pick a container the browser can record', () => {
    expect(recordingType((t) => t === 'audio/mp4')).toEqual({ mime: 'audio/mp4', ext: 'm4a' });
    expect(recordingType(() => false).mime).toBe('');
  });
  it('turn a frame into a meter level', () => {
    expect(levelOf(new Uint8Array(64).fill(128))).toBe(0);
    expect(levelOf(Uint8Array.from({ length: 64 }, (_, i) => (i % 2 ? 255 : 1)))).toBeGreaterThan(0.95);
  });
});
