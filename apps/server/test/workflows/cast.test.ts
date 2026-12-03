/**
 * Cast (docs/CAST.md) against the GPU-free fake workers: drafting a sheet, drawing it (portrait first, the views from
 * it), the voice and the audition, who may see and change a character, the real-person rule.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { castNameFrom, castPicturePrompt, cleanTraits, newIncognitoSessionId, plainCastDraft } from '@moonpie/shared';
import { jsonObjectIn } from '../../src/cast/owner.js';
import { waitJob } from '../generators/helpers.js';
import { startWorkflowServer, until, type WorkflowServer } from './helpers.js';

describe('cast: the shared pieces', () => {
  it('names a character from its sentence', () => {
    expect(castNameFrom('Captain Biscuit, a grumpy tin robot who runs a bakery on the moon')).toBe('Captain Biscuit');
    expect(castNameFrom('a small grey cat that hates water')).toBe('Small grey cat');
    expect(castNameFrom('   ')).toBe('New character');
  });

  it('drafts a plain sheet without a model and guesses a voice', () => {
    const draft = plainCastDraft('Aunt Mabel, an old woman who knits storms', 'gouache');
    expect(draft).toMatchObject({ name: 'Aunt Mabel', source: 'plain', style: 'gouache', voice: { voice: 'af_heart' } });
    expect(plainCastDraft('Grandad Joe, a retired sea captain').voice).toEqual({ voice: 'bm_george' });
  });

  it('builds the picture prompt of each slot from the look and the style', () => {
    const who = { name: 'Biscuit', look: 'a dented tin robot with a baker\'s hat.', description: '', style: 'gouache storybook' };
    expect(castPicturePrompt(who, 'portrait')).toBe('a dented tin robot with a baker\'s hat. gouache storybook. Character portrait, head and shoulders, facing the camera, neutral expression, plain light background, soft even light.');
    expect(castPicturePrompt(who, 'back')).toContain('seen from behind');
  });

  it('cleans traits and finds the JSON in a chatty reply', () => {
    expect(cleanTraits([' dry humour ', 'Dry Humour', 3, 'x'.repeat(80), ...Array.from({ length: 12 }, (_, i) => `t${i}`)])).toHaveLength(8);
    expect(jsonObjectIn('Sure! ```json\n{"name":"Pip"}\n``` there you go')).toEqual({ name: 'Pip' });
    expect(jsonObjectIn('no json here')).toBeNull();
  });
});

describe('cast routes', () => {
  let server: WorkflowServer;
  let key: string;
  let other: string;
  let writer: string;

  beforeAll(async () => {
    server = await startWorkflowServer({ workerPortBase: 10100, generators: { cast: { max_per_owner: 4 } } });
    key = server.createKey({ name: 'owner', scopes: ['images', 'voice', 'video', 'sound'] }).key;
    other = server.createKey({ name: 'other', scopes: ['images', 'voice'] }).key;
    writer = server.createKey({ name: 'writer', scopes: ['images', 'voice', 'llm'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.closeAll();
  });

  const sheet = async (id: string, who = key): Promise<Record<string, any>> => (await server.call(`/v1/cast/${id}`, { key: who })).json; // eslint-disable-line @typescript-eslint/no-explicit-any

  it('needs the images scope', async () => {
    const voiceOnly = server.createKey({ name: 'voice only', scopes: ['voice'] }).key;
    expect((await server.call('/v1/cast', { key: voiceOnly })).status).toBe(403);
  });

  it('drafts a plain sheet for a key without the llm scope, and a written one with it', async () => {
    const plain = await server.call('/v1/cast/draft', { key, body: { description: 'Captain Biscuit, a grumpy tin robot who runs a bakery on the moon' } });
    expect(plain.status, plain.text).toBe(200);
    expect(plain.json).toMatchObject({ name: 'Captain Biscuit', source: 'plain', voice: { voice: 'bm_george' } });
    expect(plain.json.note).toContain('llm scope');

    server.llm.state.scripted.push(JSON.stringify({
      name: 'Captain Biscuit', bio: 'A grumpy tin robot. He complains about everything and gives away the best pies.', traits: ['dry humour', 'short sentences'],
      look: 'a dented tin robot with round brass eyes, a flour-dusted apron and a tall baker\'s hat', style: 'gouache storybook illustration',
      line: 'Crumbs. Every one of you.', voice: 'bm_george', mood: 'serious',
    }));
    const written = await server.call('/v1/cast/draft', { key: writer, body: { description: 'Captain Biscuit, a grumpy tin robot who runs a bakery on the moon' } });
    expect(written.status, written.text).toBe(200);
    expect(written.json).toMatchObject({ source: 'model', name: 'Captain Biscuit', voice: { voice: 'bm_george', preset: 'serious' }, traits: ['dry humour', 'short sentences'], note: null });
    const asked = server.llm.state.requests.at(-1)?.body as { messages: { content: string }[]; response_format: { type: string } };
    expect(asked.messages[1]?.content).toContain('bm_george: British male');
    expect(asked.response_format.type).toBe('json_schema');

    // A reply that is not a sheet falls back to the plain draft, with a note.
    server.llm.state.scripted.push('I cannot do that.');
    const fallback = await server.call('/v1/cast/draft', { key: writer, body: { description: 'a small grey cat' } });
    expect(fallback.json).toMatchObject({ source: 'plain', name: 'Small grey cat' });
    expect(fallback.json.note).toContain('did not answer');
    expect((await server.call('/v1/cast/draft', { key, body: { description: 'x' } })).status).toBe(422);
  });

  it('creates a character and draws its sheet: the portrait, then the views from it', async () => {
    const created = await server.call('/v1/cast', {
      key,
      body: { name: 'Captain Biscuit', description: 'a grumpy tin robot who runs a bakery on the moon', look: 'a dented tin robot with a baker\'s hat', style: 'gouache storybook', traits: ['dry humour'], line: 'Crumbs.', voice: { voice: 'bm_george', preset: 'serious', speed: 0.95 }, draw: 'sheet' },
    });
    expect(created.status, created.text).toBe(201);
    const id = created.json.id as string;
    expect(id).toMatch(/^cast_[a-z0-9]{12}$/);
    expect(created.json).toMatchObject({ object: 'cast.character', name: 'Captain Biscuit', owner: 'you', shared: false, voice: { voice: 'bm_george', preset: 'serious', type: 'builtin', usable: true } });
    expect(created.json.pictures.find((p: { slot: string }) => p.slot === 'portrait')).toMatchObject({ state: 'drawing', url: null });

    const done = await until(() => sheet(id), (c) => c.pictures.every((p: { state: string; url: string | null }) => p.state === 'ready' && p.url), 40_000, 'the sheet');
    expect(done.pictures.map((p: { slot: string }) => p.slot)).toEqual(['portrait', 'side', 'back', 'full']);
    // Each picture is an ordinary image job, named after the character; the views carry the portrait as a reference.
    const portrait = (await server.call(`/v1/jobs/${done.pictures[0].job_id}`, { key })).json;
    expect(portrait).toMatchObject({ kind: 'image', state: 'succeeded', name: 'Captain Biscuit · portrait' });
    expect(portrait.params).toMatchObject({ references: 0, width: 1024, height: 1024 });
    const back = (await server.call(`/v1/jobs/${done.pictures[2].job_id}`, { key })).json;
    expect(back.params).toMatchObject({ references: 1, width: 768, height: 1344 });
    expect(back.params.prompt).toContain('seen from behind');

    const picture = await server.call(done.pictures[0].url, { key });
    expect(picture.status).toBe(200);
    expect(picture.headers['content-type']).toBe('image/png');
    expect(picture.raw.subarray(1, 4).toString('latin1')).toBe('PNG');

    const list = await server.call('/v1/cast', { key });
    expect(list.json.data.map((c: { id: string }) => c.id)).toEqual([id]);
    expect(list.json.limit).toBe(4);
  }, 60_000);

  it('keeps a character private until it is shared; a shared one can be used and copied but not changed', async () => {
    const id = (await server.call('/v1/cast', { key })).json.data[0].id as string;
    expect((await server.call(`/v1/cast/${id}`, { key: other })).status).toBe(404);
    expect((await server.call(`/v1/cast/${id}/pictures/portrait`, { key: other })).status).toBe(404);
    expect((await server.call('/v1/cast', { key: other })).json.data).toEqual([]);

    const shared = await server.call(`/v1/cast/${id}`, { key, method: 'PATCH', body: { shared: true, bio: 'Complains about everything.' } });
    expect(shared.json).toMatchObject({ shared: true, bio: 'Complains about everything.' });
    const seen = await sheet(id, other);
    expect(seen).toMatchObject({ owner: 'shared', name: 'Captain Biscuit' });
    // The picture is served through the character; the job behind it stays the owner's.
    expect(seen.pictures[0]).toMatchObject({ job_id: null, state: 'ready' });
    expect((await server.call(seen.pictures[0].url, { key: other })).status).toBe(200);
    expect((await server.call(`/v1/jobs/${(await sheet(id)).pictures[0].job_id}`, { key: other })).status).toBe(404);
    expect((await server.call(`/v1/cast/${id}`, { key: other, method: 'PATCH', body: { name: 'Mine now' } })).status).toBe(403);
    expect((await server.call(`/v1/cast/${id}`, { key: other, method: 'DELETE' })).status).toBe(403);

    const copy = await server.call(`/v1/cast/${id}/duplicate`, { key: other, body: {} });
    expect(copy.status, copy.text).toBe(201);
    expect(copy.json).toMatchObject({ name: 'Captain Biscuit copy', owner: 'you', shared: false, voice: { voice: 'bm_george' } });
    // The copy does not open the owner's library: its pictures are drawn again by the new owner.
    expect(copy.json.pictures.every((p: { url: string | null }) => p.url === null)).toBe(true);
  });

  it('draws one picture again, and takes a library image for a slot', async () => {
    const id = (await server.call('/v1/cast', { key })).json.data[0].id as string;
    const before = await sheet(id);
    const again = await server.call(`/v1/cast/${id}/pictures`, { key, body: { slots: ['side'] } });
    expect(again.status, again.text).toBe(202);
    expect(again.json.jobs).toHaveLength(1);
    expect(again.json.character.pictures[1]).toMatchObject({ state: 'drawing' });
    // The old picture is shown until the new one is ready.
    expect(again.json.character.pictures[1].url).toBe(before.pictures[1].url);
    const after = await until(() => sheet(id), (c) => c.pictures[1].state === 'ready' && c.pictures[1].job_id !== before.pictures[1].job_id, 20_000, 'the new side view');
    expect(after.pictures[1].job_id).toBe(again.json.jobs[0].id);

    const image = await server.call('/v1/images/generations', { key, body: { prompt: 'a robot from behind' } });
    await waitJob(server, key, image.json.id);
    const set = await server.call(`/v1/cast/${id}`, { key, method: 'PATCH', body: { pictures: { back: image.json.id } } });
    expect(set.json.pictures[2].job_id).toBe(image.json.id);
    expect((await server.call(`/v1/cast/${id}`, { key, method: 'PATCH', body: { pictures: { back: 'img_nope' } } })).status).toBe(404);
    expect((await server.call(`/v1/cast/${id}/pictures`, { key, body: { slots: ['nose'] } })).status).toBe(422);
  }, 40_000);

  it('auditions the voice (needs the voice scope) and refuses a voice that is not a voice', async () => {
    const id = (await server.call('/v1/cast', { key })).json.data[0].id as string;
    const audition = await server.call(`/v1/cast/${id}/audition`, { key, body: {} });
    expect(audition.status, audition.text).toBe(202);
    expect(audition.json).toMatchObject({ kind: 'voice' });
    expect(audition.json.params).toMatchObject({ input: 'Crumbs.', voice: 'bm_george', preset: 'serious' });
    const done = await waitJob(server, key, audition.json.id);
    expect(done.state).toBe('succeeded');

    const noVoice = server.createKey({ name: 'pictures only', scopes: ['images'] }).key;
    const mute = await server.call('/v1/cast', { key: noVoice, body: { name: 'Mute', look: 'a grey stone' } });
    expect((await server.call(`/v1/cast/${mute.json.id}/audition`, { key: noVoice, body: {} })).status).toBe(403);
    expect((await server.call(`/v1/cast/${id}`, { key, method: 'PATCH', body: { voice: { voice: 'v0000dead' } } })).status).toBe(404);
    expect((await server.call(`/v1/cast/${id}`, { key, method: 'PATCH', body: { voice: { voice: 'bm_george', preset: 'furious' } } })).status).toBe(422);
    const cleared = await server.call(`/v1/cast/${id}`, { key, method: 'PATCH', body: { voice: null } });
    expect(cleared.json.voice).toBeNull();
    expect((await server.call(`/v1/cast/${id}/audition`, { key, body: {} })).status).toBe(409);
  }, 30_000);

  it('asks for the right-to-use tick before a real person becomes a character', async () => {
    const refused = await server.call('/v1/cast', { key, body: { name: 'My neighbour', look: 'a tall man with a red beard', real_person: true } });
    expect(refused.status).toBe(422);
    expect(refused.json.error).toMatchObject({ param: 'consent' });
    const made = await server.call('/v1/cast', { key, body: { name: 'My neighbour', look: 'a tall man with a red beard', real_person: true, consent: true } });
    expect(made.status, made.text).toBe(201);
    expect(made.json.consent).toMatchObject({ given: true });
    expect(made.json.consent.by).toMatch(/^key:/);
    // Taking the tick back while it is still a real person is refused.
    expect((await server.call(`/v1/cast/${made.json.id}`, { key, method: 'PATCH', body: { consent: false } })).status).toBe(422);
  });

  it('holds an account to its limit, checks fields and deletes', async () => {
    const mine = (await server.call('/v1/cast', { key })).json.data as { id: string; owner: string }[];
    const own = mine.filter((c) => c.owner === 'you');
    for (let n = own.length; n < 4; n += 1) expect((await server.call('/v1/cast', { key, body: { name: `Extra ${n}` } })).status).toBe(201);
    const full = await server.call('/v1/cast', { key, body: { name: 'One too many' } });
    expect(full.status).toBe(409);
    expect(full.json.error.message).toContain('4 characters');
    expect((await server.call('/v1/cast', { key: other, body: { name: '' } })).status).toBe(422);
    expect((await server.call('/v1/cast', { key: other, body: { name: 'x', draw: 'everything' } })).status).toBe(422);
    expect((await server.call('/v1/cast/cast_doesnotexist', { key })).status).toBe(404);

    const gone = own[own.length - 1] as { id: string };
    expect((await server.call(`/v1/cast/${gone.id}`, { key, method: 'DELETE' })).json).toEqual({ id: gone.id, deleted: true });
    expect((await server.call(`/v1/cast/${gone.id}`, { key })).status).toBe(404);
  });

  it('refuses to make or change a character from an incognito tab (characters are stored by design)', async () => {
    const headers = { 'x-moonpie-incognito': newIncognitoSessionId() };
    const made = await server.call('/v1/cast', { key: other, headers, body: { name: 'Ghost' } });
    expect(made.status).toBe(409);
    expect(made.json.error.code).toBe('incognito_unavailable');
    const id = (await server.call('/v1/cast', { key })).json.data[0].id as string;
    expect((await server.call(`/v1/cast/${id}/pictures`, { key, headers, body: { slots: ['side'] } })).status).toBe(409);
    // Reading the cast works anywhere.
    expect((await server.call('/v1/cast', { key, headers })).status).toBe(200);
  });

  it('picks up a portrait that finished while the server was down', async () => {
    const made = await server.call('/v1/cast', { key: other, body: { name: 'Sleeper', look: 'a sleepy owl', draw: 'portrait' } });
    expect(made.status, made.text).toBe(201);
    const jobId = (server.cast().service?.raw(made.json.id)?.data.pending.portrait) as string;
    await waitJob(server, other, jobId);
    // Put the record back to "still drawing", as if the server had stopped before the job's end reached it.
    const service = server.cast().service;
    const row = service?.raw(made.json.id);
    expect(row).toBeTruthy();
    server.app.ctx.db.run('UPDATE cast_characters SET data = ? WHERE id = ?', JSON.stringify({ ...row?.data, pictures: {}, pending: { portrait: jobId } }), made.json.id);
    service?.recover();
    expect((await sheet(made.json.id, other)).pictures[0]).toMatchObject({ state: 'ready', job_id: jobId });
  }, 30_000);
});
