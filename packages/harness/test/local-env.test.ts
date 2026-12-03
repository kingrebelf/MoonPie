import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalEnvironment, MAX_FINISHED_BACKGROUND } from '../src/env/local.js';
import { jsGlob, jsGrep, looksBinary } from '../src/env/search.js';
import { shQuote, psQuote, posixEnvPrefix } from '../src/env/shell.js';
import { bashOutputTool, bashTool, killBashTool } from '../src/tools/index.js';
import { makeCtx } from './helpers/ctx.js';
import { exists, tmpDir, waitFor, write } from './helpers/tmp.js';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('LocalEnvironment.exec', () => {
  it('captures stdout, stderr and the exit code', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const r = await env.exec('echo out; echo err >&2; exit 3');
    expect(r).toEqual({ exitCode: 3, stdout: 'out\n', stderr: 'err\n', timedOut: false, aborted: false });
  });

  it('runs in the requested cwd with extra env and streams output', async () => {
    const dir = await tmpDir();
    await fs.mkdir(nodePath.join(dir, 'sub'));
    const env = new LocalEnvironment({ cwd: dir });
    const chunks: string[] = [];
    const r = await env.exec('pwd; echo "$GREETING"', { cwd: 'sub', env: { GREETING: 'hi there' }, onOutput: (c) => chunks.push(`${c.stream}:${c.data}`) });
    expect(r.stdout).toBe(`${nodePath.join(dir, 'sub')}\nhi there\n`);
    expect(chunks.join('')).toContain('stdout:');
  });

  it('times out and kills the whole process tree', async () => {
    const dir = await tmpDir();
    const env = new LocalEnvironment({ cwd: dir });
    const started = Date.now();
    const r = await env.exec('(sleep 30 & echo $! > child.pid; wait) ; echo never', { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(r.stdout).not.toContain('never');
    expect(Date.now() - started).toBeLessThan(5000);
    const pid = Number((await fs.readFile(nodePath.join(dir, 'child.pid'), 'utf8')).trim());
    await waitFor(() => !alive(pid), 4000);
  });

  it('aborts via AbortSignal and kills grandchildren', async () => {
    const dir = await tmpDir();
    const env = new LocalEnvironment({ cwd: dir });
    const controller = new AbortController();
    const p = env.exec('sleep 30 & echo $! > gc.pid; wait', { signal: controller.signal });
    await waitFor(() => exists(nodePath.join(dir, 'gc.pid')));
    controller.abort();
    const r = await p;
    expect(r.aborted).toBe(true);
    const pid = Number((await fs.readFile(nodePath.join(dir, 'gc.pid'), 'utf8')).trim());
    await waitFor(() => !alive(pid), 4000);
  });

  it('returns immediately when the signal is already aborted', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const r = await env.exec('echo should-not-run > marker', { signal: AbortSignal.abort() });
    expect(r.aborted).toBe(true);
    expect(await exists(nodePath.join(env.cwd, 'marker'))).toBe(false);
  });

  it('does not hang when the command leaves a background child holding the pipes', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const started = Date.now();
    const r = await env.exec('sleep 5 & echo started');
    expect(r.stdout).toBe('started\n');
    expect(Date.now() - started).toBeLessThan(3000);
    await env.dispose();
  });

  it('caps huge output keeping head and tail', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const r = await env.exec('seq 1 200000', { maxOutputChars: 5000 });
    expect(r.stdout.length).toBeLessThan(6000);
    expect(r.stdout.startsWith('1\n2\n3\n')).toBe(true);
    expect(r.stdout.trimEnd().endsWith('200000')).toBe(true);
    expect(r.stdout).toMatch(/characters omitted/);
  });

  it('reports a failure to start as a result, not an exception', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir(), shell: '/nonexistent/shell' });
    const r = await env.exec('echo hi');
    expect(r.exitCode).toBe(127);
    expect(r.stderr).toMatch(/Failed/);
  });

  it('reports platform facts', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const p = await env.platform();
    expect(p.os).toBe('linux');
    expect(['bash', 'sh']).toContain(p.shell);
    expect(p.home).toBeTruthy();
    expect(env.resolve('~/x')).toBe(nodePath.join(p.home, 'x'));
    expect(env.resolve('a/b')).toBe(nodePath.join(env.cwd, 'a/b'));
  });
});

