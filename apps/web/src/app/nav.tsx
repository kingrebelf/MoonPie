import type { ReactNode } from 'react';
import { BookOpen, SquareTerminal, Boxes, Workflow, Brain, CalendarClock, Download, KeyRound, LayoutGrid, Library, MessageCircle, Radio, Settings, Activity, Palette, ScrollText, Siren, Telescope } from 'lucide-react';
import { IconAgent, IconFleet, IconProject, IconQueue, KindBadge, type AccentTone } from '@moonpie/ui';
import { ROLE_SCOPES, scopesAllow } from '../api';
import type { Role, Scope } from '../api';

export interface NavItem {
  to: string;
  label: string;
  icon: ReactNode;
  /**
   * The scope the page's routes need on the server (`auth:` in the route tables); a role without it does not see the
   * item and cannot open the page. `null`: every signed-in user.
   */
  scope: Scope | null;
  /** Label for a role that only gets part of the page (a viewer's Settings is their own account). */
  labelFor?: Partial<Record<Role, string>>;
  group: 'Run' | 'Create' | 'Manage' | 'Help';
  children?: { to: string; label: string; icon?: ReactNode }[];
  keywords?: string;
  /** Show in the phone tab bar. */
  primary?: boolean;
  /** Colour of the icon tile in the side nav. Default violet. */
  tone?: AccentTone;
}

export const STUDIO_KINDS = [
  { id: 'images', label: 'Images', kind: 'image' },
  { id: '3d', label: '3D', kind: '3d' },
  { id: 'sound', label: 'Sound', kind: 'sound' },
  { id: 'music', label: 'Music', kind: 'music' },
  { id: 'video', label: 'Video', kind: 'video' },
  { id: 'avatar', label: 'Avatar', kind: 'avatar' },
  { id: 'voice', label: 'Voice', kind: 'voice' },
  { id: 'decisions', label: 'Decisions', kind: 'decisions' },
  { id: 'train', label: 'Train', kind: 'train' },
] as const;
export type StudioKindId = (typeof STUDIO_KINDS)[number]['id'];

