import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError } from '../../../http/errors.js';
import { minimalEnv } from '../../../supervisor/child.js';

export type ToolCommand = 'ingest' | 'convert' | 'render' | 'table' | 'probe' | 'medium';

export interface ToolProgress {
  progress: number;
  total: number;
  detail?: string;
}

/** Runs `workers/train/dataset_tools.py` (CPU only: PIL, numpy, pyarrow), one process per call. */
export interface DatasetTools {
  run(command: ToolCommand, spec: Record<string, unknown>, options?: { onProgress?: (progress: ToolProgress) => void; signal?: AbortSignal; timeoutMs?: number }): Promise<Record<string, unknown>>;
  /** Whether the tool can run here (the training worker's Python exists). */
  available(): boolean;
}

/**
 * The dataset tool with the training worker's Python and environment (its manifest's `python_env`, the pool's path
 * roots), started as a plain CPU process: no GPU, no pool slot. Offline: it never downloads anything itself (every
 * download goes through the server's throttle). At most `concurrency` run at a time; the rest wait.
 */
export class PythonDatasetTools implements DatasetTools {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly resolve: () => { cmd: string; env: Record<string, string>; repo: string } | null,
    private readonly concurrency = 2,
  ) {}

  available(): boolean {
    const target = this.resolve();
    return Boolean(target && existsSync(target.cmd));
  }

  async run(command: ToolCommand, spec: Record<string, unknown>, options: { onProgress?: (progress: ToolProgress) => void; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    const target = this.resolve();
    if (!target || !existsSync(target.cmd)) throw new ApiError(503, 'model_unavailable', 'The training worker\'s Python environment is not installed, so images and parquet files cannot be read here (workers/train/README.md)');
    while (this.running >= this.concurrency) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.running += 1;
    try {
      return await this.spawn(target, command, spec, options);
    } finally {
      this.running -= 1;
      this.waiting.shift()?.();
    }
  }

  private spawn(target: { cmd: string; env: Record<string, string>; repo: string }, command: ToolCommand, spec: Record<string, unknown>, options: { onProgress?: (progress: ToolProgress) => void; signal?: AbortSignal; timeoutMs?: number }): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const script = join(target.repo, 'workers', 'train', 'dataset_tools.py');
      const child = spawn(target.cmd, [script, command], {
        env: minimalEnv({ ...target.env, HF_HUB_OFFLINE: '1', HF_DATASETS_OFFLINE: '1', CUDA_VISIBLE_DEVICES: '', PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: '4' }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let buffer = '';
      let result: Record<string, unknown> | null = null;
      let failure: string | null = null;
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 6 * 3600_000);
      const abort = (): void => {
        failure = 'cancelled';
        child.kill('SIGTERM');
      };
      options.signal?.addEventListener('abort', abort, { once: true });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          try {
            const message = JSON.parse(line) as Record<string, unknown>;
            if (message.result && typeof message.result === 'object') result = message.result as Record<string, unknown>;
            else if (typeof message.error === 'string') failure = message.error;
            else if (typeof message.progress === 'number') options.onProgress?.({ progress: message.progress, total: typeof message.total === 'number' ? message.total : 0, ...(typeof message.detail === 'string' ? { detail: message.detail } : {}) });
          } catch {
            // Not ours (the tool keeps stdout clean); ignore.
          }
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-4000);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(new Error(`the dataset tool could not start: ${error.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        if (code === 0 && result) resolve(result);
        else reject(new Error(failure ?? (`the dataset tool ended with code ${code}${stderr ? `: ${stderr.trim().split('\n').slice(-3).join(' ')}` : ''}`)));
      });
      child.stdin.end(JSON.stringify(spec));
    });
  }
}
