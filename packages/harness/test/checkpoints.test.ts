import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent/agent.js';
import { CheckpointError, CheckpointStore, checkpointDirFor } from '../src/checkpoints/store.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEventOf } from '../src/events.js';
import { SessionStore } from '../src/session/store.js';
import { stripRevertNote } from '@moonpie/shared';
import { editTool, multiEditTool, writeTool } from '../src/tools/index.js';
import { makeCtx } from './helpers/ctx.js';
import { FakeLlmServer } from './helpers/fake-llm.js';
import { exists, read, tmpDir, write } from './helpers/tmp.js';

const envs: LocalEnvironment[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) await e.dispose();
});

async function setup(limits: ConstructorParameters<typeof CheckpointStore>[1] = {}) {
  const dir = await tmpDir('mp-cp-');
  const work = nodePath.join(dir, 'work');
  await fs.mkdir(work, { recursive: true });
  const env = new LocalEnvironment({ cwd: work });
  envs.push(env);
  const store = new CheckpointStore(nodePath.join(dir, 'ses_x.checkpoints'), limits);
  /** Run tool calls as one turn. */
  const turn = (prompt: string) => {
    const recorder = store.recorder(env, { prompt });
    let n = 0;
    const ctx = () => makeCtx(env, { toolCallId: `call_${++n}`, services: { todos: { get: () => [], set: () => {} }, checkpoints: recorder } });
    return { recorder, ctx };
  };
  return { dir, work, env, store, turn };
}

