/** Pieces shared by the agent views: role gate, sub-navigation, sandbox labels, pickers, generated cover art, small hooks. */
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import clsx from 'clsx';
import {
  Braces, CalendarClock, CircleCheck, CircleDashed, CirclePause, CircleX, ClipboardList, FileCode2, FileJson, FileText, FileType, Folder, GitBranch, Hand, Hourglass, Image as ImageIcon,
  LoaderCircle, Lock, MessageCircleQuestion, Rabbit, ShieldAlert, ShieldCheck, ShieldOff, Sparkles, SquareTerminal, Table2, type LucideIcon,
} from 'lucide-react';
import { Badge, Button, Callout, EmptyState, IconFleet, IconProject, NotFoundCrater, Tabs, Tooltip, formatDuration, type Tone } from '@moonpie/ui';
import { PERMISSION_MODES, PERMISSION_MODE_RANK, api, useQuery } from '../../api';
import type { AgentPermissionMode, AgentSession, AgentSessionState, AgentsInfo, LlmModelInfo, Project, ProjectOrigin, ProjectTemplateInfo, SandboxBackend } from '../../api';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';

// ---------------------------------------------------------------- hooks

/** True below `px` viewport width. */
export function useNarrow(px: number): boolean {
  const q = `(max-width: ${px}px)`;
  const [narrow, setNarrow] = useState(() => (typeof window === 'undefined' ? false : window.matchMedia(q).matches));
  useEffect(() => {
    const m = window.matchMedia(q);
    const on = (): void => setNarrow(m.matches);
    on();
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [q]);
  return narrow;
}

/** Wall clock that ticks once per `ms` while `active`. */
export function useNow(ms = 1000, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, active]);
  return now;
}

const EMPTY_MODELS: LlmModelInfo[] = [];
/** Chat models of `/v1/models` (embedding-only models cannot run an agent). */
export function useLlmModels(): { models: LlmModelInfo[]; loading: boolean; error: Error | null } {
  const q = useQuery('agents:llm-models', (signal) => api.models.list({ signal }));
  const models = useMemo(() => (q.data ?? EMPTY_MODELS).filter((m) => m.capabilities?.chat !== false), [q.data]);
  return { models, loading: q.loading, error: q.error };
}

export function modelLabel(models: readonly LlmModelInfo[], id: string): string {
  return models.find((m) => m.id === id || m.aliases?.includes(id))?.label || id;
}

/** The engine that runs a model (`llama.cpp`, `ninfer`, ...), or null when the server does not say. */
export function modelEngine(models: readonly LlmModelInfo[], id: string): string | null {
  return models.find((m) => m.id === id || m.aliases?.includes(id))?.engine ?? null;
}

export const useAgentsInfo = () => useQuery('agents:info', (signal) => api.agents.info({ signal }), { refreshMs: 30_000 });
export const useProjects = () => useQuery('agents:projects', (signal) => api.projects.list(undefined, { signal }), { refreshMs: 15_000 });
export const useFleets = (refreshMs = 4000) => useQuery('agents:fleets', (signal) => api.fleets.list({ signal }), { refreshMs });

/** Session ids of the signed-in person look like `user:<id>`; an admin may drive anyone's session. */
export function useCanControl(session: Pick<AgentSession, 'owner'> | null | undefined): boolean {
  const { user, has } = useAuth();
  if (!session || !user || !has('agents')) return false;
  return session.owner === `user:${user.id}` || has('admin');
}

export function ownerLabel(owner: string, me: string | undefined): string {
  if (me && owner === `user:${me}`) return 'you';
  const [kind, id = ''] = owner.split(':');
  return kind === 'key' ? `API key ${id}` : kind === 'user' ? 'another user' : owner;
}

// ---------------------------------------------------------------- role gate

/**
 * The agent routes need the `agents` and `projects` scopes. A role without them (a viewer) gets a plain explanation
 * instead of pages that would answer every request with 403.
 */
export function AgentsGate({ children }: { children: ReactNode }) {
  const { has, role } = useAuth();
  if (has('agents') && has('projects')) return <>{children}</>;
  return (
    <Page title="Agents" icon={<IconProject size={22} />}>
      <EmptyState
        icon={Lock}
        tone="warn"
        title="Agents are not available for your role"
        description={`Projects, sessions and fleets need the operator or owner role. You are signed in as ${role ?? 'a guest'}, which can watch the monitor but not run agents.`}
        action={<Link to="/" className="mp-btn">Back to the monitor</Link>}
      />
    </Page>
  );
}

