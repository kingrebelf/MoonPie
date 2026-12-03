import type { ReactNode } from 'react';
import { Activity, Bot, Boxes, Eye, MessageCircle, ShieldCheck, Upload } from 'lucide-react';
import {
  Icon3d, IconAgent, IconAvatar, IconImage, IconKey, IconLlm, IconProject, IconShield, IconSound, IconThinking, IconTrain, IconRender, IconVideo, IconVoice,
  type IconComponent,
} from '@moonpie/ui';
import type { ApiKey, ApiKeyCreate, PriorityClass, Scope, User } from '../../api';

/** Server times are epoch seconds (`created_at`, `expires_at`, `last_used_at`, usage buckets). */
export const DAY_S = 86_400;
export const nowS = (): number => Date.now() / 1000;
/** Epoch seconds → the milliseconds the formatters of `@moonpie/ui` take. Null stays null (shown as a dash). */
export const ms = (seconds: number | null | undefined): number | null => (seconds == null ? null : seconds * 1000);

export interface ScopeMeta {
  id: Scope;
  label: string;
  description: string;
  /** Token colour used as the icon accent and chip tint. */
  color: string;
  group: 'Language' | 'Generators' | 'Workspace' | 'Admin';
  icon: (size: number) => ReactNode;
}

const product = (Icon: IconComponent, color: string) => (size: number) => <Icon size={size} accent={color} />;

export const SCOPE_META: Record<Scope, ScopeMeta> = {
  llm: { id: 'llm', label: 'Language models', description: 'Chat, completions, messages and embeddings.', color: 'var(--mp-series-1)', group: 'Language', icon: product(IconLlm, 'var(--mp-series-1)') },
  decisions: { id: 'decisions', label: 'Decisions', description: 'Fast yes/no and pick-one answers (/v1/decide).', color: 'var(--mp-series-5)', group: 'Language', icon: product(IconThinking, 'var(--mp-series-5)') },
  images: { id: 'images', label: 'Images', description: 'Generate pictures and cut out backgrounds.', color: 'var(--mp-series-4)', group: 'Generators', icon: product(IconImage, 'var(--mp-series-4)') },
  '3d': { id: '3d', label: '3D models', description: 'Turn a picture into a textured GLB.', color: 'var(--mp-gold)', group: 'Generators', icon: product(Icon3d, 'var(--mp-gold)') },
  sound: { id: 'sound', label: 'Sound effects', description: 'Make short sounds from a text prompt.', color: 'var(--mp-series-3)', group: 'Generators', icon: product(IconSound, 'var(--mp-series-3)') },
  video: { id: 'video', label: 'Video', description: 'Clips from text, images and keyframes.', color: 'var(--mp-series-6)', group: 'Generators', icon: product(IconVideo, 'var(--mp-series-6)') },
  avatar: { id: 'avatar', label: 'Avatar', description: 'Lip-synced talking head videos.', color: 'var(--mp-series-7)', group: 'Generators', icon: product(IconAvatar, 'var(--mp-series-7)') },
  voice: { id: 'voice', label: 'Voice', description: 'Text to speech.', color: 'var(--mp-series-2)', group: 'Generators', icon: product(IconVoice, 'var(--mp-series-2)') },
  training: { id: 'training', label: 'Training', description: 'Datasets and fine-tuning runs on the GPUs (/v1/training).', color: 'var(--mp-aurora-2)', group: 'Generators', icon: product(IconTrain, 'var(--mp-aurora-2)') },
  render: { id: 'render', label: 'Render', description: 'Blender + Cycles renders on the GPUs (/v1/renders). Runs scene scripts in a sandbox.', color: 'var(--mp-gold)', group: 'Generators', icon: product(IconRender, 'var(--mp-gold)') },
  agents: { id: 'agents', label: 'Agents', description: 'Run agent sessions and fleets on the server.', color: 'var(--mp-violet)', group: 'Workspace', icon: product(IconAgent, 'var(--mp-violet)') },
  projects: { id: 'projects', label: 'Projects', description: 'Read and write project files.', color: 'var(--mp-series-8)', group: 'Workspace', icon: product(IconProject, 'var(--mp-series-8)') },
  'monitor:read': { id: 'monitor:read', label: 'Monitor (read)', description: 'Read live telemetry and usage. Changes nothing.', color: 'var(--mp-info)', group: 'Admin', icon: (s) => <Activity size={s - 2} /> },
  'keys:manage': { id: 'keys:manage', label: 'Manage keys', description: 'Create and change the keys it made itself.', color: 'var(--mp-gold)', group: 'Admin', icon: product(IconKey, 'var(--mp-gold)') },
  'downloads:publish': { id: 'downloads:publish', label: 'Publish desktop builds', description: 'Upload new desktop app installers to this server\'s downloads. Nothing else.', color: 'var(--mp-series-4)', group: 'Admin', icon: (s) => <Upload size={s - 2} /> },
  admin: { id: 'admin', label: 'Admin', description: 'Everything, including settings. Implies every other scope.', color: 'var(--mp-danger)', group: 'Admin', icon: product(IconShield, 'var(--mp-danger)') },
};

