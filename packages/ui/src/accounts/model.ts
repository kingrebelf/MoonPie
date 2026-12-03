import {
  PRIORITY_PRESETS, ROLE_SCOPES, priorityPresetOf,
  type AdminPasswordReset, type PriorityClass, type Role, type Scope, type User, type UserAccess, type UserCreate, type UserImpact, type UserLimits, type UserList, type UserUpdate,
} from '@moonpie/shared';

/**
 * What the Users manager needs from its host (docs/ACCOUNTS.md). The web UI calls the server with the session
 * cookie; the desktop app goes through IPC to its main process, which calls with the server's admin key.
 */
export interface AccountsHost {
  list(): Promise<UserList>;
  create(body: UserCreate): Promise<User>;
  update(id: string, body: UserUpdate): Promise<User>;
  impact(id: string): Promise<UserImpact>;
  remove(id: string, options: { deleteKeys: boolean }): Promise<void>;
  resetPassword(id: string, body: AdminPasswordReset): Promise<void>;
  /** Model names for the allow-list picker (optional). */
  models?(): Promise<string[]>;
}

export interface AccountsViewer {
  /** The signed-in user's id (a session), or null (the desktop app's admin key). */
  userId: string | null;
  /**
   * A signed-in owner may change owner accounts and make owners; an `admin` key may not (the server refuses with
   * 403), so the manager does not offer it.
   */
  ownerSession: boolean;
}

export const CLASS_LABEL: Record<PriorityClass, string> = { interactive: 'Interactive', standard: 'Standard', batch: 'Batch' };

export const ROLE_LABEL: Record<Role, string> = { owner: 'Owner', operator: 'Operator', viewer: 'Viewer' };

export const ROLE_CAN: Record<Role, string> = {
  owner: 'Everything, including settings, users and every key.',
  operator: 'Monitor, chat, agents, studios and the keys they created. No settings, no users.',
  viewer: 'The monitor, read only.',
};

/** Studios and areas, as the scopes that open them, with plain names for the Users page. */
export const SCOPE_LABEL: Partial<Record<Scope, string>> = {
  llm: 'Chat and language models',
  images: 'Images',
  '3d': '3D',
  sound: 'Sound and music',
  video: 'Video',
  avatar: 'Avatar',
  voice: 'Voice',
  decisions: 'Decisions',
  training: 'Training',
  agents: 'Agents',
  projects: 'Agent projects',
  'monitor:read': 'Monitor',
  'keys:manage': 'Own API keys',
};

/** Scopes the owner can switch on and off for an account of `role` (an owner keeps every scope). */
export function grantableScopes(role: Role): Scope[] {
  if (role === 'owner') return [];
  return ROLE_SCOPES[role].filter((scope) => scope in SCOPE_LABEL);
}

export const LIMIT_FIELDS: readonly { key: keyof UserLimits; label: string; unit: string; hint: string }[] = [
  { key: 'max_concurrent', label: 'Running at once', unit: 'jobs', hint: 'Requests and jobs this account runs at the same time, all its keys included.' },
  { key: 'rpm', label: 'Requests per minute', unit: '/min', hint: 'Generation requests (chat, studios, agents); browsing the UI is not counted.' },
  { key: 'tpm', label: 'Tokens per minute', unit: 'tokens', hint: 'Prompt and answer tokens together.' },
  { key: 'monthly_token_quota', label: 'Tokens per month', unit: 'tokens', hint: 'Calendar month, UTC. Then requests answer 429 until the 1st.' },
  { key: 'daily_job_quota', label: 'Jobs per day', unit: 'jobs', hint: 'Generator jobs (images, 3D, sound, video, voice), UTC day.' },
];

export function presetLabel(access: Pick<UserAccess, 'priority' | 'rank'>): string {
  const id = priorityPresetOf(access);
  const preset = PRIORITY_PRESETS.find((p) => p.id === id);
  return preset ? preset.label : `${CLASS_LABEL[access.priority]}, rank ${access.rank}`;
}

/** A short line for a user's limits: "No limits" or "2 at once · 1M tokens/month". */
export function limitsSummary(limits: UserLimits): string {
  const parts: string[] = [];
  if (limits.max_concurrent) parts.push(`${limits.max_concurrent} at once`);
  if (limits.rpm) parts.push(`${limits.rpm}/min`);
  if (limits.tpm) parts.push(`${compact(limits.tpm)} tokens/min`);
  if (limits.monthly_token_quota) parts.push(`${compact(limits.monthly_token_quota)} tokens/month`);
  if (limits.daily_job_quota) parts.push(`${limits.daily_job_quota} jobs/day`);
  return parts.length ? parts.join(' · ') : 'No limits';
}

export function compact(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${+(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** The access a user has, or the role's defaults (an older server sends none). */
export function accessOf(user: User): UserAccess {
  return user.access ?? { priority: 'interactive', rank: user.role === 'owner' ? 0 : 5, limits: { rpm: 0, tpm: 0, max_concurrent: 0, monthly_token_quota: 0, daily_job_quota: 0 }, models: [], scopes: null };
}

/** The fields of `next` that differ from `current`, as a PATCH body (empty: nothing to send). */
export function accessPatch(current: UserAccess, next: UserAccess): UserUpdate {
  const patch: UserUpdate = {};
  if (next.priority !== current.priority) patch.priority = next.priority;
  if (next.rank !== current.rank) patch.rank = next.rank;
  const limits: Partial<UserLimits> = {};
  for (const { key } of LIMIT_FIELDS) if (next.limits[key] !== current.limits[key]) limits[key] = next.limits[key];
  if (Object.keys(limits).length) patch.limits = limits;
  if (JSON.stringify(next.models) !== JSON.stringify(current.models)) patch.models = next.models;
  if (JSON.stringify(next.scopes) !== JSON.stringify(current.scopes)) patch.scopes = next.scopes;
  return patch;
}

/** Serving order on the Users page: rank first (the owner on top), then class, then name. */
export function byServingOrder(a: User, b: User): number {
  const x = accessOf(a);
  const y = accessOf(b);
  const cls = ['interactive', 'standard', 'batch'];
  return Number(a.disabled) - Number(b.disabled) || cls.indexOf(x.priority) - cls.indexOf(y.priority) || x.rank - y.rank || a.username.localeCompare(b.username);
}
