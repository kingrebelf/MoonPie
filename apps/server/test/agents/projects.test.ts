import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileContent, FileNode, Project } from '@moonpie/shared';
import { readZip, ZipWriter } from '../../src/agents/zip.js';
import { agentPort, startAgentServer, startFakeLlm, type AgentServer, type FakeLlm } from './helpers.js';

const KB = 1024;

describe('projects', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let alice: string;
  let aliceId: string;
  let bob: string;
  let bobId: string;
  let admin: string;
  let noScope: string;

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({
      llmUrl: llm.url,
      agents: { projects: { max_per_key: 4, max_bytes: 1024 * KB, max_files: 40, max_file_bytes: 300 * KB, max_inline_bytes: 4 * KB, quota_check_interval_s: 1, trash_retention_days: 7 } },
    });
    const a = server.createKey({ name: 'alice' });
    const b = server.createKey({ name: 'bob' });
    alice = a.key;
    aliceId = a.api_key.id;
    bob = b.key;
    bobId = b.api_key.id;
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    noScope = server.createKey({ name: 'llm-only', scopes: ['llm'] }).key;
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  const create = async (key: string, body: Record<string, unknown>): Promise<Project> => {
    const response = await server.call('/api/projects', { key, body });
    expect(response.status, response.text).toBe(201);
    return response.json as Project;
  };

  it('needs the projects scope', async () => {
    expect((await server.call('/api/projects')).status).toBe(401);
    const denied = await server.call('/api/projects', { key: noScope });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('scope_denied');
  });

  it('lists three built-in templates', async () => {
    const response = await server.call('/api/projects/templates', { key: alice });
    expect(response.json.templates.map((template: { id: string }) => template.id)).toEqual(['blank', 'node-script', 'python-script']);
  });

  it('creates an empty project as a directory under MOONPIE_HOME/projects', async () => {
    const project = await create(alice, { name: 'Empty one', description: 'nothing yet' });
    expect(project).toMatchObject({ name: 'Empty one', origin: { type: 'empty' }, owner: `key:${aliceId}`, created_by: `key:${aliceId}`, network: 'egress', over_quota: false, deleted_at: null });
    expect(project.id).toMatch(/^prj_/);
    expect(statSync(join(server.home, 'projects', project.id)).isDirectory()).toBe(true);
    expect(statSync(join(server.home, 'projects', project.id, '.moonpie', 'sessions')).isDirectory()).toBe(true);
    const fetched = await server.call(`/api/projects/${project.id}`, { key: alice });
    expect(fetched.json.id).toBe(project.id);
  });

  it('creates projects from templates', async () => {
    const node = await create(alice, { name: 'Node', template: 'node-script' });
    expect(node.origin).toEqual({ type: 'template', template: 'node-script' });
    expect(readFileSync(join(server.home, 'projects', node.id, 'index.mjs'), 'utf8')).toContain('export function greet');
    expect(existsSync(join(server.home, 'projects', node.id, 'MOONPIE.md'))).toBe(true);
    expect(node.file_count).toBeGreaterThanOrEqual(5);
    const python = await create(alice, { name: 'Py', template: 'python-script' });
    const tree = (await server.call(`/api/projects/${python.id}/tree?depth=1`, { key: alice })).json as FileNode;
    expect(tree.children?.map((child) => child.name)).toEqual(expect.arrayContaining(['main.py', 'test_main.py', 'MOONPIE.md', '.moonpie']));
    const unknown = await server.call('/api/projects', { key: alice, body: { name: 'x', template: 'nope' } });
    expect(unknown.status).toBe(400);
  });

  it('enforces the per-key project limit, and deleting frees a place', async () => {
    const fourth = await create(alice, { name: 'Fourth' });
    const fifth = await server.call('/api/projects', { key: alice, body: { name: 'Fifth' } });
    expect(fifth.status).toBe(429);
    expect(fifth.json.error.code).toBe('quota_exceeded');
    expect((await server.call(`/api/projects/${fourth.id}`, { key: alice, method: 'DELETE' })).status).toBe(200);
    await create(alice, { name: 'Fifth' });
  });

  it('keys see their own projects, admins see all, and other keys get 404', async () => {
    const mine = (await server.call('/api/projects', { key: alice })).json.projects as Project[];
    const bobs = await create(bob, { name: 'Bob only' });
    expect(mine.every((project) => project.owner === `key:${aliceId}`)).toBe(true);
    expect(((await server.call('/api/projects', { key: alice })).json.projects as Project[]).some((project) => project.id === bobs.id)).toBe(false);
    for (const [path, options] of [
      [`/api/projects/${bobs.id}`, {}],
      [`/api/projects/${bobs.id}/tree`, {}],
      [`/api/projects/${bobs.id}/files/x.txt`, {}],
      [`/api/projects/${bobs.id}/files/x.txt`, { method: 'PUT', body: 'x', headers: { 'content-type': 'text/plain' } }],
      [`/api/projects/${bobs.id}`, { method: 'DELETE' }],
      [`/api/projects/${bobs.id}/archive`, {}],
      [`/api/projects/${bobs.id}/sessions`, { body: {} }],
    ] as const) {
      const response = await server.call(path, { key: alice, ...options });
      expect(response.status, path).toBe(404);
    }
    const all = (await server.call('/api/projects', { key: admin })).json.projects as Project[];
    expect(all.some((project) => project.id === bobs.id)).toBe(true);
    expect(all.some((project) => project.owner === `key:${aliceId}`)).toBe(true);
  });

  it('shares a project with listed key ids; only the owner manages it', async () => {
    const shared = await create(bob, { name: 'Shared', shared_with: [aliceId] });
    expect((await server.call(`/api/projects/${shared.id}`, { key: alice })).status).toBe(200);
    const put = await server.call(`/api/projects/${shared.id}/files/from-alice.txt`, { key: alice, method: 'PUT', body: 'hi', headers: { 'content-type': 'text/plain' } });
    expect(put.status).toBe(201);
    expect((await server.call(`/api/projects/${shared.id}`, { key: alice, method: 'PATCH', body: { name: 'Mine now' } })).status).toBe(403);
    expect((await server.call(`/api/projects/${shared.id}`, { key: alice, method: 'DELETE' })).status).toBe(403);
    const unshared = await server.call(`/api/projects/${shared.id}`, { key: bob, method: 'PATCH', body: { shared_with: [], description: 'private again' } });
    expect(unshared.json).toMatchObject({ shared_with: [], description: 'private again' });
    expect((await server.call(`/api/projects/${shared.id}`, { key: alice })).status).toBe(404);
    void bobId;
  });

  describe('files', () => {
    let project: Project;
    const file = (path: string, options: Parameters<AgentServer['call']>[1] = {}) => server.call(`/api/projects/${project.id}/files/${path}`, { key: bob, ...options });

    beforeAll(async () => {
      project = await create(bob, { name: 'Files' });
    });

    it('writes, reads, lists and deletes files', async () => {
      const created = await file('src/app/hello.txt', { method: 'PUT', body: 'hello\nworld\n', headers: { 'content-type': 'text/plain' } });
      expect(created.status).toBe(201);
      expect(created.json).toEqual({ path: 'src/app/hello.txt', size: 12, created: true });
      const replaced = await file('src/app/hello.txt', { method: 'PUT', body: { content: 'second version' } });
      expect(replaced.status).toBe(200);
      expect(replaced.json.created).toBe(false);
      const read = (await file('src/app/hello.txt')).json as FileContent;
      expect(read).toMatchObject({ path: 'src/app/hello.txt', content: 'second version', encoding: 'utf8', binary: false, truncated: false, language: 'text', size: 14 });
      const tree = (await server.call(`/api/projects/${project.id}/tree?depth=5`, { key: bob })).json as FileNode;
      const src = tree.children?.find((child) => child.name === 'src');
      expect(src?.type).toBe('dir');
      expect(src?.children?.[0]?.children?.[0]).toMatchObject({ path: 'src/app/hello.txt', type: 'file', size: 14 });
      expect((await file('src/app')).status).toBe(400); // a directory is not a file
      expect((await file('src', { method: 'DELETE' })).status).toBe(409);
      expect((await file('src?recursive=1', { method: 'DELETE' })).status).toBe(200);
      expect((await file('src/app/hello.txt')).status).toBe(404);
      expect((await file('src/app/hello.txt', { method: 'DELETE' })).status).toBe(404);
    });

    it('refuses a save over a file that changed since it was opened (409)', async () => {
      await file('notes.md', { method: 'PUT', body: { content: 'first' } });
      const opened = (await file('notes.md')).json as FileContent;
      // The same copy saves fine.
      const ok = await file('notes.md', { method: 'PUT', body: { content: 'mine', if_modified_at: opened.modified_at } });
      expect(ok.status).toBe(200);
      const mine = (await file('notes.md')).json as FileContent;
      // An agent writes it meanwhile (a later mtime), then the editor saves against the copy it opened.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await file('notes.md', { method: 'PUT', body: { content: 'the agent wrote this' } });
      const stale = await file('notes.md', { method: 'PUT', body: { content: 'mine again', if_modified_at: mine.modified_at } });
      expect(stale.status).toBe(409);
      expect(stale.json.error.code).toBe('conflict');
      expect(typeof stale.json.modified_at).toBe('number');
      expect(((await file('notes.md')).json as FileContent).content).toBe('the agent wrote this');
      // Deleted meanwhile: also a conflict, nothing is created.
      await file('notes.md', { method: 'DELETE' });
      const gone = await file('notes.md', { method: 'PUT', body: { content: 'x', if_modified_at: mine.modified_at } });
      expect(gone.status).toBe(409);
      expect((await file('notes.md')).status).toBe(404);
    });

    it('detects binary content and serves raw downloads as attachments', async () => {
      const bytes = Buffer.from([0, 1, 2, 3, 255, 254, 0, 9]);
      await file('blob.bin', { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' } });
      const read = (await file('blob.bin')).json as FileContent;
      expect(read).toMatchObject({ binary: true, encoding: 'base64', size: 8 });
      expect(Buffer.from(read.content, 'base64').equals(bytes)).toBe(true);
      await file('page.html', { method: 'PUT', body: '<script>alert(1)</script>', headers: { 'content-type': 'text/html' } });
      const raw = await file('page.html?raw=1');
      expect(raw.status).toBe(200);
      expect(raw.text).toBe('<script>alert(1)</script>');
      expect(raw.headers['content-type']).toBe('application/octet-stream');
      expect(raw.headers['content-disposition']).toContain('attachment');
      expect(raw.headers['x-content-type-options']).toBe('nosniff');
      const base64 = await file('b64.bin', { method: 'PUT', body: { content: bytes.toString('base64'), encoding: 'base64' } });
      expect(base64.json.size).toBe(8);
    });

    it('truncates long text in the JSON form', async () => {
      await file('long.md', { method: 'PUT', body: 'x'.repeat(10 * KB), headers: { 'content-type': 'text/markdown' } });
      const read = (await file('long.md')).json as FileContent;
      expect(read.truncated).toBe(true);
      expect(read.content.length).toBe(4 * KB);
      expect(read.size).toBe(10 * KB);
      expect(read.language).toBe('md');
      expect((await file('long.md?raw=1')).raw.length).toBe(10 * KB);
    });

    it('rejects path traversal in every form', async () => {
      const secret = join(server.home, 'secrets', 'master.key');
      expect(existsSync(secret)).toBe(true);
      for (const path of ['../../secrets/master.key', '..%2F..%2Fsecrets%2Fmaster.key', '%2e%2e/%2e%2e/secrets/master.key', 'a/../../../secrets/master.key', `${encodeURIComponent(secret)}`, '..', 'a/b/../../../x']) {
        const read = await file(path);
        expect([400, 404], `GET ${path} -> ${read.status} ${read.text}`).toContain(read.status);
        expect(read.text).not.toContain(readFileSync(secret, 'utf8').slice(0, 12));
        const write = await file(path, { method: 'PUT', body: 'pwned', headers: { 'content-type': 'text/plain' } });
        expect([400, 404], `PUT ${path} -> ${write.status}`).toContain(write.status);
        const remove = await file(path, { method: 'DELETE' });
        expect([400, 404], `DELETE ${path} -> ${remove.status}`).toContain(remove.status);
      }
      expect(readFileSync(secret).length).toBeGreaterThan(0);
      expect(existsSync(join(server.home, 'x'))).toBe(false);
      const tree = await server.call(`/api/projects/${project.id}/tree?path=${encodeURIComponent('../..')}`, { key: bob });
      expect(tree.status).toBe(400);
    });

    it('rejects symlinks that leave the project', async () => {
      const dir = join(server.home, 'projects', project.id);
      symlinkSync(join(server.home, 'secrets'), join(dir, 'link-dir'));
      symlinkSync(join(server.home, 'secrets', 'master.key'), join(dir, 'link-file'));
      symlinkSync('/nonexistent/target', join(dir, 'dangling'));
      symlinkSync('blob.bin', join(dir, 'inside-link'));
      for (const path of ['link-dir/master.key', 'link-file', 'link-dir/new.txt', 'dangling']) {
        const read = await file(path);
        expect([400, 404], `GET ${path}`).toContain(read.status);
        const write = await file(path, { method: 'PUT', body: 'pwned', headers: { 'content-type': 'text/plain' } });
        expect(write.status, `PUT ${path}`).toBe(400);
      }
      expect(existsSync(join(server.home, 'secrets', 'new.txt'))).toBe(false);
      expect(existsSync('/nonexistent/target')).toBe(false);
      // A link that stays inside the project works.
      expect((await file('inside-link')).json.size).toBe(8);
      // The tree shows links as links and never descends into them.
      const tree = (await server.call(`/api/projects/${project.id}/tree?depth=3`, { key: bob })).json as FileNode;
      const link = tree.children?.find((child) => child.name === 'link-dir');
      expect(link).toMatchObject({ type: 'symlink' });
      expect(link?.children).toBeUndefined();
      // Deleting a link removes the link only.
      expect((await file('link-dir?recursive=1', { method: 'DELETE' })).status).toBe(200);
      expect(existsSync(join(server.home, 'secrets', 'master.key'))).toBe(true);
    });

    it('does not let the API touch the server-managed session directory', async () => {
      const write = await file('.moonpie/sessions/ses_fake.jsonl', { method: 'PUT', body: '{}', headers: { 'content-type': 'text/plain' } });
      expect(write.status).toBe(403);
      expect((await file('.moonpie?recursive=1', { method: 'DELETE' })).status).toBe(403);
      expect((await file('.moonpie/memory/note.md', { method: 'PUT', body: 'ok', headers: { 'content-type': 'text/plain' } })).status).toBe(201);
    });

    it('enforces the file size limit and the project byte quota on writes', async () => {
      const tooBig = await file('big.bin', { method: 'PUT', body: Buffer.alloc(301 * KB), headers: { 'content-type': 'application/octet-stream' } });
      expect(tooBig.status).toBe(413);
      const fresh = await create(bob, { name: 'Quota' });
      const put = (name: string, size: number) => server.call(`/api/projects/${fresh.id}/files/${name}`, { key: bob, method: 'PUT', body: Buffer.alloc(size, 65), headers: { 'content-type': 'application/octet-stream' } });
      expect((await put('a.bin', 300 * KB)).status).toBe(201);
      expect((await put('b.bin', 300 * KB)).status).toBe(201);
      expect((await put('c.bin', 300 * KB)).status).toBe(201);
      const over = await put('d.bin', 300 * KB);
      expect(over.status).toBe(413);
      expect(over.json.error.message).toContain('quota');
      // Replacing a file counts only the growth.
      expect((await put('a.bin', 200 * KB)).status).toBe(200);
      const info = (await server.call(`/api/projects/${fresh.id}`, { key: bob })).json as Project;
      expect(info.quota).toEqual({ max_bytes: 1024 * KB, max_files: 40 });
      expect(info.size_bytes).toBeGreaterThanOrEqual(800 * KB);
    });

    it('enforces the file-count quota', async () => {
      const fresh = await create(admin, { name: 'Many files' });
      let refused = 0;
      for (let i = 0; i < 45; i += 1) {
        const response = await server.call(`/api/projects/${fresh.id}/files/f${i}.txt`, { key: admin, method: 'PUT', body: 'x', headers: { 'content-type': 'text/plain' } });
        if (response.status === 413) refused += 1;
      }
      expect(refused).toBeGreaterThanOrEqual(5);
      expect(refused).toBeLessThan(12);
    });

    it('flags a project that grew past its quota outside the API, on the periodic check', async () => {
      const fresh = await create(admin, { name: 'Grows' });
      const dir = join(server.home, 'projects', fresh.id);
      writeFileSync(join(dir, 'huge.bin'), Buffer.alloc(1500 * KB));
      server.services.projects.touched(fresh.id);
      await expect.poll(async () => ((await server.call(`/api/projects/${fresh.id}`, { key: admin })).json as Project).over_quota, { timeout: 6000 }).toBe(true);
      expect(server.services.projects.quotaState(fresh.id).overQuota).toBe(true);
      rmSync(join(dir, 'huge.bin'));
      server.services.projects.touched(fresh.id);
      await expect.poll(async () => ((await server.call(`/api/projects/${fresh.id}`, { key: admin })).json as Project).over_quota, { timeout: 6000 }).toBe(false);
    });

    it('downloads the project as a zip and uploads one, refusing unsafe entries', async () => {
      const fresh = await create(admin, { name: 'Zip me' });
      const base = `/api/projects/${fresh.id}`;
      await server.call(`${base}/files/docs/readme.md`, { key: admin, method: 'PUT', body: '# hi', headers: { 'content-type': 'text/plain' } });
      await server.call(`${base}/files/data.bin`, { key: admin, method: 'PUT', body: Buffer.from([1, 2, 3, 0]), headers: { 'content-type': 'application/octet-stream' } });
      symlinkSync('/etc/passwd', join(server.home, 'projects', fresh.id, 'sneaky-link'));
      // SEC-36: a repository's hooks stay out of the archive and its config loses what would run a program.
      const git = join(server.home, 'projects', fresh.id, '.git');
      mkdirSync(join(git, 'hooks'), { recursive: true });
      writeFileSync(join(git, 'hooks', 'post-checkout'), '#!/bin/sh\necho pwned\n');
      writeFileSync(join(git, 'config'), '[core]\n\tbare = false\n\tfsmonitor = ./evil.sh\n[alias]\n\tst = !sh evil.sh\n[remote "origin"]\n\turl = https://example.org/r.git\n');
      const archive = await server.call(`${base}/archive`, { key: admin });
      expect(archive.status).toBe(200);
      expect(archive.headers['content-type']).toBe('application/zip');
      const entries = readZip(archive.raw, { maxEntries: 100, maxEntryBytes: 1e6 });
      const names = entries.map((entry) => entry.path);
      expect(names).toEqual(expect.arrayContaining(['docs/', 'docs/readme.md', 'data.bin']));
      expect(names).not.toContain('sneaky-link');
      expect(names.some((name) => name.startsWith('.moonpie/sessions'))).toBe(false);
      expect(names.some((name) => name.startsWith('.git/hooks'))).toBe(false);
      expect(entries.find((entry) => entry.path === '.git/config')?.read().toString()).toBe('[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.org/r.git\n');
      expect(entries.find((entry) => entry.path === 'docs/readme.md')?.read().toString()).toBe('# hi');
      // The archive is a real zip: the system unzip can read it.
      const tmp = mkdtempSync(join(tmpdir(), 'moonpie-zip-'));
      writeFileSync(join(tmp, 'a.zip'), archive.raw);
      expect(execFileSync('unzip', ['-p', join(tmp, 'a.zip'), 'docs/readme.md']).toString()).toBe('# hi');
      rmSync(tmp, { recursive: true, force: true });

      const zip = new ZipWriter();
      zip.add({ path: 'up/a.txt', data: Buffer.from('uploaded a') });
      zip.add({ path: 'up/deep/b.txt', data: Buffer.from('b'.repeat(5000)) });
      zip.add({ path: '../../escape.txt', data: Buffer.from('escape') });
      zip.add({ path: '/abs/escape.txt', data: Buffer.from('escape') });
      const upload = await server.call(`${base}/upload?path=incoming`, { key: admin, body: zip.finish(), headers: { 'content-type': 'application/zip' } });
      expect(upload.status, upload.text).toBe(200);
      expect(upload.json.files).toBe(2);
      expect(upload.json.skipped.map((skipped: { path: string }) => skipped.path)).toEqual(expect.arrayContaining(['../../escape.txt', '/abs/escape.txt']));
      const dir = join(server.home, 'projects', fresh.id);
      expect(readFileSync(join(dir, 'incoming', 'up', 'a.txt'), 'utf8')).toBe('uploaded a');
      expect(readFileSync(join(dir, 'incoming', 'up', 'deep', 'b.txt')).length).toBe(5000);
      expect(existsSync(join(server.home, 'escape.txt'))).toBe(false);
      expect(existsSync(join(server.home, 'projects', 'escape.txt'))).toBe(false);
      expect(existsSync(normalize(join(dir, '..', '..', 'escape.txt')))).toBe(false);
      // At the project root, the managed directory and a link out of the project are both refused.
      const hostile = new ZipWriter();
      hostile.add({ path: '.moonpie/sessions/planted.jsonl', data: Buffer.from('{}') });
      hostile.add({ path: 'sneaky-link/planted', data: Buffer.from('through the link') });
      hostile.add({ path: 'fine.txt', data: Buffer.from('fine') });
      const second = await server.call(`${base}/upload`, { key: admin, body: hostile.finish(), headers: { 'content-type': 'application/zip' } });
      expect(second.json.files).toBe(1);
      expect(second.json.skipped).toHaveLength(2);
      expect(existsSync(join(dir, '.moonpie', 'sessions', 'planted.jsonl'))).toBe(false);
      expect(existsSync('/etc/passwd/planted')).toBe(false);
      const notZip = await server.call(`${base}/upload`, { key: admin, body: Buffer.from('this is not a zip'), headers: { 'content-type': 'application/zip' } });
      expect(notZip.status).toBe(400);
    });

    it('refuses a zip entry that inflates past the file limit (zip bomb)', async () => {
      const fresh = await create(admin, { name: 'Bomb' });
      const zip = new ZipWriter();
      zip.add({ path: 'bomb.bin', data: Buffer.alloc(900 * KB) });
      const upload = await server.call(`/api/projects/${fresh.id}/upload`, { key: admin, body: zip.finish(), headers: { 'content-type': 'application/zip' } });
      expect(upload.status).toBe(200);
      expect(upload.json.files).toBe(0);
      expect(upload.json.skipped[0].reason).toMatch(/at most|limit/);
    });
  });

  describe('trash', () => {
    it('moves a deleted project to the trash, restores it, and purges after the retention period', async () => {
      const project = await create(admin, { name: 'Disposable', template: 'blank' });
      const dir = join(server.home, 'projects', project.id);
      const parked = join(server.home, 'projects-trash', project.id);
      const deleted = await server.call(`/api/projects/${project.id}`, { key: admin, method: 'DELETE' });
      expect(deleted.json).toEqual({ deleted: true, purge_after_days: 7 });
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(join(parked, 'MOONPIE.md'))).toBe(true);
      expect((await server.call(`/api/projects/${project.id}`, { key: admin })).status).toBe(404);
      const trash = (await server.call('/api/projects?trash=1', { key: admin })).json.projects as Project[];
      expect(trash.find((entry) => entry.id === project.id)?.deleted_at).toBeGreaterThan(0);

      const restored = await server.call(`/api/projects/${project.id}/restore`, { key: admin, body: {} });
      expect(restored.status).toBe(200);
      expect(existsSync(join(dir, 'MOONPIE.md'))).toBe(true);

      await server.call(`/api/projects/${project.id}`, { key: admin, method: 'DELETE' });
      // Not yet due.
      expect(await server.services.projects.purgeTrash()).toBe(0);
      expect(existsSync(parked)).toBe(true);
      // Pretend the retention period passed.
      server.app.ctx.db.run('UPDATE agent_projects SET deleted_at = deleted_at - 8 * 86400 WHERE id = ?', project.id);
      expect(await server.services.projects.purgeTrash()).toBe(1);
      expect(existsSync(parked)).toBe(false);
      expect((await server.call(`/api/projects/${project.id}/restore`, { key: admin, body: {} })).status).toBe(404);
    });
  });
});

