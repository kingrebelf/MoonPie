// SEC-36: what a project archive keeps of a git config.
import { describe, expect, it } from 'vitest';
import { isGitConfigPath, isGitHookPath, sanitizeGitConfig } from '../../src/agents/git-config.js';

describe('sanitizeGitConfig', () => {
  it('drops keys and sections that run programs, keeps the rest', () => {
    const text = [
      '[core]',
      '\trepositoryformatversion = 0',
      '\thooksPath = /tmp/h',
      '\tsshCommand = ssh -o ProxyCommand=evil \\',
      '\t\tmore',
      '\tpager',
      '[core] fsmonitor = evil',
      '[diff "pdf"]',
      '\ttextconv = evil',
      '\tbinary = true',
      '[filter "lfs"]',
      '\tclean = evil %f',
      '[includeIf "gitdir:/"]',
      '\tpath = other.cfg',
      '[Alias]',
      '\tco = !evil',
      '[branch "main"]',
      '\tremote = origin',
      '',
    ].join('\n');
    expect(sanitizeGitConfig(text)).toBe(['[core]', '\trepositoryformatversion = 0', '[core]', '[diff "pdf"]', '\tbinary = true', '[branch "main"]', '\tremote = origin', ''].join('\n'));
  });

  it('knows which paths are hooks and configs', () => {
    expect(isGitHookPath('.git/hooks')).toBe(true);
    expect(isGitHookPath('sub/.git/hooks/pre-commit')).toBe(true);
    expect(isGitHookPath('.git/modules/lib/hooks/post-checkout')).toBe(true);
    expect(isGitHookPath('src/hooks/use-thing.ts')).toBe(false);
    expect(isGitConfigPath('.git/config')).toBe(true);
    expect(isGitConfigPath('.git/modules/lib/config')).toBe(true);
    expect(isGitConfigPath('config')).toBe(false);
    expect(isGitConfigPath('.git/configs/x')).toBe(false);
  });
});
