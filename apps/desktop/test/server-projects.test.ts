import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { api } from '../src/shared/api.js';
import { draftsToServers, fromDraft, parsePairs, toDraft } from '../src/shared/mcp-draft.js';
import { isSafeProjectPath } from '../src/shared/server-projects-api.js';
import { serverProjectHandlers, safeFileName } from '../src/main/server-projects-ipc.js';
import { buildSessionBody, encodeProjectPath, fitImages, serverProjects, toProjectDetail, toSessionRow } from '../src/main/server-projects.js';

interface Hit {
  method: string;
  url: string;
  type: string;
  body: string;
}
type Reply = (hit: Hit) => { status: number; body?: unknown } | undefined;

const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A stand-in Moon-Pie server: `reply` answers each request; every request is recorded. */
async function fake(reply: Reply): Promise<{ url: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const hit = { method: req.method ?? 'GET', url: req.url ?? '', type: String(req.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString('utf8') };
      hits.push(hit);
      const r = reply(hit) ?? { status: 404, body: { error: { code: 'not_found', message: 'no such thing' } } };
      if (r.body instanceof Uint8Array) {
        res.writeHead(r.status, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from(r.body));
        return;
      }
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body ?? {}));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits };
}

const KEY = 'mp_abcd1234_secretsecret';
const session = (id: string, extra: Record<string, unknown> = {}) => ({ id, project_id: 'prj_1', state: 'finished', title: id, model: 'm', owner: 'key:abcd1234', permission_mode: 'auto', archived: false, fleet_id: null, message_count: 2, usage: { total_tokens: 10 }, created_at: 1, updated_at: 1, options: {}, ...extra });

describe('session body', () => {
  it('maps every option to the server field', () => {
    const body = buildSessionBody({
      prompt: 'do it',
      model: 'm',
      permissionMode: 'auto',
      options: { title: ' T ', systemPrompt: 'be brief', maxTurns: 7, tokenBudget: 5000, tools: ['read', 'read', 'bash'], swarm: { mode: 'auto', maxSessions: 3 }, workerModel: 'w' },
    });
    expect(body).toEqual({ model: 'm', permission_mode: 'auto', title: 'T', system_prompt: 'be brief', max_turns: 7, token_budget: 5000, tools: ['read', 'bash'], swarm: { mode: 'auto', max_sessions: 3 }, worker_model: 'w', prompt: 'do it' });
  });

  it('builds an orchestrator and leaves the swarm out', () => {
    const body = buildSessionBody({ prompt: 'p', model: 'm', permissionMode: 'ask', options: { type: 'orchestrator', swarm: { mode: 'always' }, workerModel: 'w' } });
    expect(body.type).toBe('orchestrator');
    expect(body.worker_model).toBe('w');
    expect(body.swarm).toBeUndefined();
  });

  it('refuses incognito with an orchestrator or a swarm, and drops the title of an incognito session', () => {
    expect(() => buildSessionBody({ prompt: 'p', model: 'm', permissionMode: 'ask', incognito: true, options: { type: 'orchestrator' } })).toThrow(/incognito/i);
    expect(() => buildSessionBody({ prompt: 'p', model: 'm', permissionMode: 'ask', incognito: true, options: { swarm: { mode: 'auto' } } })).toThrow(/incognito/i);
    const body = buildSessionBody({ prompt: 'p', model: 'm', permissionMode: 'ask', incognito: true, options: { title: 'secret', swarm: { mode: 'off' } } });
    expect(body).toEqual({ model: 'm', permission_mode: 'ask', incognito: true, prompt: 'p' });
  });

  it('sends the prompt with the images instead of on create', () => {
    const body = buildSessionBody({ prompt: 'look', model: 'm', permissionMode: 'ask', options: { images: [{ name: 'a.png', mimeType: 'image/png', dataBase64: 'AAAA' }] } });
    expect(body.prompt).toBeUndefined();
  });

  it('the IPC contract caps images at 8 and checks the options', () => {
    const base = { serverId: 's', projectId: 'p', projectName: 'n', prompt: 'x', model: 'm', permissionMode: 'ask' };
    const img = { name: 'a.png', mimeType: 'image/png', dataBase64: 'AAAA' };
    expect(api['projects.startSession'].schema.safeParse({ ...base, options: { images: Array(8).fill(img) } }).success).toBe(true);
    expect(api['projects.startSession'].schema.safeParse({ ...base, options: { images: Array(9).fill(img) } }).success).toBe(false);
    expect(api['projects.startSession'].schema.safeParse({ ...base, options: { images: [{ ...img, mimeType: 'text/html' }] } }).success).toBe(false);
    expect(api['projects.startSession'].schema.safeParse({ ...base, options: { maxTurns: 0 } }).success).toBe(false);
    expect(api['projects.startSession'].schema.safeParse(base).success).toBe(true);
  });
});

