/**
 * The session info panel of an agent session: Environment, Context, Connectors, Outputs and Usage, each folding on
 * its own (remembered per user, app/infoPanel.ts). Context numbers come from `GET /api/sessions/{id}/context`; while
 * the session is not loaded the total comes from the replayed `usage` events.
 */
import { useMemo, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Activity, Box, FilePen, FilePlus2, FileText, FolderGit2, Image as ImageIcon, Music, Plug, Server, Video } from 'lucide-react';
import { AnimatedNumber, IconTokens, formatRelativeTime, formatTokens } from '@moonpie/ui';
import {
  ContextBreakdown, InfoDisclosure, InfoEmpty, InfoFacts, InfoPanel, InfoRow, InfoSection, contextView, formatContextShare, formatContextTokens, type ContextView,
} from '@moonpie/ui/context-meter';
import { llmEngineLabel, type AgentSession, type AgentSessionContext, type MediaResultMeta } from '@moonpie/shared';
import { api, useQuery } from '../../api';
import type { InfoPanelControl } from '../../app/infoPanel';
import { FileGlyph, PERMISSION_META } from './shared';
import { toolMeta } from './ToolCard';
import { touchedFiles, type Transcript } from './lib/reduce';

/** The session's context, refetched when the agent reports new usage or changes state. */
export function useSessionContext(t: Transcript, s: AgentSession | null): { data: AgentSessionContext | null; view: ContextView | null } {
  const tokens = t.context?.tokens ?? 0;
  const q = useQuery(['agents:context', s?.id ?? '', String(tokens), s?.state ?? '', String(s?.message_count ?? 0)], (signal) => api.sessions.context(s?.id ?? '', { signal }), { enabled: !!s });
  const data = q.data ?? null;
  const view = useMemo(() => {
    if (!s) return null;
    const limit = data?.limit ?? t.context?.window ?? 0;
    if (!(limit > 0)) return null;
    // A loaded agent's own count is the freshest; otherwise the last `usage` event of the stream.
    const used = data?.loaded && data.used !== null ? data.used : (t.context?.tokens ?? null);
    return contextView({
      used: used ?? 0,
      limit,
      compactAt: data?.compact_at ?? Math.floor(limit * 0.75),
      measured: data?.loaded ? data.measured : t.context !== null,
      parts: data?.loaded ? data.breakdown : [],
    });
  }, [data, t.context, s]);
  return { data, view };
}

const MEDIA_TAB: Record<MediaResultMeta['kind'], string> = { image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'music', speech: 'voice', video: 'video', render: '3d' };
const MEDIA_ICON: Record<MediaResultMeta['kind'], ReactNode> = {
  image: <ImageIcon size={13} />, cutout: <ImageIcon size={13} />, '3d': <Box size={13} />, sound: <Music size={13} />, music: <Music size={13} />, speech: <Music size={13} />, video: <Video size={13} />, render: <Box size={13} />,
};
const STATE_DOT: Record<string, string> = { connected: 'ok', connecting: 'warn', reconnecting: 'warn', failed: 'bad' };
const NETWORK = { none: 'No network', egress: 'Outbound web only', host: 'Host network' } as const;
const SANDBOX = { bubblewrap: 'Sandboxed (bubblewrap)', restricted: 'NOT sandboxed', unavailable: 'Commands off (no sandbox)' } as const;

export interface SessionInfoProps {
  transcript: Transcript;
  session: AgentSession;
  context: { data: AgentSessionContext | null; view: ContextView | null };
  modelName: string;
  /** What runs the model (`llama.cpp`, `ninfer`, ...); null when the server does not say. */
  engine?: string | null;
  panel: InfoPanelControl;
  /** The plan card (shown above the sections when the agent keeps one). */
  plan?: ReactNode;
}