/** A full-page "could not load" state that never dumps a raw error object. */
export function LoadFailure({ title, error, onRetry, back }: { title: string; error: Error | null; onRetry?: () => void; back?: ReactNode }) {
  return (
    <EmptyState
      illustration={<NotFoundCrater />}
      artWidth={260}
      title={title}
      description={error?.message ?? 'The server did not answer.'}
      action={<span className="mp-row">{onRetry && <Button onClick={onRetry}>Try again</Button>}{back}</span>}
    />
  );
}

// ---------------------------------------------------------------- sub navigation

export function AgentsTabs({ value }: { value: 'projects' | 'fleets' | 'schedules' }) {
  const navigate = useNavigate();
  const projects = useProjects();
  const fleets = useFleets(6000);
  const running = (fleets.data ?? []).filter((f) => f.state === 'running').length;
  return (
    <Tabs
      className="ag-subnav"
      aria-label="Agents"
      value={value}
      onChange={(id) => navigate(id === 'projects' ? '/agents' : id === 'schedules' ? '/agents/schedules' : '/agents/fleets')}
      tabs={[
        { id: 'projects', label: 'Projects', icon: <IconProject size={16} />, ...(projects.data ? { count: projects.data.length } : {}) },
        { id: 'fleets', label: 'Fleet board', icon: <IconFleet size={16} />, ...(running > 0 ? { count: running } : {}) },
        { id: 'schedules', label: 'Schedules', icon: <CalendarClock size={16} /> },
      ]}
    />
  );
}

// ---------------------------------------------------------------- sandbox labels

const SANDBOX: Record<SandboxBackend, { label: string; tone: Tone; icon: ReactNode }> = {
  bubblewrap: { label: 'Sandboxed', tone: 'ok', icon: <ShieldCheck size={13} /> },
  restricted: { label: 'INSECURE: no sandbox', tone: 'danger', icon: <ShieldAlert size={13} /> },
  unavailable: { label: 'Commands off', tone: 'warn', icon: <ShieldOff size={13} /> },
};
const NETWORK_TEXT = { none: 'no network', egress: 'outbound web only', host: 'host network' } as const;

/** How one session's commands are confined, as a badge. */
export function SandboxBadge({ sandbox, size }: { sandbox: AgentSession['sandbox']; size?: 'sm' | 'md' }) {
  const meta = SANDBOX[sandbox.backend] ?? SANDBOX.unavailable;
  const tip = sandbox.backend === 'bubblewrap'
    ? `Commands run inside a bubblewrap sandbox that sees only the project folder; ${NETWORK_TEXT[sandbox.network]}.`
    : sandbox.backend === 'restricted'
      ? 'There is no sandbox on this server. Commands run as the server user, confined only by the working directory and the permission prompts.'
      : 'This server has no sandbox and unsandboxed commands are turned off, so the agent cannot run commands. It can still read and edit files.';
  return (
    <Tooltip content={tip}>
      <span><Badge tone={meta.tone} outline={sandbox.backend === 'bubblewrap'} icon={meta.icon} {...(size ? { size } : {})}>{meta.label}{sandbox.backend === 'bubblewrap' ? ` · ${NETWORK_TEXT[sandbox.network]}` : ''}</Badge></span>
    </Tooltip>
  );
}

/** The server-wide sandbox state, shown wherever sessions are started. Says nothing when the sandbox is secure. */
export function SandboxNotice({ info, className }: { info: AgentsInfo | undefined; className?: string }) {
  if (!info || (info.sandbox.secure && info.sandbox.exec_available)) return null;
  if (info.sandbox.exec_available && info.sandbox.backend !== 'unavailable') {
    return (
      <Callout tone="danger" icon={<ShieldAlert size={18} />} title="INSECURE: agent commands are not sandboxed" {...(className ? { className } : {})}>
        {info.sandbox.detail} Use "Ask first" and read every command before you allow it, or install bubblewrap on the server.
      </Callout>
    );
  }
  return (
    <Callout tone="warn" icon={<ShieldOff size={18} />} title="Agents cannot run commands on this server" {...(className ? { className } : {})}>
      {info.sandbox.detail} Sessions can still read, search and edit project files.
    </Callout>
  );
}

// ---------------------------------------------------------------- labels

const TEMPLATE_ICON: Record<string, ReactNode> = { blank: <Sparkles size={13} />, 'node-script': <Braces size={13} />, 'python-script': <FileCode2 size={13} /> };
export const templateIcon = (id: string): ReactNode => TEMPLATE_ICON[id] ?? <FileText size={13} />;

