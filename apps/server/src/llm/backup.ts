import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { activeDraft, type ManagedLlmModel } from '@moonpie/shared';
import { ggufParts } from './offload.js';

/**
 * A backup copy of a model's files on a second drive (`backup_dir`, docs/OFFLOAD.md): the model loads from its own
 * paths (an SSD), the copy waits on a big HDD. Before a load, a missing file is copied back from the copy; after a
 * load, files the copy lacks (or whose size differs) are copied to it in the background, one file at a time.
 */

/** Every file a managed model reads: the GGUF and its split parts, mmproj, draft, and `--ple`/`--shard` files. */
export function modelFiles(model: ManagedLlmModel): string[] {
  const out = new Set<string>(ggufParts(model.gguf));
  if (model.mmproj) out.add(model.mmproj);
  const draft = activeDraft(model.draft);
  if (draft?.model) out.add(draft.model);
  const args = model.extra_args ?? [];
  args.forEach((arg, index) => {
    const eq = /^--(?:ple|shard)=(.+)$/.exec(arg);
    const value = eq ? eq[1] : arg === '--ple' || arg === '--shard' ? args[index + 1] : undefined;
    for (const path of value?.split(',') ?? []) if (path.startsWith('/')) out.add(path);
  });
  return [...out];
}

async function sizeOf(path: string): Promise<number | null> {
  try {
    return (await stat(path)).size;
  } catch {
    return null;
  }
}

/** Copy through a `.partial` file, so an interrupted copy never looks complete. */
async function copyWhole(from: string, to: string): Promise<void> {
  const partial = `${to}.partial`;
  await rm(partial, { force: true });
  try {
    await copyFile(from, partial);
    await rename(partial, to);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/** Copy back, from `backup_dir`, every file of the model that is missing. Returns the files restored. */
export async function restoreFromBackup(model: ManagedLlmModel): Promise<string[]> {
  if (!model.backup_dir) return [];
  const restored: string[] = [];
  for (const file of modelFiles(model)) {
    if ((await sizeOf(file)) !== null) continue;
    const copy = join(model.backup_dir, basename(file));
    if ((await sizeOf(copy)) === null) continue;
    await mkdir(join(file, '..'), { recursive: true });
    await copyWhole(copy, file);
    restored.push(file);
  }
  return restored;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Bring `backup_dir` up to date with the model's files, in the background (one copy at a time across all models).
 * `onDone` gets the files copied and any error.
 */
export function backupInBackground(model: ManagedLlmModel, onDone: (copied: string[], error: Error | null) => void = () => undefined): Promise<void> {
  const dir = model.backup_dir;
  if (!dir) return Promise.resolve();
  const run = async (): Promise<void> => {
    const copied: string[] = [];
    try {
      await mkdir(dir, { recursive: true });
      for (const file of modelFiles(model)) {
        const size = await sizeOf(file);
        if (size === null) continue;
        const copy = join(dir, basename(file));
        if ((await sizeOf(copy)) === size) continue;
        await copyWhole(file, copy);
        copied.push(copy);
      }
      onDone(copied, null);
    } catch (error) {
      onDone(copied, error as Error);
    }
  };
  const next = queue.then(run, run);
  queue = next;
  return next;
}
