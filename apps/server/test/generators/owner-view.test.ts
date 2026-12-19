import type { JobKind } from '@moonpie/shared';
import { ownerViewFromPreferences, withOwnerView } from '@moonpie/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isMine, mineSql } from '../../src/generators/jobs.js';
import { login, type TestServer } from '../helpers.js';
import { startGenServer, type GenServer } from './helpers.js';

/**
 * "Only mine" / "Everyone" (`owner=me|all`, docs/API.md): the list routes filter on the server. A signed-in session
 * defaults to its own account's jobs, the owner included; only the owner and admins may ask for everyone; API keys
 * that do not ask keep their old answer.
 */
describe('generators: owner=me|all on the list routes', () => {
  const PASSWORD = 'a-long-enough-password';
  let server: GenServer;
  let owner: { id: string; session: { cookie: string; csrf: string } };
  let member: { id: string; session: { cookie: string; csrf: string } };
  let ownerKey: { key: string; id: string };
  let memberKey: { key: string; id: string };
  let adminKey: string;
  let seq = 0;
  const jobs: Record<string, string> = {};

  const make = (kind: JobKind, who: { keyId?: string | null; userId?: string | null }): string => {
    seq += 1;
    const prefix = { image: 'img_', cutout: 'cut_', '3d': 'a3d_', sound: 'snd_', music: 'mus_', video: 'vid_', avatar: 'avt_', voice: 'tts_', train: 'tr_', render: 'rnd_' }[kind];
    const id = `${prefix}${String(seq).padStart(4, '0')}ownrview`;
    const params = { op: 'generate', spec: {}, public: { prompt: `${kind} ${seq}` }, meta: {}, lease: true, attempts: 1, files: [], result: {} };
    const created = 1_700_000_000 + seq;
    server.app.ctx.db.run(
      'INSERT INTO jobs (id, kind, model, state, key_id, user_id, params, outputs, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, kind, kind, 'succeeded', who.keyId ?? null, who.userId ?? null, JSON.stringify(params), '[]', created, created + 1,
    );
    return id;
  };
  const ids = (list: { id: string }[]): string[] => list.map((job) => job.id).sort();
  let ip = 0;
  const session = (s: { cookie: string; csrf: string }) => {
    ip += 1;
    return { session: s, ip: `198.51.100.${ip}` };
  };

  beforeAll(async () => {
    server = await startGenServer({ models: {}, workerPortBase: 9960 });
    const users = server.app.ctx.users;
    const boss = await users.create('boss', PASSWORD, 'owner');
    const someone = await users.create('someone', PASSWORD, 'operator');
    const asTest = server as unknown as TestServer;
    owner = { id: boss.id, session: await login(asTest, 'boss', PASSWORD, { ip: '198.51.100.250' }) };
    member = { id: someone.id, session: await login(asTest, 'someone', PASSWORD, { ip: '198.51.100.251' }) };
    const scopes = ['images', '3d', 'sound', 'video', 'avatar', 'voice'] as const;
    const ok = server.app.ctx.keys.create({ name: 'owner agent', scopes: [...scopes] }, `user:${boss.id}`);
    const mk = server.app.ctx.keys.create({ name: 'member key', scopes: [...scopes] }, `user:${someone.id}`);
    ownerKey = { key: ok.key, id: ok.api_key.id };
    memberKey = { key: mk.key, id: mk.api_key.id };
    adminKey = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    jobs.ownerWeb = make('image', { userId: boss.id });
    jobs.ownerAgent = make('image', { keyId: ownerKey.id });
    jobs.ownerSong = make('music', { userId: boss.id });
    jobs.unowned = make('image', {});
    jobs.memberWeb = make('image', { userId: someone.id });
    jobs.memberKey = make('image', { keyId: memberKey.id });
    jobs.memberAvatar = make('avatar', { userId: someone.id });
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it('the owner sees only their own account by default, everyone on request', async () => {
    const mine = [jobs.ownerWeb, jobs.ownerAgent, jobs.unowned].sort();
    const byDefault = await server.call('/v1/jobs?kind=image', session(owner.session));
    expect(byDefault.status).toBe(200);
    expect(ids(byDefault.json.jobs)).toEqual(mine);
    expect(byDefault.json).toMatchObject({ owner: 'me', can_see_all: true, total: 3 });
    const me = await server.call('/v1/jobs?kind=image&owner=me', session(owner.session));
    expect(ids(me.json.jobs)).toEqual(mine);
    const all = await server.call('/v1/jobs?kind=image&owner=all', session(owner.session));
    expect(all.json.owner).toBe('all');
    expect(ids(all.json.jobs)).toEqual([...mine, jobs.memberWeb, jobs.memberKey].sort());
    expect((await server.call('/v1/jobs?owner=everyone', session(owner.session))).status).toBe(400);
  });

  it('an ordinary account sees only its own jobs whatever it asks for', async () => {
    for (const query of ['', '&owner=me', '&owner=all']) {
      const response = await server.call(`/v1/jobs?kind=image${query}`, session(member.session));
      expect(response.status).toBe(200);
      expect(ids(response.json.jobs)).toEqual([jobs.memberWeb]);
      expect(response.json).toMatchObject({ owner: 'me', can_see_all: false });
    }
  });

  it('API keys keep their old answer unless they ask', async () => {
    // An admin key still lists everyone's jobs by default; `owner=me` narrows it to the key alone (no account).
    const admin = await server.call('/v1/jobs?kind=image', { key: adminKey });
    expect(admin.json.owner).toBe('all');
    expect(admin.json.jobs.length).toBeGreaterThanOrEqual(5);
    expect((await server.call('/v1/jobs?kind=image&owner=me', { key: adminKey })).json.jobs).toEqual([]);
    // A key without the admin scope: its own jobs, as before, whatever it asks for.
    for (const query of ['', '&owner=all']) {
      const response = await server.call(`/v1/jobs?kind=image${query}`, { key: memberKey.key });
      expect(ids(response.json.jobs)).toEqual([jobs.memberKey]);
    }
    const agent = await server.call('/v1/jobs?kind=image', { key: ownerKey.key });
    expect(ids(agent.json.jobs)).toEqual([jobs.ownerAgent]);
  });

  it('the image library, the media library and its summary filter the same way', async () => {
    const images = await server.call('/v1/images', session(owner.session));
    expect(ids(images.json.images)).toEqual([jobs.ownerWeb, jobs.ownerAgent, jobs.unowned].sort());
    expect((await server.call('/v1/images?owner=all', session(owner.session))).json.images).toHaveLength(5);

    const library = await server.call('/v1/library', session(owner.session));
    expect(ids(library.json.jobs)).toEqual([jobs.ownerWeb, jobs.ownerAgent, jobs.ownerSong, jobs.unowned].sort());
    expect(library.json).toMatchObject({ owner: 'me', can_see_all: true });
    const everyone = await server.call('/v1/library?owner=all', session(owner.session));
    expect(everyone.json.total).toBe(7);
    // The older `mine=1` still means "only mine" (an admin key that asks for it sees its own: none).
    expect((await server.call('/v1/library?mine=1', { key: adminKey })).json.total).toBe(0);
    expect((await server.call('/v1/library', { key: adminKey })).json.total).toBe(7);

    const summary = await server.call('/v1/library/summary', session(owner.session));
    expect(summary.json).toMatchObject({ total: 4, owner: 'me', kinds: { image: 3, music: 1 } });
    expect((await server.call('/v1/library/summary?owner=all', session(owner.session))).json.total).toBe(7);
    const theirs = await server.call('/v1/library?owner=all', session(member.session));
    expect(ids(theirs.json.jobs)).toEqual([jobs.memberWeb, jobs.memberAvatar].sort());
  });

  it('avatar videos and the job queue take the filter too', async () => {
    const videos = await server.call('/v1/avatars/videos', session(owner.session));
    expect(videos.status).toBe(200);
    expect(videos.json).toMatchObject({ owner: 'me', can_see_all: true });
    const queue = await server.call('/api/admin/queue', session(owner.session));
    expect(queue.status).toBe(200);
    expect(queue.json).toMatchObject({ owner: 'me', can_see_all: true });
    expect((await server.call('/api/admin/queue?owner=all', session(owner.session))).json.owner).toBe('all');
    expect((await server.call('/api/admin/queue', session(member.session))).status).toBe(403);
  });

  it('"mine" covers the account\'s sessions and keys, and ownerless work for the owner only', () => {
    const mine = { userId: 'u1', keyIds: ['k1', 'k2'], unowned: true };
    expect(isMine(mine, { userId: 'u1', keyId: null })).toBe(true);
    expect(isMine(mine, { userId: null, keyId: 'k2' })).toBe(true);
    expect(isMine(mine, { userId: null, keyId: null })).toBe(true);
    expect(isMine({ ...mine, unowned: false }, { userId: null, keyId: null })).toBe(false);
    expect(isMine(mine, { userId: 'u2', keyId: 'k9' })).toBe(false);
    expect(mineSql(mine, 'j.')).toEqual({ sql: '(j.user_id = ? OR j.key_id IN (?,?) OR (j.user_id IS NULL AND j.key_id IS NULL))', args: ['u1', 'k1', 'k2'] });
    expect(mineSql({ userId: null, keyIds: [], unowned: false }).sql).toBe('0');
    const ownerOf = server.app.ctx.keys.rootUserId(`key:${ownerKey.id}`);
    expect(ownerOf).toBe(owner.id);
  });

  it('remembers one choice per page in the account preferences', async () => {
    expect(ownerViewFromPreferences({}, 'library')).toBe('me');
    const prefs = withOwnerView({ theme: 'dark' }, 'library', 'all');
    expect(prefs).toEqual({ theme: 'dark', owner_view: { library: 'all' } });
    expect(ownerViewFromPreferences(withOwnerView(prefs, 'images', 'me'), 'library')).toBe('all');
    expect(ownerViewFromPreferences({ owner_view: { library: 'bogus' } }, 'library')).toBe('me');
    const put = await server.call('/api/auth/preferences', { ...session(owner.session), method: 'PUT', body: { preferences: prefs } });
    expect(put.status).toBe(200);
    const got = await server.call('/api/auth/preferences', session(owner.session));
    expect(ownerViewFromPreferences(got.json.preferences, 'library')).toBe('all');
  });
});
