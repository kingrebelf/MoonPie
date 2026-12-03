/** Taste Test (`/v1/taste/*`, apps/server/src/generators/taste.ts, docs/TASTE-TEST.md): blind rounds, votes, the board. */
import { TASTE_ROUTES } from '@moonpie/shared';
import type { TasteContestant, TasteKind, TasteLeaderboard, TasteRound, TasteRoundCreate, TasteVote } from '@moonpie/shared';
import { del, get, path, post } from './core';
import type { CallOptions } from './core';

export interface TasteContestants {
  kind: TasteKind;
  enabled: boolean;
  max_contestants: number;
  contestants: TasteContestant[];
}

export const taste = {
  contestants: (kind: TasteKind, o?: CallOptions) => get<TasteContestants>(TASTE_ROUTES.contestants, o, { kind }),
  start: (body: TasteRoundCreate) => post<TasteRound>(TASTE_ROUTES.rounds, body),
  round: (id: string, o?: CallOptions) => get<TasteRound>(path(TASTE_ROUTES.round, { id }), o),
  rounds: (query: { state?: 'waiting' | 'voted'; limit?: number }, o?: CallOptions) => get<{ rounds: TasteRound[]; waiting: number }>(TASTE_ROUTES.rounds, o, query),
  vote: (id: string, body: TasteVote) => post<TasteRound>(path(TASTE_ROUTES.vote, { id }), body),
  keep: (id: string, label: string) => post<TasteRound>(path(TASTE_ROUTES.keep, { id }), { label }),
  remove: (id: string) => del<{ id: string; deleted: boolean }>(path(TASTE_ROUTES.round, { id })),
  leaderboard: (o?: CallOptions) => get<TasteLeaderboard>(TASTE_ROUTES.leaderboard, o),
  retaste: (model: string) => post<{ rounds: TasteRound[] }>(TASTE_ROUTES.retaste, { model }),
};
