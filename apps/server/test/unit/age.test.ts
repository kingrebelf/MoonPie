import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AgeEncryptStream, ageDecrypt, ageDecryptBuffer, ageEncrypt, bech32Decode, bech32Encode, generateIdentity, isAgeRecipient, looksLikeAge, parseIdentity,
  parseIdentityFile, parseRecipient, recipientOf,
} from '../../src/util/age.js';

/**
 * Known-answer vector made with the official `age` v1.2.1 (`age-keygen`, then `age -e -r <recipient>`). THROWAWAY
 * TEST KEY: generated for this test only, it protects nothing.
 */
const KAT_IDENTITY = 'AGE-SECRET-KEY-1GQD5FW4SJFXCAE2TC2XKG0D2DWJR9DF7M3LN3QKUE5W96TELWDZS65DL7C';
const KAT_RECIPIENT = 'age1d7r58vvsajgq74f6sfzup3ruhz4mz6dz4wravfcp70euj67s7guqpmqcku';
const KAT_PLAINTEXT = 'Moon-Pie age test vector\n';
const KAT_CIPHERTEXT =
  'YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBFQVkvUHl0NndGY3N5djRCMEFuSmdTckk4bHVFZmVwWGg4TVFOODUremtzCkRhT2Y3YUlBVmt1TS96dko4SEVZNlV3c2RXeXRNTXR0TWdoSlJUV2VmYWcKLS0tIGVENXJpWUt6SFJ2YnBtZndjZm0wU3JZQngxelRYVjJYTlBINTF2UkdJZ1kKXL3Hu7GyLWlgNUn5RGp0ERMD+VML/xG6mCJSKmEqt94Fs4NoxoMmIRvpRPAeFrhYA+pVHNcG8zcL';

async function streamEncrypt(plain: Buffer, recipients: string[], pieces = 7): Promise<Buffer> {
  const enc = new AgeEncryptStream(recipients);
  const parts: Buffer[] = [];
  enc.on('data', (part: Buffer) => parts.push(part));
  const done = new Promise<void>((resolve, reject) => {
    enc.once('end', resolve);
    enc.once('error', reject);
  });
  // Uneven writes, so chunk boundaries never line up with writes.
  const step = Math.max(1, Math.ceil(plain.length / pieces));
  for (let i = 0; i < plain.length; i += step) enc.write(plain.subarray(i, i + step));
  enc.end();
  await done;
  return Buffer.concat(parts);
}

describe('age (X25519)', () => {
  it('reads a file the official age tool wrote', async () => {
    const identity = parseIdentity(KAT_IDENTITY);
    expect(recipientOf(identity)).toBe(KAT_RECIPIENT);
    const plain = await ageDecryptBuffer(Buffer.from(KAT_CIPHERTEXT, 'base64'), [identity]);
    expect(plain.toString()).toBe(KAT_PLAINTEXT);
  });

  it('refuses a tampered file and a wrong identity', async () => {
    const data = Buffer.from(KAT_CIPHERTEXT, 'base64');
    const flipped = Buffer.from(data);
    flipped[flipped.length - 3] = (flipped[flipped.length - 3] as number) ^ 1;
    await expect(ageDecryptBuffer(flipped, [parseIdentity(KAT_IDENTITY)])).rejects.toThrow();
    const header = Buffer.from(data);
    header[40] = (header[40] as number) ^ 1;
    await expect(ageDecryptBuffer(header, [parseIdentity(KAT_IDENTITY)])).rejects.toThrow();
    await expect(ageDecryptBuffer(data, [parseIdentity(generateIdentity().identity)])).rejects.toThrow(/no identity matches/);
    await expect(ageDecryptBuffer(data.subarray(0, data.length - 20), [parseIdentity(KAT_IDENTITY)])).rejects.toThrow();
  });

  it.each([0, 1, 65535, 65536, 65537, 131072, 200_000])('round-trips %i bytes, streamed and whole', async (size) => {
    const { identity, recipient } = generateIdentity();
    const plain = randomBytes(size);
    const whole = await ageEncrypt(plain, [recipient]);
    expect(looksLikeAge(whole)).toBe(true);
    expect((await ageDecryptBuffer(whole, [parseIdentity(identity)])).equals(plain)).toBe(true);
    const streamed = await streamEncrypt(plain, [recipient]);
    // Decrypt from many small reads as well.
    const pieces = (async function* () {
      for (let i = 0; i < streamed.length; i += 1000) yield streamed.subarray(i, i + 1000);
    })();
    const parts: Buffer[] = [];
    for await (const part of ageDecrypt(pieces, [parseIdentity(identity)])) parts.push(part);
    expect(Buffer.concat(parts).equals(plain)).toBe(true);
    // Header + 16-byte nonce + chunks of at most 64 KiB, each with a 16-byte tag; empty input is one empty chunk.
    const chunks = Math.max(1, Math.ceil(size / 65536));
    expect(whole.length - streamed.length).toBe(0);
    expect(whole.length).toBeGreaterThan(size + chunks * 16 + 16);
  });

  it('encrypts to several recipients, each can open it', async () => {
    const a = generateIdentity();
    const b = generateIdentity();
    const data = await ageEncrypt(Buffer.from('two keys'), [a.recipient, b.recipient]);
    expect((await ageDecryptBuffer(data, [parseIdentity(b.identity)])).toString()).toBe('two keys');
    expect((await ageDecryptBuffer(data, parseIdentityFile(`# created: now\n# public key: ${a.recipient}\n${a.identity}\n`))).toString()).toBe('two keys');
  });

  it('parses recipients and bech32', () => {
    expect(isAgeRecipient(KAT_RECIPIENT)).toBe(true);
    expect(isAgeRecipient(KAT_RECIPIENT.toUpperCase())).toBe(true);
    expect(isAgeRecipient(`${KAT_RECIPIENT.slice(0, -1)}q`)).toBe(false);
    expect(isAgeRecipient(KAT_IDENTITY)).toBe(false);
    expect(isAgeRecipient('ssh-ed25519 AAAA')).toBe(false);
    expect(parseRecipient(KAT_RECIPIENT)).toHaveLength(32);
    const data = randomBytes(32);
    expect(bech32Decode(bech32Encode('age', data)).data.equals(data)).toBe(true);
    expect(() => new AgeEncryptStream([])).toThrow();
  });
});
