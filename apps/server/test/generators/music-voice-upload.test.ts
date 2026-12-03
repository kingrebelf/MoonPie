import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Generators } from '../../src/generators/kinds.js';
import { audioSeconds, checkSongUpload, SONG_UPLOAD_MAX_BYTES } from '../../src/generators/song-upload.js';
import { REPO, fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';
import { validate, type JsonSchema } from '../../src/generators/schema.js';

/**
 * "Sing my upload in a library voice": `POST /v1/music/voice` with an uploaded song instead of `job_id`. The upload's
 * type and length are checked from its headers, it is stored as the job's input, the result is marked "user upload"
 * and not for commercial use unless the caller says so, and only the caller's own cloned voices can sing it.
 */

/** A PCM WAV whose header says `byteRate` bytes per second, with `dataBytes` of silence. */
function wav(dataBytes: number, byteRate = 16_000): Buffer {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + dataBytes, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(byteRate / 2, 24);
  head.writeUInt32LE(byteRate, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([head, Buffer.alloc(dataBytes)]);
}

function flac(rate: number, samples: number): Buffer {
  const b = Buffer.alloc(42);
  b.write('fLaC', 0, 'latin1');
  b[4] = 0x80; // last block, STREAMINFO
  b.writeUIntBE(34, 5, 3);
  b[18] = (rate >> 12) & 0xff;
  b[19] = (rate >> 4) & 0xff;
  b[20] = ((rate & 0x0f) << 4) | (1 << 1); // stereo, top bit of bps
  b[21] = 0xf0 | Math.floor(samples / 2 ** 32);
  b.writeUInt32BE(samples % 2 ** 32, 22);
  return b;
}

function oggPage(granule: bigint, payload: Buffer): Buffer {
  const head = Buffer.alloc(28);
  head.write('OggS', 0, 'latin1');
  head.writeBigInt64LE(granule, 6);
  head[26] = 1;
  head[27] = payload.length;
  return Buffer.concat([head, payload]);
}

function opus(seconds: number): Buffer {
  const id = Buffer.alloc(19);
  id.write('OpusHead', 0, 'latin1');
  id[8] = 1;
  id[9] = 2;
  id.writeUInt16LE(312, 10);
  return Buffer.concat([oggPage(0n, id), Buffer.alloc(64), oggPage(BigInt(312 + seconds * 48_000), Buffer.alloc(8))]);
}

/** MPEG-1 layer III, 128 kbit/s, 44.1 kHz stereo, constant bit rate (a frame header then filler). */
function mp3(bytes: number, xingFrames?: number): Buffer {
  const b = Buffer.alloc(bytes);
  b.write('ID3', 0, 'latin1');
  b[3] = 4;
  b[9] = 22; // tag of 22 bytes after the 10-byte header
  const f = 32;
  b[f] = 0xff;
  b[f + 1] = 0xfb;
  b[f + 2] = 0x90;
  b[f + 3] = 0x00;
  if (xingFrames !== undefined) {
    b.write('Xing', f + 36, 'latin1');
    b.writeUInt32BE(1, f + 40);
    b.writeUInt32BE(xingFrames, f + 44);
  }
  return b;
}

describe('uploaded song checks (pure)', () => {
  it('reads the length of WAV, FLAC, Opus and MP3 files from their headers', () => {
    expect(audioSeconds(wav(64_000), 'wav')).toBeCloseTo(4, 5);
    expect(audioSeconds(flac(44_100, 44_100 * 90), 'flac')).toBeCloseTo(90, 5);
    expect(audioSeconds(opus(12), 'ogg')).toBeCloseTo(12, 5);
    expect(audioSeconds(mp3(160_032), 'mp3')).toBeCloseTo(10, 1);
    expect(audioSeconds(mp3(4000, 1000), 'mp3')).toBeCloseTo((1000 * 1152) / 44_100, 3);
    expect(audioSeconds(Buffer.from('RIFF....WAVEjunk'), 'wav')).toBeNull();
  });

  it('takes WAV, FLAC, MP3 and OGG only, from 3 s to 10 minutes', () => {
    expect(checkSongUpload(wav(64_000)).seconds).toBe(4);
    expect(checkSongUpload(`data:audio/wav;base64,${wav(64_000).toString('base64')}`).blob.type?.ext).toBe('wav');
    expect(() => checkSongUpload(wav(16_000))).toThrow(/at least 3 s/);
    expect(() => checkSongUpload(wav(70_000, 100))).toThrow(/700 s long; at most 600 s/);
    const m4a = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(40)]);
    expect(() => checkSongUpload(m4a)).toThrow(/WAV, FLAC, MP3 or OGG/);
    expect(() => checkSongUpload(Buffer.from('not a song at all, just text'))).toThrow(/readable audio/);
    expect(SONG_UPLOAD_MAX_BYTES * (4 / 3)).toBeLessThan(128 * 1024 * 1024);
  });
});

