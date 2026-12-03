import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Layout } from '../answers.js';
import { writeFileAtomic } from '../util.js';

/**
 * `AGENTS.md` and `CLAUDE.md` in the data directory, for an AI coding agent opened there rather than in the
 * checkout: where the setup guide is and which command to run first. Written at install and upgrade. A file the
 * human wrote (one without our marker) is left alone. No secret and no host name goes into it, only paths.
 */
export const AGENT_NOTES_MARKER = '<!-- written by moonpie-setup; it is rewritten at the next install or upgrade -->';

export function agentNotes(layout: Pick<Layout, 'home' | 'repo'>): { agents: string; claude: string } {
  const server = join(layout.repo, 'apps', 'server', 'bin', 'moonpie-server');
  const guide = join(layout.repo, 'docs', 'AI-SETUP-BRIEF.md');
  const agents = `${AGENT_NOTES_MARKER}
# Moon-Pie data directory: notes for AI coding agents

This is the data directory of a Moon-Pie server (config.json, logs/, db/, models/, secrets/). The code and the docs
are in the checkout at \`${layout.repo}\`.

Asked to set this install up, harden it or put it online (tunnel, DNS, HTTPS, host names, desktop downloads, bots)?

1. Read \`${guide}\`.
2. Run \`${server} setup-brief --home ${layout.home}\`: the current state, a checklist and the next step, with no
   secrets in it.
3. Never read \`secrets/\`, and never ask for or print a password, API key, tunnel token or TOTP code. Ask the human
   before DNS changes, router ports, anything that costs money, \`sudo\` or restarting the server.
`;
  const claude = `${AGENT_NOTES_MARKER}
Read AGENTS.md in this directory: it applies to Claude too. First steps: read \`${guide}\`, then run
\`${server} setup-brief --home ${layout.home}\`.
`;
  return { agents, claude };
}

/** Write both files unless the human has their own there. Returns what was written (for the install log). */
export function writeAgentNotes(layout: Pick<Layout, 'home' | 'repo'>, options: { dryRun?: boolean } = {}): string[] {
  const notes = agentNotes(layout);
  const written: string[] = [];
  for (const [name, content] of [['AGENTS.md', notes.agents], ['CLAUDE.md', notes.claude]] as const) {
    const file = join(layout.home, name);
    if (existsSync(file) && !readFileSync(file, 'utf8').startsWith(AGENT_NOTES_MARKER)) continue;
    if (!options.dryRun) writeFileAtomic(file, content, 0o644);
    written.push(file);
  }
  return written;
}
