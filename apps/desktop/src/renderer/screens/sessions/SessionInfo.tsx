/**
 * The desktop session info panel: Tasks, Environment, Context, Connectors, Outputs and Usage, each folding on its own
 * (remembered in this app, separately from the web's). Numbers come from `sessions.context` (the live agent's
 * `contextReport()`, or the server's `GET /api/sessions/{id}/context` for a hosted session).
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Activity, BarChart3, FilePen, FilePlus2, FileText, FolderGit2, Image as ImageIcon, ListChecks, Plug, Server } from 'lucide-react';
import {
  ContextBreakdown, InfoDisclosure, InfoEmpty, InfoFacts, InfoPanel, InfoRow, InfoSection, contextView, formatContextShare, formatContextTokens,
  type ContextView, type InfoPanelState,
} from '@moonpie/ui/context-meter';
import { llmEngineLabel } from '@moonpie/shared';
import { formatTokens } from '@moonpie/ui/format';
import { filesOfTool, type TouchedFile } from '../../../shared/file-links';
import type { Transcript } from '../../../shared/transcript';
import type { DesktopSessionContext, SessionInfo } from '../../../shared/types';
import { useModels } from '../../components/common';
import { call } from '../../lib/ipc';
import { useFileLinks, useOpenFile } from './FileLinks';
import { TodoList } from './ToolCard';
import { CompactionCount } from './Transcript';
import { CACHE_HIDDEN_HINT, UsageCharts, cacheReported } from './UsageCharts';

/** The session's context: asked again whenever the agent reports usage, compacts or starts/stops. */
export function useDesktopContext(session: SessionInfo | null, t: Transcript, fallbackWindow: number): { data: DesktopSessionContext | null; view: ContextView | null } {
  const [data, setData] = useState<DesktopSessionContext | null>(null);
  const id = session?.id ?? null;
  const running = session?.running ?? false;
  useEffect(() => {
    if (!id) {
      setData(null);
      return;
    }
    let live = true;
    call('sessions.context', { sessionId: id }).then((d) => live && setData(d), () => live && setData(null));
    return () => {
      live = false;
    };
  }, [id, t.contextTokens, t.compactions, running]);
  const view = useMemo(() => {
    const ctx = data?.session_id === id ? data : null;
    const limit = ctx?.limit || t.contextWindow || fallbackWindow;
    if (!(limit > 0)) return null;
    const loaded = !!ctx?.loaded && ctx.used !== null;
    return contextView({
      used: loaded ? (ctx.used ?? 0) : t.contextTokens,
      limit,
      compactAt: ctx?.compact_at ?? Math.floor(limit * 0.75),
      measured: loaded ? ctx.measured : t.contextTokens > 0,
      parts: loaded ? ctx.breakdown : [],
    });
  }, [data, id, t.contextTokens, t.contextWindow, fallbackWindow]);
  return { data: data?.session_id === id ? data : null, view };
}

const STATE_DOT: Record<string, string> = { connected: 'ok', connecting: 'warn', reconnecting: 'warn', failed: 'bad' };
const base = (p: string): string => p.split(/[\\/]/).pop() || p;

/** Files the session's tools created, changed, read or made, newest change last. */
function outputsOf(t: Transcript): { changed: TouchedFile[]; media: TouchedFile[]; read: TouchedFile[] } {
  const seen = new Map<string, TouchedFile>();
  for (const item of t.items) {
    if (item.kind !== 'tool') continue;
    for (const f of filesOfTool(item.name, item.state === 'ok', item.meta)) {
      const had = seen.get(f.path);
      // A file that was written once stays "created"; reading it later does not demote it.
      if (!had || had.change === 'read' || (had.change === 'edited' && f.change === 'created')) seen.set(f.path, f);
    }
  }
  const all = [...seen.values()];
  return { changed: all.filter((f) => f.change === 'created' || f.change === 'edited'), media: all.filter((f) => f.change === 'media'), read: all.filter((f) => f.change === 'read') };
}

