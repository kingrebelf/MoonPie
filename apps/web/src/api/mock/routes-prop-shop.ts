/**
 * Mock Prop Shop (`/api/prop-shop/*`), answering as `apps/server/src/propshop/` does. Packs move on with the clock
 * each time they are read: the list is "written" in a moment, a concept takes about a second, a prop builds in a few.
 * Two packs are seeded: a subway set waiting for review and a finished kitchen set.
 */
import { PROP_FORMATS, PROP_MATERIALS, PROP_PRESETS, PROP_SHOP_ROUTES, PropBuildSettingsSchema, PropPackCreateSchema, nextNightStart, propCountIn, propSlug } from '../types';
import type { PropBuildState, PropFile, PropFormat, PropItem, PropPack, PropShopInfo } from '../types';
import { makeGlb, svgArt } from './media';
import { binary, err, json, notFound, text } from './router';
import type { Ctx, Router } from './router';
import { mockState, recordAudit } from './state';

interface MockItem extends PropItem {
  /** When its concept is ready, and when each build step ends (epoch seconds). */
  ready_at: number;
  build_at: number;
}
interface MockPack extends Omit<PropPack, 'items'> {
  items: MockItem[];
  plan_at: number;
  names: string[];
}

const SUBWAY: [string, string, number][] = [
  ['Crate', 'a dented wooden crate with rusty corners', 0.8], ['Barrel', 'an oil barrel with peeling teal paint', 0.9], ['Platform lamp', 'a hanging enamel lamp, cracked glass', 0.6],
  ['Station sign', 'a round enamel sign on a pole', 2.4], ['Bench', 'a slatted wooden bench, one slat missing', 0.9], ['Vending machine', 'a dead vending machine, door ajar', 1.8],
  ['Bin', 'a wire mesh litter bin', 0.7], ['Valve wheel', 'a red valve wheel on a pipe stub', 0.5], ['Ticket gate', 'a turnstile with a bent arm', 1.1],
  ['Pipe section', 'a rusty elbow pipe', 0.6], ['Cone', 'a faded traffic cone', 0.7], ['Fuse box', 'a wall fuse box with loose wires', 0.6],
];
const KITCHEN: [string, string, number][] = [['Kettle', 'a copper kettle', 0.25], ['Stool', 'a three-legged stool', 0.6], ['Bread bin', 'an enamel bread bin', 0.3], ['Scale', 'a brass kitchen scale', 0.35]];
const STEPS: PropBuildState[] = ['cutout', 'model', 'export', 'built'];
const STEP_S = 1.6;

/** The mock's packs. Exported for tests. */
export const propShopMock: { packs: MockPack[]; seq: number; enabled: boolean } = { packs: [], seq: 0, enabled: true };

function newItem(n: number, name: string, description: string, height: number, readyAt: number): MockItem {
  return {
    n, name, description, height_m: height, approved: true, ready_at: readyAt, build_at: 0,
    concept: { state: 'pending', job_id: null, attempt: 0, error: null },
    build: { state: 'none', message: null, error: null, cutout_job: null, model_job: null, files: [], faces: null },
  };
}

function newPack(title: string, prompt: string, style: string, palette: string[], props: [string, string, number][], startedAgo: number): MockPack {
  propShopMock.seq += 1;
  const now = mockState.now() - startedAgo;
  return {
    id: `ppk_mock${String(propShopMock.seq).padStart(8, '0')}`, object: 'prop_pack', title, prompt, state: 'planning', message: 'Writing the prop list', error: null,
    style: { sentence: style, palette, reference_job: null, reference_state: 'pending' }, settings: null,
    items: [], counts: { total: 0, drawn: 0, approved: 0, built: 0, failed: 0 }, collection_id: null, created_at: now, updated_at: now, starts_at: null, build_started_at: null, finished_at: null,
    bytes: 0, owner: 'user:mock', plan_at: now + 1.2, names: props.map((p) => p.join('\u0001')),
  };
}

function filesFor(item: MockItem, formats: readonly PropFormat[]): PropFile[] {
  const stem = propSlug(item.name);
  return formats.map((format) => ({ format, name: `models/${stem}.${format}`, bytes: 180_000 + item.name.length * 9000 }));
}

