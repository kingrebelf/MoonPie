/** Diagnostics export: one JSON file with what support needs and nothing secret in it. */
import os from 'node:os';
import { redact, redactString } from '../shared/redact.js';
import type { AppInfo, Settings } from '../shared/types.js';

export interface DiagnosticsInput {
  app: AppInfo;
  settings: Settings;
  sessions: { total: number; running: number; archived: number };
  fleets: { total: number; running: number };
  ssh: unknown;
  mcp: unknown;
  computer: unknown;
  update: unknown;
  secretNames: string[];
  logTail: string[];
}

export function buildDiagnostics(input: DiagnosticsInput): string {
  const home = input.app.homeDir;
  const report = {
    generatedAt: new Date().toISOString(),
    note: 'API keys, passwords, passphrases and tokens are never included. Home-directory paths are shortened to ~.',
    app: input.app,
    system: { platform: process.platform, release: os.release(), arch: process.arch, cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30), locale: Intl.DateTimeFormat().resolvedOptions().locale },
    environment: {
      XDG_SESSION_TYPE: process.env.XDG_SESSION_TYPE ?? null,
      XDG_CURRENT_DESKTOP: process.env.XDG_CURRENT_DESKTOP ?? null,
      hasDisplay: !!process.env.DISPLAY,
      hasWayland: !!process.env.WAYLAND_DISPLAY,
      hasSshAgent: !!process.env.SSH_AUTH_SOCK,
    },
    settings: input.settings,
    sessions: input.sessions,
    fleets: input.fleets,
    ssh: input.ssh,
    mcp: input.mcp,
    computer: input.computer,
    update: input.update,
    // Names say which entries exist (for example `server:ab12cd34`), never what they hold. The field name must
    // not look like a secret itself, or the redactor would blank the list.
    keychainEntries: input.secretNames,
    log: input.logTail.map((l) => redactString(l, home)),
  };
  return `${JSON.stringify(redact(report, home), null, 2)}\n`;
}
