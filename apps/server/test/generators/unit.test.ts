import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { safeStem } from '../../src/generators/files.js';
import { SchemaError, validate } from '../../src/generators/schema.js';
import { bodyObject, decodeBlob, imageSize, parseMultipart, sniff } from '../../src/generators/uploads.js';
import { REPO, png } from './helpers.js';

describe('worker job schema validation', () => {
  const manifest = (worker: string): any => JSON.parse(readFileSync(join(REPO, 'workers', worker, 'manifest.json'), 'utf8')); // eslint-disable-line @typescript-eslint/no-explicit-any
  const check = (schema: Record<string, unknown>, value: unknown): string => {
    try {
      validate(schema, value);
      return 'ok';
    } catch (error) {
      if (error instanceof SchemaError) return `${error.field}: ${error.message}`;
      throw error;
    }
  };

  it('applies the defaults of the real manifests, so the server and the worker agree on every limit', () => {
    const image = manifest('image').ops.generate.job_schema;
    expect(validate(image, { prompt: 'a cat' })).toEqual({ prompt: 'a cat', width: 1024, height: 1024, seed: 42, steps: 4, reference_images: [] });
    const sound = manifest('sound').ops.generate.job_schema;
    expect(validate(sound, { prompt: 'boom' })).toMatchObject({ seconds: 5.0, seed: null, steps: null, cfg_scale: null, negative_prompt: '', normalize: true, window_seconds: null });
    const video = manifest('video').ops.generate.job_schema;
    expect(validate(video, { prompt: 'go' })).toMatchObject({ aspect: 'auto', resolution: '480p', seconds: 5.0, quality: 'quality', guidance: 1.0, keyframes: [], references: [] });
    const threeD = manifest('3d').ops.generate.job_schema;
    expect(validate(threeD, { images: [{ path: '/x.png' }] })).toMatchObject({ engine: 'trellis2', mode: 'stochastic', seed: 42, resolution: '1024_cascade', gaussian: false, params: {} });
  });

  it('rejects what the worker would reject, naming the field', () => {
    const image = manifest('image').ops.generate.job_schema;
    expect(check(image, {})).toBe('prompt: prompt is required');
    expect(check(image, { prompt: '' })).toMatch(/^prompt: prompt must be at least 1 character$/);
    expect(check(image, { prompt: 'x', width: 4096 })).toBe('width: width must be at most 1536');
    expect(check(image, { prompt: 'x', steps: 2.5 })).toBe('steps: steps must be integer');
    expect(check(image, { prompt: 'x', reference_images: [1, 2, 3, 4, 5].map(String) })).toBe('reference_images: reference_images takes at most 4 items');
    const sound = manifest('sound').ops.generate.job_schema;
    expect(check(sound, { prompt: 'boom', bogus: 1 })).toBe('bogus: unknown field bogus');
    expect(check(sound, { prompt: 'boom', seconds: 31 })).toBe('seconds: seconds must be at most 30');
    expect(check(sound, { prompt: 'boom', seed: null })).toBe('ok');
    const video = manifest('video').ops.generate.job_schema;
    expect(check(video, { prompt: 'go', resolution: '1080p' })).toBe('resolution: resolution must be one of "480p", "720p"');
    expect(check(video, { prompt: 'go', keyframes: [{}] })).toMatch(/keyframes\[0\]\.image/);
    const threeD = manifest('3d').ops.generate.job_schema;
    expect(check(threeD, { images: [] })).toBe('images: images needs at least 1 item');
    expect(check(threeD, { images: ['x'], params: { ss_steps: 99 } })).toBe('params.ss_steps: params.ss_steps must be at most 50');
    expect(check({ type: 'string', pattern: '^[a-z]+$' }, 'ABC')).toBe('value: value has an invalid format');
    expect(check({ type: 'number', multipleOf: 16 }, 100)).toBe('value: value must be a multiple of 16');
    expect(check({ type: 'number', exclusiveMinimum: 0 }, 0)).toBe('value: value must be greater than 0');
    expect(check({ const: 'a' }, 'b')).toBe('value: value must be "a"');
  });

  it('does not share default objects between jobs', () => {
    const schema = { type: 'object', properties: { list: { type: 'array', default: [] } } };
    const a = validate(schema, {}) as { list: unknown[] };
    a.list.push(1);
    expect(validate(schema, {})).toEqual({ list: [] });
  });
});