describe('LocalEnvironment background processes', () => {
  it('spawns, reads incrementally, reports exit and kills', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const h = await env.spawnBackground('echo one; sleep 0.3; echo two; exit 4');
    await waitFor(async () => (await env.readBackground(h.id)).output.includes('one'));
    const first = await env.readBackground(h.id);
    expect(first.status).toBe('running');
    await waitFor(async () => (await env.readBackground(h.id)).status === 'exited');
    const rest = await env.readBackground(h.id, { fromOffset: first.nextOffset });
    expect(rest.output).toBe('two\n');
    expect(rest.exitCode).toBe(4);

    const long = await env.spawnBackground('sleep 30 & echo $! ; wait');
    await waitFor(async () => /\d+/.test((await env.readBackground(long.id)).output));
    const childPid = Number((await env.readBackground(long.id)).output.trim());
    expect(await env.killBackground(long.id)).toBe(true);
    await waitFor(() => !alive(childPid), 4000);
    expect((await env.readBackground(long.id)).status).toBe('killed');
    expect(await env.killBackground(long.id)).toBe(false);
    expect((await env.listBackground()).map((b) => b.status).sort()).toEqual(['exited', 'killed']);
    await expect(env.readBackground('nope')).rejects.toThrow(/No background process/);
  });

  it('keeps only the last MAX_FINISHED_BACKGROUND finished processes, and every running one (SEC-35)', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const running = await env.spawnBackground('sleep 30');
    const ids: string[] = [];
    for (let i = 0; i < MAX_FINISHED_BACKGROUND + 8; i += 1) ids.push((await env.spawnBackground(`echo ${i}`)).id);
    await waitFor(async () => (await env.listBackground()).filter((b) => b.status === 'exited').length === MAX_FINISHED_BACKGROUND && (await Promise.all(ids.slice(-1).map((id) => env.readBackground(id).then((r) => r.status === 'exited').catch(() => false)))).every(Boolean), 10_000);
    const list = await env.listBackground();
    expect(list.filter((b) => b.status !== 'running')).toHaveLength(MAX_FINISHED_BACKGROUND);
    expect(list.some((b) => b.id === running.id && b.status === 'running')).toBe(true);
    expect((await env.readBackground(ids.at(-1)!)).output).toBe(`${MAX_FINISHED_BACKGROUND + 7}\n`);
    await env.dispose();
  });

  it('dispose kills running background processes', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const h = await env.spawnBackground('sleep 30');
    expect(alive(h.pid!)).toBe(true);
    await env.dispose();
    await waitFor(() => !alive(h.pid!), 4000);
  });

  it('bash tool: foreground result formatting, timeout in seconds, and background flow', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const ctx = makeCtx(env);
    const ok = await bashTool.execute({ command: 'echo hello' }, ctx);
    expect(ok).toMatchObject({ content: 'hello', isError: false });
    const fail = await bashTool.execute({ command: 'echo oops >&2; exit 2' }, ctx);
    expect(fail.content).toBe('oops\n[exit code: 2]');
    expect(fail.isError).toBe(true);
    const both = await bashTool.execute({ command: 'echo a; echo b >&2' }, ctx);
    expect(both.content).toBe('a\n[stderr]\nb');
    const silent = await bashTool.execute({ command: 'true' }, ctx);
    expect(silent.content).toBe('(no output)');
    const slow = await bashTool.execute({ command: 'sleep 20', timeout_ms: 1 }, ctx); // 1 is read as one second
    expect(slow.content).toMatch(/timed out after 1s/);
    const badCwd = await bashTool.execute({ command: 'ls', cwd: 'missing-dir' }, ctx);
    expect(badCwd.isError).toBe(true);

    const bg = await bashTool.execute({ command: 'echo started; sleep 30', run_in_background: true }, ctx);
    const id = String(bg.meta?.backgroundId);
    expect(bg.content).toContain(id);
    const out = await bashOutputTool.execute({ id, wait_ms: 3000 }, ctx);
    expect(out.content).toContain('running');
    expect(out.content).toContain('started');
    const again = await bashOutputTool.execute({ id }, ctx);
    expect(again.content).toContain('(no new output)');
    expect((await killBashTool.execute({ id }, ctx)).content).toMatch(/Stopped/);
    expect((await bashOutputTool.execute({ id: 'bg_missing' }, ctx)).content).toContain(`Known ids: ${id}`);
    expect((await killBashTool.execute({ id: 'bg_missing' }, ctx)).isError).toBe(true);
    await env.dispose();
  });

  it('bash tool truncates long output with a note', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const res = await bashTool.execute({ command: 'seq 1 50000' }, makeCtx(env, { maxOutputChars: 2000 }));
    expect(res.content.length).toBeLessThan(2400);
    expect(res.content).toMatch(/omitted/);
    expect(res.content).toMatch(/^1\n2\n/);
  });
});

