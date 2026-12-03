/** What every main-process service gets: paths, settings, secrets and the channel to the renderer. */
import type { AppEvent } from '../shared/types.js';
import type { SecretStore } from './secrets.js';
import type { SettingsStore } from './settings-store.js';

export interface AppPaths {
  /** Root of everything the app stores. */
  data: string;
  /** Harness data directory: memory/, skills/, permissions.json. */
  harness: string;
  sessions: string;
  events: string;
  fleets: string;
  logs: string;
  knownHosts: string;
  /** Read-only files shipped with the app (built-in skills, tray icons). */
  resources: string;
  home: string;
}

export interface AppContext {
  paths: AppPaths;
  settings: SettingsStore;
  secrets: SecretStore;
  emit(event: AppEvent): void;
  log(level: 'info' | 'warn' | 'error', message: string, extra?: unknown): void;
}

export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
