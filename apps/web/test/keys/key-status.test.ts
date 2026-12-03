import { describe, expect, it } from 'vitest';
import { keyStatus } from '../../src/pages/keys/keyMeta';

describe('keyStatus', () => {
  const now = 1_800_000_000;
  it('treats a key stopped with the key that made it as disabled', () => {
    expect(keyStatus({ enabled: true, expires_at: null }, now)).toBe('active');
    expect(keyStatus({ enabled: true, expires_at: null, parent_active: true }, now)).toBe('active');
    expect(keyStatus({ enabled: true, expires_at: null, parent_active: false }, now)).toBe('disabled');
    expect(keyStatus({ enabled: false, expires_at: null }, now)).toBe('disabled');
    expect(keyStatus({ enabled: true, expires_at: now - 1, parent_active: false }, now)).toBe('expired');
    expect(keyStatus({ enabled: true, expires_at: now + 86_400 }, now)).toBe('expiring');
  });
});
