import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { Agent, RemoteEnvironment, WebSocketWorkspaceTransport, type WebSocketLike } from '@moonpie/harness';
import type { Project } from '@moonpie/shared';
import { script, startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm } from './helpers.js';

/**
 * The remote workspace: a harness `RemoteEnvironment` on the "desktop" side, a real WebSocket (and the HTTP-NDJSON
 * mapping) in between, and the server's project sandbox on the other end.
 */
describe('remote workspace', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let project: Project;
  let dir: string;
  let secure = false;
  const open: WebSocket[] = [];

  const connectWs = async (projectId = project.id, credential = key): Promise<RemoteEnvironment> => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/projects/${projectId}/workspace`, { headers: { authorization: `Bearer ${credential}` } });
    open.push(socket);
    socket.on('error', () => undefined);
    return RemoteEnvironment.connect({ transport: new WebSocketWorkspaceTransport(socket as unknown as WebSocketLike) });
  };
  const connectHttp = (projectId = project.id, credential = key): Promise<RemoteEnvironment> =>
    RemoteEnvironment.connect({ baseUrl: `${server.base}/api/projects/${projectId}/workspace`, token: credential });

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url, agents: { projects: { max_file_bytes: 200_000 }, sandbox: { limits: { exec_timeout_s: 20 } } } });
    key = server.createKey({ name: 'desktop', scopes: ['projects', 'agents', 'llm'] }).key;
    project = (await server.call('/api/projects', { key, body: { name: 'Remote', template: 'python-script' } })).json as Project;
    dir = join(server.home, 'projects', project.id);
    secure = server.services.sandbox().info.secure;
  });
  afterAll(async () => {
    for (const socket of open) socket.close();
    await server.close();
    await llm.close();
  });

  for (const transport of ['websocket', 'http'] as const) {
    describe(`over ${transport}`, () => {
      let env: RemoteEnvironment;
      beforeAll(async () => {
        env = transport === 'websocket' ? await connectWs() : await connectHttp();
      });
      afterAll(() => env.dispose());

      it('describes the workspace', async () => {
        expect(env.root).toBe(dir);
        expect(env.cwd).toBe(dir);
        const platform = await env.platform();
        expect(platform).toMatchObject({ os: 'linux', shell: 'bash', user: 'agent', hostname: 'moonpie-sandbox' });
      });

      it('reads, writes, lists, searches and removes files in the project', async () => {
        await env.writeFile(`${transport}/notes/a.txt`, 'alpha\nneedle here\n');
        await env.writeFile(`${transport}/b.bin`, new Uint8Array([0, 1, 2, 250]));
        expect(readFileSync(join(dir, transport, 'notes', 'a.txt'), 'utf8')).toBe('alpha\nneedle here\n');
        expect(Buffer.from(await env.readFile(`${transport}/notes/a.txt`)).toString()).toBe('alpha\nneedle here\n');
        expect([...(await env.readFile(`${transport}/b.bin`))]).toEqual([0, 1, 2, 250]);
        expect(await env.stat(`${transport}/notes`)).toMatchObject({ type: 'dir', isSymlink: false });
        expect(await env.stat(`${transport}/missing`)).toBeNull();
        expect((await env.readdir(transport)).map((entry) => entry.name).sort()).toEqual(['b.bin', 'notes']);
        await env.mkdir(`${transport}/made/deep`);
        expect(existsSync(join(dir, transport, 'made', 'deep'))).toBe(true);
        expect(await env.realpath(`${transport}/notes/../notes/a.txt`)).toBe(join(dir, transport, 'notes', 'a.txt'));
        const glob = await env.glob('**/*.txt', { cwd: transport });
        expect(glob.paths).toEqual([join(dir, transport, 'notes', 'a.txt')]);
        const grep = await env.grep({ pattern: 'needle', path: transport });
        expect(grep.matches).toHaveLength(1);
        expect(grep.matches[0]).toMatchObject({ file: join(dir, transport, 'notes', 'a.txt'), line: 2 });
        await env.remove(`${transport}/made`, { recursive: true });
        expect(existsSync(join(dir, transport, 'made'))).toBe(false);
      });

      it.skipIf(transport !== 'websocket')('a catastrophic grep pattern ends with ETIMEDOUT while the server keeps answering (SEC-02)', async () => {
        await env.writeFile(`${transport}/bait/line.txt`, `${'a'.repeat(40)}!\n`);
        const started = Date.now();
        const grep = env.grep({ pattern: '^(a+)+$', path: `${transport}/bait` }).then(() => null, (error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 500));
        const asked = Date.now();
        const health = await fetch(`${server.base}/health`);
        expect(health.status).toBe(200);
        expect(Date.now() - asked).toBeLessThan(1000);
        const error = await grep;
        expect(error).toMatchObject({ code: 'ETIMEDOUT' });
        expect(Date.now() - started).toBeLessThan(15_000);
        // An ordinary pattern still works afterwards.
        expect((await env.grep({ pattern: 'a+!', path: `${transport}/bait` })).matches).toHaveLength(1);
      }, 30_000);

      it('confines file operations to the project', async () => {
        symlinkSync(join(server.home, 'secrets'), join(dir, `${transport}-escape`));
        for (const path of ['../../secrets/master.key', join(server.home, 'secrets', 'master.key'), '/etc/passwd', `${transport}-escape/master.key`]) {
          await expect(env.readFile(path), path).rejects.toMatchObject({ code: 'EOUTSIDE' });
          await expect(env.writeFile(path, 'pwned'), path).rejects.toMatchObject({ code: 'EOUTSIDE' });
        }
        await expect(env.readdir('..')).rejects.toMatchObject({ code: 'EOUTSIDE' });
        await expect(env.remove('.', { recursive: true })).rejects.toMatchObject({ code: 'EINVAL' });
        await expect(env.writeFile('.moonpie/sessions/x.jsonl', '{}')).rejects.toMatchObject({ code: 'EACCES' });
        await expect(env.glob('../**/*')).rejects.toMatchObject({ code: 'EOUTSIDE' });
        await expect(env.writeFile('too-big.bin', new Uint8Array(250_000))).rejects.toMatchObject({ code: 'EFBIG' });
        expect(readFileSync(join(server.home, 'secrets', 'master.key')).length).toBeGreaterThan(0);
      });

      it('runs commands in the sandbox and streams their output', async (context) => {
        if (!secure) return context.skip();
        const chunks: string[] = [];
        const result = await env.exec(`python3 main.py remote; echo "second line"; cat ${server.home}/secrets/master.key; echo "cat=$?"; id -un`, { onOutput: (chunk) => chunks.push(chunk.data) });
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Hello, remote!');
        expect(result.stdout).toContain('cat=1');
        expect(result.stdout).toContain('agent');
        expect(result.stdout).not.toContain(readFileSync(join(server.home, 'secrets', 'master.key'), 'utf8').slice(0, 10));
        expect(chunks.join('')).toContain('second line');
        const sub = await env.exec('pwd', { cwd: `${transport}/notes` });
        expect(sub.stdout.trim()).toBe(join(dir, transport, 'notes'));
        const outside = await env.exec('pwd', { cwd: '/etc' });
        expect(outside.exitCode).toBe(126);
        const failed = await env.exec('exit 7');
        expect(failed.exitCode).toBe(7);
      });

      it('cancels a running command when the client aborts', async (context) => {
        if (!secure) return context.skip();
        const controller = new AbortController();
        const started = Date.now();
        const running = env.exec('echo started; sleep 15; echo finished > should-not-exist.txt', { signal: controller.signal });
        setTimeout(() => controller.abort(), 500);
        const result = await running;
        expect(result.aborted).toBe(true);
        expect(Date.now() - started).toBeLessThan(6000);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(existsSync(join(dir, 'should-not-exist.txt'))).toBe(false);
      }, 20_000);

      it('runs background processes in the sandbox', async (context) => {
        if (!secure) return context.skip();
        const handle = await env.spawnBackground('for i in 1 2 3; do echo "tick $i"; sleep 0.2; done; ls /home');
        const output = await waitFor(async () => {
          const read = await env.readBackground(handle.id);
          return read.status === 'exited' ? read : null;
        }, 10_000, 'the background process');
        expect(output.output).toContain('tick 3');
        expect(output.output.trim().endsWith('agent')).toBe(true);
        expect((await env.listBackground()).some((proc) => proc.id === handle.id && proc.command.includes('tick'))).toBe(true);
      });
    });
  }

  it('lets a local harness agent work on the server project through the socket', async (context) => {
    if (!secure) return context.skip();
    // The "desktop" side: an Agent whose tools act on the server project. Its model is the fake, called directly.
    llm.responder = script([
      { toolCalls: [{ name: 'write', arguments: { path: 'remote_agent.py', content: 'print("written by a remote agent")\n' } }] },
      { toolCalls: [{ name: 'bash', arguments: { command: 'python3 remote_agent.py' } }] },
      (request) => ({ content: `Output was: ${String(request.body.messages.filter((message) => message.role === 'tool').at(-1)?.content).trim()}` }),
    ]);
    const env = await connectWs();
    const agent = new Agent({ llm: { baseUrl: llm.url, model: 'fake-model' }, env, permissionMode: 'bypass', memory: false, skills: false, autoTitle: false });
    const result = await agent.run('Write remote_agent.py and run it.');
    expect(result.status).toBe('completed');
    expect(result.finalText).toContain('written by a remote agent');
    expect(readFileSync(join(dir, 'remote_agent.py'), 'utf8')).toContain('written by a remote agent');
    await agent.dispose();
    await env.dispose();
  }, 30_000);

  it('authenticates by API key with the projects scope, and only for visible projects', async () => {
    const status = (credential: string | null, projectId = project.id): Promise<number> =>
      new Promise((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/projects/${projectId}/workspace`, credential ? { headers: { authorization: `Bearer ${credential}` } } : {});
        socket.once('open', () => {
          socket.close();
          resolve(101);
        });
        socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        socket.once('error', () => undefined);
      });
    expect(await status(key)).toBe(101);
    expect(await status(null)).toBe(403);
    expect(await status('mp_wrongkey_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).toBe(401);
    const agentsOnly = server.createKey({ name: 'agents-only', scopes: ['agents', 'llm'] }).key;
    expect(await status(agentsOnly)).toBe(403);
    const stranger = server.createKey({ name: 'stranger', scopes: ['projects'] }).key;
    expect(await status(stranger)).toBe(404);
    expect(await status(key, 'prj_doesnotexist0000')).toBe(404);
    await expect(connectHttp(project.id, stranger)).rejects.toThrow();
    await expect(connectHttp(project.id, 'mp_wrongkey_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).rejects.toMatchObject({ code: 'EAUTH' });
    const rpc = await server.call(`/api/projects/${project.id}/workspace/rpc`, { key: stranger, body: { op: 'read_file', path: 'main.py' } });
    expect(rpc.status).toBe(404);
  });

  it('runs commands only for credentials that may run agents without asking: files only for a projects-only key or an ask-capped one', async () => {
    const owner = server.createKey({ name: 'files-only', scopes: ['projects'] });
    const shared = (await server.call('/api/projects', { key: owner.key, body: { name: 'files only' } })).json as Project;
    const lines = async (credential: string, body: unknown): Promise<{ t: string; code?: string; message?: string; value?: { execEnabled?: boolean } }[]> =>
      (await server.call(`/api/projects/${shared.id}/workspace/rpc`, { key: credential, body })).text.trim().split('\n').map((line) => JSON.parse(line));
    const [info] = await lines(owner.key, { op: 'info' });
    expect(info?.value?.execEnabled).toBe(false);
    for (const op of [{ op: 'exec', command: 'echo hi' }, { op: 'bg_spawn', command: 'sleep 1' }]) {
      const [frame] = await lines(owner.key, op);
      expect(frame).toMatchObject({ t: 'error', code: 'EEXECDENIED' });
      expect(frame?.message).toMatch(/agents scope/);
    }
    // Files still work.
    await lines(owner.key, { op: 'write_file', path: 'f.txt', dataBase64: Buffer.from('ok').toString('base64') });
    expect((await lines(owner.key, { op: 'read_file', path: 'f.txt' }))[0]?.t).toBe('result');
    // Over the WebSocket the same.
    const env = await connectWs(shared.id, owner.key);
    await expect(env.exec('echo hi')).rejects.toMatchObject({ code: 'EEXECDENIED' });
    await env.dispose();

    // A key with agents but capped at `ask` cannot either: the server would not see the approvals.
    const capped = server.createKey({ name: 'capped', scopes: ['projects', 'agents'] });
    const mine = (await server.call('/api/projects', { key: capped.key, body: { name: 'capped' } })).json as Project;
    server.app.ctx.config.patch({ agents: { sessions: { key_max_mode: { [capped.api_key.id]: 'ask' } } } });
    try {
      const frames = (await server.call(`/api/projects/${mine.id}/workspace/rpc`, { key: capped.key, body: { op: 'exec', command: 'echo hi' } })).text.trim().split('\n').map((line) => JSON.parse(line) as { code?: string; message?: string });
      expect(frames[0]).toMatchObject({ code: 'EEXECDENIED' });
      expect(frames[0]?.message).toMatch(/capped at ask/);
    } finally {
      server.app.ctx.config.patch({ agents: { sessions: { key_max_mode: { [capped.api_key.id]: 'auto' } } } });
    }
  });

  it('closes workspace sockets when the project is deleted', async () => {
    const doomed = (await server.call('/api/projects', { key, body: { name: 'doomed' } })).json as Project;
    const env = await connectWs(doomed.id);
    writeFileSync(join(server.home, 'projects', doomed.id, 'x.txt'), 'x');
    expect(Buffer.from(await env.readFile('x.txt')).toString()).toBe('x');
    await server.call(`/api/projects/${doomed.id}`, { key, method: 'DELETE' });
    await expect(env.readFile('x.txt')).rejects.toThrow();
  });
});