describe('LocalEnvironment file operations', () => {
  it('reads, writes, stats, lists, makes and removes', async () => {
    const dir = await tmpDir();
    const env = new LocalEnvironment({ cwd: dir });
    await env.writeFile('a/b/c.txt', 'hello');
    expect(Buffer.from(await env.readFile('a/b/c.txt')).toString()).toBe('hello');
    expect(await env.stat('a/b/c.txt')).toMatchObject({ type: 'file', size: 5, isSymlink: false });
    expect(await env.stat('a/b')).toMatchObject({ type: 'dir' });
    expect(await env.stat('missing')).toBeNull();
    await fs.symlink(nodePath.join(dir, 'a/b/c.txt'), nodePath.join(dir, 'link'));
    await fs.symlink(nodePath.join(dir, 'gone'), nodePath.join(dir, 'dangling'));
    expect(await env.stat('link')).toMatchObject({ type: 'file', isSymlink: true });
    expect(await env.stat('dangling')).toMatchObject({ type: 'other', isSymlink: true });
    const names = (await env.readdir('.')).map((e) => `${e.name}:${e.type}:${e.isSymlink}`).sort();
    expect(names).toEqual(['a:dir:false', 'dangling:other:true', 'link:file:true']);
    await env.mkdir('x/y/z');
    await expect(env.remove('x')).rejects.toThrow();
    await env.remove('x', { recursive: true });
    expect(await env.stat('x')).toBeNull();
    await env.remove('link');
    expect(await exists(nodePath.join(dir, 'a/b/c.txt'))).toBe(true);
    await env.remove('does-not-exist');
  });

  it('realpath resolves symlinks, including for paths that do not exist yet', async () => {
    const dir = await tmpDir();
    const outside = await tmpDir();
    await fs.symlink(outside, nodePath.join(dir, 'out'));
    await fs.symlink('/nonexistent/target', nodePath.join(dir, 'dangling'));
    const env = new LocalEnvironment({ cwd: dir });
    expect(await env.realpath('out/new/file.txt')).toBe(nodePath.join(outside, 'new/file.txt'));
    expect(await env.realpath('plain/new.txt')).toBe(nodePath.join(dir, 'plain/new.txt'));
    expect(await env.realpath('dangling')).toBe('/nonexistent/target');
  });
});

