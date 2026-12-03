/**
 * Copying the app's data to another folder ("Data folder" in Settings). Only the app's own files are copied
 * (never Chromium's caches), every copied file is verified by size and SHA-256, and the source is left untouched,
 * so a failed or interrupted copy loses nothing.
 */
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import nodePath from 'node:path';

/** What belongs to the app inside its data folder. */
export const DATA_ENTRIES = ['settings.json', 'secrets.json', 'session-index.json', 'ui-state.json', 'known_hosts', 'sessions', 'events', 'fleets', 'harness', 'logs'] as const;

export interface CopyProgress {
  done: number;
  total: number;
  bytes: number;
  file: string;
}

export class DataMoveError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function listFiles(root: string, rel: string, out: string[]): Promise<void> {
  const abs = nodePath.join(root, rel);
  const st = await fs.lstat(abs).catch(() => null);
  if (!st || st.isSymbolicLink()) return;
  if (st.isFile()) out.push(rel);
  else if (st.isDirectory()) for (const name of await fs.readdir(abs)) await listFiles(root, nodePath.join(rel, name), out);
}

const inside = (child: string, parent: string) => {
  const rel = nodePath.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !nodePath.isAbsolute(rel));
};

/** True when the folder already holds Moon-Pie data. */
export async function hasData(dir: string): Promise<boolean> {
  for (const entry of DATA_ENTRIES) if (await fs.lstat(nodePath.join(dir, entry)).catch(() => null)) return true;
  return false;
}

/**
 * Copy the app's data from `from` to `to` and verify it. Throws `DataMoveError` and removes what it copied when
 * anything does not match. The target must not already hold Moon-Pie data.
 */
export async function copyDataFolder(from: string, to: string, onProgress?: (p: CopyProgress) => void): Promise<{ files: number; bytes: number }> {
  const src = nodePath.resolve(from);
  const dst = nodePath.resolve(to);
  if (inside(dst, src) || inside(src, dst)) throw new DataMoveError('nested', 'Choose a folder that is not inside the current data folder (or the other way round).');
  await fs.mkdir(dst, { recursive: true });
  if (await hasData(dst)) throw new DataMoveError('not_empty', 'That folder already holds Moon-Pie data. Choose "use what is there", or pick an empty folder.');
  const files: string[] = [];
  for (const entry of DATA_ENTRIES) await listFiles(src, entry, files);
  let bytes = 0;
  const written: string[] = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const rel = files[i]!;
      const a = nodePath.join(src, rel);
      const b = nodePath.join(dst, rel);
      await fs.mkdir(nodePath.dirname(b), { recursive: true });
      await fs.copyFile(a, b);
      written.push(b);
      await fs.chmod(b, 0o600).catch(() => {});
      const [sa, sb] = await Promise.all([fs.stat(a), fs.stat(b)]);
      // Logs keep growing while the app runs; everything else must match exactly.
      const live = rel.startsWith(`logs${nodePath.sep}`);
      if (!live && (sa.size !== sb.size || (await sha256(a)) !== (await sha256(b)))) throw new DataMoveError('verify_failed', `The copy of ${rel} does not match the original.`);
      bytes += sb.size;
      onProgress?.({ done: i + 1, total: files.length, bytes, file: rel });
    }
  } catch (err) {
    for (const f of written) await fs.rm(f, { force: true }).catch(() => {});
    throw err instanceof DataMoveError ? err : new DataMoveError('copy_failed', `Copying stopped: ${(err as Error).message}`);
  }
  return { files: files.length, bytes };
}
