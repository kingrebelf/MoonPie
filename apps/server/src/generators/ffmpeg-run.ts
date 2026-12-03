/**
 * Long ffmpeg runs that the server does itself (a Foley mix, a lyric video): the same guarded ffmpeg as `media.ts`
 * (`guardInputs`), but with progress, a way to stop it, and a limit on how many run at once so a render never takes
 * the machine from the models.
 */
import { spawn } from 'node:child_process';
import { ffmpeg, ffmpegBinary, guardInputs } from './media.js';

export interface RenderOptions {
  timeoutMs: number;
  /** Called with the output position in seconds as ffmpeg reports it. */
  onProgress?: (seconds: number) => void;
  /** Polled every second: true stops the run (the result's `cancelled` is then true). */
  cancelled?: () => boolean;
}

export interface RenderResult {
  /** Exit code; null when ffmpeg could not be started. */
  code: number | null;
  stderr: string;
  cancelled: boolean;
}

/** ffmpeg with `-progress` read from stdout. Arguments are guarded like every other ffmpeg call of the server. */
export function renderFfmpeg(rawArgs: string[], options: RenderOptions): Promise<RenderResult> {
  const args = ['-progress', 'pipe:1', '-nostats', ...guardInputs(rawArgs)];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpegBinary(), args, { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' } });
    } catch {
      resolve({ code: null, stderr: 'ffmpeg could not be started', cancelled: false });
      return;
    }
    let stderr = '';
    let pending = '';
    let cancelled = false;
    let missing = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs);
    const poll = setInterval(() => {
      if (!cancelled && options.cancelled?.()) {
        cancelled = true;
        child.kill('SIGKILL');
      }
    }, 1000);
    const done = (result: RenderResult): void => {
      clearTimeout(timer);
      clearInterval(poll);
      resolve(result);
    };
    child.on('error', () => {
      missing = true;
      done({ code: null, stderr: 'ffmpeg is not installed', cancelled: false });
    });
    child.stdout.on('data', (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const match = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (match && options.onProgress) options.onProgress(Number(match[1]) / 1_000_000);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      // Keep the end: the error is the last thing ffmpeg says.
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    child.on('close', (code) => {
      if (!missing) done({ code: code ?? 1, stderr, cancelled });
    });
  });
}

/** The last line of ffmpeg's complaint, for an error message. */
export function ffmpegReason(stderr: string): string {
  const line = stderr.trim().split('\n').filter((entry) => entry.trim()).pop() ?? '';
  return line.replace(/^\[[^\]]+\]\s*/, '').slice(0, 300);
}

export interface MediaProbe {
  /** Seconds; null when ffmpeg could not tell. */
  duration: number | null;
  hasAudio: boolean;
  hasVideo: boolean;
  width: number | null;
  height: number | null;
  fps: number | null;
}

/** What a media file holds, read from ffmpeg's own description of it (no ffprobe needed). Null: unreadable, or no ffmpeg. */
export async function probeMedia(path: string): Promise<MediaProbe | null> {
  const result = await ffmpeg(['-hide_banner', '-nostdin', '-i', path], { timeoutMs: 30_000 });
  if (result.code === null) return null;
  const text = result.stderr;
  if (!/Input #0/.test(text)) return null;
  const time = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  const duration = time ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : null;
  const video = /Stream #\d+:\d+[^\n]*: Video:[^\n]*?(\d{2,5})x(\d{2,5})[^\n]*/.exec(text);
  const fps = video ? /([\d.]+)\s*fps/.exec(video[0]) : null;
  return {
    duration: duration !== null && Number.isFinite(duration) ? duration : null,
    hasAudio: /Stream #\d+:\d+[^\n]*: Audio:/.test(text),
    hasVideo: video !== null,
    width: video ? Number(video[1]) : null,
    height: video ? Number(video[2]) : null,
    fps: fps ? Number(fps[1]) : null,
  };
}

/**
 * At most `limit` of these at a time; the rest wait their turn in order. `waiting` is called once when a caller has
 * to wait. A caller whose `cancelled` turns true while waiting is let go with `false`.
 */
export class RenderGate {
  private running = 0;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly limit: () => number) {}

  get active(): number {
    return this.running;
  }

  get waiting(): number {
    return this.queue.length;
  }

  async run<T>(work: () => Promise<T>, options: { onWait?: (ahead: number) => void; cancelled?: () => boolean } = {}): Promise<T | null> {
    if (this.running >= Math.max(1, this.limit())) {
      options.onWait?.(this.queue.length + 1);
      const got = await new Promise<boolean>((resolve) => {
        const turn = (): void => {
          clearInterval(poll);
          resolve(true);
        };
        const poll = setInterval(() => {
          if (options.cancelled?.()) {
            clearInterval(poll);
            const index = this.queue.indexOf(turn);
            if (index >= 0) this.queue.splice(index, 1);
            resolve(false);
          }
        }, 1000);
        this.queue.push(turn);
      });
      if (!got) return null;
    } else this.running += 1;
    try {
      return await work();
    } finally {
      const next = this.queue.shift();
      // The slot goes straight to the next in line (running stays the same).
      if (next) next();
      else this.running -= 1;
    }
  }
}
