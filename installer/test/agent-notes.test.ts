import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_NOTES_MARKER, writeAgentNotes } from '../src/steps/agent-notes.js';

describe('AGENTS.md and CLAUDE.md in the data directory', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const home = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-notes-'));
    dirs.push(dir);
    return dir;
  };

  it('points an agent at the guide and the setup-brief command of this checkout', () => {
    const layout = { home: home(), repo: '/opt/moonpie' };
    expect(writeAgentNotes(layout)).toEqual([join(layout.home, 'AGENTS.md'), join(layout.home, 'CLAUDE.md')]);
    const agents = readFileSync(join(layout.home, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('/opt/moonpie/docs/AI-SETUP-BRIEF.md');
    expect(agents).toContain(`/opt/moonpie/apps/server/bin/moonpie-server setup-brief --home ${layout.home}`);
    expect(readFileSync(join(layout.home, 'CLAUDE.md'), 'utf8')).toContain('AGENTS.md');
    // Rewritten next time (ours), but a file the human wrote is kept.
    writeFileSync(join(layout.home, 'CLAUDE.md'), '# my own notes\n');
    expect(writeAgentNotes(layout)).toEqual([join(layout.home, 'AGENTS.md')]);
    expect(readFileSync(join(layout.home, 'CLAUDE.md'), 'utf8')).toBe('# my own notes\n');
    expect(readFileSync(join(layout.home, 'AGENTS.md'), 'utf8').startsWith(AGENT_NOTES_MARKER)).toBe(true);
  });

  it('writes nothing in a dry run', () => {
    const layout = { home: home(), repo: '/opt/moonpie' };
    writeAgentNotes(layout, { dryRun: true });
    expect(existsSync(join(layout.home, 'AGENTS.md'))).toBe(false);
  });
});
