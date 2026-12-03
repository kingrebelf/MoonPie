import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

/**
 * CUDA MPS for a worker (OPT-F02, optional). Several model processes on one card normally time-slice it; with an MPS
 * control daemon running for that card their kernels can overlap. Moon-Pie never starts or stops a daemon: the owner
 * runs one per GPU with its own pipe directory (docs/GPU-POOL.md, "CUDA MPS"), lists it in `pool.mps_pipe_dirs`, and
 * turns `pool.models.<id>.mps` on for the models that should use it. A worker of such a model started on a one-GPU
 * replica gets `CUDA_MPS_PIPE_DIRECTORY` for its card, but only while the daemon's `control` socket is there;
 * otherwise it starts as today (time-sliced) and the reason is returned for the log.
 *
 * Nothing else changes: workers start with a minimal environment, so the server's own `CUDA_MPS_*` never reaches a
 * worker, and a model without `mps` never connects to a daemon on a custom pipe directory.
 */
export interface MpsChoice {
  env: Record<string, string>;
  /** Why MPS was asked for but not used (null when it is used or was not asked for). */
  skipped: string | null;
}

export function mpsEnv(wanted: boolean, gpus: readonly number[], pipeDirs: Readonly<Record<string, string>>, socketExists: (path: string) => boolean = isSocket): MpsChoice {
  if (!wanted) return { env: {}, skipped: null };
  if (gpus.length !== 1) return { env: {}, skipped: gpus.length === 0 ? 'a CPU replica has no GPU' : 'MPS is only used for one-GPU replicas' };
  const gpu = gpus[0] as number;
  const dir = pipeDirs[String(gpu)];
  if (!dir) return { env: {}, skipped: `pool.mps_pipe_dirs has no entry for GPU ${gpu}` };
  if (!isAbsolute(dir)) return { env: {}, skipped: `the MPS pipe directory of GPU ${gpu} must be an absolute path` };
  if (!socketExists(join(dir, 'control'))) return { env: {}, skipped: `no MPS control daemon is running for GPU ${gpu} (${join(dir, 'control')} is missing)` };
  return { env: { CUDA_MPS_PIPE_DIRECTORY: dir }, skipped: null };
}

function isSocket(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isSocket();
  } catch {
    return false;
  }
}
