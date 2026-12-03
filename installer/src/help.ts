/**
 * The settings help registry (@moonpie/shared `help/`) in the wizard: a prompt about a setting can offer "? More
 * about this", which prints the same explanation, risks and examples the web UI shows, and asks again.
 */
import { helpFor, type SettingHelp } from '@moonpie/shared';

export const HELP_CHOICE = '__help__' as const;
const RISK = { safe: 'Low risk', caution: 'Caution', danger: 'Danger' } as const;

/** Plain-text help for a registry key, for a terminal note: `null` when there is no entry. */
export function helpText(key: string): { title: string; body: string } | null {
  const h: SettingHelp | undefined = helpFor(key);
  if (!h) return null;
  const plain = (t: string): string => t.replace(/`([^`]+)`/g, '$1');
  const lines = [plain(h.summary), '', plain(h.details), '', `When to change it: ${plain(h.when)}`, '', `${RISK[h.risk]}.`];
  for (const r of h.risks ?? []) lines.push(`  - ${plain(r)}`);
  if (h.examples?.length) lines.push('', 'What could go wrong, for example:', ...h.examples.slice(0, 2).map((e) => `  "${plain(e)}"`));
  lines.push('', `Recommended: ${plain(h.recommended)}`);
  return { title: h.title ?? key.split('.').pop() ?? key, body: lines.join('\n') };
}

/** The one-line summary for a prompt's hint, or undefined. */
export const helpSummary = (key: string): string | undefined => helpFor(key)?.summary.replace(/`([^`]+)`/g, '$1');

type Option<T extends string> = { value: T; label: string; hint?: string };

/**
 * A select with a last option that explains the setting: choosing it prints the help and asks the same question again.
 * `select` and `note` are the wizard's own prompt functions.
 */
export async function selectWithHelp<T extends string>(
  select: (message: string, options: Option<T | typeof HELP_CHOICE>[], initial?: T | typeof HELP_CHOICE) => Promise<T | typeof HELP_CHOICE>,
  note: (body: string, title: string) => void,
  key: string,
  message: string,
  options: Option<T>[],
  initial?: T,
): Promise<T> {
  const help = helpText(key);
  const all: Option<T | typeof HELP_CHOICE>[] = help ? [...options, { value: HELP_CHOICE, label: '? More about this', hint: 'what it does, the risks, examples' }] : options;
  for (;;) {
    const answer = await select(message, all, initial);
    if (answer !== HELP_CHOICE) return answer;
    if (help) note(help.body, help.title);
  }
}
