/** Prop Shop (`/api/prop-shop/*`, docs/PROP-SHOP.md). */
import { PROP_SHOP_ROUTES, path, request, requestRaw } from '../../../api';
import type { PropBuildSettings, PropItem, PropPack, PropPackCreate, PropShopInfo } from '../../../api';

const at = (id: string, n: number) => ({ id, n });

export const propShopApi = {
  info: (signal?: AbortSignal) => request<PropShopInfo>('GET', PROP_SHOP_ROUTES.info, { signal }),
  list: (signal?: AbortSignal) => request<{ packs: PropPack[] }>('GET', PROP_SHOP_ROUTES.packs, { signal }),
  get: (id: string, signal?: AbortSignal) => request<PropPack>('GET', path(PROP_SHOP_ROUTES.pack, { id }), { signal }),
  create: (body: PropPackCreate) => request<PropPack>('POST', PROP_SHOP_ROUTES.packs, { body }),
  rename: (id: string, title: string) => request<PropPack>('PATCH', path(PROP_SHOP_ROUTES.pack, { id }), { body: { title } }),
  remove: (id: string) => request<{ id: string; deleted: true }>('DELETE', path(PROP_SHOP_ROUTES.pack, { id })),
  restyle: (id: string, style: string) => request<PropPack>('POST', path(PROP_SHOP_ROUTES.restyle, { id }), { body: { style } }),
  addItem: (id: string, body: { name: string; description?: string; height_m?: number }) => request<PropPack>('POST', path(PROP_SHOP_ROUTES.items, { id }), { body }),
  updateItem: (id: string, n: number, body: Partial<Pick<PropItem, 'approved' | 'name' | 'description' | 'height_m'>>) => request<PropPack>('PATCH', path(PROP_SHOP_ROUTES.item, at(id, n)), { body }),
  removeItem: (id: string, n: number) => request<PropPack>('DELETE', path(PROP_SHOP_ROUTES.item, at(id, n))),
  reroll: (id: string, n: number, description?: string) => request<PropPack>('POST', path(PROP_SHOP_ROUTES.reroll, at(id, n)), { body: description === undefined ? {} : { description } }),
  rebuild: (id: string, n: number) => request<PropPack>('POST', path(PROP_SHOP_ROUTES.rebuild, at(id, n)), { body: {} }),
  build: (id: string, settings: Partial<PropBuildSettings>) => request<PropPack>('POST', path(PROP_SHOP_ROUTES.build, { id }), { body: settings }),
  cancel: (id: string) => request<PropPack>('POST', path(PROP_SHOP_ROUTES.cancel, { id }), { body: {} }),
  modelUrl: (id: string, n: number) => path(PROP_SHOP_ROUTES.model, at(id, n)),
  download: async (id: string): Promise<Blob> => (await requestRaw('GET', path(PROP_SHOP_ROUTES.download, { id }))).blob(),
};

export const ACTIVE_STATES: readonly PropPack['state'][] = ['planning', 'concepts', 'waiting', 'building'];

/** The small picture of a prop (its cut-out once there is one, else its concept); the query changes when the picture does. */
export function propPicture(packId: string, item: PropItem): string | null {
  if (item.concept.state !== 'ready') return null;
  const version = item.build.cutout_job && !['none', 'waiting', 'cutout'].includes(item.build.state) ? item.build.cutout_job : item.concept.job_id;
  return `${path(PROP_SHOP_ROUTES.picture, at(packId, item.n))}?v=${encodeURIComponent(version ?? '')}`;
}

/** The style reference picture. */
export function referencePicture(pack: Pick<PropPack, 'id' | 'style'>): string | null {
  return pack.style.reference_state === 'ready' && pack.style.reference_job ? `${path(PROP_SHOP_ROUTES.reference, { id: pack.id })}?v=${encodeURIComponent(pack.style.reference_job)}` : null;
}

/** "7 of 12 built", "9 of 12 drawn", ... : the pack's progress in a few words. */
export function packProgress(pack: Pick<PropPack, 'state' | 'counts'>): string {
  const { counts } = pack;
  if (pack.state === 'planning') return 'Writing the list';
  if (pack.state === 'concepts') return `${counts.drawn} of ${counts.total} drawn`;
  if (pack.state === 'review') return `${counts.approved} of ${counts.total} approved`;
  const wanted = Math.max(counts.approved, counts.built + counts.failed);
  return `${counts.built} of ${wanted} built${counts.failed ? ` · ${counts.failed} failed` : ''}`;
}

/** A 0..1 fraction for the progress bar of a pack that is drawing or building. */
export function packFraction(pack: Pick<PropPack, 'state' | 'counts' | 'items'>): number {
  if (pack.state === 'concepts') return pack.counts.total ? pack.counts.drawn / pack.counts.total : 0;
  if (pack.state === 'building' || pack.state === 'done') {
    const steps: Record<PropItem['build']['state'], number> = { none: 0, waiting: 0, cutout: 0.1, views: 0.25, model: 0.5, export: 0.9, built: 1, failed: 1 };
    const wanted = pack.items.filter((item) => item.approved && item.build.state !== 'none');
    return wanted.length ? wanted.reduce((sum, item) => sum + steps[item.build.state], 0) / wanted.length : 0;
  }
  return 0;
}

const STATE_WORDS: Record<PropPack['state'], { label: string; tone: 'ok' | 'warn' | 'neutral' | 'danger' | 'accent' }> = {
  planning: { label: 'Writing the list', tone: 'accent' },
  concepts: { label: 'Painting concepts', tone: 'accent' },
  review: { label: 'Ready to review', tone: 'warn' },
  waiting: { label: 'Waiting for the night', tone: 'neutral' },
  building: { label: 'Building', tone: 'accent' },
  done: { label: 'Built', tone: 'ok' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Stopped', tone: 'neutral' },
};
export const packStateWords = (state: PropPack['state']): { label: string; tone: 'ok' | 'warn' | 'neutral' | 'danger' | 'accent' } => STATE_WORDS[state];

const BUILD_WORDS: Record<PropItem['build']['state'], string> = { none: '', waiting: 'Waiting', cutout: 'Cutting out', views: 'Drawing views', model: 'Making 3D', export: 'Exporting', built: 'Built', failed: 'Failed' };
export const buildWord = (state: PropItem['build']['state']): string => BUILD_WORDS[state];
