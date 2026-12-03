/**
 * The age file format, v1 (https://age-encryption.org/v1), with X25519 recipients only, on node:crypto alone.
 *
 * Used to encrypt backup archives to public keys the owner chose (`backups.encrypt_to`): the server holds only the
 * `age1…` recipients, never an identity, so it can write encrypted archives but cannot read them back. The owner
 * decrypts with the standard `age -d -i key.txt` (or `moonpie-server backup-decrypt`). Files written here are plain
 * age files and the reader accepts files the `age` tool wrote to an X25519 recipient (scrypt/passphrase and SSH
 * recipients are not supported).
 */
import {
  createCipheriv, createDecipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
  timingSafeEqual, type KeyObject,
} from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

export const AGE_MAGIC = 'age-encryption.org/v1';
const X25519_INFO = 'age-encryption.org/v1/X25519';
const CHUNK = 64 * 1024;
const TAG = 16;
const MAX_HEADER = 64 * 1024;
const RECIPIENT_HRP = 'age';
const IDENTITY_HRP = 'age-secret-key-';

// DER prefixes that wrap a raw 32-byte X25519 key (RFC 8410).
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

// ---------------------------------------------------------------- bech32 (BIP 173, without the 90-character limit)

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i] as number;
  }
  return chk >>> 0;
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

function convertBits(data: ArrayLike<number>, from: number, to: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (let i = 0; i < data.length; i++) {
    acc = (acc << from) | (data[i] as number);
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & max);
  } else if (bits >= from || ((acc << (to - bits)) & max) !== 0) {
    throw new Error('bech32: bad padding');
  }
  return out;
}

export function bech32Encode(hrp: string, data: Uint8Array): string {
  const words = convertBits(data, 8, 5, true);
  const values = [...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0];
  const mod = polymod(values) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join('')}`;
}

export function bech32Decode(text: string): { hrp: string; data: Buffer } {
  if (text !== text.toLowerCase() && text !== text.toUpperCase()) throw new Error('bech32: mixed case');
  const lower = text.toLowerCase();
  const sep = lower.lastIndexOf('1');
  if (sep < 1 || sep + 7 > lower.length) throw new Error('bech32: no separator or checksum');
  const hrp = lower.slice(0, sep);
  const words: number[] = [];
  for (const c of lower.slice(sep + 1)) {
    const w = CHARSET.indexOf(c);
    if (w < 0) throw new Error('bech32: invalid character');
    words.push(w);
  }
  if (polymod([...hrpExpand(hrp), ...words]) !== 1) throw new Error('bech32: bad checksum');
  return { hrp, data: Buffer.from(convertBits(words.slice(0, -6), 5, 8, false)) };
}

// ---------------------------------------------------------------- keys

/** The 32-byte X25519 public key of an `age1…` recipient; throws a readable message when it is not one. */
export function parseRecipient(text: string): Buffer {
  let decoded;
  try {
    decoded = bech32Decode(text.trim());
  } catch (error) {
    throw new Error(`not an age recipient (age1…): ${(error as Error).message}`);
  }
  if (decoded.hrp !== RECIPIENT_HRP || decoded.data.length !== 32) throw new Error('not an age X25519 recipient (age1…)');
  return decoded.data;
}

/** Is `text` an `age1…` X25519 recipient? */
export function isAgeRecipient(text: string): boolean {
  try {
    parseRecipient(text);
    return true;
  } catch {
    return false;
  }
}

export interface AgeIdentity {
  secret: KeyObject;
  /** Raw public key, 32 bytes. */
  publicKey: Buffer;
}

function publicKeyObject(raw: Buffer): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

function rawPublic(key: KeyObject): Buffer {
  return Buffer.from((key.type === 'public' ? key : createPublicKey(key)).export({ format: 'der', type: 'spki' })).subarray(SPKI_PREFIX.length);
}

/** One `AGE-SECRET-KEY-1…` identity. */
export function parseIdentity(text: string): AgeIdentity {
  const decoded = bech32Decode(text.trim());
  if (decoded.hrp !== IDENTITY_HRP || decoded.data.length !== 32) throw new Error('not an age X25519 identity (AGE-SECRET-KEY-1…)');
  const secret = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, decoded.data]), format: 'der', type: 'pkcs8' });
  return { secret, publicKey: rawPublic(secret) };
}

/** The identities of an identity file as `age-keygen` writes it (comment lines start with `#`). */
export function parseIdentityFile(text: string): AgeIdentity[] {
  const out: AgeIdentity[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    out.push(parseIdentity(trimmed));
  }
  if (out.length === 0) throw new Error('the identity file holds no AGE-SECRET-KEY-1… line');
  return out;
}

/** The `age1…` recipient of an identity. */
export function recipientOf(identity: AgeIdentity): string {
  return bech32Encode(RECIPIENT_HRP, identity.publicKey);
}

/** A new identity, for tests and for an owner's own tooling: the server never calls this for itself. */
export function generateIdentity(): { identity: string; recipient: string } {
  const { privateKey } = generateKeyPairSync('x25519');
  const raw = Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' })).subarray(PKCS8_PREFIX.length);
  return { identity: bech32Encode(IDENTITY_HRP, raw).toUpperCase(), recipient: bech32Encode(RECIPIENT_HRP, rawPublic(privateKey)) };
}

