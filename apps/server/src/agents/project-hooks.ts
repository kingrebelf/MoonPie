/**
 * Agent hooks of server projects (docs/HOOKS.md): one small JSON file per project under
 * `<home>/agents/project-hooks/`, outside the project directory, so neither an agent nor a cloned repository can
 * add or change them. Only people who may manage the project set them (`PUT /api/projects/:id/hooks`).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeHooks, type HookSpec } from '@moonpie/shared';
import { writeFileAtomic } from '../util/misc.js';

const PROJECT_ID = /^prj_[A-Za-z0-9]{6,40}$/;

export class ProjectHooksStore {
  readonly dir: string;

  constructor(home: string) {
    this.dir = join(home, 'agents', 'project-hooks');
  }

  private file(projectId: string): string {
    if (!PROJECT_ID.test(projectId)) throw new Error('invalid project id');
    return join(this.dir, `${projectId}.json`);
  }

  /** The project's hooks; broken entries in the file are dropped. Empty when none are set. */
  get(projectId: string): { hooks: HookSpec[]; updated_at: number | null } {
    const file = this.file(projectId);
    if (!existsSync(file)) return { hooks: [], updated_at: null };
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { hooks?: unknown };
      return { hooks: normalizeHooks(raw?.hooks).hooks, updated_at: Math.floor(statSync(file).mtimeMs / 1000) };
    } catch {
      return { hooks: [], updated_at: null };
    }
  }

  /** Hooks for an agent run: only the enabled ones. */
  forRun(projectId: string): HookSpec[] {
    return this.get(projectId).hooks.filter((h) => h.enabled !== false);
  }

  set(projectId: string, hooks: HookSpec[]): void {
    const file = this.file(projectId);
    if (hooks.length === 0) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(file, JSON.stringify({ version: 1, hooks }, null, 2), 0o600);
  }
}
