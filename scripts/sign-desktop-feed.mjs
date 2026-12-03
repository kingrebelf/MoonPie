#!/usr/bin/env node
// Signed desktop update feeds (SEC-16; docs/DESKTOP.md, "Signed update feeds").
//
//   node scripts/sign-desktop-feed.mjs --new-key <folder outside the repository>
//       Make an Ed25519 key pair: <folder>/moonpie-update-signing.pem (private, mode 0600) and
//       <folder>/moonpie-update-public.pem. Commit only the public one, as apps/desktop/build/update-public-key.pem
//       (or pass it to builds as MOONPIE_UPDATE_PUBLIC_KEY). Refuses a folder inside a git checkout.
//
//   node scripts/sign-desktop-feed.mjs --key <private key .pem> <release folder>
//       Write latest*.yml.sig (base64 Ed25519 signature of the file's exact bytes) next to every latest*.yml in the
//       folder, and check each one with the matching public key. Publish them with the rest (publish-desktop puts
//       a .sig right after its feed).
//
// The private key is read from the file you name and never printed, copied or logged.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const FEED = /^latest(?:-mac|-linux|-linux-arm64)?\.yml$/;

function insideGitCheckout(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return true;
    if (dirname(d) === d) return false;
  }
}

function newKey(dir) {
  const target = resolve(dir);
  if (insideGitCheckout(target)) throw new Error(`${target} is inside a git checkout: keep the private key outside any repository`);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const priv = join(target, 'moonpie-update-signing.pem');
  if (existsSync(priv)) throw new Error(`${priv} already exists; not replacing it`);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  const pub = join(target, 'moonpie-update-public.pem');
  writeFileSync(pub, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 });
  console.log(`private key: ${priv} (mode 0600; back it up offline, never commit it)`);
  console.log(`public key:  ${pub} (copy to apps/desktop/build/update-public-key.pem and commit)`);
}

function signFolder(keyFile, dir) {
  const privateKey = createPrivateKey(readFileSync(resolve(keyFile)));
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('the key is not an Ed25519 private key');
  const publicKey = createPublicKey(privateKey);
  const feeds = readdirSync(resolve(dir)).filter((n) => FEED.test(n));
  if (feeds.length === 0) throw new Error(`no latest*.yml in ${resolve(dir)}`);
  for (const name of feeds) {
    const data = readFileSync(join(resolve(dir), name));
    const sig = sign(null, data, privateKey);
    if (!verify(null, data, publicKey, sig)) throw new Error(`could not verify the signature just made for ${name}`);
    writeFileSync(join(resolve(dir), `${name}.sig`), `${sig.toString('base64')}\n`);
    console.log(`signed ${name} -> ${name}.sig`);
  }
}

const { values, positionals } = parseArgs({ options: { key: { type: 'string' }, 'new-key': { type: 'string' } }, allowPositionals: true });
try {
  if (values['new-key']) newKey(values['new-key']);
  else if (values.key && positionals[0]) signFolder(values.key, positionals[0]);
  else {
    console.error('usage: sign-desktop-feed.mjs --new-key <folder> | --key <private.pem> <release folder>');
    process.exit(2);
  }
} catch (err) {
  console.error(`sign-desktop-feed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
