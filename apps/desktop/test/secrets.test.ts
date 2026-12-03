import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SecretStore, type SecretBackend } from '../src/main/secrets';

function fakeBackend(opts: { available?: boolean; name?: string; key?: string } = {}): SecretBackend & { key: string } {
  const b = {
    key: opts.key ?? 'k1',
    isAvailable: async () => opts.available ?? true,
    encrypt: async (plain: string) => Buffer.from(`${b.key}|${Buffer.from(plain).toString('hex')}`),
    decrypt: async (cipher: Buffer) => {
      const [k, hex] = cipher.toString().split('|');
      if (k !== b.key) throw new Error('wrong key');
      return Buffer.from(hex!, 'hex').toString();
    },
    name: () => opts.name ?? 'gnome_libsecret',
  };
  return b;
}

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mp-secrets-'));
  file = join(dir, 'secrets.json');
});
afterEach(() => rm(dir, { recursive: true, force: true }));
const raw = () => readFile(file, 'utf8').catch(() => null);

describe('SecretStore', () => {
  it('round-trips and survives a reload without plaintext on disk', async () => {
    const a = new SecretStore(file, fakeBackend());
    await a.load();
    expect(await a.set('server:x', 'mp_abcd1234_supersecretvalue')).toEqual({ persisted: true });
    expect(a.get('server:x')).toBe('mp_abcd1234_supersecretvalue');
    const text = (await raw())!;
    expect(text).not.toContain('supersecretvalue');
    expect(JSON.parse(text).v).toBe(1);
    const b = new SecretStore(file, fakeBackend());
    await b.load();
    expect(b.get('server:x')).toBe('mp_abcd1234_supersecretvalue');
    expect(b.has('server:x')).toBe(true);
    expect(b.status()).toEqual({ available: true, backend: 'gnome_libsecret', weak: false, persistent: true });
  });

  it('keeps secrets in memory only when no encryption exists', async () => {
    const s = new SecretStore(file, fakeBackend({ available: false }));
    await s.load();
    expect(await s.set('a', 'secret')).toEqual({ persisted: false });
    expect(s.get('a')).toBe('secret');
    expect(await raw()).toBeNull();
    expect(s.status()).toEqual({ available: false, backend: 'none', weak: false, persistent: false });
    const again = new SecretStore(file, fakeBackend({ available: false }));
    await again.load();
    expect(again.get('a')).toBeNull();
  });

  it('treats a throwing availability check as unavailable', async () => {
    const backend = fakeBackend();
    backend.isAvailable = async () => {
      throw new Error('no dbus');
    };
    const s = new SecretStore(file, backend);
    await s.load();
    expect(s.status().available).toBe(false);
  });

  it('does not persist with the weak backend until the user consents', async () => {
    let consent = false;
    const s = new SecretStore(file, fakeBackend({ name: 'basic_text' }), () => consent);
    await s.load();
    expect(s.status()).toMatchObject({ available: true, weak: true, persistent: false });
    expect((await s.set('ssh:h', 'pw')).persisted).toBe(false);
    expect(await raw()).toBeNull();
    consent = true;
    await s.applyPolicy();
    expect(s.status().persistent).toBe(true);
    expect(Object.keys(JSON.parse((await raw())!).items)).toEqual(['ssh:h']);
    expect((await raw())!).not.toContain('"pw"');
    consent = false;
    await s.applyPolicy();
    expect(JSON.parse((await raw())!).items).toEqual({});
    expect(s.get('ssh:h')).toBe('pw');
  });

  it('lists but cannot read an entry encrypted with another key', async () => {
    const a = new SecretStore(file, fakeBackend({ key: 'old' }));
    await a.load();
    await a.set('server:x', 'v');
    const b = new SecretStore(file, fakeBackend({ key: 'new' }));
    await b.load();
    expect(b.has('server:x')).toBe(true);
    expect(b.get('server:x')).toBeNull();
    expect(b.names()).toEqual(['server:x']);
  });

  it('deletes single entries and prefixes', async () => {
    const s = new SecretStore(file, fakeBackend());
    await s.load();
    await s.set('mcp:a:env:K', '1');
    await s.set('mcp:a:header:H', '2');
    await s.set('mcp:ab:env:K', '3');
    await s.set('server:x', '4');
    expect(await s.deletePrefix('mcp:a:')).toBe(2);
    expect(s.names()).toEqual(['mcp:ab:env:K', 'server:x']);
    await s.delete('server:x');
    await s.delete('missing');
    expect(s.has('server:x')).toBe(false);
    expect(Object.keys(JSON.parse((await raw())!).items)).toEqual(['mcp:ab:env:K']);
  });

  it('handles concurrent sets', async () => {
    const s = new SecretStore(file, fakeBackend());
    await Promise.all(Array.from({ length: 25 }, (_, i) => s.set(`k${i}`, `v${i}`)));
    const b = new SecretStore(file, fakeBackend());
    await b.load();
    for (let i = 0; i < 25; i++) expect(b.get(`k${i}`)).toBe(`v${i}`);
  });

  it('ignores a malformed file', async () => {
    await writeFile(file, '{"v":2,"items":"nope"}');
    const s = new SecretStore(file, fakeBackend());
    await s.load();
    expect(s.names()).toEqual([]);
  });
});