describe('voice swap worker', () => {
  const file = join(REPO, 'workers', 'music-voice', 'manifest.json');
  it.skipIf(!existsSync(file))('takes the spec the server builds for an upload', () => {
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }> };
    const spec = { song_path: '/o/music/mus_x/inputs/song.mp3', voice_path: '/o/avatar/voices/v0000aaaa.wav', vocals_path: null, instrumental_path: null, pitch: 'auto', similarity: 0.7, quality: 'high', seed: null, normalize: true };
    expect(validate(manifest.ops.convert!.job_schema, spec)).toMatchObject({ song_path: spec.song_path });
  });
});

describe('POST /v1/music/voice with an uploaded song', () => {
  let server: GenServer;
  let key: string;
  let other: string;
  beforeAll(async () => {
    const swapper = fakeModel({ kind: 'music', eligible: [3, 1], vram_mb: 6500, files: [{ name: 'audio.wav', bytes: 9600 }, { name: 'vocals.wav', bytes: 9600 }, { name: 'instrumental.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
    server = await startGenServer({ models: machineModels({ 'music-voice': swapper }) });
    const made = server.createKey({ name: 'music', scopes: ['sound'] });
    key = made.key;
    other = server.createKey({ name: 'someone', scopes: ['sound'] }).key;
    const voices = join(server.app.ctx.paths.outputs, 'avatar', 'voices');
    mkdirSync(voices, { recursive: true });
    writeFileSync(join(voices, 'v0000aaaa.json'), JSON.stringify({ id: 'v0000aaaa', name: 'Mine', type: 'clone', owner: `key:${made.api_key.id}` }));
    writeFileSync(join(voices, 'v0000aaaa.wav'), Buffer.alloc(4000));
  }, 60_000);
  afterAll(async () => server?.close());

  const multipart = (fields: Record<string, string>, file: { name: string; bytes: Buffer } | null): { method: 'POST'; body: Buffer; headers: Record<string, string> } => {
    const boundary = '----song-upload-test';
    const parts = Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    if (file) parts.push(Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="song"; filename="${file.name}"\r\nContent-Type: audio/wav\r\n\r\n`), file.bytes, Buffer.from('\r\n')]));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return { method: 'POST', body: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
  };

  it('stores the upload as the job input, sings it in your voice, and marks it as a user upload, not for commercial use', async () => {
    const spec = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => Record<string, unknown> }, 'spec');
    try {
      const r = await server.call('/v1/music/voice', { key, ...multipart({ voice: 'v0000aaaa', filename: 'My demo.wav', pitch: '-12', quality: 'fast' }, { name: 'My demo.wav', bytes: wav(80_000) }) });
      expect(r.status).toBe(202);
      const job = (r.json as { jobs: Record<string, any>[] }).jobs[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(job.kind).toBe('music');
      expect(job.params).toMatchObject({ engine: 'voice', source: 'upload', source_job_id: null, source_filename: 'My demo.wav', source_seconds: 5, singer_voice: 'v0000aaaa', pitch: -12, quality: 'fast', license: 'user upload', commercial_use: false });
      expect(job.name).toBe('My demo (Mine)');
      expect(job.parent_id ?? null).toBeNull();
      const built = spec.mock.calls.find((c) => c[0] === 'music-voice')![2] as Record<string, unknown>;
      expect(String(built.song_path)).toMatch(new RegExp(`music/${job.id}/inputs/song\\.wav$`));
      expect(existsSync(String(built.song_path))).toBe(true);
      expect(readFileSync(String(built.song_path)).length).toBe(80_044);
      expect(built).toMatchObject({ vocals_path: null, instrumental_path: null });
      expect((await waitJob(server, key, job.id)).state).toBe('succeeded');
      // Someone else cannot see it.
      expect((await server.call(`/v1/jobs/${job.id}`, { key: other })).status).toBe(404);
    } finally {
      spec.mockRestore();
    }
  }, 30_000);

  it('takes base64 in JSON too, and commercial_use only when stated', async () => {
    const r = await server.call('/v1/music/voice', { key, method: 'POST', body: { song: wav(64_000).toString('base64'), voice: 'v0000aaaa', commercial_use: true, name: 'Cover' } });
    expect(r.status).toBe(202);
    const job = (r.json as { jobs: Record<string, any>[] }).jobs[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(job.params).toMatchObject({ license: 'user upload', commercial_use: true, source_filename: null });
    expect(job.name).toBe('Cover');
    await waitJob(server, key, job.id);
  }, 30_000);

  it('keeps a number-like name and file name sent as multipart text', async () => {
    const r = await server.call('/v1/music/voice', { key, ...multipart({ voice: 'v0000aaaa', name: '1999', filename: '2024' }, { name: '2024', bytes: wav(64_000) }) });
    expect(r.status).toBe(202);
    const job = (r.json as { jobs: Record<string, any>[] }).jobs[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(job.name).toBe('1999');
    expect(job.params).toMatchObject({ source_filename: '2024' });
    await waitJob(server, key, job.id);
  }, 30_000);

  it('keeps the clone-ownership rule and refuses wrong files', async () => {
    const bad = async (options: Parameters<GenServer['call']>[1], status = 422, who = key): Promise<string> => {
      const res = await server.call('/v1/music/voice', { key: who, ...options });
      expect(res.status).toBe(status);
      return String((res.json as { error: { message: string } }).error.message);
    };
    // Another key cannot use my voice, and built-in voices cannot sing.
    expect(await bad(multipart({ voice: 'v0000aaaa' }, { name: 'a.wav', bytes: wav(64_000) }), 404, other)).toMatch(/not in your voice library/);
    expect(await bad({ method: 'POST', body: { song: wav(64_000).toString('base64'), voice: 'af_heart' } })).toMatch(/cloned voice/);
    expect(await bad(multipart({ voice: 'v0000aaaa' }, { name: 'long.wav', bytes: wav(70_000, 100) }))).toMatch(/at most 600 s/);
    expect(await bad(multipart({ voice: 'v0000aaaa' }, { name: 'x.txt', bytes: Buffer.from('this is plainly not audio data') }))).toMatch(/readable audio/);
    expect(await bad(multipart({ voice: 'v0000aaaa', commercial_use: 'maybe' }, { name: 'a.wav', bytes: wav(64_000) }))).toMatch(/commercial_use/);
    expect(await bad({ method: 'POST', body: { song: wav(64_000).toString('base64'), job_id: 'mus_x', voice: 'v0000aaaa' } })).toMatch(/either job_id or song/);
    expect(await bad({ method: 'POST', body: { voice: 'v0000aaaa' } })).toMatch(/job_id must be/);
  }, 30_000);
});
