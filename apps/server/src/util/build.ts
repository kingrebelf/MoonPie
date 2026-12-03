import { execFileSync } from 'node:child_process';

/**
 * The exact build: the git commit this server was started from and when it was made. A release deployed from a git
 * checkout or worktree names its commit; an install without git reports null.
 */
export const BUILD: { commit: string; committed_at: number } | null = (() => {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%h %ct'], { cwd: new URL('.', import.meta.url), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', LANG: 'C' } }).trim();
    const [commit, at] = out.split(' ');
    return commit && /^[0-9a-f]{7,40}$/.test(commit) ? { commit, committed_at: Number(at) } : null;
  } catch {
    return null;
  }
})();
