import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentsConfigSchema, FleetCreateSchema, ProjectCreateSchema, SessionCreateSchema } from '@moonpie/shared';
import { clampOutputChars, DEFAULT_OUTPUT_CHARS, MAX_CLIENT_OUTPUT_CHARS, MAX_OUTPUT_CHARS } from '../../src/agents/environment.js';
import { SafeFs } from '../../src/agents/safe-fs.js';
import { RunSlots } from '../../src/agents/sessions.js';
import { findTemplate, TEMPLATES } from '../../src/agents/templates.js';
import { ArchiveSlots, readZip, storedType, ZipError, zipBuffer, zipStream, ZipWriter } from '../../src/agents/zip.js';

describe('SafeFs (confined file operations)', () => {
  let base: string;
  let root: string;
  let outside: string;
  let safe: SafeFs;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'moonpie-safefs-'));
    root = join(base, 'project');
    outside = join(base, 'outside');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, '.moonpie', 'sessions'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(root, 'src', 'a.txt'), 'inside');
    writeFileSync(join(outside, 'secret.txt'), 'SECRET');
    safe = new SafeFs(root, { readOnly: ['.moonpie/sessions'], quarantineDir: join(base, 'quarantine') });
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('reads and writes inside the root, by relative or absolute path', async () => {
    expect((await safe.readFile('src/a.txt')).toString()).toBe('inside');
    expect((await safe.readFile(join(root, 'src', 'a.txt'))).toString()).toBe('inside');
    expect(await safe.writeFile('new/deep/b.txt', 'made')).toEqual({ path: join(root, 'new', 'deep', 'b.txt'), created: true });
    expect((await safe.writeFile('new/deep/b.txt', 'again')).created).toBe(false);
    expect(readFileSync(join(root, 'new', 'deep', 'b.txt'), 'utf8')).toBe('again');
    expect(await safe.stat('src')).toMatchObject({ type: 'dir', isSymlink: false });
    expect(await safe.stat('.')).toMatchObject({ type: 'dir' });
    expect(await safe.stat('nope')).toBeNull();
    expect((await safe.readdir('.')).map((entry) => entry.name).sort()).toEqual(['.moonpie', 'new', 'src']);
    expect(await safe.relative(await safe.locate('src/../src/a.txt'))).toBe('src/a.txt');
  });

  it.each(['..', '../outside/secret.txt', 'src/../../outside/secret.txt', '/etc/passwd', '/', 'a\0b'])('rejects %j', async (path) => {
    await expect(safe.readFile(path)).rejects.toMatchObject({ code: expect.stringMatching(/EOUTSIDE|EINVAL/) });
    await expect(safe.writeFile(path, 'x')).rejects.toMatchObject({ code: expect.stringMatching(/EOUTSIDE|EINVAL|EISDIR/) });
    await expect(safe.remove(path, { recursive: true })).rejects.toMatchObject({ code: expect.stringMatching(/EOUTSIDE|EINVAL/) });
  });

  it('rejects a sibling directory that shares the root as a prefix', async () => {
    mkdirSync(join(base, 'project-evil'));
    writeFileSync(join(base, 'project-evil', 'x'), 'x');
    await expect(safe.readFile(join(base, 'project-evil', 'x'))).rejects.toMatchObject({ code: 'EOUTSIDE' });
  });

  it('rejects symlinks that lead outside, at any depth, existing or not', async () => {
    symlinkSync(outside, join(root, 'dir-link'));
    symlinkSync(join(outside, 'secret.txt'), join(root, 'file-link'));
    symlinkSync(join(outside, 'not-yet'), join(root, 'dangling'));
    mkdirSync(join(root, 'a', 'b'), { recursive: true });
    symlinkSync('../../../outside', join(root, 'a', 'b', 'up'));
    for (const path of ['dir-link/secret.txt', 'file-link', 'dangling', 'a/b/up/secret.txt', 'dir-link/new.txt']) {
      await expect(safe.readFile(path), path).rejects.toMatchObject({ code: 'EOUTSIDE' });
      await expect(safe.writeFile(path, 'pwned'), path).rejects.toMatchObject({ code: 'EOUTSIDE' });
    }
    await expect(safe.mkdir('dir-link/made')).rejects.toMatchObject({ code: 'EOUTSIDE' });
    await expect(safe.readdir('dir-link')).rejects.toMatchObject({ code: 'EOUTSIDE' });
    expect(existsSync(join(outside, 'not-yet'))).toBe(false);
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
    expect(existsSync(join(outside, 'made'))).toBe(false);
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('SECRET');
    // A link out of the root is reported as a link of unknown type, never followed.
    expect(await safe.stat('dir-link')).toMatchObject({ type: 'other', isSymlink: true });
    const entries = await safe.readdir('.');
    expect(entries.find((entry) => entry.name === 'dir-link')).toMatchObject({ type: 'other', isSymlink: true });
  });

  it('follows symlinks that stay inside', async () => {
    symlinkSync('src', join(root, 'alias'));
    expect((await safe.readFile('alias/a.txt')).toString()).toBe('inside');
    await safe.writeFile('alias/c.txt', 'via alias');
    expect(readFileSync(join(root, 'src', 'c.txt'), 'utf8')).toBe('via alias');
    expect(await safe.stat('alias')).toMatchObject({ type: 'dir', isSymlink: true });
  });

  it('removes a link without touching what it points to, and directories only recursively', async () => {
    symlinkSync(outside, join(root, 'dir-link'));
    expect(await safe.remove('dir-link', { recursive: true })).toBe(true);
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('SECRET');
    await expect(safe.remove('src')).rejects.toMatchObject({ code: 'ENOTEMPTY' });
    expect(await safe.remove('src', { recursive: true })).toBe(true);
    expect(existsSync(join(root, 'src'))).toBe(false);
    expect(await safe.remove('src')).toBe(false);
    await expect(safe.remove('.', { recursive: true })).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('protects the server-managed subtree', async () => {
    await expect(safe.writeFile('.moonpie/sessions/x.jsonl', '{}')).rejects.toMatchObject({ code: 'EACCES' });
    await expect(safe.mkdir('.moonpie/sessions/sub')).rejects.toMatchObject({ code: 'EACCES' });
    await expect(safe.remove('.moonpie/sessions', { recursive: true })).rejects.toMatchObject({ code: 'EACCES' });
    await expect(safe.remove('.moonpie', { recursive: true })).rejects.toMatchObject({ code: 'EACCES' });
    await safe.writeFile('.moonpie/memory/note.md', 'fine');
    expect((await safe.readFile('.moonpie/memory/note.md')).toString()).toBe('fine');
  });

  it('does not read special files and enforces a size limit', async () => {
    mkdirSync(join(root, 'dir'));
    await expect(safe.readFile('dir')).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(safe.writeFile('dir', 'x')).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(safe.readFile('src/a.txt', 3)).rejects.toMatchObject({ code: 'EFBIG' });
    expect((await safe.readHead('src/a.txt', 3)).data.toString()).toBe('ins');
  });

  it('walks and measures without following links', async () => {
    writeFileSync(join(outside, 'big.bin'), Buffer.alloc(100_000));
    symlinkSync(outside, join(root, 'dir-link'));
    writeFileSync(join(root, 'src', 'b.bin'), Buffer.alloc(1000));
    const seen: string[] = [];
    await safe.walk('.', ({ rel }) => void seen.push(rel));
    expect(seen).toEqual(expect.arrayContaining(['src', 'src/a.txt', 'src/b.bin', 'dir-link', '.moonpie/sessions']));
    expect(seen.some((rel) => rel.includes('big.bin') || rel.includes('secret'))).toBe(false);
    const usage = await safe.usage();
    expect(usage.bytes).toBeLessThan(5000);
    expect(usage.files).toBe(6);
  });
});

