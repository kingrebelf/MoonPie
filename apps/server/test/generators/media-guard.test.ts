import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError } from '../../src/http/errors.js';
import { FORMAT_WHITELIST, INPUT_GUARD, ffmpeg, guardInputs, inspect3dImage, ImageRuleError, makePoster } from '../../src/generators/media.js';
import { decodeBlob, demuxerFor, ffmpegInputFormat, isMp3, sniff } from '../../src/generators/uploads.js';
import { VoiceLibrary } from '../../src/generators/voices.js';
import { isFakeWorker } from '../../src/generators/kinds.js';
import { CALLER_BUILD_KEYS } from '../../src/generators/build-options.js';

/**
 * Uploads that reach ffmpeg: typed by their first bytes, handed over with an explicit demuxer, and every ffmpeg run
 * with a protocol and format whitelist. An uploaded DASH manifest ("audio" that is an MPD, alone or behind an ID3 tag)
 * would otherwise make ffmpeg fetch the URLs inside it: SSRF from the server.
 */

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const mpdFor = (url: string): Buffer =>
  Buffer.from(
    `<?xml version="1.0"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1S" minBufferTime="PT1S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">` +
      `<Period><AdaptationSet mimeType="audio/mp4"><Representation id="1" bandwidth="1000"><BaseURL>${url}</BaseURL></Representation></AdaptationSet></Period></MPD>\n`,
  );
const ID3 = Buffer.from('ID3\x04\0\0\0\0\0\0', 'latin1');
/** MPEG-1 layer III, 128 kbit/s, 44.1 kHz: a 417-byte frame. */
const FRAME = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(413)]);

describe('sniffing uploads that go to ffmpeg', () => {
  it('a DASH manifest is no media type, alone or behind an ID3 tag', () => {
    const mpd = mpdFor('http://127.0.0.1:9/x.mp4');
    expect(sniff(mpd)).toBeNull();
    expect(sniff(Buffer.concat([ID3, mpd]))).toBeNull();
    expect(isMp3(Buffer.concat([ID3, mpd]))).toBe(false);
    expect(ffmpegInputFormat(Buffer.concat([ID3, mpd]))).toBeNull();
    expect(sniff(Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\nhttp://127.0.0.1/a.ts\n'))).toBeNull();
    for (const bytes of [mpd, Buffer.concat([ID3, mpd])]) {
      expect(() => decodeBlob(bytes, { label: 'file', maxBytes: 1 << 20, families: ['audio', 'video'] })).toThrow(ApiError);
    }
  });

  it('an MP3 needs a valid MPEG frame header after its tag; ADTS AAC is its own type', () => {
    expect(sniff(Buffer.concat([ID3, FRAME, FRAME]))).toMatchObject({ ext: 'mp3', family: 'audio' });
    expect(sniff(Buffer.concat([FRAME, FRAME]))).toMatchObject({ ext: 'mp3' });
    // ID3, a few bytes of padding, then the frame.
    expect(isMp3(Buffer.concat([ID3, Buffer.alloc(8), FRAME]))).toBe(true);
    // Bit rate index 15 and sample rate index 3 are not valid headers.
    expect(isMp3(Buffer.concat([ID3, Buffer.from([0xff, 0xfb, 0xf0, 0x00]), Buffer.alloc(16)]))).toBe(false);
    expect(isMp3(Buffer.concat([ID3, Buffer.from([0xff, 0xfb, 0x9c, 0x00]), Buffer.alloc(16)]))).toBe(false);
    expect(sniff(Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc]), Buffer.alloc(16)]))).toMatchObject({ ext: 'aac', family: 'audio' });
  });

  it('the sniffed type names the demuxer', () => {
    expect(ffmpegInputFormat(Buffer.concat([ID3, FRAME]))).toEqual(['-f', 'mp3']);
    expect(demuxerFor({ mime: 'video/webm', ext: 'webm', family: 'video' })).toBe('matroska');
    expect(demuxerFor({ mime: 'audio/mp4', ext: 'm4a', family: 'audio' })).toBe('mov');
    expect(demuxerFor({ mime: 'image/png', ext: 'png', family: 'image' })).toBe('png_pipe');
    // Images only where asked for.
    const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(32)]);
    expect(ffmpegInputFormat(png)).toBeNull();
    expect(ffmpegInputFormat(png, ['image'])).toEqual(['-f', 'png_pipe']);
  });

  it('every input of every ffmpeg gets the protocol and format whitelists', () => {
    expect(guardInputs(['-y', '-f', 'wav', '-i', 'a.wav', '-i', 'pipe:0', 'out.mp4'])).toEqual(['-y', '-f', 'wav', ...INPUT_GUARD, '-i', 'a.wav', ...INPUT_GUARD, '-i', 'pipe:0', 'out.mp4']);
    expect(INPUT_GUARD.slice(0, 2)).toEqual(['-protocol_whitelist', 'file,pipe,fd']);
    const formats = FORMAT_WHITELIST.split(',');
    for (const playlist of ['dash', 'hls', 'concat', 'webm_dash_manifest', 'tee', 'data']) expect(formats).not.toContain(playlist);
  });
});