describe('uploads', () => {
  it('finds the type from the first bytes, never from the name', () => {
    expect(sniff(png())).toEqual({ mime: 'image/png', ext: 'png', family: 'image' });
    expect(sniff(Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.alloc(8)]))?.ext).toBe('jpg');
    expect(sniff(Buffer.concat([Buffer.from('RIFF\x10\0\0\0WEBPVP8 '), Buffer.alloc(8)]))?.ext).toBe('webp');
    expect(sniff(Buffer.concat([Buffer.from('RIFF\x10\0\0\0WAVEfmt '), Buffer.alloc(8)]))).toEqual({ mime: 'audio/wav', ext: 'wav', family: 'audio' });
    expect(sniff(Buffer.concat([Buffer.from('\0\0\0\x18ftypmp42'), Buffer.alloc(8)]))?.mime).toBe('video/mp4');
    expect(sniff(Buffer.concat([Buffer.from('\0\0\0\x14ftypqt  '), Buffer.alloc(8)]))?.ext).toBe('mov');
    expect(sniff(Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('....webm....')]))?.ext).toBe('webm');
    expect(sniff(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(sniff(Buffer.from('MZ\x90\0\x03\0\0\0\x04\0\0\0\xff\xff', 'latin1'))).toBeNull();
    expect(sniff(Buffer.from('tiny'))).toBeNull();
  });

  it('reads image sizes from headers', () => {
    expect(imageSize(png(640, 480))).toEqual({ width: 640, height: 480 });
    const jpeg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.from('ffc0001108', 'hex'), Buffer.from([0x01, 0xe0, 0x02, 0x80]), Buffer.alloc(12)]);
    expect(imageSize(jpeg)).toEqual({ width: 640, height: 480 });
    expect(imageSize(Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0x40, 0x01, 0xf0, 0x00]), Buffer.alloc(8)]))).toEqual({ width: 320, height: 240 });
    expect(imageSize(Buffer.from('not an image at all'))).toBeNull();
    // SEC-35: fill bytes before a marker, and TIFF (little and big endian, SHORT and LONG sizes).
    const filled = Buffer.concat([Buffer.from('ffd8ffffffe000104a46494600010100000100010000', 'hex'), Buffer.from('ffffc0001108', 'hex'), Buffer.from([0x01, 0xe0, 0x02, 0x80]), Buffer.alloc(12)]);
    expect(imageSize(filled)).toEqual({ width: 640, height: 480 });
    const tiff = (le: boolean, width: number, height: number): Buffer => {
      const b = Buffer.alloc(64);
      const u16 = (v: number, at: number) => (le ? b.writeUInt16LE(v, at) : b.writeUInt16BE(v, at));
      const u32 = (v: number, at: number) => (le ? b.writeUInt32LE(v, at) : b.writeUInt32BE(v, at));
      b.write(le ? 'II*\0' : 'MM\0*', 0, 'latin1');
      u32(8, 4);
      u16(2, 8);
      // ImageWidth as a LONG, ImageLength as a SHORT.
      u16(256, 10);
      u16(4, 12);
      u32(1, 14);
      u32(width, 18);
      u16(257, 22);
      u16(3, 24);
      u32(1, 26);
      u16(height, 30);
      return b;
    };
    expect(imageSize(tiff(true, 20000, 300))).toEqual({ width: 20000, height: 300 });
    expect(imageSize(tiff(false, 640, 480))).toEqual({ width: 640, height: 480 });
  });

  it('decodes base64, data URLs and {base64}, and enforces the limits', () => {
    const rules = { label: 'Image 1', maxBytes: 1024, minSide: 32, maxSide: 4096 };
    const raw = png(64, 64);
    for (const value of [raw.toString('base64'), `data:image/png;base64,${raw.toString('base64')}`, { base64: raw.toString('base64') }, raw, raw.toString('base64url')]) {
      expect(decodeBlob(value, rules).bytes.equals(raw)).toBe(true);
    }
    expect(decodeBlob(raw, rules)).toMatchObject({ type: { ext: 'png' }, size: { width: 64, height: 64 } });
    const message = (value: unknown, extra = {}): string => {
      try {
        decodeBlob(value, { ...rules, ...extra });
        return 'ok';
      } catch (error) {
        return `${(error as { status: number }).status} ${(error as Error).message}`;
      }
    };
    expect(message('@@@')).toBe('422 Image 1 is not valid base64');
    expect(message('data:image/png,plain')).toBe('422 Image 1 is not valid base64');
    expect(message(42)).toBe('422 Image 1 must be base64 or a data: URL');
    expect(message('')).toBe('422 Image 1 is not valid base64');
    expect(message(Buffer.from('plain text, long enough to sniff'))).toBe('422 Image 1 is not a readable image (PNG, JPEG, WebP, BMP, GIF or TIFF)');
    expect(message(png(16, 16))).toBe('422 Image 1 is too small (min 32 px)');
    // (A PNG header alone is enough for the size check.)
    const wide = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from('00001f4000000040', 'hex'), Buffer.from('0806000000', 'hex'), Buffer.alloc(32)]);
    expect(message(wide)).toBe('422 Image 1 is too large (max 4096 px per side)');
    // A side limit is not skipped when the size cannot be read (a TIFF or JPEG header the reader does not know).
    expect(message(Buffer.concat([Buffer.from('II*\0', 'latin1'), Buffer.alloc(40)]))).toBe('422 Image 1: the size of this picture could not be read');
    expect(message(Buffer.concat([Buffer.from('II*\0', 'latin1'), Buffer.alloc(40)]), { minSide: undefined, maxSide: undefined })).toBe('ok');
    expect(message(Buffer.concat([raw, Buffer.alloc(2000)]), { maxBytes: 1024 })).toBe('413 Image 1 is larger than 0 MB');
    expect(message('A'.repeat(4000), { tooLargeStatus: 422 })).toBe('422 Image 1 is larger than 0 MB');
    // Raw PCM has no header to sniff.
    expect(decodeBlob(Buffer.alloc(100), { label: 'audio', maxBytes: 1000, raw: true }).type).toBeNull();
  });

  it('parses multipart bodies: fields, files, repeated fields, JSON-looking values', () => {
    const boundary = 'XyZ';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\na cat\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="steps"\r\n\r\n6\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="params"\r\n\r\n{"ss_steps": 8}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`),
      Buffer.from([0, 13, 10, 45, 45, 255]),
      Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="images[]"; filename="1"\r\n\r\none\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="images[]"; filename="2"\r\n\r\ntwo\r\n--${boundary}--\r\n`),
    ]);
    const parsed = parseMultipart(body, `multipart/form-data; boundary="${boundary}"`);
    expect(parsed.fields).toEqual({ prompt: 'a cat', steps: '6', params: '{"ss_steps": 8}' });
    expect(parsed.files.map((file) => [file.field, file.filename, file.contentType, file.bytes.length])).toEqual([['file', 'a.png', 'image/png', 6], ['images[]', '1', 'application/octet-stream', 3], ['images[]', '2', 'application/octet-stream', 3]]);
    expect([...parsed.files[0]!.bytes]).toEqual([0, 13, 10, 45, 45, 255]);
    const object = bodyObject(body, `multipart/form-data; boundary=${boundary}`);
    expect(object).toMatchObject({ prompt: 'a cat', steps: 6, params: { ss_steps: 8 } });
    expect((object.images as Buffer[]).map((entry) => entry.toString())).toEqual(['one', 'two']);
    expect(() => parseMultipart(body, 'multipart/form-data')).toThrow(/boundary/);
    expect(() => bodyObject(Buffer.from('x'), 'text/plain')).toThrow(/application\/json or multipart/);
    expect(bodyObject(undefined, undefined)).toEqual({});
    expect(() => bodyObject([1], 'application/json')).toThrow(/JSON object/);
  });

  it('sanitises download names', () => {
    expect(safeStem('My "Bike" <1>/../x', 'fallback')).toBe('My _Bike_ _1_.._x');
    expect(safeStem('   ...   ', 'fallback')).toBe('fallback');
    expect(safeStem(undefined, 'fallback')).toBe('fallback');
    expect(safeStem('a'.repeat(200), 'f').length).toBe(80);
  });
});

