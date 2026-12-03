import { describe, expect, it } from 'vitest';
import { CREATE_ROUTE } from '../src/main/studio';
import { STUDIO_CREATE_KINDS } from '../src/shared/media';
import { defaultControls, type VoicePick } from '@moonpie/ui/studio';
import { emptyScript, narrationBody, scriptFacts, scriptProblem } from '../src/renderer/screens/studio/voice-script';

// The Voice tab's script mode: what it sends to POST /v1/audio/narrations (through studio.create, kind narration).
const heart: VoicePick = { kind: 'builtin', id: 'af_heart', label: 'Heart' };
const picks: Record<string, VoicePick> = { 'builtin:am_adam': { kind: 'builtin', id: 'am_adam', label: 'Adam' }, 'builtin:af_heart': heart };
const pickOf = (value: string): VoicePick | null => picks[value] ?? null;

describe('voice tab: script mode', () => {
  it('creates narrations on their own route', () => {
    expect(STUDIO_CREATE_KINDS).toContain('narration');
    expect(CREATE_ROUTE.narration).toBe('/v1/audio/narrations');
  });

  it('counts speakers and parts, and says what is missing', () => {
    expect(scriptProblem(emptyScript())).toMatch(/Write or paste/);
    const s = { ...emptyScript(), text: 'Once.\nAva: Hi.\nBen: Hello.' };
    expect(scriptFacts(s)).toMatchObject({ speakers: ['Ava', 'Ben'], lines: 3, parts: 3 });
    expect(scriptProblem(s)).toBeNull();
    expect(scriptProblem({ ...s, text: 'x'.repeat(100_001) })).toMatch(/under 100,000/);
  });

  it('sends the narrator settings and a cast entry per speaker with another voice', () => {
    const s = { ...emptyScript(), text: 'Ava: Hi.\nBen: Hello.', cast: { ava: 'builtin:am_adam', ben: 'builtin:af_heart' }, gapMs: 600 };
    const body = narrationBody(s, heart, defaultControls(), pickOf);
    expect(body).toMatchObject({ input: 'Ava: Hi.\nBen: Hello.', script: true, voice: 'af_heart', gap_ms: 600 });
    expect(body).not.toHaveProperty('seed');
    expect(body.cast).toEqual({ Ava: expect.objectContaining({ voice: 'am_adam' }) });
    // Off: one voice, no cast.
    expect(narrationBody({ ...s, script: false }, heart, defaultControls(), pickOf)).not.toHaveProperty('cast');
  });
});