describe('starting a session on the server', () => {
  it('creates without a prompt, then posts the prompt with the images', async () => {
    const srv = await fake((h) => {
      if (h.method === 'POST' && h.url === '/api/projects/prj_1/sessions') return { status: 201, body: session('ses_1', { state: 'idle' }) };
      if (h.method === 'POST' && h.url === '/api/sessions/ses_1/messages') return { status: 202, body: { delivery: 'started' } };
      return undefined;
    });
    const res = await serverProjects({ url: srv.url, apiKey: KEY }).startSession('prj_1', { prompt: 'what is this?', model: 'm', permissionMode: 'ask', options: { images: [{ name: 'a.png', mimeType: 'image/png', dataBase64: 'iVBOR' }] } });
    expect(res.id).toBe('ses_1');
    const create = JSON.parse(srv.hits[0]!.body);
    expect(create.prompt).toBeUndefined();
    expect(JSON.parse(srv.hits[1]!.body)).toEqual({ text: 'what is this?', images: [{ mime_type: 'image/png', data: 'iVBOR' }] });
  });

  it('removes the empty session again when the server refuses the images', async () => {
    const srv = await fake((h) => {
      if (h.method === 'POST' && h.url === '/api/projects/prj_1/sessions') return { status: 201, body: session('ses_2', { state: 'idle' }) };
      if (h.method === 'POST' && h.url === '/api/sessions/ses_2/messages') return { status: 400, body: { error: { code: 'invalid_request', message: 'too big' } } };
      if (h.method === 'DELETE' && h.url === '/api/sessions/ses_2') return { status: 200, body: { deleted: true } };
      return undefined;
    });
    await expect(serverProjects({ url: srv.url, apiKey: KEY }).startSession('prj_1', { prompt: 'p', model: 'm', permissionMode: 'ask', options: { images: [{ name: 'a.png', mimeType: 'image/png', dataBase64: 'x' }] } })).rejects.toThrow(/did not take the images/);
    expect(srv.hits.map((h) => `${h.method} ${h.url}`)).toContain('DELETE /api/sessions/ses_2');
  });

  it('keeps the images under the server limits (8, 14M characters each, 64 MB body)', () => {
    const big = (n: number) => ({ data: 'A'.repeat(n) });
    expect(fitImages(Array(9).fill(big(4))).images).toHaveLength(8);
    expect(fitImages([big(14_000_001), big(4)])).toEqual({ images: [big(4)], dropped: 1 });
    const five = fitImages(Array(5).fill(big(13_000_000)));
    expect(five.images).toHaveLength(4);
    expect(five.dropped).toBe(1);
  });

  it('refuses images that are too large together before creating anything', async () => {
    const srv = await fake(() => ({ status: 201, body: session('ses_9') }));
    const img = { name: 'a.png', mimeType: 'image/png', dataBase64: 'A'.repeat(13_000_000) };
    await expect(serverProjects({ url: srv.url, apiKey: KEY }).startSession('prj_1', { prompt: 'p', model: 'm', permissionMode: 'ask', options: { images: Array(5).fill(img) } })).rejects.toThrow(/too large/);
    expect(srv.hits).toHaveLength(0);
  });

  it('sends the options in one create when there are no images', async () => {
    const srv = await fake((h) => (h.method === 'POST' ? { status: 201, body: session('ses_3') } : undefined));
    await serverProjects({ url: srv.url, apiKey: KEY }).startSession('prj_1', { prompt: 'go', model: 'm', permissionMode: 'auto', options: { maxTurns: 3, tools: ['read'] } });
    expect(srv.hits).toHaveLength(1);
    expect(JSON.parse(srv.hits[0]!.body)).toMatchObject({ prompt: 'go', max_turns: 3, tools: ['read'] });
  });
});

