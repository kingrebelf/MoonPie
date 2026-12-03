#!/usr/bin/env node
// Publish desktop release files to a Moon-Pie server over HTTP (no GitHub needed).
//
//   node scripts/publish-desktop.mjs --server https://ai.example.com --dir <folder> [--keep 2] [--dry-run]
//
// The API key (scope `downloads:publish`, or `admin`) comes from $MOONPIE_PUBLISH_KEY, or --key-file <file>, or a
// hidden prompt. It is never printed or written anywhere. Files go up in 64 MiB chunks (under Cloudflare's 100 MB
// request limit); an interrupted upload resumes where the server says it stopped. Order: installers, blockmaps,
// latest*.yml, their .sig signatures (scripts/sign-desktop-feed.mjs), SHA256SUMS last, so a feed never names a file
// that is not there yet.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, openSync, readFileSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const ARTIFACT = /^Moon-Pie-\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?-(win|mac|linux)-[a-z0-9_]+(?:-setup|-portable)?\.(?:exe|dmg|zip|AppImage|deb|rpm)(?:\.blockmap)?$/;
const FEED = /^latest(?:-mac|-linux|-linux-arm64)?\.yml$/;
const FEED_SIG = /^latest(?:-mac|-linux|-linux-arm64)?\.yml\.sig$/;
export const releaseFile = (name) => name === 'SHA256SUMS' || FEED.test(name) || FEED_SIG.test(name) || ARTIFACT.test(name);
const order = (name) => (name === 'SHA256SUMS' ? 4 : FEED_SIG.test(name) ? 3 : FEED.test(name) ? 2 : name.endsWith('.blockmap') ? 1 : 0);

function sha256(file) {
  return new Promise((done, fail) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', (c) => hash.update(c)).on('error', fail).on('end', () => done(hash.digest('hex')));
  });
}

function promptHidden(question) {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = process.stdout.write.bind(process.stdout);
    let muted = false;
    process.stdout.write = (chunk, ...rest) => (muted ? true : write(chunk, ...rest));
    rl.question(question, (answer) => {
      process.stdout.write = write;
      write('\n');
      rl.close();
      done(answer.trim());
    });
    muted = true;
  });
}

async function call(server, key, method, path, body) {
  const response = await fetch(`${server}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/octet-stream' } : {}) }, body, signal: AbortSignal.timeout(15 * 60_000) });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: response.status, json, text };
}

/** Upload one file; resumes an upload the server already has part of. Returns the server's final answer. */
export async function publishFile(server, key, file, name, { keep = 2, chunkBytes = 64 * 1024 * 1024, log = () => {} } = {}) {
  const size = statSync(file).size;
  const hash = await sha256(file);
  const base = `/api/system/downloads/${encodeURIComponent(name)}`;
  let offset = 0;
  const state = await call(server, key, 'GET', base);
  if (state.status === 401 || state.status === 403) throw new Error(`the server refused the key (HTTP ${state.status}): it needs the downloads:publish or admin scope`);
  if (state.status === 404) throw new Error(`${server} has no publish route (HTTP 404): it runs an older Moon-Pie, or this is its API-only listener`);
  if (state.status === 409) throw new Error(state.json?.error?.message ?? 'the server has no downloads folder');
  if (state.status !== 200) throw new Error(`GET ${base}: HTTP ${state.status} ${state.text.slice(0, 200)}`);
  if (state.json.file && state.json.file.sha256 === hash && state.json.file.size === size) {
    log(`${name}: already published (same sha256)`);
    return { name, size, sha256: hash, complete: true, skipped: true, removed: [] };
  }
  const chunk = Math.min(chunkBytes, state.json.chunk_bytes ?? chunkBytes);
  const up = state.json.upload;
  if (up && up.size === size && up.sha256 === hash && up.received > 0) {
    offset = up.received;
    log(`${name}: resuming at ${offset} of ${size} bytes`);
  }
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      const length = Math.min(chunk, size - offset);
      const buffer = Buffer.alloc(length);
      if (length > 0) readSync(fd, buffer, 0, length, offset);
      let answer;
      for (let attempt = 1; ; attempt += 1) {
        try {
          answer = await call(server, key, 'PUT', `${base}?offset=${offset}&size=${size}&sha256=${hash}&keep=${keep}`, buffer);
        } catch (error) {
          if (attempt >= 5) throw error;
          log(`${name}: ${error.message}; retrying (${attempt})`);
          await new Promise((done) => setTimeout(done, attempt * 2000));
          const again = await call(server, key, 'GET', base).catch(() => null);
          if (again?.json?.upload?.received !== undefined) offset = again.json.upload.received;
          continue;
        }
        if (answer.status === 409 && /go on from (\d+)/.exec(answer.json?.error?.message ?? '')) {
          offset = Number(/go on from (\d+)/.exec(answer.json.error.message)[1]);
          break;
        }
        if (answer.status >= 500 && attempt < 5) {
          await new Promise((done) => setTimeout(done, attempt * 2000));
          continue;
        }
        break;
      }
      if (answer.status === 409) continue;
      if (answer.status !== 200) throw new Error(`${name}: HTTP ${answer.status} ${answer.json?.error?.message ?? answer.text.slice(0, 200)}`);
      if (answer.json.complete) return { ...answer.json, skipped: false };
      offset = answer.json.received;
      log(`${name}: ${Math.floor((offset / size) * 100)}%`);
    }
  } finally {
    closeSync(fd);
  }
}

export async function publishDir(server, key, dir, options = {}) {
  const names = readdirSync(dir).filter((n) => releaseFile(n) && statSync(join(dir, n)).isFile()).sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  if (names.length === 0) throw new Error(`no release files in ${dir}`);
  const results = [];
  for (const name of names) results.push(await publishFile(server, key, join(dir, name), name, options));
  return results;
}

async function main() {
  const { values } = parseArgs({ options: { server: { type: 'string' }, dir: { type: 'string' }, keep: { type: 'string' }, 'key-file': { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help || !values.server || !values.dir) {
    process.stdout.write('usage: node scripts/publish-desktop.mjs --server https://ai.example.com --dir <folder> [--keep 2] [--key-file <file>] [--dry-run]\n  key: $MOONPIE_PUBLISH_KEY, --key-file, or a prompt (scope downloads:publish)\n');
    process.exit(values.help ? 0 : 2);
  }
  const server = values.server.replace(/\/+$/, '');
  const dir = resolve(values.dir);
  if (!existsSync(dir)) throw new Error(`${dir} does not exist`);
  const names = readdirSync(dir).filter(releaseFile);
  if (values['dry-run']) {
    for (const n of names) process.stdout.write(`would publish ${n} (${statSync(join(dir, n)).size} bytes)\n`);
    return;
  }
  const key = process.env.MOONPIE_PUBLISH_KEY?.trim() || (values['key-file'] ? readFileSync(values['key-file'], 'utf8').trim() : await promptHidden('API key (downloads:publish): '));
  if (!key) throw new Error('no API key');
  const results = await publishDir(server, key, dir, { keep: Number(values.keep ?? 2), log: (l) => process.stdout.write(`  ${l}\n`) });
  process.stdout.write('\nPublished:\n');
  for (const r of results) process.stdout.write(`  ${r.name}  ${r.size} bytes  ${r.sha256}${r.skipped ? '  (unchanged)' : ''}\n    ${server}/downloads/${encodeURIComponent(r.name)}\n`);
  const removed = results.flatMap((r) => r.removed ?? []);
  if (removed.length) process.stdout.write(`Older versions removed on the server: ${removed.join(', ')}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`publish-desktop: ${error.message}\n`);
    process.exit(1);
  });
}