/** Where a project came from, as a short label with an icon. */
export function originMeta(origin: ProjectOrigin, templates: readonly ProjectTemplateInfo[] = []): { label: string; icon: ReactNode } {
  if (origin.type === 'git') return { label: 'Git clone', icon: <GitBranch size={13} /> };
  if (origin.type === 'template') return { label: templates.find((t) => t.id === origin.template)?.name ?? origin.template, icon: templateIcon(origin.template) };
  return { label: 'Empty', icon: <Sparkles size={13} /> };
}

export const SESSION_STATE: Record<AgentSessionState, { label: string; tone: Tone; pulse: boolean; icon: LucideIcon; spin?: boolean }> = {
  idle: { label: 'Not started', tone: 'neutral', pulse: false, icon: CircleDashed },
  queued: { label: 'Queued', tone: 'info', pulse: true, icon: Hourglass },
  running: { label: 'Working', tone: 'accent', pulse: true, icon: LoaderCircle, spin: true },
  awaiting_permission: { label: 'Needs approval', tone: 'gold', pulse: true, icon: Hand },
  awaiting_input: { label: 'Asked a question', tone: 'gold', pulse: true, icon: MessageCircleQuestion },
  interrupted: { label: 'Interrupted', tone: 'warn', pulse: false, icon: CirclePause },
  finished: { label: 'Finished', tone: 'ok', pulse: false, icon: CircleCheck },
  failed: { label: 'Failed', tone: 'danger', pulse: false, icon: CircleX },
};

/** A session's state as a chip: its own icon (turning while it works, nudging while it waits for you) and word. */
export function SessionStatePill({ state, size }: { state: AgentSessionState; size?: 'sm' | 'md' }) {
  const meta = SESSION_STATE[state] ?? { label: state, tone: 'neutral' as Tone, pulse: false, icon: CircleDashed };
  const Icon = meta.icon;
  const glyph = <Icon size={size === 'sm' ? 11 : 13} aria-hidden className={clsx('ag-state__icon', meta.spin ? 'mp-spin-soft' : meta.pulse && 'ag-state__icon--nudge')} />;
  return <Badge tone={meta.tone} icon={glyph} className="ag-state" data-state={state} {...(size ? { size } : {})}>{meta.label}</Badge>;
}

export function shortGit(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\.git$/, '');
}

/** 1:05, 12:40, 1:02:09: a running clock rather than a rounded duration. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n: number): string => n.toString().padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h > 0 ? `${h}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}
export const dur = (ms: number | null): string => (ms == null ? '—' : formatDuration(ms));

// ---------------------------------------------------------------- file icons

export function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : name.startsWith('.') ? name.slice(1).toLowerCase() : '';
}
const IMAGE_EXT = new Set(['svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif']);
export const isImagePath = (path: string): boolean => IMAGE_EXT.has(extOf(path));

export function FileGlyph({ name, dir, open, size = 15 }: { name: string; dir?: boolean; open?: boolean; size?: number }) {
  if (dir) return <Folder size={size} className={clsx('ag-fi ag-fi--dir', open && 'is-open')} aria-hidden />;
  const ext = extOf(name);
  const cls = (k: string): string => `ag-fi ag-fi--${k}`;
  if (ext === 'ts' || ext === 'tsx' || ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'jsx' || ext === 'py') return <FileCode2 size={size} className={cls(ext === 'py' ? 'py' : 'code')} aria-hidden />;
  if (ext === 'json' || ext === 'jsonl' || ext === 'toml') return <FileJson size={size} className={cls('data')} aria-hidden />;
  if (ext === 'md' || ext === 'txt') return <FileText size={size} className={cls('doc')} aria-hidden />;
  if (ext === 'sh') return <SquareTerminal size={size} className={cls('sh')} aria-hidden />;
  if (ext === 'csv') return <Table2 size={size} className={cls('data')} aria-hidden />;
  if (ext === 'css') return <FileType size={size} className={cls('style')} aria-hidden />;
  if (IMAGE_EXT.has(ext)) return <ImageIcon size={size} className={cls('img')} aria-hidden />;
  return <FileText size={size} className={cls('plain')} aria-hidden />;
}

// ---------------------------------------------------------------- permission mode picker

export const PERMISSION_META: Record<AgentPermissionMode, { label: string; short: string; text: string; icon: ReactNode; tone: 'ok' | 'gold' | 'danger' }> = {
  plan: {
    label: 'Plan first', short: 'Plan', tone: 'ok', icon: <ClipboardList size={16} />,
    text: 'Only looks around: reads files and runs harmless commands, changes nothing. Then shows you a plan; approve it and the agent carries it out.',
  },
  ask: {
    label: 'Ask first', short: 'Ask', tone: 'ok', icon: <Hand size={16} />,
    text: 'Reading is free: files, searches and harmless commands such as ls. Every edit and every command that changes something waits for your approval. Safest, but someone has to watch.',
  },
  auto: {
    label: 'Auto', short: 'Auto', tone: 'gold', icon: <ShieldCheck size={16} />,
    text: 'Reads, edits inside the project and safe commands run on their own. Risky or destructive commands still ask.',
  },
  bypass: {
    label: 'Bypass', short: 'Bypass', tone: 'danger', icon: <Rabbit size={16} />,
    text: 'Nothing asks. There is no confirmation step before a destructive command.',
  },
};

/** Modes this credential may use, lowest first. */
export function allowedModes(max: AgentPermissionMode | undefined): AgentPermissionMode[] {
  const cap = PERMISSION_MODE_RANK[max ?? 'bypass'];
  return PERMISSION_MODES.filter((m) => PERMISSION_MODE_RANK[m] <= cap);
}

