import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api } from '../../src/api/client';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { buildSpeechRequest, defaultControls } from '@moonpie/ui/studio';
import type { VoicePick } from '@moonpie/ui/studio';
import { aboutLength, buildNarrationRequest, castEntry, draftProblem, emptyDraft, insertSpeaker, speakerColor, summarize } from '../../src/pages/studio/voice/script';
import { base64ToBytes, pcmSeconds, pcmToFloat, pcmToWav, PcmPlayer } from '../../src/pages/studio/voice/live';
import { getTakes, resetTakes, runBatch } from '../../src/pages/studio/voice/store';
import { progressOf, resetNarrations, startNarration } from '../../src/pages/studio/voice/narrations';

const heart: VoicePick = { kind: 'builtin', id: 'af_heart', label: 'Heart' };
const adam: VoicePick = { kind: 'builtin', id: 'am_adam', label: 'Adam' };
const clone: VoicePick = { kind: 'clone', id: 'v0000abcd', label: 'Me' };

describe('script mode: the plan', () => {
  it('finds the speakers, the parts and a rough length', () => {
    const summary = summarize({ text: 'Once.\nAva: Hi.\nBen: Hello.\nAva: Bye.', script: true, gapMs: 350 });
    expect(summary).toMatchObject({ speakers: ['Ava', 'Ben'], narrator: true, lines: 4, parts: 4 });
    expect(summary.linesBy).toEqual({ '': 1, ava: 2, ben: 1 });
    expect(summary.seconds).toBeGreaterThan(0);
    // Off: one voice reads it all, "Ava:" is just text.
    expect(summarize({ text: 'Ava: Hi.', script: false, gapMs: 350 })).toMatchObject({ speakers: [], lines: 1 });
    expect(aboutLength(30)).toBe('about 30 s');
    expect(aboutLength(600)).toBe('about 10 min');
    expect(aboutLength(4000)).toBe('about 1 h 7 min');
  });

  it('says what is wrong with a draft', () => {
    const draft = emptyDraft();
    expect(draftProblem(draft, summarize(draft))).toMatch(/Write or paste/);
    const notes = { ...draft, text: '# just a note' };
    expect(draftProblem(notes, summarize(notes))).toMatch(/nothing to read/);
    const big = { ...draft, text: 'x'.repeat(100_001) };
    expect(draftProblem(big, summarize(big))).toMatch(/under 100,000/);
  });

  it('inserts a speaker on a line of its own', () => {
    expect(insertSpeaker('Hello.', 6, 'Ava')).toEqual({ text: 'Hello.\nAva: ', caret: 12 });
    expect(insertSpeaker('', 0, '')).toEqual({ text: '[voice] ', caret: 8 });
    expect(speakerColor(-1)).toBe('var(--st-kind)');
    expect(speakerColor(9)).toBe('var(--mp-series-2)');
  });
});

describe('script mode: the request', () => {
  it('sends the narrator settings for everyone and a cast entry for each speaker with a voice of their own', () => {
    const controls = defaultControls();
    const base = buildSpeechRequest('x', heart, controls, 42);
    const draft = { ...emptyDraft(), text: ' Ava: Hi.\nBen: Yo. ', cast: { ava: adam, ben: heart }, gapMs: 500, name: ' Scene 1 ' };
    const body = buildNarrationRequest(draft, base, ['Ava', 'Ben'], controls);
    expect(body).toMatchObject({ input: 'Ava: Hi.\nBen: Yo.', script: true, voice: 'af_heart', gap_ms: 500, name: 'Scene 1' });
    expect(body).not.toHaveProperty('seed');
    // Ben has the narrator's voice: no entry needed.
    expect(Object.keys(body.cast ?? {})).toEqual(['Ava']);
    expect(body.cast?.Ava).toMatchObject({ voice: 'am_adam' });
  });

  it('a cast entry is built for the speaker\'s own engine; narrator-only settings are cleared', () => {
    const controls = { ...defaultControls(), engine: 'cosyvoice' as const, instruct: 'Please speak softly.' };
    const base = buildSpeechRequest('x', clone, controls, null);
    expect(base).toMatchObject({ engine: 'cosyvoice', instruct: 'Please speak softly.' });
    const entry = castEntry(adam, controls, base) as Record<string, unknown>;
    expect(entry.voice).toBe('am_adam');
    expect(entry.engine).toBeNull();
    expect(entry.instruct).toBeNull();
    expect(entry).not.toHaveProperty('response_format');
    expect(entry).not.toHaveProperty('input');
  });
});

describe('play as it generates', () => {
  it('turns PCM pieces into floats and a WAV', async () => {
    const bytes = new Uint8Array([0x00, 0x40, 0x00, 0xc0, 0x01]);
    expect(Array.from(pcmToFloat(bytes))).toEqual([0.5, -0.5]);
    const wav = pcmToWav([bytes.subarray(0, 2), bytes.subarray(2, 4)], 16000);
    const head = new DataView(await wav.arrayBuffer());
    expect(wav.size).toBe(48);
    expect(head.getUint32(24, true)).toBe(16000);
    expect(head.getUint32(40, true)).toBe(4);
    expect(Array.from(base64ToBytes(btoa('\x01\x02')))).toEqual([1, 2]);
    expect(pcmSeconds(48000)).toBe(1);
    // No Web Audio here: the player counts what it was given and plays nothing.
    const player = new PcmPlayer();
    player.push(new Uint8Array(4800));
    expect(player.available).toBe(false);
    expect(player.queued).toBeCloseTo(0.1);
    player.stop();
  });
});

describe('through the client and the mock server', () => {
  beforeAll(() => {
    installMock();
  });
  afterAll(() => {
    resetTakes();
    resetNarrations();
    stopWorld();
  });

  it('streams a take (stream_format sse) and keeps it as a WAV', async () => {
    const events = [];
    for await (const event of api.studio.speechStream({ input: 'Hello there.', response_format: 'pcm' })) events.push(event);
    expect(events.filter((e) => e.type === 'speech.audio.delta')).toHaveLength(3);
    expect(events.at(-1)).toMatchObject({ type: 'speech.audio.done', streamed: true });
    const request = buildSpeechRequest('Live line.', heart, defaultControls(), 7);
    const batch = await runBatch('Live line.', heart, 'kokoro', defaultControls(), [request], null, { live: true });
    const take = getTakes().batches.find((b) => b.id === batch.id)!.takes[0]!;
    expect(take).toMatchObject({ status: 'done', live: true });
    expect(take.request.response_format).toBe('wav');
    expect(take.audio?.type).toBe('audio/wav');
    expect(take.jobId).toBeTruthy();
  });

  it('sends a script as a narration job and follows its parts', async () => {
    const controls = defaultControls();
    const draft = { ...emptyDraft(), text: 'Ava: Hi.\nBen: Hello.', cast: { ava: adam }, live: false };
    const body = buildNarrationRequest(draft, buildSpeechRequest('x', heart, controls, null), ['Ava', 'Ben'], controls);
    const item = await startNarration(body, { title: 'Scene', speakers: ['Ava', 'Ben'], live: false, incognito: null });
    expect(item.id).toBeTruthy();
    const job = await api.jobs.get(item.id);
    expect(job.op).toBe('narration');
    expect(progressOf(job)?.parts.map((p) => p.speaker)).toEqual(['Ava', 'Ben']);
    await expect(api.studio.narration({ input: '' })).rejects.toMatchObject({ status: 400 });
  });
});