describe('disk quota while commands run', () => {
  it('stops a command that fills the project past its quota, and refuses new ones until files are removed', async (context) => {
    const llm = await startFakeLlm();
    const server = await startAgentServer({ llmUrl: llm.url, agents: { projects: { max_bytes: 1024 * 1024, quota_check_interval_s: 1 } } });
    try {
      if (!server.services.sandbox().info.secure) return context.skip();
      const key = server.createKey({ scopes: ['projects', 'agents'] }).key;
      const project = (await server.call('/api/projects', { key, body: { name: 'filler' } })).json as Project;
      const env = await RemoteEnvironment.connect({ baseUrl: `${server.base}/api/projects/${project.id}/workspace`, token: key });
      const started = Date.now();
      // 400 kB every 100 ms, forever: each file is under the remaining-quota file limit, the total is not.
      const result = await env.exec('i=0; while true; do i=$((i+1)); head -c 400000 /dev/zero > "fill-$i.bin" || true; sleep 0.1; done', { timeoutMs: 60_000 });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(15_000);
      expect(result.exitCode).not.toBe(0);
      const flagged = (await server.call(`/api/projects/${project.id}`, { key })).json as Project;
      expect(flagged.over_quota).toBe(true);
      // It was stopped soon after crossing the line, not after filling the disk.
      expect(flagged.size_bytes).toBeLessThan(40 * 1024 * 1024);

      const refused = await env.exec('echo hi');
      expect(refused.exitCode).toBe(126);
      expect(refused.stderr).toContain('over its disk quota');
      await expect(env.writeFile('more.txt', 'x')).rejects.toMatchObject({ code: 'EDQUOT' });
      const put = await server.call(`/api/projects/${project.id}/files/more.txt`, { key, method: 'PUT', body: 'x', headers: { 'content-type': 'text/plain' } });
      expect(put.status).toBe(413);

      // Removing files (which is always allowed) brings the project back.
      const names = (await env.readdir('.')).filter((entry) => entry.name.startsWith('fill-')).map((entry) => entry.name);
      expect(names.length).toBeGreaterThan(2);
      for (const name of names) await env.remove(name);
      await waitFor(async () => !((await server.call(`/api/projects/${project.id}`, { key })).json as Project).over_quota, 8000, 'the quota flag to clear');
      expect((await env.exec('echo back')).stdout.trim()).toBe('back');
      await env.dispose();
    } finally {
      await server.close();
      await llm.close();
    }
  }, 60_000);
});
