/**
 * One inbox for every approval request, whichever session or fleet agent raised it, plus the log of decisions.
 */
import nodePath from 'node:path';
import type { PermissionAnswer } from '../shared/api.js';
import type { Approval, PermissionLogEntry, PermissionMode, PermissionRequest } from '../shared/types.js';
import type { AppContext } from './context.js';
import { JsonlWriter, readJsonl, writeFileAtomic } from './files.js';

type Resolver = (answer: PermissionAnswer) => boolean | Promise<boolean>;

interface Pending {
  approval: Approval;
  resolve: Resolver;
  workspace: string;
  mode: PermissionMode;
}

export class ApprovalsHub {
  private readonly pending = new Map<string, Pending>();
  private readonly logFile: string;
  private readonly log: JsonlWriter;
  onNotify: ((approval: Approval) => void) | null = null;
  onCountChange: (() => void) | null = null;

  constructor(private readonly ctx: AppContext) {
    this.logFile = nodePath.join(ctx.paths.logs, 'permissions.jsonl');
    this.log = new JsonlWriter(this.logFile);
  }

  list(): Approval[] {
    return [...this.pending.values()].map((p) => p.approval).sort((a, b) => a.createdAt - b.createdAt);
  }

  count(): number {
    return this.pending.size;
  }

  private changed(): void {
    this.ctx.emit({ type: 'approvals.changed', approvals: this.list() });
    this.onCountChange?.();
  }

  add(approval: Approval, meta: { workspace: string; mode: PermissionMode }, resolve: Resolver): void {
    this.pending.set(approval.key, { approval, resolve, ...meta });
    this.changed();
    this.onNotify?.(approval);
  }

  /** Scopes the app handles itself (`workspace`), which the harness reports as `session`; kept for the log. */
  private readonly chosenScope = new Map<string, string>();

  /** Remember that the answer to a request was "always, in this workspace", so the log says so. */
  noteScope(key: string, scope: string | undefined): void {
    if (scope === 'workspace' && this.pending.has(key)) this.chosenScope.set(key, scope);
  }

  /** The harness reported a decision (ours or a programmatic one): log it and drop the request. */
  settled(key: string, decision: { decision: 'allow_once' | 'allow_always' | 'deny'; scope?: string; rule?: string; feedback?: string; cancelled?: boolean }): void {
    const p = this.pending.get(key);
    if (!p) return;
    this.pending.delete(key);
    const r: PermissionRequest = p.approval.request;
    const entry: PermissionLogEntry = {
      ts: Date.now(),
      source: p.approval.source,
      label: p.approval.label,
      workspace: p.workspace,
      tool: r.tool,
      summary: r.summary,
      risk: r.risk,
      dangerous: r.dangerous,
      decision: decision.decision,
      scope: ((decision.decision === 'allow_always' ? this.chosenScope.get(key) : undefined) ?? decision.scope ?? null) as PermissionLogEntry['scope'],
      rule: decision.rule ?? null,
      feedback: decision.feedback ?? null,
      mode: p.mode,
    };
    this.chosenScope.delete(key);
    // A request whose run stopped before anyone answered was never decided: nothing to log.
    if (decision.cancelled) {
      this.changed();
      return;
    }
    // An incognito session's decisions (its commands and paths) are not kept.
    if (!p.approval.incognito) this.log.append(entry);
    this.changed();
  }

  /** Auto mode's reviewer let a call run without a prompt: log it next to the person's own decisions. */
  logReviewed(info: { source: 'session' | 'fleet'; label: string; workspace: string; tool: string; summary: string; reason: string; mode: PermissionMode; incognito?: boolean }): void {
    if (info.incognito) return;
    const entry: PermissionLogEntry = {
      ts: Date.now(),
      source: info.source,
      label: info.label,
      workspace: info.workspace,
      tool: info.tool,
      summary: info.summary,
      risk: '',
      dangerous: false,
      decision: 'reviewer_allow',
      scope: null,
      rule: null,
      feedback: info.reason,
      mode: info.mode,
    };
    this.log.append(entry);
  }

  /** Drop requests that can no longer be answered (the run ended). */
  dropPrefix(prefix: string): void {
    let any = false;
    for (const key of [...this.pending.keys()]) {
      if (key.startsWith(prefix)) {
        this.pending.delete(key);
        any = true;
      }
    }
    if (any) this.changed();
  }

  async resolve(keys: string[], answer: PermissionAnswer): Promise<number> {
    let n = 0;
    for (const key of keys) {
      const p = this.pending.get(key);
      if (!p) continue;
      // A batch "always" only makes sense with each request's own rule.
      const own: PermissionAnswer = keys.length > 1 && answer.decision === 'allow_always' ? { ...answer, rule: p.approval.request.suggestedRule ?? undefined } : answer;
      const effective: PermissionAnswer = own.decision === 'allow_always' && !own.rule && !p.approval.request.suggestedRule ? { decision: 'allow_once' } : own;
      try {
        this.noteScope(key, effective.scope);
        if (await p.resolve(effective)) n++;
        else if (this.pending.get(key) === p) {
          // Nobody is waiting for this answer any more (the agent or worker that asked was stopped or replaced, so the
          // harness never reported a decision). Left in the inbox it could never be cleared: drop it.
          this.pending.delete(key);
          this.chosenScope.delete(key);
          this.ctx.log('info', `approvals: ${key} had no agent waiting for it; removed from the inbox`);
          this.changed();
        }
      } catch (err) {
        this.ctx.log('warn', `approvals: could not resolve ${key}: ${(err as Error).message}`);
      }
    }
    return n;
  }

  async readLog(limit = 500): Promise<PermissionLogEntry[]> {
    await this.log.flush();
    return (await readJsonl<PermissionLogEntry>(this.logFile, limit)).reverse();
  }

  async clearLog(): Promise<void> {
    await this.log.flush();
    await writeFileAtomic(this.logFile, '');
  }
}
