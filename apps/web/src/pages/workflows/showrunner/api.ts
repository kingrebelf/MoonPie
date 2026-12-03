/** The Showrunner routes (`/v1/films*`, server: `apps/server/src/showrunner/`, docs/SHOWRUNNER.md). */
import type { Film, FilmCreateRequest, FilmList, FilmRollRequest, FilmUpdateRequest } from '@moonpie/shared';
import { request } from '../../../api';

const BASE = '/v1/films';
const one = (id: string): string => `${BASE}/${encodeURIComponent(id)}`;
const opt = (signal?: AbortSignal): { signal?: AbortSignal } => (signal ? { signal } : {});

export const filmsApi = {
  list: (signal?: AbortSignal) => request<FilmList>('GET', BASE, opt(signal)),
  get: (id: string, signal?: AbortSignal) => request<Film>('GET', one(id), opt(signal)),
  /** A new film: its storyboard is written in the background (`status: "writing"`). */
  create: (body: FilmCreateRequest) => request<Film>('POST', BASE, { body }),
  update: (id: string, body: FilmUpdateRequest) => request<Film>('PATCH', one(id), { body }),
  remove: (id: string) => request<{ id: string; deleted: boolean }>('DELETE', one(id)),
  /** Write the storyboard again from the premise (pictures and takes are dropped). */
  rewrite: (id: string, body: { premise?: string; length?: number } = {}) => request<Film>('POST', `${one(id)}/storyboard`, { body }),
  /** Roll camera: now, or at `start_at`. */
  roll: (id: string, body: FilmRollRequest = {}) => request<Film>('POST', `${one(id)}/roll`, { body }),
  cancel: (id: string) => request<Film>('POST', `${one(id)}/cancel`, { body: {} }),
  /** Cut the film again from what there is (after a nudge of the timeline). */
  assemble: (id: string) => request<Film>('POST', `${one(id)}/assemble`, { body: {} }),
  redraw: (id: string, shot: string) => request<Film>('POST', `${one(id)}/shots/${encodeURIComponent(shot)}/picture`, { body: {} }),
  retake: (id: string, shot: string) => request<Film>('POST', `${one(id)}/shots/${encodeURIComponent(shot)}/retake`, { body: {} }),
};
