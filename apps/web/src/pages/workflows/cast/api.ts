/** The Cast routes (`/v1/cast*`, server: `apps/server/src/cast/`, docs/CAST.md). */
import type { CastCharacter, CastCreateRequest, CastDraft, CastList, CastSlot, CastUpdateRequest, JobView } from '@moonpie/shared';
import { request } from '../../../api';

const BASE = '/v1/cast';
const one = (id: string): string => `${BASE}/${encodeURIComponent(id)}`;
const opt = (signal?: AbortSignal): { signal?: AbortSignal } => (signal ? { signal } : {});

export const castApi = {
  list: (signal?: AbortSignal) => request<CastList>('GET', BASE, opt(signal)),
  get: (id: string, signal?: AbortSignal) => request<CastCharacter>('GET', one(id), opt(signal)),
  /** A character sheet drafted from one sentence (nothing is saved). */
  draft: (description: string, style?: string) => request<CastDraft>('POST', `${BASE}/draft`, { body: { description, ...(style ? { style } : {}) } }),
  create: (body: CastCreateRequest) => request<CastCharacter>('POST', BASE, { body }),
  update: (id: string, body: CastUpdateRequest) => request<CastCharacter>('PATCH', one(id), { body }),
  remove: (id: string) => request<{ id: string; deleted: boolean }>('DELETE', one(id)),
  duplicate: (id: string) => request<CastCharacter>('POST', `${one(id)}/duplicate`, { body: {} }),
  /** Draw pictures of the sheet: the slots named, or the missing ones. */
  draw: (id: string, slots?: CastSlot[]) => request<{ character: CastCharacter; jobs: JobView[] }>('POST', `${one(id)}/pictures`, { body: slots ? { slots } : {} }),
  /** The character says a line: a speech job (poll it, then fetch its `result_url`). */
  audition: (id: string, text?: string) => request<JobView>('POST', `${one(id)}/audition`, { body: text ? { text } : {} }),
};