describe('server sessions list and bulk actions', () => {
  it('lists with the filter, marks own and followed sessions, newest first', async () => {
    const srv = await fake((h) =>
      h.url.startsWith('/api/sessions?')
        ? { status: 200, body: { sessions: [session('a', { updated_at: 5 }), session('b', { owner: 'user:7', updated_at: 9, options: { type: 'orchestrator' } }), { bogus: true }] } }
        : undefined,
    );
    const rows = await serverProjects({ url: srv.url, apiKey: KEY }).sessions({ projectId: 'prj_1', archived: false }, (id) => (id === 'a' ? 'app-a' : null));
    expect(srv.hits[0]!.url).toBe('/api/sessions?project_id=prj_1&archived=0');
    expect(rows.map((r) => r.id)).toEqual(['b', 'a']);
    expect(rows[1]).toMatchObject({ mine: true, followedId: 'app-a', total_tokens: 10, type: 'agent' });
    expect(rows[0]).toMatchObject({ mine: false, followedId: null, type: 'orchestrator' });
  });

  it('archives and deletes many, and reports the ones that failed', async () => {
    const srv = await fake((h) => {
      if (h.url === '/api/sessions/bad') return { status: 403, body: { error: { code: 'forbidden', message: 'not yours' } } };
      return { status: 200, body: {} };
    });
    const p = serverProjects({ url: srv.url, apiKey: KEY });
    const res = await p.sessionsBulk(['a', 'bad', 'a'], 'archive');
    expect(res.done).toEqual(['a']);
    expect(res.failed[0]).toMatchObject({ id: 'bad' });
    expect(srv.hits[0]).toMatchObject({ method: 'PATCH', url: '/api/sessions/a' });
    expect(JSON.parse(srv.hits[0]!.body)).toEqual({ archived: true });
    await p.sessionsBulk(['c'], 'delete');
    expect(srv.hits.at(-1)).toMatchObject({ method: 'DELETE', url: '/api/sessions/c' });
  });

  it('toSessionRow treats every row as own for a legacy key without an id', () => {
    expect(toSessionRow(session('x', { owner: 'key:zzz' }), null, () => null)?.mine).toBe(true);
    expect(toSessionRow({ id: 'x' }, null, () => null)).toBeNull();
  });
});

describe('project settings, trash and files', () => {
  it('fills in fields an older server leaves out', () => {
    expect(toProjectDetail({ id: 'p' })).toMatchObject({ name: 'p', network: 'egress', shared_with: [], mcp_servers: [], deleted_at: null, over_quota: false });
    expect(toProjectDetail(null)).toBeNull();
  });

  it('patches, lists the trash and restores', async () => {
    const srv = await fake((h) => {
      if (h.method === 'PATCH' && h.url === '/api/projects/prj_1') return { status: 200, body: { id: 'prj_1', ...JSON.parse(h.body) } };
      if (h.url === '/api/projects?trash=1') return { status: 200, body: { projects: [{ id: 'old', deleted_at: 100 }] } };
      if (h.method === 'POST' && h.url === '/api/projects/old/restore') return { status: 200, body: { id: 'old', name: 'Old' } };
      return undefined;
    });
    const p = serverProjects({ url: srv.url, apiKey: KEY });
    const saved = await p.update('prj_1', { network: 'none', shared_with: ['k1'] });
    expect(saved).toMatchObject({ network: 'none', shared_with: ['k1'] });
    expect((await p.trash())[0]).toMatchObject({ id: 'old', deleted_at: 100 });
    expect((await p.restore('old')).name).toBe('Old');
  });

  it('encodes file paths and refuses ones that leave the project', async () => {
    expect(encodeProjectPath('src/a b.ts')).toBe('src/a%20b.ts');
    for (const bad of ['../x', 'a/../../b', '/etc/passwd', 'a\\b', 'C:/x', 'a/./b', 'a\0b']) {
      expect(isSafeProjectPath(bad)).toBe(false);
      expect(() => encodeProjectPath(bad)).toThrow();
    }
    expect(api['projects.file'].schema.safeParse({ serverId: 's', projectId: 'p', path: '../secret' }).success).toBe(false);
    expect(api['projects.removeFiles'].schema.safeParse({ serverId: 's', projectId: 'p', paths: [''] }).success).toBe(false);
  });

  it('reads the tree and a file, deletes deepest first, uploads a zip and downloads the archive', async () => {
    const srv = await fake((h) => {
      if (h.url.startsWith('/api/projects/prj_1/tree')) return { status: 200, body: { path: '', name: '', type: 'dir', size: 0, modified_at: 0, children: [] } };
      if (h.url === '/api/projects/prj_1/files/docs/read%20me.md') return { status: 200, body: { path: 'docs/read me.md', content: '# hi', encoding: 'utf8', binary: false, truncated: false, size: 4, language: 'md', modified_at: 1 } };
      if (h.method === 'DELETE') return h.url.includes('missing') ? { status: 404, body: { error: { code: 'not_found', message: 'gone' } } } : { status: 200, body: { deleted: true } };
      if (h.url.startsWith('/api/projects/prj_1/upload')) return { status: 200, body: { files: 3, bytes: 99, skipped: [] } };
      if (h.url === '/api/projects/prj_1/archive?sessions=1') return { status: 200, body: new Uint8Array([80, 75, 3, 4]) };
      return undefined;
    });
    const p = serverProjects({ url: srv.url, apiKey: KEY });
    await p.tree('prj_1', 'src', 1);
    expect(srv.hits[0]!.url).toBe('/api/projects/prj_1/tree?depth=1&path=src');
    expect((await p.file('prj_1', 'docs/read me.md')).content).toBe('# hi');
    const del = await p.removeFiles('prj_1', ['docs', 'docs/a/b.txt', 'missing.txt']);
    expect(del.done).toEqual(['docs/a/b.txt', 'docs']);
    expect(del.failed.map((f) => f.id)).toEqual(['missing.txt']);
    expect(srv.hits.filter((h) => h.method === 'DELETE').every((h) => h.url.endsWith('?recursive=1'))).toBe(true);
    const up = await p.upload('prj_1', new Uint8Array([80, 75]), 'vendor/lib');
    expect(up).toEqual({ files: 3, bytes: 99, skipped: [] });
    const upHit = srv.hits.find((h) => h.url.startsWith('/api/projects/prj_1/upload'))!;
    expect(upHit.url).toBe('/api/projects/prj_1/upload?path=vendor%2Flib');
    expect(upHit.type).toBe('application/zip');
    await expect(p.upload('prj_1', new Uint8Array(), '')).rejects.toThrow(/empty/);
    expect(Array.from(await p.archive('prj_1', true))).toEqual([80, 75, 3, 4]);
  });
});

