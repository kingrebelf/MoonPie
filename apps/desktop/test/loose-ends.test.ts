import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HarnessEvent } from '@moonpie/harness';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() }, clipboard: {}, Menu: {}, shell: {} }));

import { FileLinkService } from '../src/main/file-links';
import { fleetLinkScope, parseFleetLinkScope, touchedFromEvents } from '../src/shared/file-links';
import { describeModelError, modelErrorStatus } from '../src/shared/model-errors';
import { applyEvent, emptyTranscript, type NoticeItem } from '../src/shared/transcript';
import { api } from '../src/shared/api';
import { applySettingsPatch, defaultSettings } from '../src/shared/settings';
import { MAX_FLEET_CONCURRENCY } from '../src/shared/types';

let seq = 0;
const ev = (payload: Record<string, unknown>): HarnessEvent => {
  seq++;
  return { id: `e${seq}`, seq, ts: 1000 + seq, agentId: 'root', rootAgentId: 'root', ...payload } as unknown as HarnessEvent;
};

describe('file links in fleet and team transcripts', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it('names a fleet task with a key that round-trips and refuses odd ones', () => {
    expect(parseFleetLinkScope(fleetLinkScope('f_1', 't001'))).toEqual({ fleetId: 'f_1', taskId: 't001' });
    for (const bad of ['s_123', 'fleet:', 'fleet:f1', 'fleet:/t1', 'fleet:f1/', 'fleet:f1/a/b', 'fleet:..//t1', 'fleet:f1/..']) expect(parseFleetLinkScope(bad)).toBeNull();
  });

  it('counts files a team worker touched as the session’s', () => {
    const write = { type: 'tool_call_finished', name: 'write', ok: true, meta: { path: '/wt/worker-1/report.md', created: true } };
    const events = [ev({ type: 'worker_event', workerId: 'w1', event: write }), ev({ type: 'tool_call_finished', name: 'read', ok: true, meta: { path: '/w/a.txt' } })];
    expect(touchedFromEvents(events).map((f) => f.path)).toEqual(['/wt/worker-1/report.md', '/w/a.txt']);
  });

  it('resolves a fleet task’s words against its own folder, and only for a task that exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mp-fleet-links-'));
    dirs.push(dir);
    await writeFile(join(dir, 'radon.html'), '<p>hi</p>');
    const taskEvents = vi.fn(async () => [] as HarnessEvent[]);
    const service = new FileLinkService({
      ctx: { paths: { home: tmpdir() } } as never,
      envs: {} as never,
      sessions: { list: () => [], eventLog: async () => [] },
      window: () => null,
      fleets: { linkTarget: (fleetId, taskId) => (fleetId === 'f1' && taskId === 't001' ? { env: { kind: 'local', cwd: dir } } : null), taskEvents },
    });
    const found = await service.resolve(fleetLinkScope('f1', 't001'), ['radon.html', 'missing.txt']);
    expect(Object.keys(found)).toEqual(['radon.html']);
    expect(found['radon.html']).toMatchObject({ name: 'radon.html', remote: false, browser: true });
    expect(taskEvents).toHaveBeenCalledWith('f1', 't001');
    await expect(service.resolve(fleetLinkScope('f1', 't999'), ['radon.html'])).rejects.toThrow(/fleet task no longer exists/);
    await expect(service.resolve('s_unknown', ['radon.html'])).rejects.toThrow(/session no longer exists/);
  });
});

describe('"Agents at a time" goes to 64 everywhere', () => {
  it('uses one limit in settings and the IPC contract', () => {
    expect(MAX_FLEET_CONCURRENCY).toBe(64);
    expect(applySettingsPatch(defaultSettings(), { fleet: { defaultConcurrency: 64 } }).fleet.defaultConcurrency).toBe(64);
    expect(api['fleet.setConcurrency'].schema.safeParse({ fleetId: 'f1', concurrency: 64 }).success).toBe(true);
    expect(api['fleet.setConcurrency'].schema.safeParse({ fleetId: 'f1', concurrency: 65 }).success).toBe(false);
  });
});

describe('the .deb package', () => {
  it('suggests xdotool and ydotool for computer control', () => {
    const config = createRequire(import.meta.url)('../electron-builder.config.cjs') as { deb: { fpm?: string[]; depends: string[] } };
    const fpm = config.deb.fpm ?? [];
    const suggests = fpm.flatMap((a, i) => (a === '--deb-suggests' ? [fpm[i + 1]] : []));
    expect(suggests).toEqual(['xdotool', 'ydotool']);
    expect(config.deb.depends).not.toContain('xdotool');
  });
});

describe('model calls refused during a run', () => {
  it('words 401, 403 and 429 and leaves other errors alone', () => {
    expect(describeModelError('Model server returned 401: invalid api key', 'http')).toMatchObject({ kind: 'auth', status: 401 });
    expect(describeModelError('Model server returned 403: missing scope llm', 'http')).toMatchObject({ kind: 'scope', title: 'The API key lacks a permission this run needs' });
    expect(describeModelError('Model server returned 403: model not allowed', 'http')).toMatchObject({ kind: 'scope', title: 'The API key may not use this model' });
    expect(describeModelError('Model server returned 429: slow down', 'http')).toMatchObject({ kind: 'rate', status: 429 });
    expect(describeModelError('Model server returned 500: boom', 'http')).toBeNull();
    expect(describeModelError('Model server returned 401: x', 'tool_loop')).toBeNull();
    expect(modelErrorStatus('Model server returned 429: slow down')).toBe(429);
    expect(modelErrorStatus('read 4010 bytes')).toBeNull();
  });

  it('shows a notice with its own icon and a hint', () => {
    const t = applyEvent(emptyTranscript(), ev({ type: 'error', message: 'Model server returned 401: invalid api key', code: 'http', fatal: true }));
    const n = t.items.at(-1) as NoticeItem;
    expect(n).toMatchObject({ kind: 'notice', icon: 'key', tone: 'danger', title: 'The server did not accept the API key (401)' });
    expect(n.detail).toContain('invalid api key');
    expect(n.hint).toMatch(/Servers and keys/);
    const plain = applyEvent(emptyTranscript(), ev({ type: 'error', message: 'Stopped after 5 turns', code: 'max_turns', fatal: false })).items.at(-1) as NoticeItem;
    expect(plain).toMatchObject({ icon: 'error', title: 'Something went wrong' });
    expect(plain.hint).toBeUndefined();
  });
});