export const SCOPE_ORDER: Scope[] = ['llm', 'decisions', 'images', '3d', 'sound', 'video', 'avatar', 'voice', 'training', 'agents', 'projects', 'monitor:read', 'keys:manage', 'downloads:publish', 'admin'];

export interface ScopePreset {
  id: string;
  label: string;
  description: string;
  scopes: Scope[];
  priority: PriorityClass;
  icon: ReactNode;
}

export const SCOPE_PRESETS: ScopePreset[] = [
  { id: 'chat', label: 'Chat client', description: 'Language models only', scopes: ['llm'], priority: 'interactive', icon: <MessageCircle size={15} /> },
  { id: 'desktop', label: 'Desktop agent', description: 'Models, agents, projects', scopes: ['llm', 'agents', 'projects'], priority: 'interactive', icon: <Bot size={15} /> },
  { id: 'generators', label: 'Generators', description: 'Images, 3D, sound, video, avatar, voice', scopes: ['images', '3d', 'sound', 'video', 'avatar', 'voice'], priority: 'standard', icon: <Boxes size={15} /> },
  { id: 'monitor', label: 'Read-only monitor', description: 'Telemetry for dashboards', scopes: ['monitor:read'], priority: 'batch', icon: <Eye size={15} /> },
  { id: 'admin', label: 'Admin', description: 'Everything', scopes: ['admin'], priority: 'standard', icon: <ShieldCheck size={15} /> },
];

export const PRIORITY_META: Record<PriorityClass, { label: string; short: string; description: string; tone: 'accent' | 'info' | 'neutral' }> = {
  interactive: { label: 'Interactive', short: 'Front of the queue', description: 'For a person who is waiting: chat windows and desktop apps. Served before everything else.', tone: 'accent' },
  standard: { label: 'Standard', short: 'Normal turn', description: 'For tools and services. Waits behind interactive work and moves up as it ages.', tone: 'info' },
  batch: { label: 'Batch', short: 'Fills free slots', description: 'For big unattended jobs. Runs in whatever capacity is left over and can wait a long time.', tone: 'neutral' },
};

export type KeyStatus = 'active' | 'disabled' | 'expired' | 'expiring';

export const EXPIRING_SOON_DAYS = 45;

/** `now` and `expires_at` are epoch seconds. */
export function keyStatus(k: Pick<ApiKey, 'enabled' | 'expires_at'> & { parent_active?: boolean }, now = nowS()): KeyStatus {
  if (k.expires_at !== null && k.expires_at <= now) return 'expired';
  // A key made by a key whose maker was disabled, expired or deleted is refused like a disabled one.
  if (!k.enabled || k.parent_active === false) return 'disabled';
  if (k.expires_at !== null && k.expires_at - now < EXPIRING_SOON_DAYS * DAY_S) return 'expiring';
  return 'active';
}

/** `expires_at` and `now` are epoch seconds. */
export function expiryText(expires_at: number | null, now = nowS()): string {
  if (expires_at === null) return 'Never expires';
  const days = Math.round((expires_at - now) / DAY_S);
  if (days < 0) return days === -1 ? 'Expired yesterday' : `Expired ${-days} days ago`;
  if (days === 0) return 'Expires today';
  if (days === 1) return 'Expires tomorrow';
  return `Expires in ${days} days`;
}

/**
 * Who made the key, in words. `created_by` is an actor id (`user:<id>` or `key:<id>`), or null for a key imported
 * at cutover or made on the command line. Owners can resolve other users' names; everyone recognises themselves.
 */
export function creatorText(k: Pick<ApiKey, 'created_by' | 'legacy'>, me: User | null, users?: readonly User[]): string {
  const by = k.created_by;
  if (by === null) return k.legacy ? 'Imported from the old server' : 'Created on the server';
  if (me && by === `user:${me.id}`) return 'Created by you';
  if (by.startsWith('user:')) {
    const u = users?.find((x) => `user:${x.id}` === by);
    return u ? `Created by ${u.username}` : 'Created by another user';
  }
  if (by.startsWith('key:')) return `Created with key ${by.slice(4)}`;
  return `Created by ${by}`;
}

/** The part of a key that is safe to show: prefix, dots, last four. */
export function maskedKey(k: Pick<ApiKey, 'prefix' | 'last_four' | 'legacy'>): string {
  return `${k.prefix}${k.legacy ? '' : '_'}…${k.last_four}`;
}