describe.skipIf(!hasFfmpeg)('ffmpeg never fetches what an upload names', () => {
  let http: Server;
  let url: string;
  let hits = 0;
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'moonpie-mpd-'));
    http = createServer((_req, res) => {
      hits += 1;
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(http.address() as { port: number }).port}/probe.mp4`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => http.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('the guarded helper does not open the manifest, with or without an ID3 tag in front', async () => {
    for (const [name, bytes] of [['a.upload', mpdFor(url)], ['b.upload', Buffer.concat([ID3, mpdFor(url)])]] as const) {
      const file = join(dir, name);
      writeFileSync(file, bytes);
      const result = await ffmpeg(['-v', 'error', '-nostdin', '-i', file, '-f', 'null', '-'], { timeoutMs: 20_000 });
      expect(result.code).not.toBe(0);
    }
    expect(hits).toBe(0);
  });

  it('a look poster from a manifest named like a clip is refused before ffmpeg runs', async () => {
    const file = join(dir, 'source.mp4');
    writeFileSync(file, mpdFor(url));
    expect(await makePoster(file, join(dir, 'poster.jpg'))).toBe(false);
    expect(hits).toBe(0);
  });

  it('a voice clone of a manifest is refused, and nothing is fetched', async () => {
    const audit = { record: () => undefined };
    const library = new VoiceLibrary({ audit, keys: { get: () => null } } as never, dir);
    for (const bytes of [mpdFor(url), Buffer.concat([ID3, mpdFor(url)])]) {
      await expect(library.clone(null, { bytes, name: 'x', consent: true, source: 'upload' })).rejects.toThrow(/could not be read as audio/);
      await expect(library.clone(null, { bytes, name: 'x', consent: false, source: 'upload', legacy: true })).rejects.toThrow(/could not be read/);
    }
    expect(hits).toBe(0);
  });
});

describe('3D input pictures', () => {
  it('a picture whose header declares more than 4096 px is refused before it is decoded', async () => {
    const png = Buffer.alloc(64);
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').copy(png);
    png.writeUInt32BE(13, 8);
    png.write('IHDR', 12, 'latin1');
    png.writeUInt32BE(60_000, 16);
    png.writeUInt32BE(60_000, 20);
    await expect(inspect3dImage(png)).rejects.toThrow(ImageRuleError);
    await expect(inspect3dImage(png)).rejects.toThrow('Image sides must be at most 4096 pixels');
    png.writeUInt32BE(16, 16);
    png.writeUInt32BE(16, 20);
    await expect(inspect3dImage(png)).rejects.toThrow('Image sides must be at least 32 pixels');
  });
});

describe('request bodies a caller does not control', () => {
  it('_dev overrides only steer the GPU-free fake worker', () => {
    expect(isFakeWorker({ manifest: { id: 'fake' } as never, args: ['/repo/workers/dev/fake_worker.py'] })).toBe(true);
    expect(isFakeWorker({ manifest: { id: 'image' } as never, args: ['/repo/workers/image/worker.py'] })).toBe(false);
  });

  it('3D build options are an allowlist', () => {
    for (const key of ['source_dir', 'parts_dir', 'pbr_glb', 'fmt', 'stem', 'filename', 'input_dir', 'output_dir']) expect(CALLER_BUILD_KEYS as readonly string[]).not.toContain(key);
  });
});