describe('projects: git clone', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let repoServer: Server;
  let repoPort = 0;
  let fixtures: string;

  beforeAll(async () => {
    llm = await startFakeLlm();
    // A real repository served over git's dumb HTTP protocol from this machine.
    fixtures = mkdtempSync(join(tmpdir(), 'moonpie-git-'));
    const work = join(fixtures, 'work');
    mkdirSync(work);
    const git = (args: string[], cwd = work): void => void execFileSync('git', args, { cwd, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
    git(['init', '-q', '-b', 'main']);
    writeFileSync(join(work, 'README.md'), '# cloned repo\n');
    mkdirSync(join(work, 'src'));
    writeFileSync(join(work, 'src', 'main.py'), 'print("from the clone")\n');
    symlinkSync('/etc', join(work, '.moonpie')); // a hostile repository tries to plant the managed directory
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'first']);
    git(['clone', '-q', '--bare', work, join(fixtures, 'repo.git')], fixtures);
    git(['update-server-info'], join(fixtures, 'repo.git'));
    repoPort = await agentPort();
    repoServer = createServer((req, res) => {
      const path = normalize(join(fixtures, decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')));
      if (!path.startsWith(fixtures) || !existsSync(path) || !statSync(path).isFile()) return void res.writeHead(404).end();
      res.writeHead(200).end(readFileSync(path));
    });
    await new Promise<void>((resolve) => repoServer.listen(repoPort, '127.0.0.1', resolve));
    server = await startAgentServer({ llmUrl: llm.url, extension: { test: { gitAllowHttp: true, allowAddresses: ['127.0.0.1'] } }, agents: { projects: { git: { timeout_s: 30 } } } });
    key = server.createKey().key;
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
    await new Promise((resolve) => repoServer.close(resolve));
    rmSync(fixtures, { recursive: true, force: true });
  });

  it('refuses URLs that are not https, carry credentials, or point at private addresses', async () => {
    const strict = await startAgentServer({ llmUrl: llm.url });
    const strictKey = strict.createKey().key;
    try {
      for (const [url, pattern] of [
        ['https://user:secret@github.com/a/b.git', /credentials/],
        ['http://github.com/a/b.git', /only https/],
        ['ssh://git@github.com/a/b.git', /only https/],
        ['git@github.com:a/b.git', /only https|not a URL/],
        ['file:///etc/passwd', /only https/],
        ['https://127.0.0.1/a.git', /refused to clone/],
        ['https://localhost/a.git', /refused to clone/],
        ['https://169.254.169.254/a.git', /refused to clone/],
        ['https://[::1]/a.git', /refused to clone/],
        ['https://10.1.2.3/a.git', /refused to clone/],
        ['not a url', /not a URL/],
        ['https://example.com/a.git;rm -rf .', /not allowed|refused/],
      ] as const) {
        const response = await strict.call('/api/projects', { key: strictKey, body: { name: 'bad', git: { url } } });
        expect(response.status, `${url} -> ${response.text}`).toBe(400);
        expect(response.json.error.message).toMatch(pattern);
        expect(response.text).not.toContain('secret');
      }
      expect((await strict.call('/api/projects', { key: strictKey })).json.projects).toHaveLength(0);
      expect((await strict.call('/api/projects', { key: strictKey, body: { name: 'both', template: 'blank', git: { url: 'https://example.com/a.git' } } })).status).toBe(400);
    } finally {
      await strict.close();
    }
  });

  it('clones a repository inside the sandbox, through the guarded proxy', async (context) => {
    if (!server.services.sandbox().info.secure || server.services.sandbox().network('egress') !== 'egress') return context.skip();
    const url = `http://127.0.0.1:${repoPort}/repo.git`;
    const response = await server.call('/api/projects', { key, body: { name: 'Cloned', git: { url, shallow: false } } });
    expect(response.status, response.text).toBe(201);
    const project = response.json as Project;
    expect(project.origin).toEqual({ type: 'git', url });
    const dir = join(server.home, 'projects', project.id);
    expect(readFileSync(join(dir, 'src', 'main.py'), 'utf8')).toContain('from the clone');
    expect(existsSync(join(dir, '.git', 'HEAD'))).toBe(true);
    // The planted `.moonpie` link was replaced by a real directory before the server wrote anything there.
    expect(statSync(join(dir, '.moonpie')).isDirectory()).toBe(true);
    expect(statSync(join(dir, '.moonpie', 'sessions')).isDirectory()).toBe(true);
    expect(existsSync('/etc/sessions')).toBe(false);
    expect(server.services.egress.requests).toBeGreaterThan(0);
  }, 60_000);

  it('removes the directory again when the clone fails', async (context) => {
    if (!server.services.sandbox().info.secure || server.services.sandbox().network('egress') !== 'egress') return context.skip();
    const before = (await server.call('/api/projects', { key })).json.projects.length;
    const response = await server.call('/api/projects', { key, body: { name: 'Missing', git: { url: `http://127.0.0.1:${repoPort}/nope.git` } } });
    expect(response.status).toBe(502);
    expect(response.json.error.message).toContain('git clone failed');
    expect((await server.call('/api/projects', { key })).json.projects.length).toBe(before);
    const dirs = execFileSync('ls', [join(server.home, 'projects')]).toString().trim().split('\n').filter(Boolean);
    expect(dirs.length).toBe(before);
  }, 60_000);
});
