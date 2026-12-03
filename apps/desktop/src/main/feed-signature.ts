/**
 * Signed update feeds (SEC-16). The build machine signs each `latest*.yml` with an Ed25519 private key that never
 * leaves it (`scripts/sign-desktop-feed.mjs`) and publishes the detached signature next to it as
 * `latest*.yml.sig` (base64 of the 64-byte signature). The app carries the public key (build-info.ts, set at build
 * time from MOONPIE_UPDATE_PUBLIC_KEY or apps/desktop/build/update-public-key.pem) and, before it downloads an update,
 * checks that:
 *
 *   1. the signature over the feed's bytes is valid for one of its keys, and
 *   2. what electron-updater read (version, every file's url and sha512) is what that signed feed says.
 *
 * electron-updater then checks the downloaded installer against that sha512, so the installer is covered by the
 * signature too. Kept free of Electron so it can be unit-tested.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * The public keys in `text`: PEM blocks (`-----BEGIN PUBLIC KEY-----`) and/or base64 of raw 32-byte Ed25519 keys,
 * separated by commas, spaces or new lines. Several keys allow a key change (sign with the new one while the old one
 * is still trusted). Anything that is not an Ed25519 public key is ignored; an empty result means "no key".
 */
export function parseUpdateKeys(text: string | null | undefined): KeyObject[] {
  if (!text || !text.trim()) return [];
  const keys: KeyObject[] = [];
  const pems = text.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? [];
  for (const pem of pems) {
    try {
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType === 'ed25519') keys.push(key);
    } catch {
      /* not a key */
    }
  }
  const rest = text.replace(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g, ' ');
  for (const word of rest.split(/[\s,]+/).filter(Boolean)) {
    const raw = Buffer.from(word, 'base64');
    if (raw.length !== 32) continue;
    try {
      keys.push(createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' }));
    } catch {
      /* not a key */
    }
  }
  return keys;
}

/** Is `signature` (base64 text of a .sig file) a valid Ed25519 signature of `feed`'s exact bytes for one of `keys`? */
export function verifyFeedSignature(feed: string | Buffer, signature: string, keys: KeyObject[]): boolean {
  const sig = Buffer.from(signature.trim(), 'base64');
  if (sig.length !== 64 || keys.length === 0) return false;
  const data = typeof feed === 'string' ? Buffer.from(feed, 'utf8') : feed;
  return keys.some((key) => {
    try {
      return verify(null, data, key, sig);
    } catch {
      return false;
    }
  });
}

export interface FeedFiles {
  version: string | null;
  files: { url: string; sha512: string }[];
  path: string | null;
  sha512: string | null;
}

/** Version, files with their sha512, and the top-level path/sha512 of a latest*.yml (electron-builder's flat layout). */
export function feedFiles(text: string): FeedFiles {
  const unquote = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, '$2');
  const out: FeedFiles = { version: null, files: [], path: null, sha512: null };
  let current: { url: string; sha512: string } | null = null;
  for (const line of text.split(/\r?\n/)) {
    let m: RegExpExecArray | null;
    if ((m = /^version:\s*(.+)$/.exec(line))) out.version = unquote(m[1]!);
    else if ((m = /^path:\s*(.+)$/.exec(line))) out.path = unquote(m[1]!);
    else if ((m = /^sha512:\s*(.+)$/.exec(line))) out.sha512 = unquote(m[1]!);
    else if ((m = /^\s*-\s*url:\s*(.+)$/.exec(line))) {
      current = { url: unquote(m[1]!), sha512: '' };
      out.files.push(current);
    } else if ((m = /^\s+sha512:\s*(.+)$/.exec(line)) && current) current.sha512 = unquote(m[1]!);
    else if (/^\S/.test(line)) current = null;
  }
  return out;
}

/** What electron-updater read from a feed (the parts of its UpdateInfo that decide what is downloaded). */
export interface OfferedUpdate {
  version: string;
  files?: { url: string; sha512?: string }[];
  path?: string;
  sha512?: string;
}

/** Null when `offered` is exactly what the signed feed says; otherwise why not. */
export function offeredMatchesSigned(signedText: string, offered: OfferedUpdate): string | null {
  const signed = feedFiles(signedText);
  if (signed.version !== offered.version) return `the signed feed is for ${signed.version ?? 'no version'}, the update offered is ${offered.version}`;
  const files = offered.files ?? [];
  if (files.length === 0 && !offered.path) return 'the update names no file';
  for (const f of files) {
    const hit = signed.files.find((s) => s.url === f.url);
    if (!hit || !f.sha512 || hit.sha512 !== f.sha512) return `${f.url} is not in the signed feed with that checksum`;
  }
  if (offered.path && offered.sha512) {
    const hit = signed.files.find((s) => s.url === offered.path) ?? (signed.path === offered.path ? { sha512: signed.sha512 ?? '' } : null);
    if (!hit || hit.sha512 !== offered.sha512) return `${offered.path} is not in the signed feed with that checksum`;
  }
  return null;
}

export type FetchFeedText = (url: string) => Promise<{ status: number; text: string }>;

export type FeedVerdict =
  | { ok: true }
  /** `missing`: no .sig was published for this feed. */
  | { ok: false; missing: boolean; reason: string };

/**
 * Fetch `ymlUrl` and `ymlUrl + '.sig'`, check the signature with `keys`, then check that `offered` is what the signed
 * feed says. Network errors and anything unexpected are a failure, never a pass.
 */
export async function verifyOfferedUpdate(ymlUrl: string, offered: OfferedUpdate, keys: KeyObject[], fetchText: FetchFeedText): Promise<FeedVerdict> {
  if (keys.length === 0) return { ok: false, missing: false, reason: 'this build has no update signing key' };
  try {
    const sig = await fetchText(`${ymlUrl}.sig`);
    if (sig.status === 404) return { ok: false, missing: true, reason: `the update feed is not signed (${ymlUrl}.sig is missing)` };
    if (sig.status < 200 || sig.status >= 300) return { ok: false, missing: false, reason: `${ymlUrl}.sig answered HTTP ${sig.status}` };
    const yml = await fetchText(ymlUrl);
    if (yml.status < 200 || yml.status >= 300) return { ok: false, missing: false, reason: `${ymlUrl} answered HTTP ${yml.status}` };
    if (!verifyFeedSignature(yml.text, sig.text, keys)) return { ok: false, missing: false, reason: 'the update feed signature is not valid for this app\'s key: the feed was changed, or signed with another key' };
    const mismatch = offeredMatchesSigned(yml.text, offered);
    if (mismatch) return { ok: false, missing: false, reason: `the update does not match its signed feed: ${mismatch}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, missing: false, reason: `the feed signature could not be checked: ${(err as Error).message.split('\n')[0]}` };
  }
}