function FileRows({ files, icon }: { files: TouchedFile[]; icon: (f: TouchedFile) => ReactNode }) {
  const ctx = useFileLinks();
  const open = useOpenFile();
  const request = ctx?.request;
  const paths = useMemo(() => files.map((f) => f.path).slice(0, 60), [files]);
  useEffect(() => {
    if (request && paths.length) request(paths);
  }, [request, paths]);
  return (
    <ul className="mp-info__list">
      {files.map((f) => {
        const resolved = ctx?.files[f.path] ?? null;
        const row = <InfoRow icon={icon(f)} name={<span className="mono">{resolved?.rel ?? base(f.path)}</span>} />;
        return (
          <li key={f.path}>
            {resolved ? <button type="button" className="mp-info__link" onClick={() => open(resolved)} title={`${resolved.rel}: click to open`} data-testid="info-output">{row}</button> : row}
          </li>
        );
      })}
    </ul>
  );
}

export interface DesktopSessionInfoProps {
  session: SessionInfo;
  t: Transcript;
  context: { data: DesktopSessionContext | null; view: ContextView | null };
  prefs: InfoPanelState;
  onClose?: () => void;
}

export function DesktopSessionInfo({ session, t, context, prefs, onClose }: DesktopSessionInfoProps) {
  const sec = (id: string) => ({ open: prefs.isOpen(id), onToggle: () => prefs.toggleSection(id) });
  const ctx = context.data;
  const view = context.view;
  const out = useMemo(() => outputsOf(t), [t]);
  const usage = t.usage?.totalWithSubagents ?? session.usage;
  const done = t.todos.filter((x) => x.status === 'completed').length;
  const builtin = ctx?.tools.filter((x) => x.source === 'builtin') ?? [];
  const mcp = ctx?.tools.filter((x) => x.source === 'mcp') ?? [];
  const git = ctx?.environment.git ?? null;
  const server = ctx?.environment.server ?? null;
  const engine = useModels(session.remote?.serverId ?? session.serverId).find((m) => m.id === session.model)?.engine ?? null;

  return (
    <InfoPanel label="Session info" title="Session info" className="panel panel--info" {...(onClose ? { onClose } : {})}>
      {t.todos.length > 0 && (
        <InfoSection title="Tasks" icon={<ListChecks size={14} />} aside={`${done}/${t.todos.length}`} testId="info-tasks" {...sec('tasks')}>
          <TodoList todos={t.todos} />
        </InfoSection>
      )}
      <InfoSection title="Environment" icon={<Server size={14} />} testId="info-environment" {...sec('environment')}>
        <InfoFacts
          items={[
            ['Where', session.envLabel],
            ['Folder', ctx?.environment.cwd ? <span className="mono">{ctx.environment.cwd}</span> : null],
            ['Git', git ? <span><FolderGit2 size={12} aria-hidden /> {git.branch ?? 'detached'}{git.commit ? <span className="muted"> @ {git.commit.slice(0, 7)}</span> : null}</span> : null],
            ['Project', server?.project.name || null],
            ['Sandbox', server ? (server.sandbox.secure ? 'Sandboxed on the server' : 'Not sandboxed on the server') : null],
            ['Runs', session.origin === 'server' ? 'on the server' : 'on this computer'],
            ['Mode', session.permissionMode],
            ['Model', <span key="m" className="mono">{session.model}</span>],
            ['Engine', engine ? llmEngineLabel(engine) : null],
            ['Computer use', session.computerUse ? 'On' : null],
            ['Kept', session.incognito ? `until it is closed${session.scratchDir ? ' (temporary folder)' : ''}` : null],
            ['Started', new Date(session.createdAt).toLocaleString()],
          ]}
        />
      </InfoSection>

      <InfoSection title="Context" icon={<Activity size={14} />} aside={view ? formatContextShare(view.fill) : undefined} testId="info-context" {...sec('context')}>
        {view ? (
          <ContextBreakdown view={view} {...(!ctx?.loaded ? { note: t.contextTokens > 0 ? 'The total is from the last reply. The split is shown while the agent is loaded.' : 'Known after the model has answered once.' } : {})}>
            {builtin.length > 0 && (
              <InfoDisclosure summary={`System tools (${builtin.length})`}>
                {builtin.map((x) => <InfoRow key={x.name} name={x.name} value={formatContextTokens(x.tokens)} />)}
              </InfoDisclosure>
            )}
            {mcp.length > 0 && (
              <InfoDisclosure summary={`MCP tools (${mcp.length})`}>
                {mcp.map((x) => <InfoRow key={x.name} name={x.name.split('__').slice(2).join('__') || x.name} detail={x.server} value={formatContextTokens(x.tokens)} />)}
              </InfoDisclosure>
            )}
            {ctx && (ctx.instruction_files.length > 0 || ctx.memory.entries > 0) && (
              <InfoDisclosure summary={`Memory files (${ctx.instruction_files.length + (ctx.memory.entries > 0 ? 1 : 0)})`}>
                {ctx.instruction_files.map((f) => <InfoRow key={f.path} icon={<FileText size={13} />} name={f.path} detail={f.truncated ? 'shortened' : null} value={formatContextTokens(f.tokens)} />)}
                {ctx.memory.entries > 0 && <InfoRow name="Memory index" detail={`${ctx.memory.entries} memories`} value={formatContextTokens(ctx.memory.tokens)} />}
              </InfoDisclosure>
            )}
            {ctx && ctx.skills.length > 0 && (
              <InfoDisclosure summary={`Skills (${ctx.skills.length})`}>
                {ctx.skills.map((name) => <InfoRow key={name} name={name} />)}
              </InfoDisclosure>
            )}
          </ContextBreakdown>
        ) : <InfoEmpty>Known after the model has answered once.</InfoEmpty>}
        {t.compactions > 0 && <CompactionCount n={t.compactions} />}
      </InfoSection>

      <InfoSection title="Connectors" icon={<Plug size={14} />} aside={ctx ? ctx.connectors.length : undefined} testId="info-connectors" {...sec('connectors')}>
        {ctx && ctx.connectors.length > 0 ? (
          <ul className="mp-info__list">
            {ctx.connectors.map((c) => (
              <li key={c.name}>
                <InfoRow
                  icon={<span className={`mp-info__dot${STATE_DOT[c.state] ? ` mp-info__dot--${STATE_DOT[c.state]}` : ''}`} />}
                  name={c.name}
                  detail={`${c.transport} · ${c.state === 'not_started' ? 'starts with the session' : c.state}`}
                  value={c.tools > 0 ? `${c.tools} tools` : null}
                  {...(c.error ? { title: c.error } : {})}
                />
              </li>
            ))}
          </ul>
        ) : <InfoEmpty>{session.origin === 'server' ? 'No MCP servers in the server project.' : 'No MCP servers. Add them under MCP servers.'}</InfoEmpty>}
      </InfoSection>

      <InfoSection title="Outputs" icon={<FilePlus2 size={14} />} aside={out.changed.length + out.media.length} testId="info-outputs" {...sec('outputs')}>
        {out.changed.length + out.media.length === 0 && <InfoEmpty>Nothing written or made yet.</InfoEmpty>}
        {out.changed.length > 0 && <FileRows files={out.changed} icon={(f) => (f.change === 'created' ? <FilePlus2 size={13} /> : <FilePen size={13} />)} />}
        {out.media.length > 0 && <FileRows files={out.media} icon={() => <ImageIcon size={13} />} />}
        {out.read.length > 0 && (
          <InfoDisclosure summary={`Files read (${out.read.length})`}>
            <FileRows files={out.read} icon={() => <FileText size={13} />} />
          </InfoDisclosure>
        )}
      </InfoSection>

      <InfoSection title="Usage" icon={<BarChart3 size={14} />} aside={formatTokens(usage.promptTokens + usage.completionTokens)} testId="info-usage" {...sec('usage')}>
        <InfoFacts
          items={[
            ['Input', formatTokens(usage.promptTokens)],
            ['Cached', cacheReported(usage) ? formatTokens(usage.cachedTokens) : <span key="c" className="muted" title={CACHE_HIDDEN_HINT} data-testid="usage-cache-hidden">Not reported</span>],
            ['Output', formatTokens(usage.completionTokens)],
            ['Requests', String(usage.requests)],
            ['Turns', String(t.turn)],
            ['Sub-agents', Object.keys(t.subs).length > 0 ? String(Object.keys(t.subs).length) : null],
          ]}
        />
        <UsageCharts usage={usage} log={t.requestLog} subagents={Object.keys(t.subs).length} />
      </InfoSection>
    </InfoPanel>
  );
}