/** Move a pack on to where the clock says it is. */
function advance(pack: MockPack): MockPack {
  const now = mockState.now();
  if (pack.state === 'planning' && now >= pack.plan_at) {
    pack.items = pack.names.map((packed, n) => {
      const [name, description, height] = packed.split('\u0001') as [string, string, string];
      return newItem(n, name, description, Number(height), pack.plan_at + 1.5 + n * 0.7);
    });
    pack.state = 'concepts';
    pack.message = 'Painting the style reference';
  }
  if (pack.state === 'concepts') {
    if (now >= pack.plan_at + 1.2) {
      pack.style.reference_state = 'ready';
      pack.style.reference_job = `img_mockref${pack.id.slice(-6)}`;
      pack.message = 'Painting concepts';
    }
    for (const item of pack.items) {
      if (item.concept.state === 'ready' || item.concept.state === 'failed') continue;
      item.concept = now >= item.ready_at ? { ...item.concept, state: 'ready', job_id: `img_mock${pack.id.slice(-4)}${item.n}a${item.concept.attempt}` } : { ...item.concept, state: now >= item.ready_at - 0.7 ? 'drawing' : 'pending' };
    }
    if (pack.items.length > 0 && pack.items.every((item) => item.concept.state === 'ready')) {
      pack.state = 'review';
      pack.message = null;
    }
  }
  if (pack.state === 'waiting' && pack.starts_at !== null && now >= pack.starts_at) pack.state = 'building';
  if (pack.state === 'building' && pack.settings) {
    let cursor = pack.build_started_at ?? now;
    const wanted = pack.items.filter((item) => item.approved && item.build.state !== 'none');
    for (const [index, item] of wanted.entries()) {
      if (item.build.state === 'built' || item.build.state === 'failed') continue;
      item.build_at ||= cursor;
      const step = Math.floor((now - item.build_at) / STEP_S);
      cursor = item.build_at + STEPS.length * STEP_S;
      if (step < 0) break;
      const state = STEPS[Math.min(step, STEPS.length - 1)] as PropBuildState;
      item.build = { ...item.build, state, cutout_job: `cut_mock${item.n}`, model_job: step >= 1 ? `a3d_mock${item.n}` : null, message: state === 'built' ? null : state };
      if (state === 'built') {
        item.build.files = filesFor(item, pack.settings.formats);
        item.build.faces = PROP_PRESETS.find((p) => p.id === pack.settings?.preset)?.faces ?? 8000;
      } else {
        pack.message = `Building ${item.name} (${index + 1} of ${wanted.length})`;
        break;
      }
    }
    if (wanted.every((item) => item.build.state === 'built' || item.build.state === 'failed')) {
      pack.state = 'done';
      pack.finished_at = now;
      pack.message = `${wanted.length} ${wanted.length === 1 ? 'prop' : 'props'} built`;
      pack.collection_id = 'col_mocksubwayprops';
    }
  }
  pack.items.forEach((item, n) => (item.n = n));
  pack.counts = {
    total: pack.items.length,
    drawn: pack.items.filter((i) => i.concept.state === 'ready').length,
    approved: pack.items.filter((i) => i.approved && i.concept.state === 'ready').length,
    built: pack.items.filter((i) => i.build.state === 'built').length,
    failed: pack.items.filter((i) => i.build.state === 'failed').length,
  };
  pack.bytes = pack.items.reduce((sum, i) => sum + i.build.files.reduce((s, f) => s + f.bytes, 0), 0);
  pack.updated_at = now;
  return pack;
}

const view = (pack: MockPack): PropPack => {
  const { plan_at: _p, names: _n, ...rest } = advance(pack);
  return { ...rest, items: rest.items.map(({ ready_at: _r, build_at: _b, ...item }) => item) };
};

function seed(): void {
  if (propShopMock.packs.length || mockState.flags.empty) return;
  const subway = newPack('Abandoned subway station', 'twelve props for an abandoned subway station, chunky low-poly, muted colours', 'chunky low-poly, muted teal and rust, hand-painted wear', ['#3c6e71', '#b5651d', '#d9d2c5', '#353b48'], SUBWAY, 600);
  const kitchen = newPack('Cosy kitchen', 'four props for a cosy kitchen, soft clay look', 'soft clay, warm cream and copper, rounded edges', ['#f2e2c4', '#b87333', '#7d8f69'], KITCHEN, 90_000);
  advance(kitchen);
  advance(kitchen);
  kitchen.settings = PropBuildSettingsSchema.parse({ formats: ['glb', 'fbx'] });
  kitchen.state = 'building';
  kitchen.build_started_at = kitchen.created_at + 60;
  for (const item of kitchen.items) item.build.state = 'waiting';
  advance(kitchen);
  propShopMock.packs.push(subway, kitchen);
}

