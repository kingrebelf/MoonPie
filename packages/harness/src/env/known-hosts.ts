import { createHash, createHmac } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';

export interface KnownHostEntry {
  /** Raw host patterns field (comma separated or hashed `|1|salt|hash`). */
  hosts: string;
  keyType: string;
  keyBase64: string;
  marker?: '@revoked' | '@cert-authority';
}

export type HostKeyStatus = 'match' | 'unknown' | 'changed' | 'revoked';

export interface HostKeyInfo {
  host: string;
  port: number;
  keyType: string;
  /** `SHA256:...` fingerprint as printed by OpenSSH. */
  fingerprint: string;
  keyBase64: string;
  status: Exclude<HostKeyStatus, 'match'>;
}

export function parseKnownHosts(content: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    let marker: KnownHostEntry['marker'];
    if (parts[0] === '@revoked' || parts[0] === '@cert-authority') marker = parts.shift() as KnownHostEntry['marker'];
    if (parts.length < 3) continue;
    entries.push({ hosts: parts[0]!, keyType: parts[1]!, keyBase64: parts[2]!, marker });
  }
  return entries;
}

export function knownHostName(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

function hostMatches(hostsField: string, name: string): boolean {
  if (hostsField.startsWith('|1|')) {
    const [, , salt, hash] = hostsField.split('|');
    if (!salt || !hash) return false;
    const mac = createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64');
    return mac === hash;
  }
  let matched = false;
  for (const pattern of hostsField.split(',')) {
    if (!pattern) continue;
    const negated = pattern.startsWith('!');
    const p = negated ? pattern.slice(1) : pattern;
    const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
    if (re.test(name)) {
      if (negated) return false;
      matched = true;
    }
  }
  return matched;
}

/** Key type name embedded in an SSH public key blob. */
export function keyTypeOf(key: Buffer): string {
  if (key.length < 4) return 'unknown';
  const len = key.readUInt32BE(0);
  if (len <= 0 || len > 64 || 4 + len > key.length) return 'unknown';
  return key.subarray(4, 4 + len).toString('ascii');
}

export function fingerprintOf(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export function checkHostKey(entries: KnownHostEntry[], host: string, port: number, key: Buffer): HostKeyStatus {
  const name = knownHostName(host, port);
  const keyType = keyTypeOf(key);
  const b64 = key.toString('base64');
  const relevant = entries.filter((e) => e.marker !== '@cert-authority' && hostMatches(e.hosts, name));
  if (relevant.some((e) => e.marker === '@revoked' && e.keyBase64 === b64)) return 'revoked';
  const normal = relevant.filter((e) => !e.marker);
  if (normal.some((e) => e.keyType === keyType && e.keyBase64 === b64)) return 'match';
  // Any other key on record for this host means the presented key is not the one we trusted.
  if (normal.length > 0) return 'changed';
  return 'unknown';
}

/** Key types on record for a host, used to pin host-key algorithm negotiation. */
export function knownKeyTypes(entries: KnownHostEntry[], host: string, port: number): string[] {
  const name = knownHostName(host, port);
  return [...new Set(entries.filter((e) => !e.marker && hostMatches(e.hosts, name)).map((e) => e.keyType))];
}

export async function loadKnownHosts(paths: string[]): Promise<KnownHostEntry[]> {
  const all: KnownHostEntry[] = [];
  for (const p of paths) {
    try {
      all.push(...parseKnownHosts(await fs.readFile(p, 'utf8')));
    } catch {
      // missing file is fine
    }
  }
  return all;
}

export async function appendKnownHost(path: string, host: string, port: number, key: Buffer): Promise<void> {
  await fs.mkdir(nodePath.dirname(path), { recursive: true });
  let prefix = '';
  try {
    const existing = await fs.readFile(path, 'utf8');
    if (existing.length > 0 && !existing.endsWith('\n')) prefix = '\n';
  } catch {
    // new file
  }
  await fs.appendFile(path, `${prefix}${knownHostName(host, port)} ${keyTypeOf(key)} ${key.toString('base64')}\n`, { mode: 0o600 });
}