/**
 * The permission modes as radio cards. Modes above the server's cap (`policy.max_mode`) are shown disabled with the
 * reason, so nobody picks one only to get a 403.
 */
export function PermissionModePicker({ value, onChange, compact, max }: { value: AgentPermissionMode; onChange: (m: AgentPermissionMode) => void; compact?: boolean; max?: AgentPermissionMode }) {
  const cap = PERMISSION_MODE_RANK[max ?? 'bypass'];
  return (
    <div className={clsx('ag-modes', compact && 'ag-modes--compact')} role="radiogroup" aria-label="Permission mode">
      {PERMISSION_MODES.map((m) => {
        const meta = PERMISSION_META[m];
        const blocked = PERMISSION_MODE_RANK[m] > cap;
        const why = blocked ? `The server allows at most "${PERMISSION_META[max ?? 'bypass'].label}" for you. The owner can raise it in Settings (agents.sessions.max_mode).` : undefined;
        return (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={value === m}
            aria-disabled={blocked || undefined}
            title={why}
            className={clsx('ag-mode', `ag-mode--${meta.tone}`, value === m && 'is-on', blocked && 'is-blocked')}
            onClick={() => { if (!blocked) onChange(m); }}
          >
            <span className="ag-mode__icon" aria-hidden>{blocked ? <Lock size={15} /> : meta.icon}</span>
            <span className="ag-mode__label">{meta.label}</span>
            <span className="ag-mode__text">{blocked ? 'Not allowed by this server for your account.' : meta.text}</span>
          </button>
        );
      })}
    </div>
  );
}