describe('glob and grep', () => {
  async function fixture(): Promise<string> {
    const dir = await tmpDir();
    await write(dir, 'src/a.ts', 'const needle = 1;\nexport {};\n');
    await write(dir, 'src/deep/b.ts', 'line one\nNEEDLE here\nline three\nline four\n');
    await write(dir, 'src/c.js', 'needle in js\n');
    await write(dir, 'node_modules/pkg/index.ts', 'needle in dep\n');
    await write(dir, '.git/config', 'needle in git\n');
    await write(dir, 'data.bin', Buffer.from([0, 1, 2, 110, 101, 101, 100, 108, 101, 0]));
    await write(dir, '.hidden/notes.md', 'needle hidden\n');
    return dir;
  }

  it('glob finds files, newest first, skipping node_modules and .git', async () => {
    const dir = await fixture();
    const env = new LocalEnvironment({ cwd: dir });
    const now = Date.now() / 1000;
    await fs.utimes(nodePath.join(dir, 'src/a.ts'), now - 100, now - 100);
    await fs.utimes(nodePath.join(dir, 'src/deep/b.ts'), now, now);
    const r = await env.glob('**/*.ts');
    expect(r.paths).toEqual([nodePath.join(dir, 'src/deep/b.ts'), nodePath.join(dir, 'src/a.ts')]);
    expect((await env.glob('*.ts')).paths).toHaveLength(2); // bare patterns match at any depth
    expect((await env.glob('src/*.js')).paths).toEqual([nodePath.join(dir, 'src/c.js')]);
    expect((await env.glob(nodePath.join(dir, 'src', '**', '*.ts'))).paths).toHaveLength(2);
    expect((await env.glob('*.ts', { cwd: 'src/deep' })).paths).toEqual([nodePath.join(dir, 'src/deep/b.ts')]);
    expect((await env.glob('**/*', { limit: 2 })).truncated).toBe(true);
    expect((await env.glob('*.nothing')).paths).toEqual([]);
  });

  it.each([
    ['ripgrep', undefined],
    ['js fallback', false as const],
  ])('grep with %s finds matches with options', async (_name, rg) => {
    const dir = await fixture();
    const env = new LocalEnvironment({ cwd: dir, ripgrepPath: rg });
    const plain = await env.grep({ pattern: 'needle' });
    expect(plain.matches.map((m) => nodePath.relative(dir, m.file)).sort()).toEqual(['.hidden/notes.md', 'src/a.ts', 'src/c.js']);
    if (rg === false) expect(plain.engine).toBe('js');
    const ci = await env.grep({ pattern: 'needle', ignoreCase: true, glob: '*.ts' });
    expect(ci.matches.map((m) => `${nodePath.relative(dir, m.file)}:${m.line}`).sort()).toEqual(['src/a.ts:1', 'src/deep/b.ts:2']);
    const ctx = await env.grep({ pattern: 'NEEDLE', context: 1 });
    expect(ctx.matches.map((m) => `${m.line}${m.isContext ? 'c' : 'm'}`)).toEqual(['1c', '2m', '3c']);
    const single = await env.grep({ pattern: 'line', path: 'src/deep/b.ts', limit: 2 });
    expect(single.matches.filter((m) => !m.isContext)).toHaveLength(2);
    expect(single.truncated).toBe(true);
    expect((await env.grep({ pattern: 'zzz-not-there' })).matches).toEqual([]);
    await expect(env.grep({ pattern: 'x', path: 'missing-dir' })).rejects.toThrow(/does not exist/);
  });

  it('js helpers work against any environment-like object', async () => {
    const dir = await fixture();
    const env = new LocalEnvironment({ cwd: dir });
    const g = await jsGlob(env, dir, 'src/**/*.ts');
    expect(g.paths.map((p) => nodePath.relative(dir, p)).sort()).toEqual(['src/a.ts', 'src/deep/b.ts']);
    const r = await jsGrep(env, dir, false, { pattern: '^line (one|four)$' });
    expect(r.matches.map((m) => m.line)).toEqual([1, 4]);
    await expect(jsGrep(env, dir, false, { pattern: '(' })).rejects.toThrow(/Invalid regular expression/);
  });

  it('looksBinary detects NUL bytes and passes UTF-8 text', () => {
    expect(looksBinary(Buffer.from('héllo wörld ✓\n\ttab'))).toBe(false);
    expect(looksBinary(Buffer.from([1, 2, 0, 4]))).toBe(true);
    expect(looksBinary(Buffer.alloc(0))).toBe(false);
  });
});

describe('shell quoting', () => {
  it('quotes for POSIX shells so the text survives a round trip', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    for (const s of ['plain', 'two words', "it's", '$HOME `id` $(id)', 'a"b', '', 'new\nline', '*?[]', '--flag=1']) {
      const r = await env.exec(`printf '%s' ${shQuote(s)}`);
      expect(r.stdout).toBe(s);
    }
  });
  it('quotes for PowerShell and builds env prefixes', () => {
    expect(psQuote("it's")).toBe("'it''s'");
    expect(posixEnvPrefix({ A: '1', 'bad-name': 'x', B: 'two words' })).toBe("export A=1 B='two words'; ");
    expect(posixEnvPrefix(undefined)).toBe('');
  });
});
