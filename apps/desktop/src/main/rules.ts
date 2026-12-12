/** Permission rules editor: global rules (the harness's permissions.json) and per-workspace rules (settings). */
import { parseRule, type FilePermissionStore } from '@moonpie/harness';
import type { PermissionsState, RuleSet } from '../shared/types.js';
import { splitPolicy, type AutoModeInput } from '../shared/auto-mode.js';
import { AppError, type AppContext } from './context.js';

export function checkRule(rule: string): { ok: boolean; error?: string } {
  const text = rule.trim();
  if (!text) return { ok: false, error: 'Write a rule such as bash(npm test:*) or edit(src/**).' };
  try {
    parseRule(text);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

function clean(rules: RuleSet): RuleSet {
  const norm = (list: string[]) => [...new Set(list.map((r) => r.trim()).filter(Boolean))];
  const out = { allow: norm(rules.allow), ask: norm(rules.ask), deny: norm(rules.deny) };
  for (const r of [...out.allow, ...out.ask, ...out.deny]) {
    const c = checkRule(r);
    if (!c.ok) throw new AppError('invalid_rule', `"${r}" is not a valid rule: ${c.error}`);
  }
  return out;
}

export class RulesService {
  constructor(
    private readonly ctx: AppContext,
    private readonly store: FilePermissionStore,
  ) {}

  async get(): Promise<PermissionsState> {
    const global = await this.store.load();
    const p = this.ctx.settings.value.permissions;
    return {
      global: { allow: [...global.allow], ask: [...global.ask], deny: [...global.deny] },
      workspaces: p.workspaces,
      protectedPaths: p.protectedPaths,
      autoApproveWebFetch: p.autoApproveWebFetch,
      auto: p.auto,
      autoSubmit: this.ctx.settings.value.browser.autoSubmit,
    };
  }

  async setRules(scope: string, rules: RuleSet): Promise<PermissionsState> {
    const next = clean(rules);
    if (scope === 'global') {
      const cur = await this.store.load();
      for (const kind of ['allow', 'ask', 'deny'] as const) {
        for (const r of cur[kind]) if (!next[kind].includes(r)) await this.store.removeRule(kind, r);
        for (const r of next[kind]) if (!cur[kind].includes(r)) await this.store.addRule(kind, r);
      }
    } else {
      this.ctx.settings.update((s) => {
        s.permissions.workspaces[scope] = next;
      });
    }
    return this.get();
  }

  async addWorkspaceAllow(scope: string, rule: string): Promise<void> {
    if (!checkRule(rule).ok) return;
    this.ctx.settings.update((s) => {
      const set = (s.permissions.workspaces[scope] ??= { allow: [], ask: [], deny: [] });
      if (!set.allow.includes(rule)) set.allow.push(rule);
    });
  }

  async removeWorkspace(scope: string): Promise<PermissionsState> {
    this.ctx.settings.update((s) => {
      delete s.permissions.workspaces[scope];
    });
    return this.get();
  }

  /** Settings > Permissions > Auto mode: the per-kind policy (both extras included) and the reviewer. */
  async setAuto(input: AutoModeInput): Promise<PermissionsState> {
    const split = splitPolicy(input.policy);
    this.ctx.settings.update((s) => {
      s.permissions.auto = { policy: split.policy, reviewer: { ...input.reviewer, model: input.reviewer.model?.trim() || null, instructions: input.reviewer.instructions.trim() } };
      s.permissions.autoApproveWebFetch = split.autoApproveWebFetch;
      s.browser.autoSubmit = split.autoSubmit;
    });
    return this.get();
  }

  async setProtected(enabled: boolean, extra: string[], autoApproveWebFetch?: boolean): Promise<PermissionsState> {
    this.ctx.settings.update((s) => {
      s.permissions.protectedPaths = { enabled, extra: [...new Set(extra.map((e) => e.trim()).filter(Boolean))] };
      if (autoApproveWebFetch !== undefined) s.permissions.autoApproveWebFetch = autoApproveWebFetch;
    });
    return this.get();
  }
}
