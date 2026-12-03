import picomatch from 'picomatch';
import type { PathContext } from './paths.js';
import { isInsideDir } from './paths.js';

export interface PermissionRule {
  /** Original text, e.g. `bash(npm test:*)`. */
  source: string;
  /** Tool name or glob (`mcp__github__*`, `*`). */
  tool: string;
  /** Pattern inside the parentheses; undefined matches every call of the tool. */
  pattern?: string;
}

export function parseRule(source: string): PermissionRule {
  const text = source.trim();
  const m = /^([^()\s]+)\s*\(([\s\S]*)\)$/.exec(text);
  if (m) return { source: text, tool: m[1]!, pattern: m[2]!.trim() === '' || m[2]!.trim() === '*' ? undefined : m[2]!.trim() };
  if (!/^[^()\s]+$/.test(text)) throw new Error(`Invalid permission rule "${source}". Expected tool or tool(pattern).`);
  return { source: text, tool: text };
}

export function tryParseRules(sources: readonly string[] | undefined): PermissionRule[] {
  const out: PermissionRule[] = [];
  for (const s of sources ?? []) {
    try {
      out.push(parseRule(s));
    } catch {
      // Ignore malformed rules rather than failing the whole engine.
    }
  }
  return out;
}

export interface RuleSubject {
  tool: string;
  /** Full shell command (bash). */
  command?: string;
  /** Simple commands the shell command consists of. */
  commandParts?: string[];
  /** Absolute path the call targets (file tools). */
  path?: string;
  url?: string;
  /** Free-form key for other tools (e.g. the `computer` action). */
  key?: string;
}

export function toolMatches(rule: PermissionRule, tool: string): boolean {
  if (rule.tool === tool || rule.tool === '*') return true;
  if (/[*?]/.test(rule.tool)) return wildcard(rule.tool).test(tool);
  return false;
}

function wildcard(pattern: string): RegExp {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '.')}$`);
}

/** Match one command string against a bash rule pattern. */
export function commandPatternMatches(pattern: string, command: string): boolean {
  const cmd = command.trim().replace(/\s+/g, ' ');
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -2).trim().replace(/\s+/g, ' ');
    return cmd === prefix || cmd.startsWith(prefix + ' ');
  }
  if (/[*?]/.test(pattern)) return wildcard(pattern.replace(/\s+/g, ' ')).test(cmd);
  return cmd === pattern.replace(/\s+/g, ' ');
}

export function pathPatternMatches(pattern: string, absPath: string, ctx: PathContext): boolean {
  const P = ctx.pathApi;
  const posix = (s: string) => s.replace(/\\/g, '/');
  const opts = { dot: true, nocase: ctx.os === 'windows' };
  let pat = pattern;
  if (pat === '~') pat = ctx.home;
  else if (pat.startsWith('~/')) pat = P.join(ctx.home, pat.slice(2));
  if (P.isAbsolute(pat) || /^[A-Za-z]:[\\/]/.test(pat)) {
    const target = posix(P.normalize(absPath));
    const p = posix(pat);
    return picomatch.isMatch(target, p, opts) || picomatch.isMatch(target, p.replace(/\/+$/, '') + '/**', opts);
  }
  // Relative patterns are anchored at each workspace root.
  for (const root of ctx.workspaceRoots) {
    if (!isInsideDir(ctx, root, absPath)) continue;
    const rel = posix(P.relative(root, P.normalize(absPath)));
    const p = posix(pat).replace(/^\.\//, '');
    if (picomatch.isMatch(rel, p, opts)) return true;
    if (!p.includes('/') && picomatch.isMatch(rel, p, { ...opts, matchBase: true })) return true;
    if (picomatch.isMatch(rel, p.replace(/\/+$/, '') + '/**', opts)) return true;
  }
  return false;
}

export function urlPatternMatches(pattern: string, url: string): boolean {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (pattern.startsWith('domain:')) {
    const d = pattern.slice(7).trim().toLowerCase().replace(/^\*\./, '');
    return host === d || host.endsWith('.' + d);
  }
  if (!/[/:]/.test(pattern)) {
    const d = pattern.toLowerCase().replace(/^\*\./, '');
    return host === d || host.endsWith('.' + d);
  }
  return wildcard(pattern).test(url);
}

export type RuleMatchMode = 'all' | 'any';

/**
 * Does the rule apply to the subject? For shell commands, `mode` controls
 * compound commands: `all` requires every part to match (allow rules), `any`
 * is satisfied by one part (deny/ask rules).
 */
export function ruleMatches(rule: PermissionRule, subject: RuleSubject, ctx: PathContext, mode: RuleMatchMode): boolean {
  if (!toolMatches(rule, subject.tool)) return false;
  if (rule.pattern === undefined) return true;
  if (subject.command !== undefined) {
    if (commandPatternMatches(rule.pattern, subject.command) && (mode === 'any' || (subject.commandParts?.length ?? 1) <= 1)) return true;
    const parts = subject.commandParts ?? [];
    if (parts.length === 0) return false;
    return mode === 'all' ? parts.every((p) => commandPatternMatches(rule.pattern!, p)) : parts.some((p) => commandPatternMatches(rule.pattern!, p));
  }
  if (subject.path !== undefined) return pathPatternMatches(rule.pattern, subject.path, ctx);
  if (subject.url !== undefined) return urlPatternMatches(rule.pattern, subject.url);
  if (subject.key !== undefined) return wildcard(rule.pattern).test(subject.key);
  return false;
}