export const NAV: NavItem[] = [
  { to: '/monitor', label: 'Monitor', icon: <Activity size={18} />, tone: 'mint', scope: 'monitor:read', group: 'Run', primary: true, keywords: 'gpu power queue dashboard telemetry' },
  { to: '/incidents', label: 'Incidents', icon: <Siren size={18} />, tone: 'rose', scope: 'monitor:read', group: 'Run', keywords: 'alerts incidents watchdog notifications outage health down tunnel public address mute' },
  { to: '/queue', label: 'Job queue', icon: <IconQueue size={18} />, tone: 'gold', scope: 'admin', group: 'Run', keywords: 'jobs queue cancel priority waiting running generator bulk move front' },
  { to: '/chat', label: 'Chat', icon: <MessageCircle size={18} />, tone: 'violet', scope: 'llm', group: 'Run', primary: true, keywords: 'llm conversation model' },
  { to: '/clis', label: 'CLIs', icon: <SquareTerminal size={18} />, tone: 'mint', scope: 'llm', group: 'Run', keywords: 'claude code codex chatgpt gemini antigravity frontier cli terminal subscription sign in login approvals' },
  { to: '/live', label: 'Live', icon: <Radio size={18} />, tone: 'rose', scope: 'agents', group: 'Run', keywords: 'live mode voice call talk avatar persona character ascii conversation orchestrator background agent' },
  { to: '/memory', label: 'Memory', icon: <Brain size={18} />, tone: 'orchid', scope: 'agents', group: 'Run', keywords: 'memories remember personalisation preferences facts import export chatgpt claude gemini' },
  {
    to: '/agents',
    label: 'Agents',
    icon: <IconAgent size={18} />,
    tone: 'orchid',
    scope: 'agents',
    group: 'Run',
    primary: true,
    keywords: 'projects sessions fleet batch schedules cron timer recurring',
    children: [
      { to: '/agents', label: 'Projects', icon: <IconProject size={15} /> },
      { to: '/agents/fleets', label: 'Fleet board', icon: <IconFleet size={15} /> },
      { to: '/agents/schedules', label: 'Schedules', icon: <CalendarClock size={15} /> },
    ],
  },
  {
    to: '/studio',
    label: 'Studio',
    icon: <LayoutGrid size={18} />,
    tone: 'rose',
    scope: 'images',
    group: 'Create',
    primary: true,
    keywords: 'images 3d sound music songs lyrics video avatar voice generate decisions openjev classify triage train training fine-tune finetune lora dataset unsloth',
    children: STUDIO_KINDS.map((k) => ({ to: `/studio/${k.id}`, label: k.label, icon: <KindBadge kind={k.kind} size={18} /> })),
  },
  // Every result of every studio in one place, with mass delete, collections and tags (docs/LIBRARY.md).
  { to: '/workflows', label: 'Workflows', icon: <Workflow size={18} />, tone: 'gold', scope: null, group: 'Create', keywords: 'workflows recipes showrunner film foley lyric video cast characters night shift radio daily briefing taste test compare props share interpreter oven recast' },
  { to: '/library', label: 'Library', icon: <Library size={18} />, tone: 'ice', scope: 'images', group: 'Create', keywords: 'media gallery collections albums tags favourites delete many bulk download zip cleanup storage' },
  { to: '/models', label: 'Models', icon: <Boxes size={18} />, tone: 'orchid', scope: 'admin', group: 'Manage', keywords: 'model library hugging face gguf download upload quantization llm add health self-check install workers' },
  { to: '/keys', label: 'API keys', icon: <KeyRound size={18} />, tone: 'gold', scope: 'keys:manage', group: 'Manage', keywords: 'tokens connect client snippets handoff' },
  { to: '/logs', label: 'Logs', icon: <ScrollText size={18} />, tone: 'mint', scope: 'admin', group: 'Manage', keywords: 'log logs worker errors traceback tail follow search debug crash' },
  { to: '/settings', label: 'Settings', icon: <Settings size={18} />, tone: 'neutral', scope: null, labelFor: { viewer: 'Account' }, group: 'Manage', keywords: 'account password two-factor appearance theme admin models pool security tunnel backup audit' },
  { to: '/docs', label: 'API docs', icon: <BookOpen size={18} />, tone: 'ice', scope: 'llm', group: 'Help', keywords: 'reference routes curl' },
  { to: '/api-explorer', label: 'API explorer', icon: <Telescope size={18} />, tone: 'orchid', scope: 'llm', group: 'Help', keywords: 'openapi swagger spec schema try routes run' },
  { to: '/downloads', label: 'Desktop app', icon: <Download size={18} />, tone: 'violet', scope: 'agents', group: 'Help', keywords: 'download linux windows appimage installer' },
  { to: '/gallery', label: 'Design gallery', icon: <Palette size={18} />, tone: 'rose', scope: 'admin', group: 'Help', keywords: 'components storybook icons illustrations' },
];

/**
 * Whether `role` holds `scope`, by the server's own table, or by `granted` when given: the signed-in user's own
 * scopes (`useAuth().scopes`), which an owner can narrow per account (docs/ACCOUNTS.md).
 */
export function roleHas(role: Role | null, scope: Scope | null, granted?: readonly Scope[]): boolean {
  if (!role) return false;
  return scope === null || scopesAllow(granted ?? ROLE_SCOPES[role], scope);
}

/** The nav of a role: only pages whose routes the role may call, so nothing in it answers 403. */
export function navFor(role: Role | null, granted?: readonly Scope[]): NavItem[] {
  if (!role) return [];
  return NAV.filter((n) => roleHas(role, n.scope, granted)).map((n) => (n.labelFor?.[role] ? { ...n, label: n.labelFor[role] as string } : n));
}
export function homeFor(_role: Role | null): string {
  return '/monitor';
}

/** "Go to the monitor": the label follows the page `homeFor(role)` points at, so the two cannot drift apart. */
export function homeLabel(role: Role | null): string {
  const home = homeFor(role);
  const item = NAV.find((n) => n.to === home);
  return `Go to the ${item ? item.label.toLowerCase() : 'start page'}`;
}

/**
 * The sections of the Settings page and the scope each one needs to be of any use (the `auth:` of the routes it
 * reads): `null` = every signed-in user (their own account), `monitor:read` = read-only views that operators get
 * too, `admin` = owner only. Write controls inside a `monitor:read` section are gated on `admin` one by one.
 */
