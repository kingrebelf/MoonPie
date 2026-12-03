import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { decryptWithKey, encryptWithKey } from '../util/crypto.js';
import { writeFileAtomic } from '../util/misc.js';
import type { Paths } from './paths.js';

const NAME = /^[A-Za-z0-9._-]+$/;

/** Files under `secrets/` (0700) and the master key used to seal small values stored elsewhere (the DB). */
export class Secrets {
  private readonly masterKey: Buffer;

  constructor(private readonly paths: Paths) {
    this.masterKey = this.loadOrCreateMasterKey();
  }

  private loadOrCreateMasterKey(): Buffer {
    const file = join(this.paths.secrets, 'master.key');
    if (!existsSync(file)) writeFileAtomic(file, randomBytes(32), 0o600);
    chmodSync(file, 0o600);
    const key = readFileSync(file);
    if (key.length !== 32) throw new Error(`${file} must hold exactly 32 bytes; restore it from a backup or remove it to start fresh`);
    return key;
  }

  /** AES-256-GCM seal with the master key. */
  seal(plaintext: string): string {
    return encryptWithKey(this.masterKey, plaintext);
  }

  open(sealed: string): string {
    return decryptWithKey(this.masterKey, sealed);
  }

  /**
   * Keyed hash (HMAC-SHA256 under a key derived from the master key) of a short secret: one-time codes and backup
   * codes. A plain hash of a 6-digit code is reversed by trying a million values; this one needs the master key too.
   */
  mac(value: string): string {
    const key = createHmac('sha256', this.masterKey).update('moonpie-one-time-codes').digest();
    return createHmac('sha256', key).update(value).digest('hex');
  }

  private file(name: string): string {
    if (!NAME.test(name)) throw new Error(`invalid secret name: ${name}`);
    return join(this.paths.secrets, name);
  }

  has(name: string): boolean {
    const file = this.file(name);
    return existsSync(file) && statSync(file).size > 0;
  }

  /** Trimmed contents of `secrets/<name>`, or null when missing or empty. */
  read(name: string): string | null {
    const file = this.file(name);
    if (!existsSync(file)) return null;
    const value = readFileSync(file, 'utf8').trim();
    return value.length ? value : null;
  }

  write(name: string, value: string): void {
    writeFileAtomic(this.file(name), value, 0o600);
  }

  remove(name: string): void {
    const file = this.file(name);
    if (existsSync(file)) unlinkSync(file);
  }
}
