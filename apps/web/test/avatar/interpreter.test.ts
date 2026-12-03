import { describe, expect, it } from 'vitest';
import { mockHeard, mockTranslate } from '../../src/api/mock/interpret-phrases';
import { INTERPRETER_DEFAULTS, cleanPrefs, interpretRequest, ownVoice, setLanguage, stageRows } from '../../src/pages/avatar/lib/interpreter';

describe('interpreter mode: what the page remembers and sends', () => {
  it('makes stored preferences whole: known languages, two different sides', () => {
    expect(cleanPrefs(null)).toEqual(INTERPRETER_DEFAULTS);
    expect(cleanPrefs({ on: true, from: 'de', to: 'fr', voice: 'mine', conversation: true, sentences: false, speak_back: false })).toEqual({ on: true, from: 'de', to: 'fr', voice: 'mine', conversation: true, sentences: false, speak_back: false });
    expect(cleanPrefs({ from: 'xx', to: 'yy', voice: 'robot', on: 'yes' })).toMatchObject({ on: false, from: 'en', to: 'es', voice: 'builtin' });
    expect(cleanPrefs({ from: 'es', to: 'es' })).toMatchObject({ from: 'es', to: 'en' });
    expect(cleanPrefs({ from: 'fr', to: 'fr' })).toMatchObject({ from: 'fr', to: 'es' });
  });

  it('picking the other side\'s language swaps the pair', () => {
    const prefs = { ...INTERPRETER_DEFAULTS, from: 'en', to: 'es' };
    expect(setLanguage(prefs, 'from', 'es')).toMatchObject({ from: 'es', to: 'en' });
    expect(setLanguage(prefs, 'to', 'fr')).toMatchObject({ from: 'en', to: 'fr' });
    expect(setLanguage(prefs, 'to', 'klingon')).toBe(prefs);
  });

  it('adds nothing to a turn while off; says who speaks while on', () => {
    expect(interpretRequest(INTERPRETER_DEFAULTS, true)).toBeNull();
    const on = { ...INTERPRETER_DEFAULTS, on: true };
    expect(interpretRequest(on, false)).toEqual({ from: 'en', to: 'es', voice: 'builtin', speaker: 'me', sentences: true, speak_back: true });
    // Two people on one microphone: the server tells them apart by language, unless a hold-to-talk button says who.
    expect(interpretRequest({ ...on, conversation: true }, false)).toMatchObject({ speaker: 'auto' });
    expect(interpretRequest({ ...on, conversation: true }, false, 'them')).toMatchObject({ speaker: 'them' });
    expect(interpretRequest({ ...on, conversation: true }, false, 'me')).toMatchObject({ speaker: 'me' });
  });

  it('uses your own voice only when there is a sample and the language can be cloned', () => {
    const mine = { ...INTERPRETER_DEFAULTS, on: true, voice: 'mine' as const };
    expect(interpretRequest(mine, true)).toMatchObject({ voice: 'mine' });
    expect(interpretRequest(mine, false)).toMatchObject({ voice: 'builtin' });
    expect(ownVoice(mine, false)).toMatchObject({ ok: false, why: expect.stringContaining('voice sample') });
    expect(ownVoice(mine, true)).toEqual({ ok: true, why: '' });
  });

  it('shows where the seconds go: estimates first, then the last sentence as measured', () => {
    const before = stageRows(null, { listen: 0.6, translate: 0.9, speak_mine: 3, speak_builtin: 0.2, lips: 0.16 }, 'mine', 'Qwen 27B');
    expect(before.measured).toBe(false);
    expect(before.rows.map((row) => [row.key, row.seconds, row.measured])).toEqual([['listen', 0.6, false], ['translate', 0.9, false], ['speak', 3, false], ['lips', 0.16, false]]);
    expect(before.total).toBe(4.66);
    expect(before.rows[1]!.what).toBe('Qwen 27B');
    expect(before.rows[2]!.what).toBe('your cloned voice');
    expect(stageRows(null, null, 'builtin', '').total).toBe(1.86);
    const after = stageRows({ heard: 0.5, asked: 0.52, thought: 1.3, voiced: 1.6, seen: 1.75, done: 4 }, null, 'builtin', '');
    expect(after.measured).toBe(true);
    expect(after.rows.map((row) => [row.seconds, row.measured])).toEqual([[0.5, true], [0.8, true], [0.3, true], [0.15, true]]);
    expect(after.total).toBe(1.75);
    // Typed text has no listening stage: that row falls back to the estimate.
    expect(stageRows({ asked: 0.01, thought: 0.5, voiced: 0.8, seen: 0.9 }, null, 'builtin', '').rows[0]).toMatchObject({ seconds: 0.6, measured: false });
  });
});

describe('interpreter mode: the mock phrase book', () => {
  it('translates the demo conversation both ways and marks anything else', () => {
    expect(mockTranslate('Can we move the meeting to Thursday afternoon?', 'en', 'es')).toBe('¿Podemos mover la reunión al jueves por la tarde?');
    expect(mockTranslate('Sí, a las tres me va bien.', 'es', 'en')).toBe('Yes, three works for me.');
    expect(mockTranslate('  The cat sat. ', 'en', 'de')).toBe('(German) The cat sat.');
  });

  it('hears you and the other person in turn in a conversation', () => {
    const auto = { from: 'en', to: 'es', speaker: 'auto' as const };
    expect([0, 1, 2, 3].map((n) => mockHeard(auto, n).language)).toEqual(['en', 'es', 'en', 'es']);
    expect(mockHeard(auto, 1).text).toBe('Sí, a las tres me va bien.');
    expect(mockHeard({ ...auto, speaker: 'me' }, 0)).toEqual({ text: 'Can we move the meeting to Thursday afternoon?', language: 'en' });
    expect(mockHeard({ ...auto, speaker: 'them' }, 1)).toEqual({ text: 'Gracias. Nos vemos el jueves.', language: 'es' });
  });
});
