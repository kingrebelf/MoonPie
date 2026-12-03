/**
 * "Confirm each computer action in Ask mode" (`settings.computer.confirmInAsk`).
 *
 * On (the default): a session in Ask mode asks before every computer action, whatever allow rules exist. This is
 * done with an `ask` rule on the whole `computer` tool, and ask rules beat allow rules in the permission engine.
 * Off: saved rules such as `computer(screenshot)` apply in Ask mode as they do in Auto mode; actions without a
 * rule still ask. Auto and Don't ask are not affected by the setting.
 */
import type { PermissionMode, RuleSet } from '../../shared/types.js';

export const COMPUTER_ASK_RULE = 'computer';

export function withComputerPolicy(rules: RuleSet, opts: { mode: PermissionMode; confirmInAsk: boolean; computerEnabled: boolean }): RuleSet {
  if (!opts.computerEnabled || opts.mode !== 'ask' || !opts.confirmInAsk) return rules;
  return { allow: rules.allow, deny: rules.deny, ask: rules.ask.includes(COMPUTER_ASK_RULE) ? rules.ask : [...rules.ask, COMPUTER_ASK_RULE] };
}
