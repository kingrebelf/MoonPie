/**
 * Model install health (`/api/pool/install-health*`, owner/admin only): what is installed for each model worker, and
 * the result of running its `--self-check` on demand. The server runs a self-check as a short-lived CPU-only child
 * process (`CUDA_VISIBLE_DEVICES` empty, `--allow-no-cuda`, a timeout): it imports the worker's libraries and looks
 * for its weight files, but never loads a model and never touches a GPU. `moonpie-server doctor --workers` runs the
 * same checks from the command line.
 */

/** Routes of the install health check. */
export const INSTALL_HEALTH_ROUTES = {
  /** `GET` (admin): `InstallHealthReport`, the install state of every worker and its last self-check (no check runs). */
  list: '/api/pool/install-health',
  /** `POST` (admin): run the self-check of every worker that looks installed -> 202 `InstallHealthReport`. */
  checkAll: '/api/pool/install-health/check',
  /** `POST` (admin): run one worker's self-check now and wait for it -> `InstallHealthWorker`. */
  checkOne: '/api/pool/install-health/:id/check',
} as const;

/** Workers Moon-Pie runs without, and what each adds once it is set up. */
export const OPTIONAL_WORKERS: Readonly<Record<string, { label: string; adds: string }>> = {
  'voice-cosyvoice': { label: 'CosyVoice 3', adds: 'Speech whose emotion and style you describe in words, vocal tags such as [laughter], 9 languages.' },
  'voice-indextts': { label: 'IndexTTS-2', adds: 'Speech with eight emotion sliders, for cloned voices (non-commercial licence).' },
  'image-upscale': { label: 'Upscaler (Real-ESRGAN)', adds: 'An Upscale button in Image Studio: makes a finished picture 2x, 4x or 8x bigger (up to 8192 px) in seconds.' },
  'image-zimage': { label: 'Z-Image-Turbo', adds: 'A second picture model with clearer text in pictures (posters, signs, menus); slower than FLUX.2 Klein, no editing.' },
  'sound-sa3': { label: 'Stable Audio 3 SFX', adds: 'A second sound-effects engine, up to 47 seconds of stereo audio.' },
  'music-levo': { label: 'LeVo 2', adds: 'Full songs with sung lyrics (research licence only).' },
  'music-voice': { label: 'Seed-VC', adds: 'Sing a finished song again in one of your saved voices.' },
  render: { label: 'Blender + Cycles', adds: 'Render Blender scenes (stills and animations) on one or more GPUs at once.' },
};

/** One check of a worker's self-check report (`Check` in workers/common/moonpie_worker/worker.py). */
export interface InstallHealthCheck {
  name: string;
  ok: boolean;
  /** A failed check that is not required is shown, but does not fail the worker. */
  required: boolean;
  detail: string;
}

/**
 * Outcome of one self-check run.
 * `pass`: exit code 0. `fail`: the worker reported a failed required check. `timeout`: it did not finish in time
 * (killed). `error`: it could not be started, or printed no report.
 */
export type InstallHealthOutcome = 'pass' | 'fail' | 'timeout' | 'error';

export interface InstallHealthRun {
  outcome: InstallHealthOutcome;
  /** Unix seconds. */
  started_at: number;
  duration_ms: number;
  exit_code: number | null;
  /** Python version the worker reported. */
  python: string | null;
  checks: InstallHealthCheck[];
  /** Why the run is `error` / `timeout`, in plain English. */
  error: string | null;
  /** Last lines of the worker's stderr (a traceback, warnings), at most a few kB. */
  stderr_tail: string;
}

/** What is on disk for a worker, found without starting anything. */
export interface InstallHealthInstall {
  /** The interpreter the pool starts the worker with. */
  python: string;
  python_found: boolean;
  entry_found: boolean;
  required_paths: number;
  required_paths_missing: number;
  optional_paths_missing: number;
  /** Plain-English list of what is missing (environment, weight files, tools), most important first. */
  missing: string[];
  /** Bytes the manifest's downloads add up to, when it says (the size of a full install of the weights). */
  download_bytes: number | null;
  /** Python, the entry script and every required weight file are present. */
  installed: boolean;
}

export interface InstallHealthWorker {
  id: string;
  title: string;
  kind: string;
  /** In `OPTIONAL_WORKERS`: Moon-Pie works without it. */
  optional: boolean;
  /** For an optional worker: what it adds. */
  adds: string | null;
  /** Listed in `config.pool.models`. */
  configured: boolean;
  /** Listed and enabled. */
  enabled: boolean;
  install: InstallHealthInstall;
  /** A self-check of this worker is running now. */
  running: boolean;
  /** The last self-check since the server started; null when none ran. */
  last: InstallHealthRun | null;
  /** The manifest could not be read: the reason. */
  problem: string | null;
}

export interface InstallHealthReport {
  workers: InstallHealthWorker[];
  /** Seconds a self-check may take before it is stopped. */
  timeout_s: number;
  /** Self-checks run at most this many at a time. */
  concurrency: number;
}
