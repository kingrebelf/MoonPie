#!/usr/bin/env node
// Bring the update feeds (latest*.yml) and blockmaps of a release folder back in line with the files after they were
// changed outside electron-builder, e.g. Authenticode-signed by SignPath after the build (docs/CODE-SIGNING.md).
//
//   node scripts/rehash-desktop-feed.mjs <release folder>           rewrite sha512 + size, rebuild *.blockmap
//   node scripts/rehash-desktop-feed.mjs --check <release folder>   only check; exit 1 when a feed is stale
//
// Why: electron-builder hashes each installer into latest.yml (and writes <installer>.blockmap) right after it builds
// and (when it holds the certificate itself) signs it. Signing afterwards appends a signature to the .exe, so its
// sha512 and size change: electron-updater would reject every download ("sha512 checksum mismatch") and a stale
// blockmap makes differential updates fall back to a full download. This script recomputes both from the files as
// they are now. Nothing else in the feed changes (version, releaseDate, file order, formatting).
//
// Run it BEFORE scripts/sign-desktop-feed.mjs: an Ed25519 feed signature (latest*.yml.sig) covers the exact feed
// bytes, so a .sig older than the rehash is refused here (delete it and sign again afterwards).
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const FEED = /^latest(?:-mac|-linux|-linux-arm64)?\.yml$/;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function sha512(file) {
  return new Promise((done, fail) => {
    const hash = createHash('sha512');
    createReadStream(file).on('data', (c) => hash.update(c)).on('error', fail).on('end', () => done(hash.digest('base64')));
  });
}

/** electron-builder's own blockmap writer (app-builder-lib), so the output is byte-for-byte what a build writes. */
function blockMapBuilder() {
  const req = createRequire(join(repoRoot, 'apps', 'desktop', 'package.json'));
  return req('app-builder-lib/out/targets/blockmap/blockmap').buildBlockMap;
}

const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2');

/**
 * Rewrite one feed's text from `facts` (file name -> { sha512, size }). Handles electron-builder's flat layout:
 *   version: 1.2.3 / files: / "  - url: X" / "    sha512: …" / "    size: …" / path: X / sha512: … / releaseDate: …
 * Returns the new text and the file names the feed refers to.
 */
export function rewriteFeed(text, facts) {
  const lines = text.split('\n');
  const named = new Set();
  let current = null; // url of the files entry being read
  let topPath = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = /^(\s*-\s+url:\s*)(.+)$/.exec(line))) {
      current = unquote(m[2]);
      named.add(current);
    } else if ((m = /^(\s+sha512:\s*)(.+)$/.exec(line)) && current) {
      if (facts.has(current)) lines[i] = `${m[1]}${facts.get(current).sha512}`;
    } else if ((m = /^(\s+size:\s*)(\d+)\s*$/.exec(line)) && current) {
      if (facts.has(current)) lines[i] = `${m[1]}${facts.get(current).size}`;
    } else if ((m = /^path:\s*(.+)$/.exec(line))) {
      current = null;
      topPath = unquote(m[1]);
      named.add(topPath);
    } else if ((m = /^sha512:\s*(.+)$/.exec(line))) {
      current = null;
      if (topPath && facts.has(topPath)) lines[i] = `sha512: ${facts.get(topPath).sha512}`;
    } else if (/^\S/.test(line)) {
      current = null;
    }
  }
  return { text: lines.join('\n'), named: [...named] };
}

export async function rehashFolder(dir, { check = false, log = console.log } = {}) {
  const folder = resolve(dir);
  const feeds = readdirSync(folder).filter((n) => FEED.test(n)).sort();
  if (feeds.length === 0) throw new Error(`no latest*.yml in ${folder}`);
  const stale = [];
  for (const feed of feeds) {
    const feedPath = join(folder, feed);
    const before = readFileSync(feedPath, 'utf8');
    const { named } = rewriteFeed(before, new Map());
    const facts = new Map();
    for (const name of named) {
      const file = join(folder, name);
      if (!existsSync(file)) throw new Error(`${feed} names ${name}, which is not in ${folder}`);
      facts.set(name, { sha512: await sha512(file), size: statSync(file).size });
    }
    const { text: after } = rewriteFeed(before, facts);
    const changed = after !== before;
    // Blockmaps of the files this feed names: rebuilt when they no longer describe the file.
    const blockmaps = [];
    for (const name of named) {
      if (!existsSync(join(folder, `${name}.blockmap`))) continue;
      blockmaps.push(name);
    }
    if (check) {
      if (changed) stale.push(feed);
      log(`${changed ? 'STALE' : 'ok   '} ${feed}`);
      continue;
    }
    if (changed && existsSync(`${feedPath}.sig`)) {
      throw new Error(`${feed}.sig was made before this rehash and would no longer verify: delete it, rerun, then sign again (scripts/sign-desktop-feed.mjs)`);
    }
    if (changed) {
      writeFileSync(feedPath, after);
      log(`rehashed ${feed}`);
    } else {
      log(`${feed} already matches its files`);
    }
    if (changed && blockmaps.length) {
      const build = blockMapBuilder();
      for (const name of blockmaps) {
        const info = await build(join(folder, name), 'gzip', join(folder, `${name}.blockmap`));
        if (info.sha512 !== facts.get(name).sha512 || info.size !== facts.get(name).size) {
          throw new Error(`blockmap of ${name} disagrees with its sha512/size (the file changed while it was read?)`);
        }
        log(`rebuilt ${name}.blockmap`);
      }
    }
  }
  return { stale };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ options: { check: { type: 'boolean', default: false } }, allowPositionals: true });
  if (positionals.length !== 1) {
    console.error('usage: node scripts/rehash-desktop-feed.mjs [--check] <release folder>');
    process.exit(2);
  }
  try {
    const { stale } = await rehashFolder(positionals[0], { check: values.check });
    if (stale.length) {
      console.error(`stale feed(s): ${stale.join(', ')} (run without --check to fix)`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`rehash-desktop-feed: ${err.message}`);
    process.exit(1);
  }
}