describe('zip', () => {
  it('streams an archive (data descriptors) that readZip and the system unzip both read', async () => {
    const binary = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7919) % 251));
    const archive = await zipBuffer([
      { path: 'dir/' },
      { path: 'dir/text.txt', data: Buffer.from('hello '.repeat(50_000)), mode: 0o755 },
      { path: 'streamed.bin', data: async () => Readable.from([binary.subarray(0, 30_000), binary.subarray(30_000)]) },
      { path: 'gone.txt', data: async () => null },
      { path: 'photo.png', data: Buffer.from('not really a png, stored as is') },
      { path: 'empty', data: Buffer.alloc(0) },
      { path: 'ünï/côdé.txt', data: Buffer.from('utf8 name') },
    ]);
    const entries = readZip(archive, { maxEntries: 10, maxEntryBytes: 1e6 });
    expect(entries.map((entry) => entry.path)).toEqual(['dir/', 'dir/text.txt', 'streamed.bin', 'photo.png', 'empty', 'ünï/côdé.txt']);
    expect(entries[1]?.read().toString()).toBe('hello '.repeat(50_000));
    expect(entries[1]?.mode).toBe(0o755);
    expect(entries[2]?.read().equals(binary)).toBe(true);
    expect(entries[3]?.read().toString()).toBe('not really a png, stored as is');
    // Deflated where it helps, stored for already-compressed types.
    expect(archive.length).toBeLessThan(binary.length + 20_000);
    expect(storedType('a/b.PNG')).toBe(true);
    expect(storedType('model.safetensors')).toBe(true);
    expect(storedType('notes.txt')).toBe(false);
    const tmp = mkdtempSync(join(tmpdir(), 'moonpie-zipstream-'));
    try {
      writeFileSync(join(tmp, 'a.zip'), archive);
      expect(execFileSync('unzip', ['-t', join(tmp, 'a.zip')]).toString()).toMatch(/No errors detected/);
      expect(execFileSync('unzip', ['-p', join(tmp, 'a.zip'), 'streamed.bin']).equals(binary)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a failing source ends the stream with an error, and one archive per caller at a time', async () => {
    const failing = zipStream([{ path: 'a.txt', data: async () => new Readable({ read() { this.destroy(new Error('disk gone')); } }) }]);
    await expect((async () => {
      for await (const _chunk of failing) void _chunk;
    })()).rejects.toThrow('disk gone');
    const slots = new ArchiveSlots();
    const release = slots.take('key:a');
    expect(release).not.toBeNull();
    expect(slots.take('key:a')).toBeNull();
    expect(slots.take('key:b')).not.toBeNull();
    release?.();
    release?.();
    expect(slots.take('key:a')).not.toBeNull();
  });

  it('round-trips files, directories and binary data', () => {
    const zip = new ZipWriter();
    const binary = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 31) % 256));
    zip.add({ path: 'dir/', data: Buffer.alloc(0) });
    zip.add({ path: 'dir/text.txt', data: Buffer.from('hello '.repeat(500)), mode: 0o755 });
    zip.add({ path: 'bin.dat', data: binary });
    zip.add({ path: 'empty', data: Buffer.alloc(0) });
    zip.add({ path: 'ünï/côdé.txt', data: Buffer.from('utf8 name') });
    const entries = readZip(zip.finish(), { maxEntries: 10, maxEntryBytes: 1e6 });
    expect(entries.map((entry) => [entry.path, entry.directory])).toEqual([['dir/', true], ['dir/text.txt', false], ['bin.dat', false], ['empty', false], ['ünï/côdé.txt', false]]);
    expect(entries[1]?.read().toString()).toBe('hello '.repeat(500));
    expect(entries[1]?.mode).toBe(0o755);
    expect(entries[2]?.read().equals(binary)).toBe(true);
    expect(entries[3]?.read().length).toBe(0);
    expect(entries.every((entry) => !entry.special)).toBe(true);
  });

  it('refuses archives that are not zips, have too many entries, or entries over the size limit', () => {
    expect(() => readZip(Buffer.from('not a zip at all, just text'), { maxEntries: 10, maxEntryBytes: 10 })).toThrow(ZipError);
    const zip = new ZipWriter();
    for (let i = 0; i < 5; i += 1) zip.add({ path: `f${i}`, data: Buffer.alloc(2000, 7) });
    const archive = zip.finish();
    expect(() => readZip(archive, { maxEntries: 4, maxEntryBytes: 1e6 })).toThrow(/5 entries/);
    const entries = readZip(archive, { maxEntries: 10, maxEntryBytes: 1000 });
    expect(() => entries[0]?.read()).toThrow(/limit/);
  });

  it('does not inflate past the declared size (a lying header)', () => {
    const zip = new ZipWriter();
    zip.add({ path: 'bomb', data: Buffer.alloc(200_000) });
    const archive = zip.finish();
    // Rewrite the uncompressed size in the central directory to a small number.
    const central = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    archive.writeUInt32LE(100, central + 24);
    const entries = readZip(archive, { maxEntries: 10, maxEntryBytes: 1e6 });
    expect(() => entries[0]?.read()).toThrow(ZipError);
  });

  it('refuses an entry whose real length differs from its declared size (stored and deflated)', () => {
    // Incompressible: the writer stores it. The directory then claims 100 bytes for 5000 stored ones.
    const stored = new ZipWriter();
    stored.add({ path: 'big', data: randomBytes(5000) });
    const lying = stored.finish();
    const central = lying.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(lying.readUInt16LE(central + 10)).toBe(0);
    lying.writeUInt32LE(100, central + 24);
    expect(() => readZip(lying, { maxEntries: 10, maxEntryBytes: 1000 })[0]?.read()).toThrow(/stored entry is 5000 bytes but says 100/);
    // Deflated data that inflates to less than declared.
    const deflated = new ZipWriter();
    deflated.add({ path: 'short', data: Buffer.alloc(200_000) });
    const short = deflated.finish();
    const dir = short.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(short.readUInt16LE(dir + 10)).toBe(8);
    short.writeUInt32LE(300_000, dir + 24);
    expect(() => readZip(short, { maxEntries: 10, maxEntryBytes: 1e6 })[0]?.read()).toThrow(/decompressed to 200000 bytes but says 300000/);
  });

  it('flags symbolic links so they are never extracted', () => {
    const zip = new ZipWriter();
    zip.add({ path: 'link', data: Buffer.from('/etc/passwd') });
    const archive = zip.finish();
    const central = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    archive.writeUInt32LE(((0o120777 << 16) >>> 0), central + 38);
    expect(readZip(archive, { maxEntries: 10, maxEntryBytes: 1e6 })[0]?.special).toBe(true);
  });
});

