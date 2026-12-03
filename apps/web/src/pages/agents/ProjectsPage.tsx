import { memo, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { ArchiveRestore, ChevronDown, Files, GitBranch, MessagesSquare, MoreHorizontal, Pencil, Plus, Search, Share2, Trash2, TriangleAlert } from 'lucide-react';
import {
  Badge, Button, Callout, ConfirmDialog, EmptyProjects, EmptySearch, EmptyState, IconButton, IconFleet, IconProject, Input, Menu, Segmented, Select, Skeleton, formatBytes,
  formatRelativeTime, useToast,
} from '@moonpie/ui';
import { api, invalidateQueries, useQuery } from '../../api';
import type { AgentSession, Project, ProjectTemplateInfo } from '../../api';
import { Page } from '../../components/Page';
import { AgentsGate, AgentsTabs, ProjectCover, SandboxNotice, originMeta, shortGit, useAgentsInfo, useFleets, useProjects } from './shared';
import { groupProjects } from './lib/groupProjects';
import type { ProjectGroup } from './lib/groupProjects';
import { DeleteProjectDialog, EditProjectDialog, NewProjectDialog } from './ProjectDialogs';
import './agents.css';

type Sort = 'updated' | 'name' | 'sessions' | 'size';
const SORTS: { value: Sort; label: string }[] = [
  { value: 'updated', label: 'Recently active' },
  { value: 'name', label: 'Name' },
  { value: 'sessions', label: 'Most sessions' },
  { value: 'size', label: 'Largest' },
];
const EMPTY_SESSIONS: AgentSession[] = [];

export default function ProjectsPage() {
  return <AgentsGate><ProjectsView /></AgentsGate>;
}

function ProjectsView() {
  const toast = useToast();
  const projects = useProjects();
  const info = useAgentsInfo();
  const [view, setView] = useState<'active' | 'trash'>('active');
  const trash = useQuery('agents:trash', (signal) => api.projects.list({ trash: true }, { signal }), { refreshMs: view === 'trash' ? 15_000 : 60_000 });
  // One request for every session this account can see, to mark the projects where something is happening.
  const sessions = useQuery('agents:sessions', (signal) => api.sessions.list({ archived: false }, { signal }), { refreshMs: 5000 });
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>('updated');
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Project | null>(null);
  const [deleting, setDeleting] = useState<Project | null>(null);
  // The same query the tabs poll: which projects were made by a project-per-task fleet.
  const fleets = useFleets(6000);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [trashingGroup, setTrashingGroup] = useState<ProjectGroup | null>(null);
  const templates = info.data?.templates ?? [];
  const trashed = (trash.data ?? []).filter((p) => p.deleted_at !== null);

  const byProject = useMemo(() => {
    const map = new Map<string, AgentSession[]>();
    for (const s of sessions.data ?? EMPTY_SESSIONS) {
      const list = map.get(s.project_id);
      if (list) list.push(s);
      else map.set(s.project_id, [s]);
    }
    return map;
  }, [sessions.data]);

  const source = view === 'trash' ? trashed : projects.data ?? [];
  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = source.filter((p) => !q || `${p.name} ${p.description} ${p.origin.type === 'git' ? p.origin.url : ''} ${originMeta(p.origin, templates).label}`.toLowerCase().includes(q));
    const by: Record<Sort, (a: Project, b: Project) => number> = {
      updated: (a, b) => b.updated_at - a.updated_at,
      name: (a, b) => a.name.localeCompare(b.name),
      sessions: (a, b) => b.session_count - a.session_count,
      size: (a, b) => b.size_bytes - a.size_bytes,
    };
    return [...rows].sort(by[sort]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, query, sort, templates.length]);

  const entries = useMemo(() => groupProjects(list, fleets.data ?? [], sessions.data ?? EMPTY_SESSIONS), [list, fleets.data, sessions.data]);
  const searching = query.trim() !== '';
  const toggleGroup = (id: string): void =>
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const total = projects.data?.length ?? 0;
  const loading = view === 'trash' ? trash.loading : projects.loading;
  const empty = !projects.loading && !projects.error && total === 0 && view === 'active';
  const max = info.data?.policy.max_projects ?? 0;

  const restore = async (p: Project): Promise<void> => {
    try {
      await api.projects.restore(p.id);
      invalidateQueries('agents:projects');
      invalidateQueries('agents:trash');
      toast.ok('Project restored', p.name);
    } catch (e) {
      toast.error('Could not restore the project', e instanceof Error ? e.message : undefined);
    }
  };

  const trashGroup = async (group: ProjectGroup): Promise<void> => {
    const results = await Promise.allSettled(group.projects.map((p) => api.projects.remove(p.id)));
    invalidateQueries('agents:projects');
    invalidateQueries('agents:trash');
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed > 0) toast.error(`${failed} of ${results.length} projects could not be moved to the trash`);
    else toast.ok(`${results.length} projects moved to the trash`, group.name);
  };
  const restoreGroup = async (group: ProjectGroup): Promise<void> => {
    const results = await Promise.allSettled(group.projects.map((p) => api.projects.restore(p.id)));
    invalidateQueries('agents:projects');
    invalidateQueries('agents:trash');
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed > 0) toast.error(`${failed} of ${results.length} projects could not be restored`);
    else toast.ok(`${results.length} projects restored`, group.name);
  };
  const card = (p: Project) => (
    <ProjectCard project={p} templates={templates} sessions={byProject.get(p.id) ?? EMPTY_SESSIONS} onEdit={setEditing} onDelete={setDeleting} onRestore={(x) => void restore(x)} />
  );

  return (
    <Page
      title="Agents"
      icon={<IconProject size={22} />}
      description="Projects are folders on this server. Agents open sessions inside them, one at a time or as a fleet."
      actions={<Button variant="primary" icon={<Plus size={16} />} onClick={() => setCreating(true)}>New project</Button>}
      toolbar={
        <div className="ag-toolbar">
          <AgentsTabs value="projects" />
          {(!empty || trashed.length > 0) && (
            <div className="ag-toolbar__tools">
              {trashed.length > 0 && (
                <Segmented<'active' | 'trash'>
                  size="sm"
                  className="ag-trashseg"
                  aria-label="Which projects"
                  value={view}
                  onChange={setView}
                  options={[{ value: 'active', label: `Projects ${total}` }, { value: 'trash', label: `Trash ${trashed.length}`, icon: <Trash2 size={13} /> }]}
                />
              )}
              <Input className="ag-search" size="sm" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search projects" aria-label="Search projects" prefix={<Search size={14} />} />
              <Select<Sort> size="sm" aria-label="Sort projects" value={sort} onChange={setSort} options={SORTS} />
            </div>
          )}
        </div>
      }
    >
      <SandboxNotice info={info.data} />
      {projects.error && !projects.data && (
        <Callout tone="danger" title="Could not load projects" action={<Button size="sm" onClick={() => void projects.refetch()}>Retry</Button>}>
          {projects.error.message}
        </Callout>
      )}
      {loading && (
        <div className="ag-grid">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="ag-pcard ag-pcard--skeleton" />)}
        </div>
      )}
      {empty && (
        <EmptyState
          illustration={<EmptyProjects />}
          artWidth={300}
          title="No projects on the shelf yet"
          description="Create a folder for the agents to work in: start from a small template, empty, or clone a public repository."
          action={<Button variant="primary" icon={<Plus size={16} />} onClick={() => setCreating(true)}>New project</Button>}
        />
      )}
      {view === 'trash' && !trash.loading && trashed.length === 0 && (
        <EmptyState compact icon={Trash2} tone="neutral" title="The trash is empty" description="Projects you delete wait here for a few days before they are removed for good." action={<Button onClick={() => setView('active')}>Back to projects</Button>} />
      )}
      {!loading && source.length > 0 && list.length === 0 && (
        <EmptyState compact illustration={<EmptySearch />} artWidth={200} title="Nothing matches" description={`No project matches "${query}".`} action={<Button onClick={() => setQuery('')}>Clear search</Button>} />
      )}
      {view === 'trash' && list.length > 0 && <p className="ag-form__note">Projects in the trash keep their files and sessions until the server purges them. Restore one to use it again.</p>}
      {list.length > 0 && (
        <div className="ag-grid">
          <AnimatePresence mode="popLayout" initial>
            {entries.map((entry, i) => (
              <motion.div
                key={entry.kind === 'project' ? entry.project.id : entry.id}
                className={entry.kind === 'fleet' ? 'ag-grid__wide' : undefined}
                layout="position"
                initial={{ opacity: 0, y: 16, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, scale: 0.94 }}
                transition={{ type: 'spring', stiffness: 380, damping: 32, delay: Math.min(i, 8) * 0.04 }}
              >
                {entry.kind === 'project' ? card(entry.project) : (
                  <FleetGroup
                    group={entry}
                    open={searching || openGroups.has(entry.id)}
                    forced={searching}
                    trash={view === 'trash'}
                    sessions={byProject}
                    onToggle={() => toggleGroup(entry.id)}
                    onTrashAll={() => setTrashingGroup(entry)}
                    onRestoreAll={() => void restoreGroup(entry)}
                    renderCard={card}
                  />
                )}
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      )}
      {view === 'active' && max > 0 && total > 0 && <p className="ag-form__note mp-num">{total} of {max} projects used.</p>}
      <NewProjectDialog open={creating} onClose={() => setCreating(false)} info={info.data} />
      <EditProjectDialog project={editing} onClose={() => setEditing(null)} info={info.data} />
      <DeleteProjectDialog project={deleting} onClose={() => setDeleting(null)} />
      <ConfirmDialog
        open={trashingGroup !== null}
        onClose={() => setTrashingGroup(null)}
        onConfirm={() => (trashingGroup ? trashGroup(trashingGroup) : undefined)}
        title={`Move ${trashingGroup?.projects.length ?? 0} projects to the trash?`}
        description={`Every project the fleet "${trashingGroup?.name ?? ''}" made for its tasks goes to the trash, with its files and sessions. They can be restored from the trash until the server purges them. The fleet's results stay on the fleet board.`}
        confirmLabel="Move to trash"
        danger
      />
    </Page>
  );
}

interface GroupProps {
  group: ProjectGroup;
  open: boolean;
  /** Open because a search matched inside: the toggle is not offered. */
  forced: boolean;
  trash: boolean;
  sessions: ReadonlyMap<string, readonly AgentSession[]>;
  onToggle: () => void;
  onTrashAll: () => void;
  onRestoreAll: () => void;
  renderCard: (p: Project) => ReactNode;
}

const PEEK = 7;

/** The projects one project-per-task fleet made, folded into one entry of the grid. */
function FleetGroup({ group, open, forced, trash, sessions, onToggle, onTrashAll, onRestoreAll, renderCard }: GroupProps) {
  const navigate = useNavigate();
  const { projects, fleet } = group;
  const bodyId = `ag-fgroup-${group.id}`;
  let working = 0;
  let waiting = 0;
  let sessionCount = 0;
  let bytes = 0;
  let updated = 0;
  for (const p of projects) {
    sessionCount += p.session_count;
    bytes += p.size_bytes;
    updated = Math.max(updated, p.updated_at);
    for (const s of sessions.get(p.id) ?? EMPTY_SESSIONS) {
      if (s.state === 'running' || s.state === 'queued') working += 1;
      else if (s.state === 'awaiting_permission' || s.state === 'awaiting_input') waiting += 1;
    }
  }
  const tasks = fleet?.tasks.length ?? projects.length;
  const state = fleet === null ? 'Fleet removed' : fleet.state === 'running' ? 'Fleet running' : fleet.state === 'cancelled' ? 'Fleet cancelled' : 'Fleet finished';
  return (
    <section className={`ag-fgroup${open ? ' is-open' : ''}${working + waiting > 0 && !trash ? ' is-active' : ''}`} aria-label={`Projects of the fleet ${group.name}`}>
      <header className="ag-fgroup__head">
        <button type="button" className="ag-fgroup__toggle" aria-expanded={open} aria-controls={bodyId} onClick={onToggle} disabled={forced}>
          <span className="ag-fgroup__icon" aria-hidden><IconFleet size={20} /></span>
          <span className="ag-fgroup__titles">
            <span className="ag-fgroup__name mp-truncate">{group.name}</span>
            <span className="ag-fgroup__sub mp-num">
              {state} · {projects.length} {projects.length === 1 ? 'project' : 'projects'}{tasks > projects.length ? ` of ${tasks} tasks` : ''}, one per task
            </span>
          </span>
          {!open && (
            <span className="ag-fgroup__peek" aria-hidden>
              {projects.slice(0, PEEK).map((p) => <span key={p.id} className="ag-fgroup__thumb"><ProjectCover seed={p.id} /></span>)}
              {projects.length > PEEK && <span className="ag-fgroup__more mp-num">+{projects.length - PEEK}</span>}
            </span>
          )}
          {!forced && <ChevronDown size={16} className="ag-fgroup__chev" aria-hidden />}
        </button>
        <div className="ag-fgroup__meta mp-num">
          {trash ? null : waiting > 0 ? <Badge size="sm" tone="gold" dot pulse>{waiting} waiting on you</Badge> : working > 0 ? <Badge size="sm" tone="accent" dot pulse>{working} working</Badge> : null}
          <span title="Sessions"><MessagesSquare size={13} aria-hidden /> {sessionCount}</span>
          <span title="Size of all the projects"><Files size={13} aria-hidden /> {formatBytes(bytes)}</span>
          <span className="ag-fgroup__when">{formatRelativeTime(updated * 1000)}</span>
          {trash ? (
            <Button size="sm" icon={<ArchiveRestore size={14} />} onClick={onRestoreAll}>Restore all</Button>
          ) : (
            <Menu
              label={`Actions for the projects of ${group.name}`}
              trigger={<IconButton label={`Actions for the projects of ${group.name}`} size="sm"><MoreHorizontal size={16} /></IconButton>}
              items={[
                ...(fleet ? [{ id: 'fleet', label: 'Open on the fleet board', icon: <IconFleet size={15} />, onSelect: () => navigate(`/agents/fleets/${fleet.id}`) }] : []),
                { id: 'toggle', label: open ? 'Fold the projects' : 'Show the projects', icon: <IconProject size={15} />, disabled: forced, onSelect: onToggle },
                { separator: true as const },
                { id: 'trash', label: `Move all ${projects.length} to trash`, icon: <Trash2 size={15} />, danger: true, onSelect: onTrashAll },
              ]}
            />
          )}
        </div>
      </header>
      {open && (
        <div className="ag-fgroup__body ag-grid" id={bodyId}>
          {projects.map((p) => <div key={p.id}>{renderCard(p)}</div>)}
        </div>
      )}
    </section>
  );
}

interface CardProps {
  project: Project;
  templates: readonly ProjectTemplateInfo[];
  sessions: readonly AgentSession[];
  onEdit: (p: Project) => void;
  onDelete: (p: Project) => void;
  onRestore: (p: Project) => void;
}

const ProjectCard = memo(function ProjectCard({ project: p, templates, sessions, onEdit, onDelete, onRestore }: CardProps) {
  const navigate = useNavigate();
  const trashed = p.deleted_at !== null;
  const working = sessions.filter((s) => s.state === 'running' || s.state === 'queued').length;
  const waiting = sessions.filter((s) => s.state === 'awaiting_permission' || s.state === 'awaiting_input').length;
  const active = !trashed && working + waiting > 0;
  const origin = originMeta(p.origin, templates);
  const body = (
    <>
      <p className="ag-pcard__desc">{p.description || 'No description.'}</p>
      {p.origin.type === 'git' && (
        <div className="ag-pcard__git mp-mono mp-truncate" title={p.origin.url}>
          <GitBranch size={12} aria-hidden /> {shortGit(p.origin.url)}
        </div>
      )}
      <div className="ag-pcard__foot mp-num">
        <span title="Sessions"><MessagesSquare size={13} aria-hidden /> {p.session_count} {p.session_count === 1 ? 'session' : 'sessions'}</span>
        <span title={`${formatBytes(p.size_bytes)} of ${formatBytes(p.quota.max_bytes)}`}><Files size={13} aria-hidden /> {p.file_count} · {formatBytes(p.size_bytes)}</span>
        <span className="ag-pcard__when">{trashed ? `deleted ${formatRelativeTime((p.deleted_at ?? 0) * 1000)}` : formatRelativeTime(p.updated_at * 1000)}</span>
      </div>
    </>
  );
  return (
    <article className={`ag-pcard${active ? ' is-active' : ''}${trashed ? ' is-trashed' : ''}`}>
      <div className="ag-pcard__cover">
        <ProjectCover seed={p.id} active={active} />
        <div className="ag-pcard__badges">
          <Badge size="sm" icon={origin.icon} className="ag-pcard__tpl">{origin.label}</Badge>
          {p.over_quota && <Badge size="sm" tone="danger" icon={<TriangleAlert size={11} />}>Over quota</Badge>}
          {p.shared_with.length > 0 && <Badge size="sm" icon={<Share2 size={11} />} title={`Shared with ${p.shared_with.length} API ${p.shared_with.length === 1 ? 'key' : 'keys'}`}>Shared</Badge>}
          {trashed ? null : waiting > 0 ? (
            <Badge size="sm" tone="gold" dot pulse>{waiting} waiting on you</Badge>
          ) : working > 0 ? (
            <Badge size="sm" tone="accent" dot pulse>{working} working</Badge>
          ) : null}
        </div>
        {active && <span className="ag-pcard__scan" aria-hidden />}
      </div>
      <div className="ag-pcard__body">
        <div className="mp-row">
          <h2 className="ag-pcard__name mp-truncate mp-grow">
            {trashed ? p.name : <Link to={`/agents/projects/${p.id}`} className="ag-pcard__link">{p.name}</Link>}
          </h2>
          {trashed ? (
            <Button size="sm" icon={<ArchiveRestore size={14} />} onClick={() => onRestore(p)}>Restore</Button>
          ) : (
            <Menu
              label={`Actions for ${p.name}`}
              trigger={<IconButton label={`Actions for ${p.name}`} size="sm" className="ag-pcard__menu"><MoreHorizontal size={16} /></IconButton>}
              items={[
                { id: 'open', label: 'Open', icon: <IconProject size={15} />, onSelect: () => navigate(`/agents/projects/${p.id}`) },
                { id: 'edit', label: 'Settings', icon: <Pencil size={15} />, onSelect: () => onEdit(p) },
                { separator: true },
                { id: 'delete', label: 'Move to trash', icon: <Trash2 size={15} />, danger: true, onSelect: () => onDelete(p) },
              ]}
            />
          )}
        </div>
        {body}
      </div>
    </article>
  );
});