export function ModelPicker({ models, value, onChange }: { models: readonly LlmModelInfo[]; value: string; onChange: (id: string) => void }) {
  return (
    <div className="ag-models" role="radiogroup" aria-label="Model">
      {models.map((m) => (
        <button key={m.id} type="button" role="radio" aria-checked={value === m.id} className={clsx('ag-model', value === m.id && 'is-on')} onClick={() => onChange(m.id)}>
          <span className="ag-model__name">{m.label || m.id}</span>
          <span className="ag-model__sub mp-mono mp-truncate">{m.id}</span>
          <span className="ag-model__meta mp-num">
            {m.context_length > 0 ? `${Math.round(m.context_length / 1000)}k context` : 'context size unknown'}{m.capabilities?.vision ? ' · sees images' : ''}
          </span>
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- generated cover art

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function rng(seed: number): () => number {
  let a = seed || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const HUES = ['var(--mp-violet)', 'var(--mp-aurora-1)', 'var(--mp-aurora-2)', 'var(--mp-aurora-3)', 'var(--mp-gold)', 'var(--mp-rose)'] as const;

/** Deterministic constellation on a two-tone nebula, seeded by the project id. Paint comes from tokens, so it follows the theme. */
export const ProjectCover = memo(function ProjectCover({ seed, className, active }: { seed: string; className?: string; active?: boolean }) {
  const art = useMemo(() => {
    const r = rng(hash(seed));
    const a = Math.floor(r() * HUES.length);
    const b = (a + 1 + Math.floor(r() * (HUES.length - 1))) % HUES.length;
    const n = 5 + Math.floor(r() * 4);
    const pts: { x: number; y: number; s: number }[] = [];
    let x = 30 + r() * 40;
    for (let i = 0; i < n; i++) {
      pts.push({ x, y: 22 + r() * 76, s: 1.3 + r() * 1.9 });
      x += (250 / n) * (0.7 + r() * 0.6);
    }
    const branch = 1 + Math.floor(r() * (n - 2));
    const bp = pts[branch] as { x: number; y: number };
    const spur = { x: bp.x + (r() - 0.5) * 50, y: bp.y > 60 ? bp.y - 30 - r() * 14 : bp.y + 30 + r() * 14, s: 1.4 };
    const dust = Array.from({ length: 26 }, () => ({ x: r() * 320, y: r() * 120, s: 0.35 + r() * 0.7, o: 0.25 + r() * 0.5, d: r() * 5 }));
    const planet = { x: 230 + r() * 60, y: 20 + r() * 30, rad: 9 + r() * 9 };
    return { a: HUES[a] as string, b: HUES[b] as string, pts, spur, branch, dust, planet, blobs: [{ x: 40 + r() * 80, y: r() * 120 }, { x: 200 + r() * 100, y: r() * 120 }] };
  }, [seed]);
  const id = `agc${hash(seed).toString(36)}`;
  const line = art.pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const bp = art.pts[art.branch] as { x: number; y: number };
  const blob0 = art.blobs[0] as { x: number; y: number };
  const blob1 = art.blobs[1] as { x: number; y: number };
  return (
    <svg className={clsx('ag-cover', active && 'is-active', className)} viewBox="0 0 320 120" preserveAspectRatio="xMidYMid slice" aria-hidden>
      <defs>
        <radialGradient id={`${id}a`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" style={{ stopColor: art.a, stopOpacity: 0.55 }} />
          <stop offset="1" style={{ stopColor: art.a, stopOpacity: 0 }} />
        </radialGradient>
        <radialGradient id={`${id}b`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" style={{ stopColor: art.b, stopOpacity: 0.5 }} />
          <stop offset="1" style={{ stopColor: art.b, stopOpacity: 0 }} />
        </radialGradient>
        <linearGradient id={`${id}p`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: art.b }} />
          <stop offset="1" style={{ stopColor: art.a }} />
        </linearGradient>
      </defs>
      <rect width="320" height="120" className="ag-cover__bg" />
      <ellipse cx={blob0.x} cy={blob0.y} rx="150" ry="95" fill={`url(#${id}a)`} />
      <ellipse cx={blob1.x} cy={blob1.y} rx="160" ry="100" fill={`url(#${id}b)`} />
      {art.dust.map((d, i) => (
        <circle key={i} cx={d.x} cy={d.y} r={d.s} className="ag-cover__dust" style={{ opacity: d.o, animationDelay: `${d.d}s` }} />
      ))}
      <circle cx={art.planet.x} cy={art.planet.y} r={art.planet.rad} fill={`url(#${id}p)`} opacity="0.85" />
      <ellipse cx={art.planet.x} cy={art.planet.y} rx={art.planet.rad * 1.75} ry={art.planet.rad * 0.42} className="ag-cover__ring" transform={`rotate(-18 ${art.planet.x} ${art.planet.y})`} />
      <path d={line} className="ag-cover__line" pathLength={1} />
      <path d={`M${bp.x.toFixed(1)} ${bp.y.toFixed(1)} L${art.spur.x.toFixed(1)} ${art.spur.y.toFixed(1)}`} className="ag-cover__line" pathLength={1} />
      {[...art.pts, art.spur].map((p, i) => (
        <g key={i}>
          <circle cx={p.x} cy={p.y} r={p.s * 2.6} className="ag-cover__halo" style={{ animationDelay: `${(i * 0.37) % 3}s` }} />
          <circle cx={p.x} cy={p.y} r={p.s} className="ag-cover__star" />
        </g>
      ))}
    </svg>
  );
});

/** A square tile of the same art, for headers and pickers. */
export function ProjectTile({ project, size = 40 }: { project: Pick<Project, 'id' | 'name'>; size?: number }) {
  return (
    <span className="ag-tile" style={{ width: size, height: size }} aria-hidden>
      <ProjectCover seed={project.id} />
      <span className="ag-tile__letter" style={{ fontSize: size * 0.42 }}>{project.name.slice(0, 1).toUpperCase()}</span>
    </span>
  );
}