export function registerPropShop(router: Router): void {
  const find = (ctx: Ctx): MockPack | Response => {
    seed();
    return propShopMock.packs.find((p) => p.id === ctx.params['id']) ?? notFound('Unknown pack');
  };
  const itemOf = (pack: MockPack, ctx: Ctx): MockItem | Response => advance(pack).items[Number(ctx.params['n'])] ?? notFound('Unknown prop');
  const info = (): PropShopInfo => ({ enabled: propShopMock.enabled, max_props: 16, presets: PROP_PRESETS, formats: [...PROP_FORMATS], materials: PROP_MATERIALS, night_start: '22:00', night_end: '06:00', problems: [], planner: true });
  const editable = (pack: MockPack): Response | null => (pack.state === 'review' || pack.state === 'concepts' ? null : err(409, 'conflict', 'This pack is being built or is finished; its concepts cannot be changed any more'));

  router.get(PROP_SHOP_ROUTES.info, () => json(info()));
  router.get(PROP_SHOP_ROUTES.packs, () => {
    seed();
    return json({ packs: [...propShopMock.packs].sort((a, b) => b.created_at - a.created_at).map(view) });
  });
  router.post(PROP_SHOP_ROUTES.packs, ({ body }) => {
    seed();
    const parsed = PropPackCreateSchema.safeParse(body);
    if (!parsed.success) return err(400, 'invalid_request', `${parsed.error.issues[0]?.path.join('.') ?? 'body'}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    const count = Math.min(16, parsed.data.count ?? propCountIn(parsed.data.prompt) ?? 8);
    const props: [string, string, number][] = parsed.data.props?.map((p) => [p.name, p.description ?? '', p.height_m ?? 1]) ?? SUBWAY.slice(0, count);
    const pack = newPack(parsed.data.props ? parsed.data.prompt.slice(0, 60) : 'Abandoned subway station', parsed.data.prompt, parsed.data.style ?? 'chunky low-poly, muted teal and rust, hand-painted wear', ['#3c6e71', '#b5651d', '#d9d2c5', '#353b48'], props, 0);
    propShopMock.packs.push(pack);
    recordAudit('prop_shop.create', pack.id, { props: props.length });
    return json(view(pack), 202);
  });
  router.get(PROP_SHOP_ROUTES.pack, (ctx) => {
    const pack = find(ctx);
    return pack instanceof Response ? pack : json(view(pack));
  });
  router.patch(PROP_SHOP_ROUTES.pack, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    if (typeof ctx.body['title'] === 'string' && ctx.body['title'].trim()) pack.title = ctx.body['title'].trim().slice(0, 80);
    return json(view(pack));
  });
  router.delete(PROP_SHOP_ROUTES.pack, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    propShopMock.packs = propShopMock.packs.filter((p) => p !== pack);
    recordAudit('prop_shop.delete', pack.id, { title: pack.title });
    return json({ id: pack.id, deleted: true });
  });
  router.post(PROP_SHOP_ROUTES.restyle, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    const no = editable(advance(pack));
    if (no) return no;
    const style = String(ctx.body['style'] ?? '').trim();
    if (style.length < 3) return err(400, 'invalid_request', 'style: at least 3 characters');
    const now = mockState.now();
    pack.style = { ...pack.style, sentence: style, reference_state: 'pending', reference_job: null };
    pack.plan_at = now;
    pack.state = 'concepts';
    pack.items.forEach((item, n) => {
      item.concept = { state: 'pending', job_id: null, attempt: item.concept.attempt + 1, error: null };
      item.ready_at = now + 1.5 + n * 0.7;
    });
    return json(view(pack));
  });
  router.post(PROP_SHOP_ROUTES.items, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    const no = editable(advance(pack));
    if (no) return no;
    const name = String(ctx.body['name'] ?? '').trim();
    if (!name) return err(400, 'invalid_request', 'name is required');
    pack.items.push(newItem(pack.items.length, name.slice(0, 60), String(ctx.body['description'] ?? ''), Number(ctx.body['height_m']) || 1, mockState.now() + 1.2));
    pack.state = 'concepts';
    return json(view(pack));
  });
  router.patch(PROP_SHOP_ROUTES.item, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    const item = itemOf(pack, ctx);
    if (item instanceof Response) return item;
    const b = ctx.body;
    if (typeof b['approved'] === 'boolean') item.approved = b['approved'];
    if (typeof b['name'] === 'string' && b['name'].trim()) item.name = b['name'].trim().slice(0, 60);
    if (typeof b['description'] === 'string') item.description = b['description'].slice(0, 300);
    if (typeof b['height_m'] === 'number' && b['height_m'] > 0 && b['height_m'] <= 100) item.height_m = b['height_m'];
    return json(view(pack));
  });
  router.delete(PROP_SHOP_ROUTES.item, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    const item = itemOf(pack, ctx);
    if (item instanceof Response) return item;
    const no = editable(pack);
    if (no) return no;
    pack.items = pack.items.filter((i) => i !== item);
    return json(view(pack));
  });
  router.post(PROP_SHOP_ROUTES.reroll, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    const item = itemOf(pack, ctx);
    if (item instanceof Response) return item;
    const no = editable(pack);
    if (no) return no;
    if (typeof ctx.body['description'] === 'string') item.description = ctx.body['description'].slice(0, 300);
    item.concept = { state: 'pending', job_id: null, attempt: item.concept.attempt + 1, error: null };
    item.ready_at = mockState.now() + 1.6;
    pack.state = 'concepts';
    return json(view(pack));
  });
  router.post(PROP_SHOP_ROUTES.rebuild, (ctx) => {
    const pack = find(ctx);
    return pack instanceof Response ? pack : err(409, 'conflict', 'Only a prop that failed can be built again');
  });
  router.get(PROP_SHOP_ROUTES.picture, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    const item = itemOf(pack, ctx);
    if (item instanceof Response) return item;
    if (item.concept.state !== 'ready') return notFound('This prop has no picture yet');
    return text(svgArt(`${pack.style.sentence} ${item.name}`, item.n * 131 + item.concept.attempt * 977 + 7, 512, 512, { transparent: true }), 'image/svg+xml');
  });
  router.get(PROP_SHOP_ROUTES.reference, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    if (advance(pack).style.reference_state !== 'ready') return notFound('No style picture yet');
    return text(svgArt(pack.style.sentence, 3, 512, 512), 'image/svg+xml');
  });
  router.get(PROP_SHOP_ROUTES.model, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    const item = itemOf(pack, ctx);
    if (item instanceof Response) return item;
    if (item.build.state !== 'built') return notFound('This prop has no model yet');
    return binary(makeGlb(item.n * 17 + 5).bytes, 'model/gltf-binary');
  });
  router.post(PROP_SHOP_ROUTES.build, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    advance(pack);
    if (['planning', 'concepts', 'waiting', 'building'].includes(pack.state)) return err(409, 'conflict', pack.state === 'concepts' || pack.state === 'planning' ? 'The concepts are still being painted' : 'This pack is being built already');
    const parsed = PropBuildSettingsSchema.safeParse(ctx.body);
    if (!parsed.success) return err(400, 'invalid_request', parsed.error.issues[0]?.message ?? 'invalid settings');
    const todo = pack.items.filter((i) => i.approved && i.concept.state === 'ready' && i.build.state !== 'built');
    if (todo.length === 0) return err(422, 'invalid_request', 'Approve at least one finished concept first');
    const now = mockState.now();
    const night = parsed.data.start === 'night' ? nextNightStart(new Date(now * 1000), '22:00', '06:00').getTime() / 1000 : now;
    pack.settings = { ...parsed.data, formats: [...new Set<PropFormat>(['glb', ...parsed.data.formats])] };
    for (const item of todo) {
      item.build = { state: 'waiting', message: null, error: null, cutout_job: null, model_job: null, files: [], faces: null };
      item.build_at = 0;
    }
    pack.state = night > now + 1 ? 'waiting' : 'building';
    pack.starts_at = night > now + 1 ? night : null;
    pack.build_started_at = night > now + 1 ? night : now;
    pack.message = pack.state === 'waiting' ? 'Waiting for the night (22:00)' : 'Waiting for a turn in the batch queue';
    recordAudit('prop_shop.build', pack.id, { props: todo.length });
    return json(view(pack), 202);
  });
  router.post(PROP_SHOP_ROUTES.cancel, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    advance(pack);
    if (pack.state === 'waiting' || pack.state === 'building') {
      pack.state = pack.items.some((i) => i.build.state === 'built') ? 'done' : 'review';
      pack.starts_at = null;
      pack.message = 'The build was stopped';
      for (const item of pack.items) if (!['none', 'built', 'failed'].includes(item.build.state)) item.build.state = 'none';
    }
    return json(view(pack));
  });
  router.get(PROP_SHOP_ROUTES.download, (ctx) => {
    const pack = find(ctx);
    if (pack instanceof Response) return pack;
    if (!advance(pack).items.some((i) => i.build.state === 'built')) return err(409, 'conflict', 'Nothing is built yet');
    // An empty but valid zip (end-of-central-directory record only): the mock has no real model files.
    const empty = new Uint8Array(22);
    empty.set([0x50, 0x4b, 0x05, 0x06]);
    return binary(empty, 'application/zip', { 'Content-Disposition': `attachment; filename="${propSlug(pack.title)}-props.zip"` });
  });
}