// ---------------------------------------------------------------- primitives

const b64 = (data: Buffer): string => data.toString('base64').replace(/=+$/, '');

function unb64(text: string): Buffer {
  if (!/^[A-Za-z0-9+/]*$/.test(text)) throw new Error('age: bad base64 in header');
  const data = Buffer.from(text, 'base64');
  if (b64(data) !== text) throw new Error('age: non-canonical base64 in header');
  return data;
}

const hkdf = (ikm: Buffer, salt: Buffer, info: string): Buffer => Buffer.from(hkdfSync('sha256', ikm, salt, info, 32));

function seal(key: Buffer, nonce: Buffer, plain: Buffer): Buffer {
  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG });
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function open(key: Buffer, nonce: Buffer, sealed: Buffer): Buffer {
  if (sealed.length < TAG) throw new Error('age: chunk too short');
  const decipher = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG });
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG)), decipher.final()]);
}

function x25519(secret: KeyObject, publicRaw: Buffer): Buffer {
  const shared = diffieHellman({ privateKey: secret, publicKey: publicKeyObject(publicRaw) });
  if (shared.every((byte) => byte === 0)) throw new Error('age: low-order X25519 point');
  return shared;
}

function streamNonce(counter: bigint, last: boolean): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(counter, 3);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

function wrapLines(text: string): string {
  const lines: string[] = [];
  for (let i = 0; i < text.length; i += 64) lines.push(text.slice(i, i + 64));
  // The last line of a body is always shorter than 64 characters (empty when the body fills its lines exactly).
  if (text.length % 64 === 0) lines.push('');
  return lines.join('\n');
}

/** The header (with its MAC line) and the payload key for a new file encrypted to `recipients`. */
function buildHeader(recipients: readonly Buffer[]): { header: Buffer; fileKey: Buffer } {
  const fileKey = randomBytes(16);
  let text = `${AGE_MAGIC}\n`;
  for (const recipient of recipients) {
    const { privateKey, publicKey } = generateKeyPairSync('x25519');
    const share = rawPublic(publicKey);
    const shared = x25519(privateKey, recipient);
    const wrapKey = hkdf(shared, Buffer.concat([share, recipient]), X25519_INFO);
    const body = seal(wrapKey, Buffer.alloc(12), fileKey);
    text += `-> X25519 ${b64(share)}\n${wrapLines(b64(body))}\n`;
  }
  text += '---';
  const mac = createHmac('sha256', hkdf(fileKey, Buffer.alloc(0), 'header')).update(text).digest();
  return { header: Buffer.from(`${text} ${b64(mac)}\n`), fileKey };
}

// ---------------------------------------------------------------- encrypt

/**
 * A Transform that turns plaintext into an age file encrypted to every recipient (`age1…` strings or raw 32-byte
 * keys). At least one recipient is required.
 */
export class AgeEncryptStream extends Transform {
  private readonly header: Buffer;
  private readonly payloadKey: Buffer;
  private readonly nonce: Buffer;
  private started = false;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private counter = 0n;

  constructor(recipients: readonly (string | Buffer)[]) {
    super();
    if (recipients.length === 0) throw new Error('age: no recipients');
    const keys = recipients.map((r) => (typeof r === 'string' ? parseRecipient(r) : r));
    const { header, fileKey } = buildHeader(keys);
    this.header = header;
    this.nonce = randomBytes(16);
    this.payloadKey = hkdf(fileKey, this.nonce, 'payload');
  }

  private start(): void {
    if (this.started) return;
    this.started = true;
    this.push(Buffer.concat([this.header, this.nonce]));
  }