export function SessionInfo({ transcript: t, session: s, context, modelName, engine = null, panel, plan }: SessionInfoProps) {
  const { files, tools } = useMemo(() => touchedFiles(t.items), [t.items]);
  const changed = files.filter((f) => f.write + f.edit > 0);
  const read = files.filter((f) => f.write + f.edit === 0);
  const media = useMemo(() => t.items.flatMap((item) => (item.kind === 'tool' && item.media ? [item.media] : [])), [t.items]);
  const ctx = context.data;
  const view = context.view;
  const u = s.usage;
  const mode = PERMISSION_META[s.permission_mode];
  const sec = (id: string) => ({ open: panel.isOpen(id), onToggle: () => panel.toggleSection(id) });
  const builtin = ctx?.tools.filter((tool) => tool.source === 'builtin') ?? [];
  const mcp = ctx?.tools.filter((tool) => tool.source === 'mcp') ?? [];
  const outputs = changed.length + media.reduce((n, m) => n + m.files.filter((f) => f.role === 'main').length, 0);
  const git = ctx?.environment.git ?? null;

  return (
    <div className="ag-info">
      {plan}
      <InfoPanel label="Session info" {...(panel.narrow ? {} : { title: 'Session info', onClose: panel.close })}>
        <InfoSection title="Environment" icon={<Server size={14} />} testId="info-environment" {...sec('environment')}>
          <InfoFacts
            items={[
              ['Project', <Link key="p" to={`/agents/projects/${s.project_id}`}>{ctx?.environment.project.name || 'Project'}</Link>],
              ['Folder', ctx?.environment.cwd ? <code className="mp-mono">{ctx.environment.cwd}</code> : null],
              ['Git', git ? <span className="ag-info__git"><FolderGit2 size={12} aria-hidden /> {git.branch ?? 'detached'}{git.commit ? <span className="mp-dim"> @ {git.commit.slice(0, 7)}</span> : null}</span> : null],
              ['Remote', git?.remote ? <span className="mp-mono mp-truncate" title={git.remote}>{git.remote.replace(/^https?:\/\//, '')}</span> : null],
              ['Sandbox', SANDBOX[s.sandbox.backend] ?? s.sandbox.backend],
              ['Network', NETWORK[s.sandbox.network] ?? s.sandbox.network],
              ['Mode', <span key="m">{mode.label}{ctx ? <span className="mp-dim"> (up to {PERMISSION_META[ctx.environment.max_mode].label})</span> : null}</span>],
              ['Model', modelName],
              ['Engine', engine ? llmEngineLabel(engine) : null],
              ['Fleet', s.fleet_id ? <Link key="f" to={`/agents/fleets/${s.fleet_id}`}>Fleet board</Link> : null],
              ['Started', formatRelativeTime(s.created_at * 1000)],
            ]}
          />
        </InfoSection>

        <InfoSection title="Context" icon={<Activity size={14} />} aside={view ? formatContextShare(view.fill) : undefined} testId="info-context" {...sec('context')}>
          {view ? (
            <ContextBreakdown
              view={view}
              {...(!ctx?.loaded ? { note: t.context ? 'The total is from the last reply. The split is shown while the session is loaded on the server.' : 'Known after the model has answered once.' } : {})}
            >
              {builtin.length > 0 && (
                <InfoDisclosure summary={`System tools (${builtin.length})`}>
                  {builtin.map((tool) => <InfoRow key={tool.name} name={toolMeta(tool.name).label} detail={tool.name} value={formatContextTokens(tool.tokens)} />)}
                </InfoDisclosure>
              )}
              {mcp.length > 0 && (
                <InfoDisclosure summary={`MCP tools (${mcp.length})`}>
                  {mcp.map((tool) => <InfoRow key={tool.name} name={tool.name.split('__').slice(2).join('__') || tool.name} detail={tool.server} value={formatContextTokens(tool.tokens)} />)}
                </InfoDisclosure>
              )}
              {ctx && (ctx.instruction_files.length > 0 || ctx.memory.entries > 0) && (
                <InfoDisclosure summary={`Memory files (${ctx.instruction_files.length + (ctx.memory.entries > 0 ? 1 : 0)})`}>
                  {ctx.instruction_files.map((file) => <InfoRow key={file.path} icon={<FileGlyph name={file.path} size={13} />} name={file.path} detail={file.truncated ? 'shortened' : null} value={formatContextTokens(file.tokens)} />)}
                  {ctx.memory.entries > 0 && <InfoRow name="Memory index" detail={`${ctx.memory.entries} ${ctx.memory.entries === 1 ? 'memory' : 'memories'}`} value={formatContextTokens(ctx.memory.tokens)} />}
                </InfoDisclosure>
              )}
              {ctx && ctx.skills.length > 0 && (
                <InfoDisclosure summary={`Skills (${ctx.skills.length})`}>
                  {ctx.skills.map((name) => <InfoRow key={name} name={name} />)}
                </InfoDisclosure>
              )}
            </ContextBreakdown>
          ) : <InfoEmpty>Known after the model has answered once.</InfoEmpty>}
        </InfoSection>

        <InfoSection title="Connectors" icon={<Plug size={14} />} aside={ctx ? ctx.connectors.length : undefined} testId="info-connectors" {...sec('connectors')}>
          {ctx && ctx.connectors.length > 0 ? (
            <ul className="mp-info__list">
              {ctx.connectors.map((c) => (
                <li key={c.name}>
                  <InfoRow
                    icon={<span className={`mp-info__dot${STATE_DOT[c.state] ? ` mp-info__dot--${STATE_DOT[c.state]}` : ''}`} />}
                    name={c.name}
                    detail={`${c.transport} · ${c.state === 'not_started' ? 'starts with the session' : c.state}${c.shared ? ' · shared' : ''}`}
                    value={c.tools > 0 ? `${c.tools} tools` : null}
                    {...(c.error ? { title: c.error } : {})}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <InfoEmpty>No MCP servers for this session. The project's owner adds them in the project's settings.</InfoEmpty>
          )}
        </InfoSection>

        <InfoSection title="Outputs" icon={<FilePlus2 size={14} />} aside={outputs} testId="info-outputs" {...sec('outputs')}>
          {changed.length === 0 && media.length === 0 && <InfoEmpty>Nothing written or made yet.</InfoEmpty>}
          {changed.length > 0 && (
            <ul className="mp-info__list" aria-label="Files written or edited">
              {changed.map((f) => (
                <li key={f.path}>
                  <Link className="mp-info__link" to={`/agents/projects/${s.project_id}?file=${encodeURIComponent(f.path)}`} title={f.path}>
                    <InfoRow
                      icon={<FileGlyph name={f.path} size={13} />}
                      name={<span className="mp-mono">{f.path}</span>}
                      value={f.write > 0 ? <FilePlus2 size={12} aria-label="written" /> : <span><FilePen size={12} aria-label="edited" />{f.edit > 1 ? ` ${f.edit}` : ''}</span>}
                    />
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {media.length > 0 && (
            <ul className="mp-info__list" aria-label="Media made by tools">
              {media.flatMap((m, i) => m.files.filter((f) => f.role === 'main').map((f) => {
                const job = f.job_id ?? m.job_ids[0];
                const row = <InfoRow icon={MEDIA_ICON[m.kind]} name={<span className="mp-mono">{f.path.split('/').pop()}</span>} detail={m.kind} />;
                return (
                  <li key={`${i}:${f.path}`}>
                    {job ? <Link className="mp-info__link" to={`/studio/${MEDIA_TAB[m.kind]}?job=${encodeURIComponent(job)}`} title={`Open ${f.path} in the Studio`}>{row}</Link>
                      : <Link className="mp-info__link" to={`/agents/projects/${s.project_id}?file=${encodeURIComponent(f.path)}`} title={f.path}>{row}</Link>}
                  </li>
                );
              }))}
            </ul>
          )}
          {read.length > 0 && (
            <InfoDisclosure summary={`Files read (${read.length})`}>
              {read.map((f) => (
                <Link key={f.path} className="mp-info__link" to={`/agents/projects/${s.project_id}?file=${encodeURIComponent(f.path)}`} title={f.path}>
                  <InfoRow icon={<FileText size={13} />} name={<span className="mp-mono">{f.path}</span>} />
                </Link>
              ))}
            </InfoDisclosure>
          )}
        </InfoSection>

        <InfoSection title="Usage" icon={<IconTokens size={14} />} aside={formatTokens(u.prompt_tokens + u.completion_tokens)} testId="info-usage" {...sec('usage')}>
          <InfoFacts
            items={[
              ['Tokens in', <AnimatedNumber key="i" value={u.prompt_tokens} format={formatTokens} className="mp-num" />],
              ['Tokens out', <AnimatedNumber key="o" value={u.completion_tokens} format={formatTokens} className="mp-num" />],
              ['From cache', formatTokens(u.cached_tokens)],
              ['Requests', String(u.requests)],
              ['Budget', s.options.token_budget !== null ? `${formatTokens(u.total_tokens)} / ${formatTokens(s.options.token_budget)}` : 'none'],
            ]}
          />
          {tools.length > 0 && (
            <div className="ag-toolmix">
              {tools.map(([name, count]) => (
                <span key={name} className="ag-toolmix__chip">{toolMeta(name).icon} {toolMeta(name).label} <b className="mp-num">{count}</b></span>
              ))}
            </div>
          )}
        </InfoSection>
      </InfoPanel>
    </div>
  );
}
