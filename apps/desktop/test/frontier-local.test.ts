import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPcAgent, detectPcClis, parsePcModel, pcModels } from '../src/main/frontier-local';

const FIXTURES = resolve(__dirname, '../../../packages/harness/test/fixtures/frontier');

describe('frontier CLIs on this PC', () => {
  let bin: string;
  let work: string;
  const oldPath = process.env.PATH;
  const oldHome = process.env.HOME;

  beforeAll(() => {
    bin = mkdtempSync(join(tmpdir(), 'mp-pc-cli-'));
    work = mkdtempSync(join(tmpdir(), 'mp-pc-work-'));
    const path = join(bin, 'claude');
    writeFileSync(path, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi\nexec "${process.execPath}" "${join(FIXTURES, 'fake-claude.mjs')}" "$@"\n`);
    chmodSync(path, 0o755);
    // Only the stand-in: an empty home, and PATH with just its folder and the system's.
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    process.env.HOME = work;
  });
  afterAll(() => {
    process.env.PATH = oldPath;
    process.env.HOME = oldHome;
    rmSync(bin, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });

  it('reads pc: model ids', () => {
    expect(parsePcModel('pc:claude-code')).toEqual({ provider: 'claude', model: null });
    expect(parsePcModel('pc:codex:gpt-5.5')).toEqual({ provider: 'codex', model: 'gpt-5.5' });
    expect(parsePcModel('claude-code')).toBeNull();
    expect(parsePcModel('pc:nope')).toBeNull();
  });

  it('offers what is installed, and runs a turn with its approval answered in the app', async () => {
    await detectPcClis(true);
    const models = await pcModels();
    // The plain entry, then Claude Code's own models, all under its heading.
    expect(models.map((m) => m.id)).toEqual(['pc:claude-code', 'pc:claude-code:opus', 'pc:claude-code:fable', 'pc:claude-code:sonnet', 'pc:claude-code:haiku']);
    expect(new Set(models.map((m) => m.group))).toEqual(new Set(['Claude Code (this PC)']));
    const events: { type: string; requestId?: string }[] = [];
    const agent = await createPcAgent({ model: 'pc:claude-code', cwd: work, permissionMode: 'ask', server: null, unattended: false, onEvent: (event) => {
      events.push(event as never);
      if (event.type === 'permission_requested') agent.resolvePermission((event as unknown as { requestId: string }).requestId, { decision: 'allow_once' } as never);
    } });
    const result = await agent.run('run echo hi');
    expect(result.status).toBe('completed');
    expect(result.finalText).toContain('done');
    expect(events.some((e) => e.type === 'permission_requested')).toBe(true);
    await agent.dispose();
  }, 20_000);

  it('refuses a CLI that is not installed, and Gemini on a schedule', async () => {
    await expect(createPcAgent({ model: 'pc:codex', cwd: work, permissionMode: 'ask', server: null, unattended: false, onEvent: () => undefined })).rejects.toThrow(/not installed/);
    await expect(createPcAgent({ model: 'pc:antigravity', cwd: work, permissionMode: 'ask', server: null, unattended: true, onEvent: () => undefined })).rejects.toThrow(/drive it/);
  });
});
