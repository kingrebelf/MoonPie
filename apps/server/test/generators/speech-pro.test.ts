import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_CAST, NARRATION_PART_CHARS, castEntryFor, narrationLines, parseSpeechScript, planNarration, splitForSpeech } from '@moonpie/shared';
import { validate, type JsonSchema } from '../../src/generators/schema.js';
import { speechSpec } from '../../src/generators/voices.js';
import { decodeWav, encoderArgs, outputRate, pcmBytes, resample, soundBounds, wavHeader } from '../../src/generators/speech-audio.js';
import { REPO, fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * Long speech: the script parser and the narration plan (shared with the Voice studio), the PCM helpers that join the
 * parts, streamed speech (`stream_format: "sse"`) and narration jobs (`POST /v1/audio/narrations`) end to end on the
 * fake voice worker.
 */

describe('script parser', () => {
  it('reads [voice:Name] switches and Name: prefixes, sticky until the next speaker', () => {
    const parsed = parseSpeechScript([
      'Once upon a time.',
      '[voice:Ben]',
      'Hello there.',
      'Still Ben.',
      'Ava: Hi Ben!',
      'Still Ava [pause 300ms] here.',
      '[voice] Back to the narrator.',
      'narrator: lower case is not a name: it is read.',
      '# a note, not read',
      '',
      'BEN: Shouting.',
    ].join('\n'));
    expect(parsed.speakers).toEqual(['Ben', 'Ava']);
    expect(parsed.lines.map((line) => [line.speaker, line.text])).toEqual([
      [null, 'Once upon a time.'],
      ['Ben', 'Hello there.'],
      ['Ben', 'Still Ben.'],
      ['Ava', 'Hi Ben!'],
      ['Ava', 'Still Ava [pause 300ms] here.'],
      [null, 'Back to the narrator.'],
      [null, 'narrator: lower case is not a name: it is read.'],
      ['Ben', 'Shouting.'],
    ]);
    expect(parsed.narrator).toBe(true);
    expect(parsed.lines.at(-1)?.paragraph).toBe(true);
  });

  it('does not take times, links or ordinary sentences for names; Narrator: is the narrator', () => {
    const parsed = parseSpeechScript('Meet at 10:30 please.\nSee https://example.com now.\nRemember this: be kind.\nNarrator: The end.');
    expect(parsed.speakers).toEqual([]);
    expect(parsed.lines.every((line) => line.speaker === null)).toBe(true);
    expect(parsed.lines.at(-1)?.text).toBe('The end.');
  });

  it('warns past the cast limit and matches cast names case-insensitively', () => {
    const many = Array.from({ length: MAX_CAST + 1 }, (_, n) => `[voice:Person${n}] Line ${n}.`).join('\n');
    expect(parseSpeechScript(many).warnings[0]).toMatch(/at most/);
    expect(castEntryFor({ ben: 'am_adam', Narrator: 'af_heart' }, 'BEN')).toBe('am_adam');
    expect(castEntryFor({ ben: 'am_adam', Narrator: 'af_heart' }, null)).toBe('af_heart');
    expect(castEntryFor(undefined, 'Ben')).toBeUndefined();
  });
});

describe('narration plan', () => {
  it('joins a speaker\'s lines, splits at paragraphs and speaker changes, with gaps between', () => {
    const lines = parseSpeechScript('Ben: One.\nTwo.\n\nThree.\nAva: Four.').lines;
    expect(planNarration(lines, { gapMs: 400, partPauseMs: 100 })).toEqual([
      { speaker: 'Ben', text: 'One. Two.', pause_after_ms: 400 },
      { speaker: 'Ben', text: 'Three.', pause_after_ms: 400 },
      { speaker: 'Ava', text: 'Four.', pause_after_ms: 0 },
    ]);
  });

  it('cuts long passages at sentence ends under the part limit', () => {
    const text = Array.from({ length: 400 }, (_, n) => `This is sentence number ${n} of a long chapter.`).join(' ');
    const parts = planNarration(narrationLines(text));
    expect(parts.length).toBeGreaterThan(4);
    for (const part of parts) expect(part.text.length).toBeLessThanOrEqual(NARRATION_PART_CHARS);
    expect(parts.map((part) => part.text).join(' ')).toBe(text);
    expect(parts.slice(0, -1).every((part) => part.pause_after_ms === 160)).toBe(true);
    // One giant sentence is cut at spaces.
    expect(splitForSpeech('word '.repeat(2000).trim(), 1000).every((piece) => piece.length <= 1000)).toBe(true);
  });
});

describe('joining PCM', () => {
  const tone = (rate: number, seconds: number, channels = 1): Buffer => {
    const frames = Math.round(rate * seconds);
    const data = Buffer.alloc(frames * channels * 2);
    for (let n = 0; n < frames; n += 1) for (let c = 0; c < channels; c += 1) data.writeInt16LE(Math.round(Math.sin(n / 10) * 10000), (n * channels + c) * 2);
    const header = wavHeader(data.length, rate);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(rate * channels * 2, 28);
    header.writeUInt16LE(channels * 2, 32);
    return Buffer.concat([header, data]);
  };

  it('reads WAVs to mono and resamples them to 24 kHz', () => {
    const stereo = decodeWav(tone(16000, 0.5, 2));
    expect(stereo?.rate).toBe(16000);
    expect(stereo?.samples.length).toBe(8000);
    expect(resample(stereo!, 24000).samples.length).toBe(12000);
    expect(decodeWav(Buffer.from('not a wav at all'))).toBeNull();
    // A header written before the length was known (0xFFFFFFFF) reads to the end.
    const open = tone(24000, 0.1);
    open.writeUInt32LE(0xffffffff, 40);
    expect(decodeWav(open)?.samples.length).toBe(2400);
  });

  it('finds the sound between silences and writes a valid header', () => {
    const samples = new Int16Array(24000);
    for (let n = 9000; n < 15000; n += 1) samples[n] = 8000;
    const bounds = soundBounds(samples);
    expect(bounds.start).toBeLessThanOrEqual(9000);
    expect(bounds.start).toBeGreaterThan(9000 - 24 * 60 - 240);
    expect(bounds.end).toBeGreaterThanOrEqual(15000);
    expect(soundBounds(new Int16Array(1000))).toEqual({ start: 0, end: 1000 });
    const back = decodeWav(Buffer.concat([wavHeader(4), pcmBytes(Int16Array.from([1, -2]))]));
    expect(Array.from(back!.samples)).toEqual([1, -2]);
  });

  it('encodes each format like the voice worker', () => {
    expect(encoderArgs('mp3', 24000)).toEqual(['-ar', '24000', '-c:a', 'libmp3lame', '-q:a', '2', '-f', 'mp3']);
    expect(encoderArgs('opus', 44100)).toContain('48000');
    expect(outputRate('opus', 22050)).toBe(48000);
    expect(encoderArgs('wav', 24000, { normalize: true, lufs: -14 }).slice(0, 2)).toEqual(['-af', 'loudnorm=I=-14:TP=-1.5:LRA=11']);
  });
});

describe('stream_pcm in the speech spec', () => {
  const schemaOf = (worker: string): JsonSchema => (JSON.parse(readFileSync(join(REPO, `workers/${worker}/manifest.json`), 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }> }).ops.speech!.job_schema;

  it('is set only when asked, and every speech worker accepts it', () => {
    const plain = speechSpec({ input: 'Hi.', response_format: 'mp3' }, null, 1);
    expect(plain.spec).not.toHaveProperty('stream_pcm');
    const streamed = speechSpec({ input: 'Hi.', response_format: 'mp3' }, null, 1, { streamPcm: true });
    expect(streamed.spec.stream_pcm).toBe(true);
    expect(streamed.publicParams.stream_format).toBe('sse');
    expect(validate(schemaOf('voice'), streamed.spec)).toMatchObject({ stream_pcm: true });
    const clone = { type: 'clone' as const, id: 'v0123abcd', name: 'Ann', samplePath: '/x.wav' };
    expect(validate(schemaOf('voice-cosyvoice'), speechSpec({ input: 'Hi.', engine: 'cosyvoice' }, clone, 1, { streamPcm: true }).spec)).toMatchObject({ stream_pcm: true });
    expect(validate(schemaOf('voice-indextts'), speechSpec({ input: 'Hi.', engine: 'indextts' }, clone, 1, { streamPcm: true }).spec)).toMatchObject({ stream_pcm: true });
  });
});

/** The data of each SSE event of a body, parsed. */
function events(text: string): Record<string, any>[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  return text.split('\n\n').map((block) => block.split('\n').find((line) => line.startsWith('data: '))).filter((line): line is string => !!line).map((line) => JSON.parse(line.slice(6)));
}

describe('streamed speech and narration jobs', () => {
  let server: GenServer;
  let ann: string;
  let bob: string;

  beforeAll(async () => {
    server = await startGenServer({
      models: machineModels({
        voice: fakeModel({ kind: 'voice', eligible: [1, 2], vram_mb: 8000, files: [{ name: 'speech.wav' }], duration_s: 0.1, args: ['--valid-media'], extra: { idle_ttl_s: 30 } }),
      }),
      // A full voice queue still lets a narration speak its (hidden) parts.
      generators: { max_active: { voice: 1 } },
    });
    ann = server.createKey({ name: 'ann', scopes: ['voice'] }).key;
    bob = server.createKey({ name: 'bob', scopes: ['voice'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  it('streams the parts as they are spoken (raw PCM passes through), then says done', async () => {
    const res = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Hello there. How are you?', response_format: 'pcm', stream_format: 'sse', _dev: { preview: true, preview_kind: 'audio', steps: 3, duration_s: 0.1 } } });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    const list = events(res.text);
    const deltas = list.filter((event) => event.type === 'speech.audio.delta');
    expect(deltas).toHaveLength(3);
    expect(deltas.every((event) => event.format === 'pcm' && event.sample_rate === 24000)).toBe(true);
    expect(Buffer.from(deltas[0]!.audio, 'base64').length).toBe(4800);
    const done = list.at(-1)!;
    expect(done).toMatchObject({ type: 'speech.audio.done', streamed: true });
    expect(done.job_id).toBe(res.headers['x-moonpie-job']);
    const job = await server.call(`/v1/jobs/${done.job_id}`, { key: ann });
    expect(job.json.params).toMatchObject({ stream_format: 'sse' });
  });

  it('encodes a streamed MP3 on the fly into one valid file', async () => {
    const res = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Encode me.', stream_format: 'sse', _dev: { preview: true, preview_kind: 'audio', steps: 4, duration_s: 0.1 } } });
    const list = events(res.text);
    const audio = Buffer.concat(list.filter((event) => event.type === 'speech.audio.delta').map((event) => Buffer.from(event.audio, 'base64')));
    expect(list.at(-1)).toMatchObject({ type: 'speech.audio.done', streamed: true });
    // An MP3 starts with an ID3 tag or a frame sync.
    expect(audio.subarray(0, 3).toString('latin1') === 'ID3' || (audio[0] === 0xff && ((audio[1] ?? 0) & 0xe0) === 0xe0)).toBe(true);
  });

  it('sends the finished file when the engine did not stream', async () => {
    const res = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Whole.', response_format: 'wav', stream_format: 'sse' } });
    const list = events(res.text);
    expect(list.at(-1)).toMatchObject({ type: 'speech.audio.done', streamed: false });
    const audio = Buffer.concat(list.filter((event) => event.type === 'speech.audio.delta').map((event) => Buffer.from(event.audio, 'base64')));
    expect(audio.subarray(0, 4).toString('latin1')).toBe('RIFF');
  });

  it('refuses a bad streamed request before the stream opens', async () => {
    const res = await server.call('/v1/audio/speech', { key: ann, body: { input: 'x', stream_format: 'sse', speed: 9 } });
    expect(res.status).toBe(400);
    expect(res.json.error.param).toBe('speed');
  });

  it('speaks a script with a cast as one WAV, and tidies the parts away', async () => {
    const script = 'The story begins.\nBen: Hello!\nAva: Hi Ben.\n[voice] And so it ended.';
    const created = await server.call('/v1/audio/narrations', { key: ann, body: { input: script, script: true, cast: { Ben: 'am_adam', ava: { voice: 'af_bella', speed: 1.1 } }, response_format: 'wav', gap_ms: 200, name: 'Chapter one' } });
    expect(created.status).toBe(202);
    expect(created.json.params).toMatchObject({ narration: true, script: true, parts: 4, speakers: ['Narrator', 'Ben', 'Ava'], cast: { Ben: 'am_adam', ava: 'af_bella' } });
    const job = await waitJob(server, ann, created.json.id, { timeoutMs: 60_000 });
    expect(job.state).toBe('succeeded');
    expect(job.name).toBe('Chapter one');
    expect(job.narration.parts.map((part: { speaker: string; state: string }) => [part.speaker, part.state])).toEqual([['Narrator', 'succeeded'], ['Ben', 'succeeded'], ['Ava', 'succeeded'], ['Narrator', 'succeeded']]);
    expect(job.metadata).toMatchObject({ parts: 4, response_format: 'wav', sample_rate: 24000 });
    // Each fake part is 3 s of WAV; three 200 ms gaps between them.
    expect(job.metadata.duration_s).toBeCloseTo(12.6, 1);
    const file = await server.call(`/v1/jobs/${job.id}/result`, { key: ann });
    expect(file.status).toBe(200);
    const wav = decodeWav(file.raw);
    expect(wav?.rate).toBe(24000);
    expect(wav!.samples.length / 24000).toBeCloseTo(12.6, 1);
    // The parts were hidden jobs of this one, and are gone now.
    for (const part of job.narration.parts) {
      expect(part.job_id).toMatch(/^[a-z]+_\w+$/);
      expect((await server.call(`/v1/jobs/${part.job_id}`, { key: ann })).status).toBe(404);
    }
    const listed = await server.call('/v1/jobs?kind=voice&limit=200', { key: ann });
    expect(listed.json.jobs.some((entry: { id: string }) => entry.id === job.id)).toBe(true);
    // Not anyone else's.
    expect((await server.call(`/v1/jobs/${job.id}`, { key: bob })).status).toBe(404);
  }, 90_000);

  it('makes a long plain narration in the asked format (MP3 through ffmpeg), trimmed', async () => {
    const text = Array.from({ length: 220 }, (_, n) => `Sentence ${n} of a long chapter that keeps going.`).join(' ');
    expect(text.length).toBeGreaterThan(4096);
    const created = await server.call('/v1/audio/narrations', { key: ann, body: { input: text, trim_silence: true } });
    expect(created.status).toBe(202);
    expect(created.json.params.parts).toBeGreaterThanOrEqual(3);
    expect(created.json.params.input.length).toBeLessThanOrEqual(4001);
    expect(created.json.params.input_characters).toBe(text.length);
    const job = await waitJob(server, ann, created.json.id, { timeoutMs: 60_000 });
    expect(job.state).toBe('succeeded');
    expect(job.outputs).toEqual(['speech.mp3']);
    const file = await server.call(`/v1/jobs/${job.id}/result`, { key: ann });
    expect(file.raw.subarray(0, 3).toString('latin1') === 'ID3' || file.raw[0] === 0xff).toBe(true);
    expect(existsSync(join(server.app.ctx.paths.outputs, 'voice', job.id, 'narration.pcm.part'))).toBe(false);
  }, 90_000);

  it('checks the request and every speaker before queueing anything', async () => {
    const cases: [Record<string, unknown>, number, string][] = [
      [{}, 400, 'input'],
      [{ input: 'x'.repeat(100_001) }, 400, 'input'],
      [{ input: 'Hi.', script: 'yes' }, 400, 'script'],
      [{ input: 'Hi.', gap_ms: 5000 }, 400, 'gap_ms'],
      [{ input: 'Ben: Hi.', script: true, pad_ms: 1e9, cast: { Ben: { voice: 'am_adam', pad_ms: 100 } } }, 400, 'pad_ms'],
      [{ input: 'Hi.', stream_format: 'sse' }, 400, 'stream_format'],
      [{ input: 'Hi.', response_format: 'ogg' }, 400, 'response_format'],
      [{ input: 'Hi.', cast: 'Ben' }, 400, 'cast'],
      [{ input: 'Ben: Hi.', script: true, cast: { Ben: { voice: 'am_adam', response_format: 'wav' } } }, 400, 'cast.Ben.response_format'],
      [{ input: 'Ben: Hi.', script: true, cast: { Ben: 'v12345678' } }, 400, 'cast.Ben'],
      [{ input: 'Ben: Hi.', script: true, cast: { Ben: { voice: 'am_adam', speed: 9 } } }, 400, 'cast.Ben.speed'],
      [{ input: 'Hi.', sample_rate: 11025 }, 400, 'sample_rate'],
      [{ input: '# only a note', script: true }, 400, 'input'],
    ];
    for (const [body, status, param] of cases) {
      const res = await server.call('/v1/audio/narrations', { key: ann, body });
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(status);
      expect(res.json.error.param, JSON.stringify(body).slice(0, 80)).toBe(param);
    }
    // A key without the voice scope may not.
    const images = server.createKey({ name: 'img', scopes: ['images'] }).key;
    expect((await server.call('/v1/audio/narrations', { key: images, body: { input: 'Hi.' } })).status).toBe(403);
  });

  it('cancels its parts when it is cancelled', async () => {
    const text = Array.from({ length: 6 }, (_, n) => `Ben: Line ${n}.\n\nAva: Reply ${n}.`).join('\n\n');
    const created = await server.call('/v1/audio/narrations', { key: ann, body: { input: text, script: true, _dev: { duration_s: 5, steps: 50 } } });
    expect(created.status).toBe(202);
    await waitJob(server, ann, created.json.id, { until: (job) => job.narration?.parts?.[0]?.job_id });
    const cancelled = await server.call(`/v1/jobs/${created.json.id}/cancel`, { key: ann, method: 'POST' });
    expect(cancelled.status).toBe(200);
    const job = await waitJob(server, ann, created.json.id, { timeoutMs: 20_000 });
    expect(job.state).toBe('cancelled');
    const first = job.narration.parts[0];
    const part = await waitJob(server, ann, first.job_id, { timeoutMs: 20_000 });
    expect(part.state).toBe('cancelled');
  }, 60_000);
});