export const SETTINGS_SECTIONS = [
  { id: 'account', label: 'Your account', scope: null, blurb: 'Your password, two-factor sign-in and recovery email.' },
  { id: 'appearance', label: 'Appearance', scope: null, blurb: 'Theme, colours and motion on this device and account.' },
  { id: 'models', label: 'Model library', scope: 'admin', blurb: 'Find models that fit this server, download, add from a file, and manage the ones installed.' },
  { id: 'pool', label: 'GPU pool', scope: 'monitor:read', blurb: 'Where each model lives and how the GPUs are shared.' },
  { id: 'hardware', label: 'Hardware', scope: 'monitor:read', blurb: 'The GPUs found (NVIDIA, AMD, Intel), what each can run, Re-scan after a card swap, and models switched off for them.' },
  { id: 'memory', label: 'Memory', scope: 'monitor:read', blurb: 'Preload models into RAM: keep their files warm in the page cache or pin a copy, so a model swap reads memory instead of the disk.' },
  { id: 'thermal', label: 'Thermals and fans', scope: 'monitor:read', blurb: 'GPU temperatures and power limits, profiles, quiet hours and the BIOS fan profile.' },
  { id: 'generators', label: 'Generators', scope: 'admin', blurb: 'Image, 3D, sound, video and voice jobs: retries, limits and retention.' },
  { id: 'agents', label: 'Agents', scope: 'admin', blurb: 'The sandbox, projects, sessions and fleets that agents run in.' },
  { id: 'channels', label: 'Channels', scope: 'agents', blurb: 'Talk to your agents from Telegram, Discord, Slack or Matrix: connect a bot, link your chat account.' },
  { id: 'requests', label: 'Queue and tools', scope: 'admin', blurb: 'Queue length and waits, batches and the web tools.' },
  { id: 'users', label: 'Users', scope: 'admin', blurb: 'The people who share this server: roles, who goes first on the GPUs, limits, models and studios.' },
  { id: 'security', label: 'Security', scope: 'admin', blurb: 'Sign-in rules, rate limits and CORS.' },
  { id: 'tunnel', label: 'Tunnel', scope: 'admin', blurb: 'The public way in, through Cloudflare.' },
  { id: 'network', label: 'Network', scope: 'admin', blurb: 'How people reach this server: this machine, your network, a tunnel, Tailscale or your own proxy, with live checks.' },
  { id: 'notifications', label: 'Notifications', scope: 'admin', blurb: 'The health watchdog: what it checks, when it alerts, and where alerts go (email, webhooks, chats, phone push, desktop).' },
  { id: 'mail', label: 'Mail', scope: 'admin', blurb: 'Outgoing email for recovery codes: the SMTP server and a test message.' },
  { id: 'listeners', label: 'Listeners', scope: 'admin', blurb: 'Ports the server binds, host names and the web folder.' },
  { id: 'services', label: 'Services', scope: 'monitor:read', blurb: 'Every child process the server runs, and its health.' },
  { id: 'logging', label: 'Logging', scope: 'admin', blurb: 'Log level, request bodies, retention and the monitor.' },
  { id: 'backup', label: 'Backup', scope: 'admin', blurb: 'Download or schedule backups, keep them on the server, or stage one to restore.' },
  { id: 'audit', label: 'Audit log', scope: 'admin', blurb: 'Who did what, from where, and when.' },
  { id: 'about', label: 'About', scope: 'monitor:read', blurb: 'Version, uptime, listeners and where things live.' },
] as const satisfies readonly { id: string; label: string; scope: Scope | null; blurb: string }[];
export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

/** The settings sections a role can open. */
export function settingsSectionsFor(role: Role | null, granted?: readonly Scope[]): (typeof SETTINGS_SECTIONS)[number][] {
  // A viewer holds `monitor:read` and the server would answer, but a viewer's place is the Monitor: of Settings
  // they get their own account and appearance only. The read-only server views start at operator.
  return SETTINGS_SECTIONS.filter((s) => roleHas(role, s.scope, granted) && (s.scope === null || roleHas(role, 'llm', granted)));
}

/** Where `/settings` lands for a role: the first section that is about the server, else the account. */
export function settingsHomeFor(role: Role | null): SettingsSectionId {
  return roleHas(role, 'admin') ? 'models' : roleHas(role, 'llm') ? 'pool' : 'account';
}
