/**
 * Agent hooks of this computer (docs/HOOKS.md): global and per-workspace lists in `<data>/harness/hooks.json`.
 * Only the app writes this file (through the Hooks screen); hooks are never read from inside a workspace.
 */
import nodePath from 'node:path';
import { normalizeHooks, type HookSpec } from '@moonpie/shared';
import { hooksFor, type HooksChannel, type HooksState } from '../shared/hooks.js';
import { workspaceKey, type EnvSpec } from '../shared/types.js';
import type { AppContext } from './context.js';
import { readJson, writeJson } from './files.js';
import type { Handlers } from './ipc.js';

interface HooksFile {
  version: 1;
  global: HookSpec[];
  workspaces: Record<string, HookSpec[]>;
}

/** Pure: whatever is on disk becomes a valid file; broken hooks are dropped and reported. */
export function parseHooksFile(raw: unknown): { data: HooksFile; errors: string[] } {
  const errors: string[] = [];
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const g = normalizeHooks(obj.global);
  errors.push(...g.errors.map((e) => `global ${e}`));
  const workspaces: Record<string, HookSpec[]> = {};
  const ws = obj.workspaces && typeof obj.workspaces === 'object' && !Array.isArray(obj.workspaces) ? (obj.workspaces as Record<string, unknown>) : {};
  for (const [key, list] of Object.entries(ws)) {
    if (!key || key.length > 5000) continue;
    const n = normalizeHooks(list);
    errors.push(...n.errors.map((e) => `${key}: ${e}`));
    if (n.hooks.length) workspaces[key] = n.hooks;
  }
  return { data: { version: 1, global: g.hooks, workspaces }, errors };
}

export class HooksService {
  readonly file: string;
  private data: HooksFile = { version: 1, global: [], workspaces: {} };
  private errors: string[] = [];
  private loaded: Promise<void> | null = null;

  constructor(private readonly ctx: Pick<AppContext, 'paths' | 'log'>) {
    this.file = nodePath.join(ctx.paths.harness, 'hooks.json');
  }

  load(): Promise<void> {
    this.loaded ??= (async () => {
      const raw = await readJson(this.file).catch(() => null);
      const parsed = parseHooksFile(raw);
      this.data = parsed.data;
      this.errors = parsed.errors;
      if (parsed.errors.length) this.ctx.log('warn', `hooks.json: ${parsed.errors.length} hook(s) ignored: ${parsed.errors.slice(0, 3).join('; ')}`);
    })();
    return this.loaded;
  }

  async get(): Promise<HooksState> {
    await this.load();
    return { global: structuredClone(this.data.global), workspaces: structuredClone(this.data.workspaces), file: this.file, errors: [...this.errors] };
  }

  async set(scope: string, hooks: HookSpec[]): Promise<HooksState> {
    await this.load();
    const clean = hooks.map((h) => ({ ...h, command: h.command.trim(), ...(h.name !== undefined ? { name: h.name.trim() } : {}) }));
    if (scope === 'global') this.data.global = clean;
    else if (clean.length) this.data.workspaces[scope] = clean;
    else delete this.data.workspaces[scope];
    this.errors = [];
    await writeJson(this.file, this.data);
    return this.get();
  }

  /** Commands in `hooks` that `scope` does not run yet (new or changed): what a native confirmation must show. */
  async newCommands(scope: string, hooks: HookSpec[]): Promise<string[]> {
    await this.load();
    const before = new Set((scope === 'global' ? this.data.global : (this.data.workspaces[scope] ?? [])).map((h) => h.command.trim()));
    return [...new Set(hooks.map((h) => h.command.trim()).filter((c) => c && !before.has(c)))];
  }

  /** Hooks for an agent working in this environment (loaded at start-up; empty until then). */
  forEnv(spec: EnvSpec): HookSpec[] {
    return hooksFor(this.data, workspaceKey(spec));
  }

  handlers(): Pick<Handlers, HooksChannel> {
    return {
      'hooks.get': () => this.get(),
      'hooks.set': ({ scope, hooks }) => this.set(scope, hooks),
    };
  }
}
