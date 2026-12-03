import { describe, expect, it } from 'vitest';
import { COSYVOICE_TAGS, VOICE_ENGINES } from '@moonpie/shared';
import {
  COSYVOICE_INSTRUCTIONS, FALLBACK_ENGINES, LICENCE_ACK_KEY, acceptLicence, applyPreset, buildSpeechRequest, defaultControls, effectiveEngine, emotionVector, engineBlocked, engineFits,
  insertSnippet, licenceAccepted, markupSummary, matchingPreset, presetChanges, requestProblem, setEmotion, setInstruct, specFor, switchEngine, voiceForEngine, zeroEmotion,
} from '@moonpie/ui/studio';
import type { EngineRow, VoiceControls, VoicePick } from '@moonpie/ui/studio';

const clone: VoicePick = { kind: 'clone', id: 'v0000abcd', label: 'Me' };
const builtin: VoicePick = { kind: 'builtin', id: 'af_heart', label: 'Heart' };
const blend: VoicePick = { kind: 'blend', id: 'b0000abcd', label: 'Mix' };
const rows: EngineRow[] = VOICE_ENGINES.map((e) => (e.id === 'indextts' ? { ...e, available: false, reason: 'IndexTTS-2 is not installed on this server' } : { ...e, available: true, reason: null }));
const on = (engine: VoiceControls['engine'], from: VoiceControls = defaultControls()): VoiceControls => switchEngine(from, engine, 'kokoro', effectiveEngine(engine, 'clone'));

function memory(): Storage {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k), clear: () => m.clear(), key: () => null, get length() { return m.size; } };
}

describe('engine picker', () => {
  it('knows which engines are available and why not', () => {
    expect(engineBlocked(rows.find((r) => r.id === 'cosyvoice')!)).toBeNull();
    expect(engineBlocked(rows.find((r) => r.id === 'indextts')!)).toMatch(/not installed/);
    expect(requestProblem(clone, { ...defaultControls(), engine: 'indextts' }, rows)).toMatch(/not installed/);
    expect(requestProblem(clone, { ...defaultControls(), engine: 'cosyvoice' }, rows)).toBeNull();
  });

  it('asks for a clone on an engine without voices of its own, and picks one', () => {
    expect(requestProblem(builtin, { ...defaultControls(), engine: 'indextts' }, FALLBACK_ENGINES)).toMatch(/only with one of your cloned voices/);
    const mine = [{ id: 'v1', name: 'Me' }] as never[];
    expect(voiceForEngine('indextts', builtin, mine)).toEqual({ kind: 'clone', id: 'v1', label: 'Me' });
    expect(voiceForEngine('indextts', builtin, [])).toBeNull();
    expect(voiceForEngine('kokoro', clone, mine)).toEqual({ kind: 'builtin', id: 'af_heart', label: 'Heart' });
    expect(voiceForEngine('cosyvoice', clone, mine)).toBeNull();
    expect(voiceForEngine('cosyvoice', blend, mine)?.kind).toBe('builtin');
    expect(engineFits('kokoro', 'clone')).toBe(false);
    expect(engineFits('chatterbox_mtl', 'clone')).toBe(true);
    expect(effectiveEngine('kokoro', 'clone')).toBe('chatterbox');
    expect(effectiveEngine('cosyvoice', 'blend')).toBe('kokoro');
  });

  it('gates IndexTTS-2 behind its licence once, and survives broken storage', () => {
    const store = memory();
    expect(licenceAccepted('chatterbox', store)).toBe(true);
    expect(licenceAccepted('indextts', store)).toBe(false);
    acceptLicence('indextts', store);
    expect(licenceAccepted('indextts', store)).toBe(true);
    expect(JSON.parse(store.getItem(LICENCE_ACK_KEY)!)).toEqual(['indextts']);
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(licenceAccepted('indextts', broken)).toBe(false);
    expect(() => acceptLicence('indextts', broken)).not.toThrow();
    expect(licenceAccepted('indextts', null)).toBe(false);
  });
});

