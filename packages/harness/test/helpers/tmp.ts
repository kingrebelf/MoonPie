import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach } from 'vitest';

const created: string[] = [];

/** Create a temp directory that is removed after the current test. */
export async function tmpDir(prefix = 'mp-'): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(nodePath.join(os.tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  while (created.length > 0) {
    const dir = created.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

export async function write(dir: string, rel: string, content: string | Uint8Array): Promise<string> {
  const p = nodePath.join(dir, rel);
  await fs.mkdir(nodePath.dirname(p), { recursive: true });
  await fs.writeFile(p, content);
  return p;
}

export async function read(dir: string, rel: string): Promise<string> {
  return fs.readFile(nodePath.join(dir, rel), 'utf8');
}

export async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(() => true, () => false);
}

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000, stepMs = 20): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
