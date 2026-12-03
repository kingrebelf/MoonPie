import { describe, expect, it } from 'vitest';
import { ROLE_SCOPES, clampPriority, scopesAllow } from '@moonpie/shared';
import { KeyStore, formatKey, hashKey } from '../../src/auth/keys.js';
import { scrubDetail } from '../../src/auth/audit.js';
import { Database } from '../../src/db/database.js';
import { constantTimeEqual, decryptWithKey, encryptWithKey, hashPassword, sha256Hex, verifyPassword } from '../../src/util/crypto.js';
import { randomBytes } from 'node:crypto';

function store(): { db: Database; keys: KeyStore } {
  const db = new Database(':memory:');
  db.migrate();
  return { db, keys: new KeyStore(db) };
}

describe('API key hashing and verification', () => {
  it('creates mp_<id8>_<secret> keys and stores only the sha256', () => {
    const { db, keys } = store();
    const { key, api_key: apiKey } = keys.create({ name: 'a', scopes: ['llm'] }, 'system');
    expect(key).toMatch(/^mp_[0-9a-z]{8}_[A-Za-z0-9_-]{43}$/);
    expect(apiKey.id).toBe(key.slice(3, 11));
    expect(apiKey.prefix).toBe(`mp_${apiKey.id}`);
    expect(apiKey.last_four).toBe(key.slice(-4));
    const row = db.get<{ key_hash: string }>('SELECT key_hash FROM api_keys WHERE id = ?', apiKey.id);
    expect(row?.key_hash).toBe(sha256Hex(key));
    // Nothing in the table contains the plaintext.
    const dump = JSON.stringify(db.all('SELECT * FROM api_keys'));
    expect(dump).not.toContain(key);
    expect(dump).not.toContain(key.slice(12));
    expect(JSON.stringify(apiKey)).not.toContain(key.slice(12));
  });

  it('verifies the right key and rejects wrong, disabled and expired keys', () => {
    const { keys } = store();
    const { key, api_key: apiKey } = keys.create({ name: 'a', scopes: ['llm'] }, null);
    expect(keys.verify(key)).toMatchObject({ ok: true, key: { id: apiKey.id } });
    expect(keys.verify(`${key}x`)).toEqual({ ok: false, reason: 'unknown', keyId: null });
    expect(keys.verify(formatKey(apiKey.id, 'wrong-secret'))).toEqual({ ok: false, reason: 'unknown', keyId: null });
    keys.update(apiKey.id, { enabled: false });
    expect(keys.verify(key)).toEqual({ ok: false, reason: 'disabled', keyId: apiKey.id });
    keys.update(apiKey.id, { enabled: true, expires_at: Date.now() / 1000 - 1 });
    expect(keys.verify(key)).toEqual({ ok: false, reason: 'expired', keyId: apiKey.id });
    keys.update(apiKey.id, { expires_at: Date.now() / 1000 + 3600 });
    expect(keys.verify(key).ok).toBe(true);
  });

  it('rotates: same id and settings, new secret, old key dead', () => {
    const { keys } = store();
    const { key, api_key: apiKey } = keys.create({ name: 'a', scopes: ['llm', 'images'], rpm: 7 }, null);
    const rotated = keys.rotate(apiKey.id);
    expect(rotated.key).not.toBe(key);
    expect(rotated.api_key).toMatchObject({ id: apiKey.id, rpm: 7, scopes: ['llm', 'images'] });
    expect(keys.verify(key).ok).toBe(false);
    expect(keys.verify(rotated.key).ok).toBe(true);
  });

  it('rejects an ip_allow entry that is not a CIDR', () => {
    const { keys } = store();
    expect(() => keys.create({ name: 'a', scopes: ['llm'], ip_allow: ['not-an-ip'] }, null)).toThrow(/not an IPv4 or IPv6/);
  });

  it('imports legacy keys by hash, flags them, and is idempotent', () => {
    const { db, keys } = store();
    const items = [
      { plaintext: 'strata_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', scopes: ['llm' as const, 'decisions' as const], name: 'Strata extra' },
      { plaintext: 'flux_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', scopes: ['images' as const], name: 'Images' },
      { plaintext: 'a'.repeat(64), scopes: ['admin' as const], name: 'Old primary' },
    ];
    const first = keys.importLegacy(items);
    expect(first.imported.map((entry) => entry.name)).toEqual(['Strata extra', 'Images', 'Old primary']);
    expect(keys.importLegacy(items)).toEqual({ imported: [], skipped: ['Strata extra', 'Images', 'Old primary'] });
    const found = keys.verify(items[0]!.plaintext);
    expect(found).toMatchObject({ ok: true, key: { legacy: true, prefix: 'strata_', scopes: ['llm', 'decisions'] } });
    expect(keys.verify(items[2]!.plaintext)).toMatchObject({ ok: true, key: { prefix: 'legacy' } });
    const dump = JSON.stringify(db.all('SELECT * FROM api_keys'));
    for (const item of items) expect(dump).not.toContain(item.plaintext);
    // Rotating a legacy key turns it into a normal Moon-Pie key.
    const rotated = keys.rotate(first.imported[0]!.id);
    expect(rotated.api_key.legacy).toBe(false);
    expect(keys.verify(items[0]!.plaintext).ok).toBe(false);
  });

  it('hashKey is sha256 and comparisons are constant-time helpers', () => {
    expect(hashKey('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(constantTimeEqual('same', 'same')).toBe(true);
    expect(constantTimeEqual('same', 'other')).toBe(false);
    expect(constantTimeEqual('short', 'a much longer string')).toBe(false);
  });
});

describe('scopes and priority', () => {
  it('admin implies every scope; others are exact', () => {
    expect(scopesAllow(['admin'], 'video')).toBe(true);
    expect(scopesAllow(['llm'], 'llm')).toBe(true);
    expect(scopesAllow(['llm'], 'decisions')).toBe(false);
    expect(scopesAllow([], 'llm')).toBe(false);
  });

  it('roles map to scopes: owner all, operator no admin, viewer monitor only', () => {
    expect(scopesAllow(ROLE_SCOPES.owner, 'admin')).toBe(true);
    expect(scopesAllow(ROLE_SCOPES.operator, 'admin')).toBe(false);
    expect(scopesAllow(ROLE_SCOPES.operator, 'keys:manage')).toBe(true);
    expect(ROLE_SCOPES.viewer).toEqual(['monitor:read']);
  });

  it('a request may lower its class but never raise it above the key', () => {
    expect(clampPriority('batch', 'standard')).toBe('batch');
    expect(clampPriority('interactive', 'standard')).toBe('standard');
    expect(clampPriority('interactive', 'interactive')).toBe('interactive');
    expect(clampPriority('standard', 'batch')).toBe('batch');
  });
});

describe('passwords and sealing', () => {
  it('scrypt hashes verify and differ per salt', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse battery', a)).toBe(true);
    expect(await verifyPassword('wrong', a)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });

  it('AES-256-GCM round-trips and detects tampering', () => {
    const key = randomBytes(32);
    const sealed = encryptWithKey(key, 'secret value');
    expect(sealed).not.toContain('secret value');
    expect(decryptWithKey(key, sealed)).toBe('secret value');
    const parts = sealed.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => decryptWithKey(key, parts.join('.'))).toThrow();
    expect(() => decryptWithKey(randomBytes(32), sealed)).toThrow();
  });

  it('audit detail drops credential-looking fields', () => {
    expect(scrubDetail({ name: 'x', password: 'p', nested: { api_key: 'k', token: 't', ok: 1 }, list: [{ secret: 's' }] })).toEqual({
      name: 'x',
      password: '[redacted]',
      nested: { api_key: '[redacted]', token: '[redacted]', ok: 1 },
      list: [{ secret: '[redacted]' }],
    });
  });
});