describe('clampOutputChars', () => {
  it('bounds what a caller may ask to keep, and ignores what is not a positive number', () => {
    expect(clampOutputChars(1e12, MAX_CLIENT_OUTPUT_CHARS)).toBe(2_000_000);
    expect(clampOutputChars(1e12, MAX_OUTPUT_CHARS)).toBe(50_000_000);
    expect(clampOutputChars(50_000_000, MAX_OUTPUT_CHARS)).toBe(50_000_000);
    expect(clampOutputChars(20, MAX_CLIENT_OUTPUT_CHARS)).toBe(1000);
    expect(clampOutputChars(12_345.6, MAX_CLIENT_OUTPUT_CHARS)).toBe(12_345);
    for (const odd of [undefined, null, 'x', '5000', -1, 0, Number.NaN, Number.POSITIVE_INFINITY]) expect(clampOutputChars(odd, MAX_CLIENT_OUTPUT_CHARS)).toBe(DEFAULT_OUTPUT_CHARS);
  });
});

describe('RunSlots', () => {
  it('caps agents per owner and on the whole server, and serves waiters in order', async () => {
    const slots = new RunSlots(() => ({ max: 3, perOwner: 2 }));
    const a1 = await slots.acquire('a');
    const a2 = await slots.acquire('a');
    const order: string[] = [];
    const a3 = slots.acquire('a').then((release) => (order.push('a3'), release));
    const b1 = await slots.acquire('b');
    const b2 = slots.acquire('b').then((release) => (order.push('b2'), release));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    expect([slots.running(), slots.running('a'), slots.running('b'), slots.waiting()]).toEqual([3, 2, 1, 2]);
    b1(); // the server has room again, but `a` is at its own cap: `b` goes first although it came later
    const releaseB2 = await b2;
    expect(order).toEqual(['b2']);
    a1();
    const releaseA3 = await a3;
    expect(order).toEqual(['b2', 'a3']);
    a1(); // releasing twice does nothing
    expect(slots.running()).toBe(3);
    for (const release of [a2, releaseA3, releaseB2]) release();
    expect([slots.running(), slots.waiting()]).toEqual([0, 0]);
  });

  it('removes a waiter that gives up', async () => {
    const slots = new RunSlots(() => ({ max: 1, perOwner: 1 }));
    const held = await slots.acquire('a');
    const controller = new AbortController();
    const waiting = slots.acquire('b', controller.signal);
    controller.abort();
    await expect(waiting).rejects.toThrow('cancelled');
    expect(slots.waiting()).toBe(0);
    held();
    (await slots.acquire('c'))();
  });
});

