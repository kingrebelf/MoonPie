import { promises as fs } from 'node:fs';
import nodePath from 'node:path';

export interface PersistedRules {
  allow: string[];
  deny: string[];
  ask: string[];
}

/** Where "always allow" decisions are remembered across sessions. */
export interface PermissionStore {
  load(): Promise<PersistedRules>;
  addRule(kind: keyof PersistedRules, rule: string): Promise<void>;
  removeRule(kind: keyof PersistedRules, rule: string): Promise<void>;
}

/** JSON file store: `{ "allow": [...], "deny": [...], "ask": [...] }`. */
export class FilePermissionStore implements PermissionStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly filePath: string) {}

  async load(): Promise<PersistedRules> {
    try {
      const j = JSON.parse(await fs.readFile(this.filePath, 'utf8'));
      const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      return { allow: list(j.allow), deny: list(j.deny), ask: list(j.ask) };
    } catch {
      return { allow: [], deny: [], ask: [] };
    }
  }

  private mutate(fn: (rules: PersistedRules) => void): Promise<void> {
    const run = this.queue.then(async () => {
      const rules = await this.load();
      fn(rules);
      await fs.mkdir(nodePath.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(rules, null, 2) + '\n', { mode: 0o600 });
      await fs.rename(tmp, this.filePath);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  addRule(kind: keyof PersistedRules, rule: string): Promise<void> {
    return this.mutate((r) => {
      if (!r[kind].includes(rule)) r[kind].push(rule);
    });
  }

  removeRule(kind: keyof PersistedRules, rule: string): Promise<void> {
    return this.mutate((r) => {
      r[kind] = r[kind].filter((x) => x !== rule);
    });
  }
}
