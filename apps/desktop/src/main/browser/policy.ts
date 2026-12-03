/**
 * Permission rules for the `browser` tool, added to a workspace's rules when an agent is built.
 *
 * - Host rules written for `web_fetch` apply to opening pages in the browser too: `web_fetch(domain:x)` in allow,
 *   ask or deny becomes `browser(domain:x)` in the same list, and a bare `web_fetch` becomes `browser(http*://*)`,
 *   which matches opening any page (only `open` carries a URL; clicks and submits do not).
 * - Auto mode with "fetch pages without asking" (`permissions.autoApproveWebFetch`) opens pages without asking.
 * - Auto mode with "submit forms without asking" (`browser.autoSubmit`) allows `browser(submit:*)`. Off by default:
 *   a form submit asks in Ask and Auto mode alike.
 */
import type { PermissionMode, RuleSet } from '../../shared/types.js';

/** Matches every call that carries a URL, i.e. every `open`. */
export const BROWSER_OPEN_RULE = 'browser(http*://*)';
export const BROWSER_SUBMIT_RULE = 'browser(submit:*)';

function mirror(rule: string): string | null {
  const r = rule.trim();
  if (r === 'web_fetch' || r === 'web_fetch()' || r === 'web_fetch(*)') return BROWSER_OPEN_RULE;
  const m = /^web_fetch\s*\(([\s\S]+)\)$/.exec(r);
  return m ? `browser(${m[1]!.trim()})` : null;
}

function withMirrored(list: string[], extra: string[] = []): string[] {
  const out = [...list];
  for (const r of [...list.map(mirror), ...extra]) if (r && !out.includes(r)) out.push(r);
  return out;
}

export function withBrowserPolicy(rules: RuleSet, opts: { mode: PermissionMode; autoApproveOpen: boolean; autoSubmit: boolean; browserEnabled: boolean }): RuleSet {
  if (!opts.browserEnabled) return rules;
  const autoAllow: string[] = [];
  if (opts.mode === 'auto' && opts.autoApproveOpen) autoAllow.push(BROWSER_OPEN_RULE);
  if (opts.mode === 'auto' && opts.autoSubmit) autoAllow.push(BROWSER_SUBMIT_RULE);
  return { allow: withMirrored(rules.allow, autoAllow), ask: withMirrored(rules.ask), deny: withMirrored(rules.deny) };
}