describe('route registry: taking a path over on some profiles', () => {
  it('lets a studio adapter replace the server\'s own route on its profile only', async () => {
    const { RouteRegistry } = await import('../../src/http/registry.js');
    const registry = new RouteRegistry();
    const handler = (): undefined => undefined;
    registry.add({ method: 'GET', path: '/health', profiles: ['full', 'public-api', 'studio:*'], auth: 'public', handler });
    expect(() => registry.add({ method: 'GET', path: '/health', profiles: ['studio:sound'], auth: 'public', handler })).toThrow(/twice/);
    const mine = (): string => 'sound';
    registry.add({ method: 'GET', path: '/health', profiles: ['studio:sound'], auth: 'public', overrides: true, handler: mine });
    expect(registry.forProfile('studio:sound').map((def) => def.handler)).toEqual([mine]);
    for (const profile of ['full', 'public-api', 'studio:images', 'studio:3d', 'studio:video'] as const) expect(registry.forProfile(profile).map((def) => def.handler)).toEqual([handler]);
    // Overriding everything removes the earlier route.
    registry.add({ method: 'GET', path: '/health', profiles: ['full', 'public-api', 'studio:*'], auth: 'public', overrides: true, handler: mine });
    expect(registry.list()).toHaveLength(1);
  });
});