describe('IPC handlers', () => {
  it('follows a session once, and refuses an incognito session of another app', async () => {
    const srv = await fake((h) => {
      if (h.url === '/api/sessions/ses_ok') return { status: 200, body: session('ses_ok', { title: 'From the web' }) };
      if (h.url === '/api/sessions/ses_inc') return { status: 200, body: session('ses_inc', { incognito: true }) };
      return undefined;
    });
    const followed = new Map<string, string>();
    const calls: unknown[] = [];
    const h = serverProjectHandlers({
      auth: () => ({ url: srv.url, apiKey: KEY }),
      pickZip: async () => null,
      saveBytes: async () => null,
      followed: (_s, sid) => followed.get(sid) ?? null,
      follow: async (input) => {
        calls.push(input);
        followed.set(input.sessionId, `app-${input.sessionId}`);
        return { id: `app-${input.sessionId}` } as never;
      },
    });
    const s = await h['projects.attachSession']({ serverId: 's', sessionId: 'ses_ok', projectName: 'Docs' }, {} as never);
    expect(s.id).toBe('app-ses_ok');
    expect(calls[0]).toMatchObject({ projectId: 'prj_1', projectName: 'Docs', title: 'From the web', model: 'm', permissionMode: 'auto' });
    await expect(h['projects.attachSession']({ serverId: 's', sessionId: 'ses_inc' }, {} as never)).rejects.toThrow(/incognito/);
    expect(await h['projects.uploadZip']({ serverId: 's', projectId: 'p', path: '' }, {} as never)).toBeNull();
  });

  it('makes safe file names for the save dialog', () => {
    expect(safeFileName('a/b/../c d.txt', 'f')).toBe('c d.txt');
    expect(safeFileName('../..', 'f')).toBe('f');
    expect(safeFileName('x<y>.zip', 'f')).toBe('x-y-.zip');
  });
});

describe('MCP drafts', () => {
  it('round-trips a server and keeps *** secrets as they are', () => {
    const d = toDraft({ name: 'gh', transport: 'http', url: 'https://mcp.example.com', headers: { Authorization: '***' }, enabled: true });
    expect(fromDraft(d)).toEqual({ server: { name: 'gh', transport: 'http', url: 'https://mcp.example.com', headers: { Authorization: '***' }, enabled: true } });
  });

  it('parses NAME=value and Name: value lines and explains bad input', () => {
    expect(parsePairs('A=1\nB: http://x\n\n')).toEqual({ ok: { A: '1', B: 'http://x' } });
    expect(parsePairs('nothing here')).toEqual({ bad: 'nothing here' });
    expect(draftsToServers([{ name: 'x', transport: 'stdio', command: '', args: '', url: '', pairs: '', enabled: true }])).toMatchObject({ error: expect.stringMatching(/command/) });
    expect(draftsToServers([{ name: 'bad name', transport: 'http', command: '', args: '', url: 'https://a', pairs: '', enabled: true }])).toMatchObject({ error: expect.stringMatching(/letters/) });
    const two = { name: 'a', transport: 'http' as const, command: '', args: '', url: 'https://a', pairs: '', enabled: true };
    expect(draftsToServers([two, two])).toEqual({ error: 'Two MCP servers have the same name.' });
    expect(draftsToServers([{ ...two, transport: 'stdio', command: 'npx', args: '-y\n pkg ' }])).toEqual({ servers: [{ name: 'a', transport: 'stdio', command: 'npx', args: ['-y', 'pkg'], enabled: true }] });
  });
});
