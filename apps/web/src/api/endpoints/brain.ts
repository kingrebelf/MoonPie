/** Library Brain (`/v1/library/brain/*`, apps/server/src/generators/brain.ts, docs/LIBRARY-BRAIN.md). */
import { BRAIN_ROUTES } from '@moonpie/shared';
import type { BrainItem, BrainReel, BrainResult, BrainSearchResponse, BrainStatus, BrainSuggestions } from '@moonpie/shared';
import { del, get, patch, path, post, put } from './core';
import type { CallOptions } from './core';
import type { Collection } from './media';

export const brain = {
  status: (o?: CallOptions) => get<BrainStatus>(BRAIN_ROUTES.status, o),
  prefs: (body: { mine?: boolean; weekly_reel?: boolean }) => patch<BrainStatus>(BRAIN_ROUTES.prefs, body),
  search: (query: { q: string; kind?: string; limit?: number }, o?: CallOptions) => get<BrainSearchResponse>(BRAIN_ROUTES.search, o, query),
  item: (id: string, o?: CallOptions) => get<BrainItem>(path(BRAIN_ROUTES.item, { id }), o),
  similar: (id: string, o?: CallOptions) => get<{ id: string; mode: 'words' | 'meaning'; results: BrainResult[] }>(path(BRAIN_ROUTES.similar, { id }), o),
  look: (id: string) => post<BrainItem>(path(BRAIN_ROUTES.look, { id }), {}),
  describe: (id: string, description: string) => put<BrainItem>(path(BRAIN_ROUTES.description, { id }), { description }),
  clearDescription: (id: string) => del<BrainItem>(path(BRAIN_ROUTES.description, { id })),
  removeTag: (id: string, tag: string) => del<BrainItem>(path(BRAIN_ROUTES.tag, { id, tag })),
  keepTag: (id: string, tag: string) => post<BrainItem>(path(BRAIN_ROUTES.keepTag, { id, tag }), {}),
  suggestions: (o?: CallOptions) => get<BrainSuggestions>(BRAIN_ROUTES.suggestions, o),
  acceptCollection: (tag: string, name?: string) => post<Collection & { added: string[] }>(BRAIN_ROUTES.acceptCollection, { tag, ...(name ? { name } : {}) }),
  dismiss: (key: string) => post<{ dismissed: string }>(BRAIN_ROUTES.dismiss, { key }),
  forget: () => post<{ forgotten: number }>(BRAIN_ROUTES.forget, {}),
  reel: (o?: CallOptions) => get<BrainReel>(BRAIN_ROUTES.reel, o),
  makeReel: () => post<BrainReel>(BRAIN_ROUTES.reel, {}),
  reelVideoUrl: BRAIN_ROUTES.reelVideo,
};