describe('requests per engine', () => {
  it('Chatterbox Multilingual sends its language and its own repetition default', () => {
    const c = { ...on('chatterbox_mtl'), mtlLanguage: 'de' };
    expect(c.values.repetition_penalty).toBe(2);
    const body = buildSpeechRequest('Guten Tag.', clone, c, 5);
    expect(body).toMatchObject({ engine: 'chatterbox_mtl', language: 'de', exaggeration: 0.5, repetition_penalty: 2, seed: 5 });
    expect(body).not.toHaveProperty('instruct');
  });

  it('CosyVoice sends the instruction and no Chatterbox dials', () => {
    const c = setInstruct(on('cosyvoice'), COSYVOICE_INSTRUCTIONS[0]!.text);
    const body = buildSpeechRequest('Hello [breath] there.', clone, c, 1);
    expect(body).toMatchObject({ engine: 'cosyvoice', instruct: '请非常开心地说一句话。', speed: 1 });
    expect(body).not.toHaveProperty('exaggeration');
    expect(body).not.toHaveProperty('emotion');
    expect(setInstruct(c, 'x'.repeat(400)).instruct).toHaveLength(300);
    expect(buildSpeechRequest('Hi.', clone, setInstruct(c, '   '), 1)).not.toHaveProperty('instruct');
  });

  it('IndexTTS-2 sends one source of emotion, sliders first', () => {
    let c = on('indextts');
    expect(c.values.repetition_penalty).toBe(10);
    expect(c.values.top_p).toBe(0.8);
    c = { ...c, emotionText: 'nervous', emotionVoice: 'v2' };
    expect(buildSpeechRequest('Hi.', clone, c, 1)).toMatchObject({ engine: 'indextts', emotion_text: 'nervous', top_k: 30, num_beams: 3, emotion_alpha: 1, repetition_penalty: 10 });
    expect(buildSpeechRequest('Hi.', clone, c, 1)).not.toHaveProperty('emotion_voice');
    c = setEmotion(c, 'angry', 0.7);
    c = setEmotion(c, 'sad', 0.333);
    const body = buildSpeechRequest('Hi.', clone, { ...c, emotionRandom: true }, 1);
    expect(body.emotion).toEqual({ angry: 0.7, sad: 0.33 });
    expect(body).not.toHaveProperty('emotion_text');
    expect(body.emotion_random).toBe(true);
    expect(body).not.toHaveProperty('exaggeration');
    expect(buildSpeechRequest('Hi.', clone, { ...on('indextts'), emotionVoice: 'v2' }, 1).emotion_voice).toBe('v2');
    expect(emotionVector(zeroEmotion())).toBeNull();
    expect(setEmotion(c, 'happy', 3).emotion.happy).toBe(1);
  });

  it('switching engines keeps changed values but moves defaults and clamps ranges', () => {
    const c = { ...defaultControls(), values: { ...defaultControls().values, repetition_penalty: 1.8 } };
    expect(switchEngine(c, 'indextts', 'chatterbox', 'indextts').values.repetition_penalty).toBe(1.8);
    const high = switchEngine(on('indextts'), 'chatterbox', 'indextts', 'chatterbox');
    expect(high.values.repetition_penalty).toBe(1.2);
    expect(specFor('repetition_penalty', 'indextts').max).toBe(20);
  });
});

describe('presets on every engine', () => {
  it('set the instruction on CosyVoice and say whether it is official', () => {
    const c = applyPreset(on('cosyvoice'), 'excited', 'cosyvoice');
    expect(c.instruct).toBe('请非常开心地说一句话。');
    expect(buildSpeechRequest('Hi.', clone, c, 1)).toMatchObject({ preset: 'excited', instruct: '请非常开心地说一句话。', speed: 1.08 });
    expect(matchingPreset(c, 'cosyvoice')).toBe('excited');
    expect(matchingPreset(setInstruct(c, 'something else'), 'cosyvoice')).toBeNull();
    expect(presetChanges('excited', 'cosyvoice')).toContain('the style instruction');
  });

  it('set the emotion vector on IndexTTS-2 and leave its sampling alone', () => {
    const c = applyPreset(on('indextts'), 'dramatic', 'indextts');
    expect(c.emotion).toMatchObject({ angry: 0.4, sad: 0.3, surprised: 0.3, happy: 0 });
    expect(c.values.temperature).toBe(0.8);
    expect(c.values.repetition_penalty).toBe(10);
    const body = buildSpeechRequest('Hi.', clone, c, 1);
    expect(body).toMatchObject({ preset: 'dramatic', emotion: { angry: 0.4, sad: 0.3, surprised: 0.3 }, gain: 1.1 });
    expect(matchingPreset(c, 'indextts')).toBe('dramatic');
    expect(matchingPreset(setEmotion(c, 'calm', 0.5), 'indextts')).toBeNull();
    expect(presetChanges('dramatic', 'indextts')).toContain('the emotion sliders');
  });

  it('follow the engine when it changes', () => {
    const c = applyPreset(defaultControls(), 'calm', 'chatterbox');
    const cosy = switchEngine(c, 'cosyvoice', 'chatterbox', 'cosyvoice');
    expect(cosy.preset).toBe('calm');
    expect(cosy.instruct).toBe('Please speak calmly and slowly.');
  });
});

describe('CosyVoice text tools', () => {
  it('insert vocal tags at the caret and <strong> around a selection', () => {
    expect(insertSnippet('Well then.', 5, 5, 'tag', '[sigh]').text).toBe('Well [sigh] then.');
    const s = insertSnippet('a big deal', 2, 5, 'strong');
    expect(s.text).toBe('a <strong>big</strong> deal');
    expect(s.text.slice(s.start, s.end)).toBe('big');
  });

  it('keeps the tags for CosyVoice and warns elsewhere', () => {
    const cosy = markupSummary('Ha [laughter] that is *funny* [breath].', 'cosyvoice', '');
    expect(cosy.tags).toBe(2);
    expect(cosy.warnings).toEqual([]);
    expect(COSYVOICE_TAGS).toContain('[laughter]');
    const cb = markupSummary('so <strong>very</strong> good', 'chatterbox', '');
    expect(cb.warnings.some((w) => /CosyVoice tag/.test(w))).toBe(true);
  });
});