describe('contract schemas', () => {
  it('have safe defaults: no unsandboxed execution, no bypass, no host network', () => {
    const config = AgentsConfigSchema.parse({});
    expect(config.allow_unsandboxed).toBe(false);
    expect(config.sessions.max_mode).toBe('auto');
    expect(config.sessions.default_mode).toBe('ask');
    expect(config.sandbox.default_network).toBe('egress');
    expect(config.sandbox.allow_host_network).toBe(false);
    expect(config.expose_public_api).toBe(false);
  });

  it('validate requests', () => {
    expect(ProjectCreateSchema.safeParse({ name: 'x', template: 'blank', git: { url: 'https://example.com/a.git' } }).success).toBe(false);
    expect(ProjectCreateSchema.parse({ name: ' padded ' })).toMatchObject({ name: 'padded', description: '', shared_with: [] });
    expect(ProjectCreateSchema.safeParse({ name: '' }).success).toBe(false);
    expect(SessionCreateSchema.safeParse({ permission_mode: 'yolo' }).success).toBe(false);
    expect(FleetCreateSchema.safeParse({ project_id: 'p', prompts: ['a'] }).success).toBe(true);
    expect(FleetCreateSchema.safeParse({ project_id: 'p', project_per_task: {}, prompts: ['a'] }).success).toBe(false);
    expect(FleetCreateSchema.safeParse({ project_per_task: { template: 'blank' }, template: 't {{input}}', inputs: ['a'] }).success).toBe(true);
    expect(FleetCreateSchema.safeParse({ project_id: 'p', template: 't' }).success).toBe(false);
    // A fleet's clone branch follows the same rule as a project's.
    const branch = (value: string) => [
      FleetCreateSchema.safeParse({ project_per_task: { git: { url: 'https://example.com/r.git', branch: value } }, prompts: ['a'] }).success,
      ProjectCreateSchema.safeParse({ name: 'p', git: { url: 'https://example.com/r.git', branch: value } }).success,
    ];
    expect(branch('release/1.2')).toEqual([true, true]);
    expect(branch('main; rm -rf /')).toEqual([false, false]);
    expect(branch('x'.repeat(201))).toEqual([false, false]);
  });

  it('ship three templates, each with project instructions', () => {
    expect(TEMPLATES.map((template) => template.id)).toEqual(['blank', 'node-script', 'python-script']);
    for (const template of TEMPLATES) expect(Object.keys(template.files)).toContain('MOONPIE.md');
    expect(findTemplate('node-script')?.files['index.mjs']).toContain('greet');
  });
});
