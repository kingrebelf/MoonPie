import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** The `MOONPIE_HOME` layout (ARCHITECTURE section 3). */
export interface Paths {
  home: string;
  config: string;
  secrets: string;
  db: string;
  dbFile: string;
  /** The monitor's own database (metric samples and rollups), apart from `dbFile` so metric writes never touch it. */
  metricsDbFile: string;
  models: string;
  outputs: string;
  projects: string;
  logs: string;
  state: string;
}

export function resolveHome(explicit?: string): string {
  return resolve(explicit ?? process.env.MOONPIE_HOME ?? join(homedir(), 'moonpie-data'));
}

export function pathsFor(home: string): Paths {
  return {
    home,
    config: join(home, 'config.json'),
    secrets: join(home, 'secrets'),
    db: join(home, 'db'),
    dbFile: join(home, 'db', 'moonpie.sqlite'),
    metricsDbFile: join(home, 'db', 'metrics.sqlite'),
    models: join(home, 'models'),
    outputs: join(home, 'outputs'),
    projects: join(home, 'projects'),
    logs: join(home, 'logs'),
    state: join(home, 'state'),
  };
}

/**
 * Directories only the server user may open, whatever the umask of whoever created them (an installer step, a CLI
 * command run from a shell). `models/` is left alone: an install may share model files with another OS user.
 */
export function privateDirs(paths: Paths): string[] {
  return [paths.secrets, paths.db, paths.projects, paths.outputs, paths.logs, paths.state];
}

/**
 * The data directory itself keeps its execute bits so a model directory below it that another OS user was given
 * access to stays reachable, but nobody else may list or write it.
 */
export const HOME_FORBIDDEN_BITS = 0o066;

export function ensureLayout(paths: Paths): void {
  for (const dir of [paths.home, paths.db, paths.models, paths.outputs, paths.projects, paths.logs, paths.state]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  mkdirSync(paths.secrets, { recursive: true, mode: 0o700 });
  for (const dir of privateDirs(paths)) chmodSync(dir, 0o700);
  const homeMode = statSync(paths.home).mode & 0o777;
  if (homeMode & HOME_FORBIDDEN_BITS) chmodSync(paths.home, homeMode & ~HOME_FORBIDDEN_BITS);
}