  private emitChunk(plain: Buffer, last: boolean): void {
    this.push(seal(this.payloadKey, streamNonce(this.counter, last), plain));
    this.counter += 1n;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    try {
      this.start();
      this.pending.push(chunk);
      this.pendingBytes += chunk.length;
      // A full chunk is written only once more data follows it: the last chunk carries a flag of its own.
      if (this.pendingBytes > CHUNK) {
        let all = Buffer.concat(this.pending);
        while (all.length > CHUNK) {
          this.emitChunk(all.subarray(0, CHUNK), false);
          all = all.subarray(CHUNK);
        }
        this.pending = [all];
        this.pendingBytes = all.length;
      }
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _flush(callback: TransformCallback): void {
    try {
      this.start();
      // Empty plaintext is one empty last chunk; otherwise the last chunk is never empty.
      this.emitChunk(Buffer.concat(this.pending), true);
      this.pending = [];
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }
}

/** Encrypt a whole buffer (tests, small files). */
export function ageEncrypt(plain: Buffer, recipients: readonly (string | Buffer)[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const enc = new AgeEncryptStream(recipients);
    const parts: Buffer[] = [];
    enc.on('data', (part: Buffer) => parts.push(part));
    enc.once('end', () => resolve(Buffer.concat(parts)));
    enc.once('error', reject);
    enc.end(plain);
  });
}

// ---------------------------------------------------------------- decrypt

/** Does this file start like an age file? (The first bytes of an archive are enough.) */
export function looksLikeAge(head: Buffer): boolean {
  const magic = Buffer.from(`${AGE_MAGIC}\n`);
  return head.length >= magic.length && head.subarray(0, magic.length).equals(magic);
}

interface Stanza {
  type: string;
  args: string[];
  body: Buffer;
}

/** Parse the header from the start of `data`; null while more bytes are needed. */
function parseHeader(data: Buffer): { stanzas: Stanza[]; macInput: string; mac: Buffer; end: number } | null {
  let pos = 0;
  const line = (): string | null => {
    const nl = data.indexOf(0x0a, pos);
    if (nl < 0) {
      if (data.length > MAX_HEADER) throw new Error('age: header too long');
      return null;
    }
    const text = data.subarray(pos, nl).toString('latin1');
    pos = nl + 1;
    return text;
  };
  const first = line();
  if (first === null) return null;
  if (first !== AGE_MAGIC) throw new Error('not an age file (or a newer age version)');
  const stanzas: Stanza[] = [];
  for (;;) {
    const start = pos;
    const next = line();
    if (next === null) return null;
    if (next.startsWith('--- ')) {
      return { stanzas, macInput: data.subarray(0, start + 3).toString('latin1'), mac: unb64(next.slice(4)), end: pos };
    }
    if (!next.startsWith('-> ')) throw new Error('age: malformed header');
    const [type, ...args] = next.slice(3).split(' ');
    if (!type) throw new Error('age: malformed stanza');
    const bodyLines: string[] = [];
    for (;;) {
      const bodyLine = line();
      if (bodyLine === null) return null;
      if (bodyLine.length > 64) throw new Error('age: malformed stanza body');
      bodyLines.push(bodyLine);
      if (bodyLine.length < 64) break;
    }
    stanzas.push({ type, args, body: unb64(bodyLines.join('')) });
  }
}

function unwrapFileKey(stanzas: Stanza[], identities: readonly AgeIdentity[]): Buffer {
  for (const stanza of stanzas) {
    if (stanza.type !== 'X25519') continue;
    if (stanza.args.length !== 1 || stanza.body.length !== 32) throw new Error('age: malformed X25519 stanza');
    const share = unb64(stanza.args[0] as string);
    if (share.length !== 32) throw new Error('age: malformed X25519 stanza');
    for (const identity of identities) {
      const wrapKey = hkdf(x25519(identity.secret, share), Buffer.concat([share, identity.publicKey]), X25519_INFO);
      try {
        return open(wrapKey, Buffer.alloc(12), stanza.body);
      } catch {
        // Not this identity.
      }
    }
  }
  if (stanzas.some((stanza) => stanza.type === 'scrypt')) throw new Error('this file was encrypted with a passphrase; use `age -d` to open it');
  throw new Error('no identity matches this file: it was encrypted to other recipients');
}

/** Decrypt an age file read as a stream; yields the plaintext chunk by chunk, verified. Throws on any damage. */
export async function* ageDecrypt(source: AsyncIterable<Buffer | string> | Iterable<Buffer | string>, identities: readonly AgeIdentity[]): AsyncGenerator<Buffer> {
  let buffer = Buffer.alloc(0);
  let payloadKey: Buffer | null = null;
  let counter = 0n;
  const sealedChunk = CHUNK + TAG;
  for await (const part of source) {
    buffer = Buffer.concat([buffer, typeof part === 'string' ? Buffer.from(part) : part]);
    if (!payloadKey) {
      const header = parseHeader(buffer);
      if (!header || buffer.length < header.end + 16) continue;
      const fileKey = unwrapFileKey(header.stanzas, identities);
      const mac = createHmac('sha256', hkdf(fileKey, Buffer.alloc(0), 'header')).update(header.macInput, 'latin1').digest();
      if (mac.length !== header.mac.length || !timingSafeEqual(mac, header.mac)) throw new Error('age: header MAC does not match (damaged or altered file)');
      payloadKey = hkdf(fileKey, buffer.subarray(header.end, header.end + 16), 'payload');
      buffer = buffer.subarray(header.end + 16);
    }
    // Hold back the final chunk: only the end of the stream says which one is last.
    while (buffer.length > sealedChunk) {
      yield open(payloadKey, streamNonce(counter, false), buffer.subarray(0, sealedChunk));
      counter += 1n;
      buffer = buffer.subarray(sealedChunk);
    }
  }
  if (!payloadKey) throw new Error('age: file is truncated (no complete header)');
  if (buffer.length < TAG) throw new Error('age: file is truncated');
  const last = open(payloadKey, streamNonce(counter, true), buffer);
  if (last.length === 0 && counter > 0n) throw new Error('age: empty last chunk');
  yield last;
}

/** Decrypt a whole buffer (tests, small files). */
export async function ageDecryptBuffer(data: Buffer, identities: readonly AgeIdentity[]): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of ageDecrypt([data], identities)) parts.push(part);
  return Buffer.concat(parts);
}