describe('CheckpointStore', () => {
  it('reverts a turn: restores edited files and deletes created ones', async () => {
    const { work, env, store, turn } = await setup();
    await write(work, 'a.txt', 'one\ntwo\n');
    const t = turn('change a, add b');
    const r1 = await editTool.execute({ path: 'a.txt', old_string: 'two', new_string: 'TWO' }, t.ctx());
    expect(r1.meta).toMatchObject({ checkpoint: t.recorder.turnId });
    await writeTool.execute({ path: 'sub/b.txt', content: 'new file' }, t.ctx());
    await multiEditTool.execute({ path: 'a.txt', edits: [{ old_string: 'one', new_string: 'ONE' }] }, t.ctx());
    expect(await read(work, 'a.txt')).toBe('ONE\nTWO\n');

    const [info] = await store.list();
    expect(info).toMatchObject({ id: t.recorder.turnId, prompt: 'change a, add b', reverted: false });
    expect(info!.files.map((f) => [nodePath.basename(f.path), f.created, f.revertible])).toEqual([
      ['a.txt', false, true],
      ['b.txt', true, true],
    ]);

    const report = await store.revert(env, { turnId: t.recorder.turnId });
    expect(report).toMatchObject({ ok: true, refused: false });
    expect(report.restored.map((p) => nodePath.basename(p))).toEqual(['a.txt']);
    expect(report.deleted.map((p) => nodePath.basename(p))).toEqual(['b.txt']);
    expect(await read(work, 'a.txt')).toBe('one\ntwo\n');
    expect(await exists(nodePath.join(work, 'sub/b.txt'))).toBe(false);
    expect((await store.get(t.recorder.turnId))!.reverted).toBe(true);
    await expect(store.revert(env, { turnId: t.recorder.turnId })).rejects.toMatchObject({ code: 'already_reverted' });
  });

  it('refuses when a file changed since, and reports why; skipConflicts reverts the rest', async () => {
    const { work, env, store, turn } = await setup();
    await write(work, 'a.txt', 'a');
    await write(work, 'b.txt', 'b');
    const t = turn('edit both');
    await writeTool.execute({ path: 'a.txt', content: 'A' }, t.ctx());
    await writeTool.execute({ path: 'b.txt', content: 'B' }, t.ctx());
    await writeTool.execute({ path: 'c.txt', content: 'C' }, t.ctx());
    await fs.writeFile(nodePath.join(work, 'a.txt'), 'user changed it');
    await fs.rm(nodePath.join(work, 'c.txt'));

    const refused = await store.revert(env, { turnId: t.recorder.turnId });
    expect(refused).toMatchObject({ ok: false, refused: true, restored: [], deleted: [] });
    expect(refused.conflicts).toEqual([{ path: nodePath.join(work, 'a.txt'), reason: 'changed', detail: expect.stringContaining('changed') }]);
    expect(await read(work, 'b.txt')).toBe('B');

    const partial = await store.revert(env, { turnId: t.recorder.turnId }, { skipConflicts: true });
    expect(partial).toMatchObject({ ok: false, refused: false });
    expect(partial.restored).toEqual([nodePath.join(work, 'b.txt')]);
    expect(await read(work, 'a.txt')).toBe('user changed it');
    expect(await read(work, 'b.txt')).toBe('b');
  });

  it('needs later turns that touched the same file reverted first; all reverts every turn', async () => {
    const { work, env, store, turn } = await setup();
    await write(work, 'a.txt', 'v0');
    const t1 = turn('first');
    await writeTool.execute({ path: 'a.txt', content: 'v1' }, t1.ctx());
    await writeTool.execute({ path: 'new.txt', content: 'n' }, t1.ctx());
    const t2 = turn('second');
    await writeTool.execute({ path: 'a.txt', content: 'v2' }, t2.ctx());
    await writeTool.execute({ path: 'new.txt', content: 'n2' }, t2.ctx());

    const blocked = await store.revert(env, { turnId: t1.recorder.turnId });
    expect(blocked.refused).toBe(true);
    expect(blocked.conflicts.map((c) => c.reason)).toEqual(['later_turn', 'later_turn']);

    const all = await store.revert(env, { all: true });
    expect(all).toMatchObject({ ok: true, turnIds: [t1.recorder.turnId, t2.recorder.turnId] });
    expect(await read(work, 'a.txt')).toBe('v0');
    expect(await exists(nodePath.join(work, 'new.txt'))).toBe(false);
    await expect(store.revert(env, { all: true })).rejects.toBeInstanceOf(CheckpointError);
  });

  it('reverting the later turn first, then the earlier one, works step by step', async () => {
    const { work, env, store, turn } = await setup();
    await write(work, 'a.txt', 'v0');
    const t1 = turn('first');
    await writeTool.execute({ path: 'a.txt', content: 'v1' }, t1.ctx());
    const t2 = turn('second');
    await writeTool.execute({ path: 'a.txt', content: 'v2' }, t2.ctx());
    expect((await store.revert(env, { turnId: t2.recorder.turnId })).ok).toBe(true);
    expect(await read(work, 'a.txt')).toBe('v1');
    expect((await store.revert(env, { turnId: t1.recorder.turnId })).ok).toBe(true);
    expect(await read(work, 'a.txt')).toBe('v0');
  });

  it('keeps binary originals byte for byte', async () => {
    const { work, env, store, turn } = await setup();
    const bytes = Uint8Array.from([0, 1, 2, 255, 254, 0, 10]);
    await write(work, 'blob.bin', bytes);
    const t = turn('overwrite');
    await writeTool.execute({ path: 'blob.bin', content: 'text now' }, t.ctx());
    await store.revert(env, { turnId: t.recorder.turnId });
    expect(new Uint8Array(await fs.readFile(nodePath.join(work, 'blob.bin')))).toEqual(bytes);
  });

  it('does not copy files over the size limit and says so', async () => {
    const { work, env, store, turn } = await setup({ maxFileBytes: 10 });
    await write(work, 'big.txt', 'x'.repeat(50));
    const t = turn('big');
    const res = await writeTool.execute({ path: 'big.txt', content: 'small' }, t.ctx());
    expect(res.meta).toMatchObject({ checkpoint: t.recorder.turnId, checkpointSkipped: 'too_large' });
    const report = await store.revert(env, { turnId: t.recorder.turnId });
    expect(report.skipped).toEqual([{ path: nodePath.join(work, 'big.txt'), reason: 'too_large', detail: expect.any(String) }]);
    expect(report.ok).toBe(false);
    expect(await read(work, 'big.txt')).toBe('small');
  });

  it('drops the oldest turns to stay within the space budget', async () => {
    const { work, env, store, turn } = await setup({ maxTotalBytes: 25 });
    await write(work, 'a.txt', 'a'.repeat(10));
    await write(work, 'b.txt', 'b'.repeat(10));
    await write(work, 'c.txt', 'c'.repeat(10));
    const t1 = turn('1');
    await writeTool.execute({ path: 'a.txt', content: 'A' }, t1.ctx());
    const t2 = turn('2');
    await writeTool.execute({ path: 'b.txt', content: 'B' }, t2.ctx());
    const t3 = turn('3');
    await writeTool.execute({ path: 'c.txt', content: 'C' }, t3.ctx());
    const list = await store.list();
    expect(list.map((t) => t.pruned)).toEqual([true, false, false]);
    await expect(store.revert(env, { turnId: t1.recorder.turnId })).rejects.toMatchObject({ code: 'pruned' });
    expect((await fs.readdir(nodePath.join(store.dir, 'blobs'))).length).toBe(2);
    expect((await store.revert(env, { turnId: t3.recorder.turnId })).ok).toBe(true);
  });

  it('keeps only the newest turns', async () => {
    const { work, store, turn } = await setup({ maxTurns: 2 });
    for (let i = 0; i < 4; i++) {
      const t = turn(`turn ${i}`);
      await writeTool.execute({ path: 'a.txt', content: String(i) }, t.ctx());
    }
    expect((await store.list()).map((t) => t.prompt)).toEqual(['turn 2', 'turn 3']);
    expect(await read(work, 'a.txt')).toBe('3');
  });

  it('rejects malformed turn ids and unknown turns', async () => {
    const { env, store } = await setup();
    await expect(store.revert(env, { turnId: '../../etc' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(store.revert(env, { turnId: 'cp_abcdef123' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(store.revert(env, { all: true })).rejects.toMatchObject({ code: 'nothing_to_revert' });
  });

  it('gives a revert note once', async () => {
    const { work, env, store, turn } = await setup();
    const t = turn('x');
    await writeTool.execute({ path: 'n.txt', content: 'n' }, t.ctx());
    expect(await store.takeRevertNote()).toBeNull();
    await store.revert(env, { turnId: t.recorder.turnId });
    expect(await store.takeRevertNote()).toContain(nodePath.join(work, 'n.txt'));
    expect(await store.takeRevertNote()).toBeNull();
  });

  it('tools work unchanged without a recorder', async () => {
    const { work, env } = await setup();
    const res = await writeTool.execute({ path: 'z.txt', content: 'z' }, makeCtx(env));
    expect(res.meta?.checkpoint).toBeUndefined();
    expect(await read(work, 'z.txt')).toBe('z');
  });
});

describe('Agent checkpoints', () => {
  let server: FakeLlmServer;
  beforeEach(async () => {
    server = await new FakeLlmServer().start();
  });
  afterEach(async () => {
    await server.close();
  });

  async function agentRig(extra: { incognito?: boolean } = {}) {
    const dir = await tmpDir('mp-cpa-');
    const work = nodePath.join(dir, 'work');
    await fs.mkdir(work, { recursive: true });
    await write(work, 'a.txt', 'original');
    const env = new LocalEnvironment({ cwd: work });
    envs.push(env);
    const sessions = new SessionStore(nodePath.join(dir, 'sessions'));
    const handle = await sessions.create({ cwd: work, envId: 'local', model: 'fake' });
    const finished: HarnessEventOf<'tool_call_finished'>[] = [];
    const agent = new Agent({
      llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 1, baseDelayMs: 5 } },
      env,
      permissionMode: 'bypass',
      memory: false,
      skills: false,
      autoTitle: false,
      session: handle,
      ...extra,
    });
    agent.on((e) => {
      if (e.type === 'tool_call_finished') finished.push(e);
    });
    return { dir, work, agent, sessions, handle, finished };
  }

  it('records a turn per run next to the session file, reverts it and tells the model', async () => {
    const r = await agentRig();
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'a.txt', content: 'changed' } }] }, { content: 'done' });
    await r.agent.run('change a.txt');
    const turnId = r.finished[0]!.meta?.checkpoint as string;
    expect(turnId).toMatch(/^cp_/);
    expect(r.agent.checkpoints!.dir).toBe(checkpointDirFor(r.handle.filePath));

    const report = await r.agent.revertCheckpoint({ turnId });
    expect(report.ok).toBe(true);
    expect(await read(r.work, 'a.txt')).toBe('original');

    server.enqueue({ content: 'ok' });
    await r.agent.run('next');
    const last = server.requests[server.requests.length - 1]!;
    expect(last.lastUser).toContain('reverted the file changes');
    expect(stripRevertNote(last.lastUser)).toBe('next');

    // Deleting the session removes its copies.
    await r.agent.idle();
    await r.sessions.delete(r.handle.id);
    expect(await exists(checkpointDirFor(r.handle.filePath))).toBe(false);
  });

  it('keeps nothing for an incognito session', async () => {
    const r = await agentRig({ incognito: true });
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'a.txt', content: 'changed' } }] }, { content: 'done' });
    await r.agent.run('change a.txt');
    expect(r.agent.checkpoints).toBeNull();
    expect(r.finished[0]!.meta?.checkpoint).toBeUndefined();
    expect(await exists(checkpointDirFor(r.handle.filePath))).toBe(false);
  });

  it('sub-agents record into the parent turn', async () => {
    const r = await agentRig();
    server.responder = (req) => {
      const sys = req.system;
      if (req.index === 0) return { toolCalls: [{ name: 'agent', arguments: { description: 'edit', prompt: 'write b.txt' } }] };
      if (sys.includes('sub-agent') || req.lastUser === 'write b.txt') {
        const done = req.body.messages.some((m: any) => m.role === 'tool');
        return done ? { content: 'sub done' } : { toolCalls: [{ name: 'write', arguments: { path: 'b.txt', content: 'b' } }] };
      }
      return { content: 'all done' };
    };
    await r.agent.run('delegate');
    const turns = await r.agent.checkpoints!.list();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.files.map((f) => nodePath.basename(f.path))).toEqual(['b.txt']);
    expect((await r.agent.revertCheckpoint({ all: true })).deleted).toHaveLength(1);
  });
});
