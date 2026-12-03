import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Settings } from '@moonpie/shared';
import { SettingsSchema } from '@moonpie/shared';
import { LocalHeaders, browse, confine, isSystemPath, localRoots, scanFiles } from '../../src/models/local.js';
import { ModelUploads, UPLOAD_DIR } from '../../src/models/uploads.js';
import { TOOLLESS_TEMPLATE, tinyGguf } from './fixtures.js';

const base = mkdtempSync(join(tmpdir(), 'moonpie-local-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('local folders: confinement', () => {
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(join(root, 'models', 'qwen'), { recursive: true });
  mkdirSync(join(root, '.hidden'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(root, 'models', 'qwen', 'Qwen-Q4_K_M-00001-of-00002.gguf'), tinyGguf());
  writeFileSync(join(root, 'models', 'qwen', 'Qwen-Q4_K_M-00002-of-00002.gguf'), Buffer.alloc(100));
  writeFileSync(join(root, 'models', 'qwen', 'mmproj-F16.gguf'), tinyGguf({ arch: 'clip' }));
  writeFileSync(join(root, 'models', 'qwen', 'notes.txt'), 'hi');
  writeFileSync(join(root, '.hidden', 'secret.gguf'), tinyGguf());
  writeFileSync(join(outside, 'escape.gguf'), tinyGguf({ template: TOOLLESS_TEMPLATE }));
  symlinkSync(outside, join(root, 'models', 'link-out'));
  symlinkSync(join(outside, 'escape.gguf'), join(root, 'models', 'escape.gguf'));
  symlinkSync(join(root, 'models', 'qwen'), join(root, 'models', 'link-in'));
  const roots = [root];

  it('refuses traversal, symlink escapes, hidden paths, relative paths', () => {
    expect(confine(join(root, 'models'), roots).real).toBe(join(root, 'models'));
    expect(() => confine(join(root, 'models', '..', '..', 'outside'), roots)).toThrow(/outside the folders/);
    expect(() => confine(join(root, 'models', 'link-out'), roots)).toThrow(/outside the folders/);
    expect(() => confine(join(root, 'models', 'escape.gguf'), roots)).toThrow(/outside the folders/);
    expect(() => confine(join(root, '.hidden', 'secret.gguf'), roots)).toThrow(/hidden/);
    expect(() => confine('models/qwen', roots)).toThrow(/absolute/);
    expect(() => confine(join(root, 'nope'), roots)).toThrow(/does not exist/);
    expect(() => confine('/etc/passwd', roots)).toThrow(/outside/);
    expect(confine(join(root, 'models', 'link-in'), roots).real).toBe(join(root, 'models', 'qwen'));
  });

  it('roots: defaults, system paths refused, missing ones skipped', () => {
    const models = join(base, 'home', 'moonpie', 'models');
    mkdirSync(models, { recursive: true });
    mkdirSync(join(base, 'home', 'user', 'models'), { recursive: true });
    expect(localRoots([], models, join(base, 'home', 'user')).roots).toEqual([models, join(base, 'home', 'user', 'models')]);
    const configured = localRoots(['/', '/etc', 'relative', join(base, 'missing'), root], models);
    expect(configured.roots).toEqual([root]);
    expect(configured.refused.length).toBe(3);
    expect(isSystemPath('/proc/1')).toBe(true);
    expect(isSystemPath('/srv/models')).toBe(false);
  });

  it('browses folders and GGUF files only, with headers, never out of the roots', () => {
    const top = browse(undefined, roots, new LocalHeaders(), new Map());
    expect(top.entries.map((e) => e.path)).toEqual([root]);
    const listing = browse(join(root, 'models'), roots, new LocalHeaders(), new Map());
    expect(listing.entries.map((e) => e.name)).toEqual(['link-in', 'qwen']);
    const qwen = browse(join(root, 'models', 'qwen'), roots, new LocalHeaders(), new Map([[join(root, 'models', 'qwen', 'mmproj-F16.gguf'), 'm1']]));
    expect(qwen.entries.map((e) => e.name).sort()).toEqual(['Qwen-Q4_K_M-00001-of-00002.gguf', 'Qwen-Q4_K_M-00002-of-00002.gguf', 'mmproj-F16.gguf']);
    const byName = (name: string) => qwen.entries.find((e) => e.name === name)!;
    const first = byName('Qwen-Q4_K_M-00001-of-00002.gguf');
    expect(first).toMatchObject({ type: 'gguf', role: 'model', quant: 'Q4_K_M', error: null });
    expect(first.meta).toMatchObject({ architecture: 'llama', block_count: 4, template_has_tools: true });
    expect(byName('Qwen-Q4_K_M-00002-of-00002.gguf').error).toMatch(/not a GGUF/);
    expect(byName('mmproj-F16.gguf')).toMatchObject({ role: 'mmproj', registered_as: 'm1' });
    expect(qwen.parent).toBe(join(root, 'models'));
    expect(() => browse(join(root, 'models', 'qwen', 'notes.txt'), roots, new LocalHeaders(), new Map())).toThrow(/not a folder/);
  });

  it('scans: bounded, every file once, links out of the roots ignored', () => {
    const { files, truncated } = scanFiles(roots);
    expect(truncated).toBe(false);
    expect(files.map((f) => f.real).sort()).toEqual([
      join(root, 'models', 'qwen', 'Qwen-Q4_K_M-00001-of-00002.gguf'),
      join(root, 'models', 'qwen', 'Qwen-Q4_K_M-00002-of-00002.gguf'),
      join(root, 'models', 'qwen', 'mmproj-F16.gguf'),
    ]);
    expect(scanFiles(roots, { maxDirs: 1 }).truncated).toBe(true);
  });
});

describe('uploads', () => {
  const settings = (over: Partial<Settings['models']> = {}): (() => Settings['models']) => {
    const value = { ...SettingsSchema.parse({}).models, disk_reserve_mb: 1, upload_chunk_bytes: 1_048_576, ...over };
    return () => value;
  };
  const log = pino({ level: 'silent' });
  let dir: string;
  let free = Number.MAX_SAFE_INTEGER;
  beforeEach(() => {
    dir = mkdtempSync(join(base, 'up-'));
    free = Number.MAX_SAFE_INTEGER;
  });
  const make = (over: Partial<Settings['models']> = {}) => new ModelUploads(dir, settings(over), log, { freeBytes: () => free });
  const file = tinyGguf({ padTo: 2_500_000 });
  const sha = createHash('sha256').update(file).digest('hex');
  const MB = 1_048_576;

  it('takes chunks at the right offset, hashes, validates and moves the file into models/llm', async () => {
    const uploads = make();
    const up = uploads.create({ filename: 'tiny-Q4_K_M.gguf', size: file.length, sha256: sha }, 'user:1');
    expect(up).toMatchObject({ state: 'receiving', received: 0, chunk_bytes: MB });
    await expect(uploads.put(up.id, 5, file.subarray(0, 10))).rejects.toThrow(/offset=0/);
    let state = await uploads.put(up.id, 0, file.subarray(0, MB));
    expect(state.received).toBe(MB);
    await expect(uploads.put(up.id, 0, file.subarray(0, MB))).rejects.toThrow(/offset=1048576/);
    await expect(uploads.put(up.id, MB, Buffer.alloc(MB + 1))).rejects.toThrow(/at most/);
    state = await uploads.put(up.id, MB, file.subarray(MB, 2 * MB));
    await expect(uploads.put(up.id, 2 * MB, Buffer.alloc(MB))).rejects.toThrow(/past the announced size/);
    state = await uploads.put(up.id, 2 * MB, file.subarray(2 * MB));
    expect(state).toMatchObject({ state: 'complete', received: file.length, sha256: sha, path: join(dir, 'llm', 'tiny-Q4_K_M.gguf') });
    expect(state.meta).toMatchObject({ architecture: 'llama', template_has_tools: true });
    expect(readFileSync(join(dir, 'llm', 'tiny-Q4_K_M.gguf')).equals(file)).toBe(true);
    expect(existsSync(join(dir, 'llm', UPLOAD_DIR, `${up.id}.part`))).toBe(false);
    await expect(uploads.put(up.id, file.length, Buffer.alloc(0))).rejects.toThrow(/complete/);
  });

  it('refuses bad names, sizes over the cap, too little disk, existing files and a first chunk that is not GGUF', async () => {
    const uploads = make({ upload_max_bytes: 3_000_000 });
    expect(() => uploads.create({ filename: '../x.gguf', size: 10 }, 'u')).toThrow(/filename/);
    expect(() => uploads.create({ filename: 'x.bin', size: 10 }, 'u')).toThrow(/filename/);
    expect(() => uploads.create({ filename: 'x.gguf', size: 3_000_001 }, 'u')).toThrow(/at most 3000000/);
    free = 1000;
    expect(() => uploads.create({ filename: 'x.gguf', size: 2000 }, 'u')).toThrow(/disk space/);
    free = Number.MAX_SAFE_INTEGER;
    mkdirSync(join(dir, 'llm'), { recursive: true });
    writeFileSync(join(dir, 'llm', 'there.gguf'), 'x');
    expect(() => uploads.create({ filename: 'there.gguf', size: 10 }, 'u')).toThrow(/already exists/);
    const up = uploads.create({ filename: 'zip.gguf', size: 100 }, 'u');
    expect(() => uploads.create({ filename: 'zip.gguf', size: 100 }, 'u')).toThrow(/already being uploaded/);
    await expect(uploads.put(up.id, 0, Buffer.from('PK\u0003\u0004' + 'x'.repeat(96)))).rejects.toThrow(/not a GGUF/);
  });

  it('resumes after a restart: the part file is cut back to what was recorded, the hash is rebuilt', async () => {
    let uploads = make();
    const up = uploads.create({ filename: 'resume.gguf', size: file.length, sha256: sha }, 'u');
    await uploads.put(up.id, 0, file.subarray(0, MB));
    // A crash after the bytes of the next chunk were written but before the record was: the part is longer.
    writeFileSync(join(dir, 'llm', UPLOAD_DIR, `${up.id}.part`), Buffer.concat([file.subarray(0, MB), Buffer.alloc(5000, 7)]));
    uploads = make();
    const back = uploads.get(up.id);
    expect(back).toMatchObject({ state: 'receiving', received: MB });
    expect(statSync(join(dir, 'llm', UPLOAD_DIR, `${up.id}.part`)).size).toBe(MB);
    await uploads.put(up.id, MB, file.subarray(MB, 2 * MB));
    const done = await uploads.put(up.id, 2 * MB, file.subarray(2 * MB));
    expect(done).toMatchObject({ state: 'complete', sha256: sha });
  });

  it('fails on a sha256 mismatch or an invalid header, and cancels cleanly', async () => {
    const uploads = make();
    const wrong = uploads.create({ filename: 'wrong.gguf', size: file.length, sha256: 'a'.repeat(64) }, 'u');
    for (let at = 0; at < file.length; at += MB) await uploads.put(wrong.id, at, file.subarray(at, at + MB));
    expect(uploads.get(wrong.id)).toMatchObject({ state: 'failed', error: expect.stringMatching(/sha256 mismatch/) });
    expect(existsSync(join(dir, 'llm', 'wrong.gguf'))).toBe(false);
    const broken = Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(200, 0xff)]);
    const bad = uploads.create({ filename: 'bad.gguf', size: broken.length }, 'u');
    expect(await uploads.put(bad.id, 0, broken)).toMatchObject({ state: 'failed', error: expect.stringMatching(/not a valid GGUF/) });
    const gone = uploads.create({ filename: 'gone.gguf', size: file.length }, 'u');
    await uploads.put(gone.id, 0, file.subarray(0, MB));
    expect(uploads.cancel(gone.id)).toMatchObject({ state: 'cancelled', received: MB });
    expect(existsSync(join(dir, 'llm', UPLOAD_DIR, `${gone.id}.part`))).toBe(false);
    expect(uploads.get(gone.id)).toBeNull();
  });

  it('stops at the disk reserve mid-upload, and can go on later', async () => {
    const uploads = make();
    const up = uploads.create({ filename: 'disk.gguf', size: file.length }, 'u');
    await uploads.put(up.id, 0, file.subarray(0, MB));
    free = MB / 2;
    await expect(uploads.put(up.id, MB, file.subarray(MB, 2 * MB))).rejects.toThrow(/reserve/);
    free = Number.MAX_SAFE_INTEGER;
    await uploads.put(up.id, MB, file.subarray(MB, 2 * MB));
    expect((await uploads.put(up.id, 2 * MB, file.subarray(2 * MB))).state).toBe('complete');
  });
});
