import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HELP_CHOICE, helpSummary, helpText, selectWithHelp } from '../src/help.js';

describe('settings help in the wizard', () => {
  it('prints the registry text without code marks, with risks, examples and the recommendation', () => {
    const help = helpText('agents.sessions.max_mode');
    expect(help).not.toBeNull();
    expect(help?.body).toContain('When to change it:');
    expect(help?.body).toContain('Recommended:');
    expect(help?.body).not.toContain('`');
    expect(helpText('listeners.*.host')?.body).toMatch(/Danger\./);
    expect(helpText('no.such.setting')).toBeNull();
    expect(helpSummary('settings.mail.secure')).toBeTruthy();
  });

  it('offers "? More about this", shows the help, and asks again', async () => {
    const asked: string[][] = [];
    const notes: string[] = [];
    const answers: string[] = [HELP_CHOICE, 'lan'];
    const select = async (_m: string, options: { value: string }[]): Promise<string> => {
      asked.push(options.map((o) => o.value));
      return answers.shift() as string;
    };
    const answer = await selectWithHelp(select, (_body, title) => notes.push(title), 'listeners.*.host', 'Who may connect?', [{ value: 'loopback', label: 'a' }, { value: 'lan', label: 'b' }], 'loopback');
    expect(answer).toBe('lan');
    expect(asked).toHaveLength(2);
    expect(asked[0]).toEqual(['loopback', 'lan', HELP_CHOICE]);
    expect(notes).toHaveLength(1);
  });

  it('is used by the wizard for the settings it asks about', () => {
    const wizard = readFileSync(resolve(import.meta.dirname, '../src/wizard.ts'), 'utf8');
    for (const key of ['listeners.*.host', 'agents.sessions.max_mode', 'settings.mail.secure']) {
      expect(wizard).toContain(`'${key}'`);
      expect(helpText(key), key).not.toBeNull();
    }
  });
});