const V4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}(\/(3[0-2]|[12]?\d))?$/;
/** IPv4 or IPv6 address, with an optional prefix length. */
export function isCidr(v: string): boolean {
  if (V4.test(v)) return true;
  const [addr, len, ...rest] = v.split('/');
  if (!addr || rest.length) return false;
  if (len !== undefined && !(/^\d{1,3}$/.test(len) && Number(len) <= 128)) return false;
  if (!addr.includes(':') || !/^[0-9a-fA-F:]+$/.test(addr)) return false;
  const dbl = addr.split('::');
  if (dbl.length > 2) return false;
  const groups = addr.split(':').filter((g) => g !== '');
  if (groups.some((g) => g.length > 4)) return false;
  return dbl.length === 2 ? groups.length <= 7 : groups.length === 8;
}

export type ExpiryMode = 'never' | '7d' | '30d' | '90d' | 'custom';

/** Everything the key form edits. */
export interface KeyDraft {
  name: string;
  note: string;
  scopes: Scope[];
  models: string[];
  rpm: number;
  tpm: number;
  max_concurrent: number;
  monthly_token_quota: number;
  daily_job_quota: number;
  priority: PriorityClass;
  ip_allow: string[];
  expiryMode: ExpiryMode;
  /** `yyyy-mm-dd`, used when `expiryMode` is `custom`. */
  expiryDate: string;
}

export const EMPTY_DRAFT: KeyDraft = {
  name: '', note: '', scopes: ['llm'], models: [], rpm: 0, tpm: 0, max_concurrent: 0, monthly_token_quota: 0, daily_job_quota: 0,
  priority: 'standard', ip_allow: [], expiryMode: 'never', expiryDate: '',
};

const isoDay = (seconds: number): string => new Date(seconds * 1000).toISOString().slice(0, 10);

export function draftFromKey(k: ApiKey): KeyDraft {
  return {
    name: k.name, note: k.note, scopes: k.scopes.slice(), models: k.models.slice(), rpm: k.rpm, tpm: k.tpm, max_concurrent: k.max_concurrent,
    monthly_token_quota: k.monthly_token_quota, daily_job_quota: k.daily_job_quota, priority: k.priority, ip_allow: k.ip_allow.slice(),
    expiryMode: k.expires_at === null ? 'never' : 'custom', expiryDate: k.expires_at === null ? '' : isoDay(k.expires_at),
  };
}

/** When the draft's key stops working, in epoch seconds (what `expires_at` takes), or null for never. */
export function draftExpiry(d: KeyDraft, now = nowS()): number | null {
  switch (d.expiryMode) {
    case 'never': return null;
    case '7d': return Math.round(now + 7 * DAY_S);
    case '30d': return Math.round(now + 30 * DAY_S);
    case '90d': return Math.round(now + 90 * DAY_S);
    case 'custom': {
      const t = Date.parse(`${d.expiryDate}T23:59:59Z`);
      return Number.isFinite(t) ? Math.round(t / 1000) : null;
    }
  }
}

/**
 * The body of a create or an update. In an edit of an existing key the expiry is sent only when the form changed
 * it (`keepExpiry`), because the date picker holds a day, not the stored second.
 */
export function draftToBody(d: KeyDraft, keepExpiry?: number | null): ApiKeyCreate {
  if (keepExpiry !== undefined && d.expiryMode === 'custom' && keepExpiry !== null && isoDay(keepExpiry) === d.expiryDate) {
    return { ...draftToBody({ ...d, expiryMode: 'never' }), expires_at: keepExpiry };
  }
  return {
    name: d.name.trim(), note: d.note.trim(), scopes: d.scopes, models: d.models, rpm: d.rpm, tpm: d.tpm, max_concurrent: d.max_concurrent,
    monthly_token_quota: d.monthly_token_quota, daily_job_quota: d.daily_job_quota, priority: d.priority, ip_allow: d.ip_allow, expires_at: draftExpiry(d),
  };
}

export interface DraftProblems {
  name?: string;
  scopes?: string;
  expiry?: string;
}

export function validateDraft(d: KeyDraft): DraftProblems {
  const p: DraftProblems = {};
  const name = d.name.trim();
  if (name.length < 1) p.name = 'Give the key a name so you can recognise it later.';
  else if (name.length > 64) p.name = 'Keep the name under 64 characters.';
  if (d.scopes.length === 0) p.scopes = 'Pick at least one scope.';
  if (d.expiryMode === 'custom') {
    const t = draftExpiry(d);
    if (t === null) p.expiry = 'Pick a date.';
    else if (t < nowS()) p.expiry = 'Pick a date in the future.';
  }
  return p;
}

/** Scopes a key effectively has (`admin` implies the rest). */
export function effectiveScopes(scopes: readonly Scope[]): Scope[] {
  return scopes.includes('admin') ? SCOPE_ORDER.slice() : SCOPE_ORDER.filter((s) => scopes.includes(s));
}
