/** Create, edit and trash dialogs for projects. */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import clsx from 'clsx';
import { GitBranch, LayoutTemplate, Plus, Sparkles } from 'lucide-react';
import { Button, Callout, ChipInput, ConfirmDialog, Dialog, Field, Input, Segmented, Select, Skeleton, Textarea, formatBytes, useToast } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, useMutation } from '../../api';
import type { AgentsInfo, Project, ProjectCreate, ProjectUpdate, SandboxNetwork } from '../../api';
import { ProjectCover, templateIcon } from './shared';

type Source = 'empty' | 'template' | 'git';
type NetworkChoice = SandboxNetwork | 'default';

const NETWORK_LABEL: Record<SandboxNetwork, string> = {
  none: 'No network',
  egress: 'Outbound web only (public addresses, through the guarded proxy)',
  host: 'Host network (reaches services on this machine)',
};
const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;

function networkOptions(info: AgentsInfo | undefined, withDefault: boolean): { value: NetworkChoice; label: string }[] {
  const modes = info?.sandbox.network_modes ?? [];
  return [...(withDefault ? [{ value: 'default' as const, label: 'Server default' }] : []), ...modes.map((m) => ({ value: m, label: NETWORK_LABEL[m] }))];
}

/** A repository URL the server will accept: https, a host, no credentials. */
export function gitUrlError(url: string): string | null {
  const value = url.trim();
  if (!value) return 'Enter the https URL of a public repository.';
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return 'That is not a URL.';
  }
  if (parsed.protocol !== 'https:') return 'Only https:// URLs can be cloned.';
  if (parsed.username || parsed.password) return 'Leave credentials out of the URL: only public repositories can be cloned.';
  return null;
}

export function NewProjectDialog({ open, onClose, info }: { open: boolean; onClose: () => void; info: AgentsInfo | undefined }) {
  const navigate = useNavigate();
  const toast = useToast();
  const templates = info?.templates ?? [];
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [source, setSource] = useState<Source>('template');
  const [template, setTemplate] = useState('');
  const [git, setGit] = useState('');
  const [branch, setBranch] = useState('');
  const [network, setNetwork] = useState<NetworkChoice>('default');
  const [touched, setTouched] = useState(false);
  const create = useMutation((body: ProjectCreate) => api.projects.create(body));
  const canClone = info?.policy.git_clone !== false;
  const chosen = templates.find((t) => t.id === template) ?? templates[0];

  useEffect(() => {
    if (!open) return;
    setName('');
    setDescription('');
    setSource('template');
    setGit('');
    setBranch('');
    setNetwork('default');
    setTouched(false);
    create.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const nameError = !name.trim() ? 'Give the project a name.' : name.trim().length > 120 ? 'At most 120 characters.' : null;
  const gitError = source === 'git' ? gitUrlError(git) : null;
  const branchError = source === 'git' && branch.trim() && !/^[A-Za-z0-9._/-]{1,200}$/.test(branch.trim()) ? 'Letters, digits, dots, dashes, slashes and underscores only.' : null;
  const valid = !nameError && !gitError && !branchError && (source !== 'template' || !!chosen);

  const submit = async (): Promise<void> => {
    setTouched(true);
    if (!valid) return;
    try {
      const p = await create.mutate({
        name: name.trim(),
        description: description.trim(),
        ...(source === 'template' && chosen ? { template: chosen.id } : {}),
        ...(source === 'git' ? { git: { url: git.trim(), ...(branch.trim() ? { branch: branch.trim() } : {}) } } : {}),
        ...(network !== 'default' ? { network } : {}),
      });
      invalidateQueries('agents:projects');
      toast.ok('Project created', p.name);
      onClose();
      navigate(`/agents/projects/${p.id}`);
    } catch {
      /* shown below */
    }
  };
  const quota = create.error instanceof ApiError && create.error.status === 429;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New project"
      description="A project is a folder on the server that agents work in."
      width={640}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Plus size={16} />} loading={create.loading} onClick={() => void submit()}>{source === 'git' ? 'Clone and create' : 'Create project'}</Button>
        </>
      }
    >
      <form
        className="mp-col ag-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="ag-newproj__preview">
          <ProjectCover seed={name.trim() || 'new project'} />
          <span className="ag-newproj__name mp-display mp-truncate">{name.trim() || 'Untitled project'}</span>
        </div>
        <Field label="Name" htmlFor="ag-np-name" error={touched ? nameError : null}>
          <Input id="ag-np-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="inventory-api" autoFocus maxLength={120} invalid={touched && !!nameError} />
        </Field>
        <Field label="Description" optional htmlFor="ag-np-desc">
          <Textarea id="ag-np-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} placeholder="What lives in this folder and what the agents should know about it." />
        </Field>
        <Field label="Start from">
          <Segmented<Source>
            aria-label="Start from"
            value={source}
            onChange={setSource}
            options={[
              { value: 'template', label: 'A template', icon: <LayoutTemplate size={14} /> },
              { value: 'empty', label: 'Empty', icon: <Sparkles size={14} /> },
              { value: 'git', label: 'Clone from git', icon: <GitBranch size={14} /> },
            ]}
          />
        </Field>
        {source === 'empty' && <p className="ag-form__note">An empty folder with nothing in it. The first agent session can scaffold whatever it needs.</p>}
        {source === 'template' && (
          templates.length === 0 ? (
            info ? <p className="ag-form__note">This server offers no templates. Start empty or clone a repository.</p> : <Skeleton style={{ height: 96, borderRadius: 14 }} />
          ) : (
            <div className="ag-templates" role="radiogroup" aria-label="Template">
              {templates.map((t) => (
                <button key={t.id} type="button" role="radio" aria-checked={chosen?.id === t.id} className={clsx('ag-template', chosen?.id === t.id && 'is-on')} onClick={() => setTemplate(t.id)}>
                  <span className="ag-template__icon" aria-hidden>{templateIcon(t.id)}</span>
                  <span className="ag-template__label">{t.name}</span>
                  <span className="ag-template__hint">{t.description}</span>
                  <span className="ag-template__files mp-mono">{t.files.join(' · ')}</span>
                </button>
              ))}
            </div>
          )
        )}
        {source === 'git' && (
          canClone ? (
            <div className="grid grid--form">
              <Field label="Repository URL" htmlFor="ag-np-git" className="span-2" error={touched ? gitError : null} hint="A public repository over https, cloned once (latest commit only) when the project is created.">
                <Input id="ag-np-git" value={git} onChange={(e) => setGit(e.target.value)} placeholder="https://github.com/owner/repo.git" prefix={<GitBranch size={15} />} invalid={touched && !!gitError} inputMode="url" />
              </Field>
              <Field label="Branch" optional htmlFor="ag-np-branch" error={touched ? branchError : null}>
                <Input id="ag-np-branch" value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="default branch" />
              </Field>
            </div>
          ) : (
            <Callout tone="warn" title="Cloning is turned off on this server">Git clones are disabled in the server settings, or the sandbox has no outbound network. Start from a template and upload a zip instead.</Callout>
          )
        )}
        {(info?.sandbox.network_modes.length ?? 0) > 1 && (
          <Field label="Network for agent commands" htmlFor="ag-np-net" hint="What commands run by agents in this project can reach. It can be changed later.">
            <Select<NetworkChoice> id="ag-np-net" value={network} onChange={setNetwork} options={networkOptions(info, true)} />
          </Field>
        )}
        {info && <p className="ag-form__note mp-num">Each project may hold up to {formatBytes(info.policy.project_max_bytes)} in {info.policy.project_max_files.toLocaleString('en-US')} files{info.policy.max_projects > 0 ? `; you may own ${info.policy.max_projects} projects` : ''}.</p>}
        {create.error && (
          <Callout tone="danger" title={quota ? 'You are at the project limit' : source === 'git' ? 'Could not clone the repository' : 'Could not create the project'}>
            {create.error.message}
          </Callout>
        )}
      </form>
    </Dialog>
  );
}

export function EditProjectDialog({ project, onClose, info }: { project: Project | null; onClose: () => void; info: AgentsInfo | undefined }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [network, setNetwork] = useState<SandboxNetwork>('egress');
  const [shared, setShared] = useState<string[]>([]);
  const save = useMutation((id: string, body: ProjectUpdate) => api.projects.update(id, body));
  useEffect(() => {
    if (!project) return;
    setName(project.name);
    setDescription(project.description);
    setNetwork(project.network);
    setShared(project.shared_with);
    save.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project]);
  const modes = info?.sandbox.network_modes ?? [];
  const options = networkOptions(info, false) as { value: SandboxNetwork; label: string }[];
  const submit = async (): Promise<void> => {
    if (!project || !name.trim()) return;
    try {
      await save.mutate(project.id, {
        name: name.trim(),
        description: description.trim(),
        ...(network !== project.network ? { network } : {}),
        ...(shared.join(',') !== project.shared_with.join(',') ? { shared_with: shared } : {}),
      });
      invalidateQueries('agents:project');
      invalidateQueries('agents:projects');
      toast.ok('Project updated');
      onClose();
    } catch {
      /* shown below */
    }
  };
  return (
    <Dialog
      open={!!project}
      onClose={onClose}
      title="Project settings"
      description="The folder on disk keeps its id; the name is only a label."
      width={560}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={save.loading} disabled={!name.trim()} onClick={() => void submit()}>Save</Button>
        </>
      }
    >
      <form
        className="mp-col ag-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Name" htmlFor="ag-ep-name">
          <Input id="ag-ep-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={120} />
        </Field>
        <Field label="Description" optional htmlFor="ag-ep-desc">
          <Textarea id="ag-ep-desc" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
        </Field>
        {(modes.length > 1 || (modes.length === 1 && modes[0] !== network)) && (
          <Field label="Network for agent commands" htmlFor="ag-ep-net" hint="Applies to commands started after you save.">
            <Select<SandboxNetwork> id="ag-ep-net" value={network} onChange={setNetwork} options={options.some((o) => o.value === network) ? options : [{ value: network, label: `${NETWORK_LABEL[network]} (no longer offered)` }, ...options]} />
          </Field>
        )}
        <Field label="Shared with API keys" optional hint="Key ids (the short id shown on the Keys page) that may use this project besides its owner, for example the key of a desktop app.">
          <ChipInput value={shared} onChange={setShared} placeholder="Key id" validate={(v) => KEY_ID.test(v)} aria-label="Key ids this project is shared with" />
        </Field>
        {project && project.mcp_servers.length > 0 && (
          <p className="ag-form__note">MCP servers for this project: {project.mcp_servers.map((m) => `${m.name} (${m.transport}${m.enabled ? '' : ', off'})`).join(', ')}. They are set through the API (<code className="mp-mono">PATCH /api/projects/{'{id}'}</code>).</p>
        )}
        {save.error && <Callout tone="danger" title="Could not save">{save.error.message}</Callout>}
      </form>
    </Dialog>
  );
}

export function DeleteProjectDialog({ project, onClose, onDeleted }: { project: Project | null; onClose: () => void; onDeleted?: () => void }) {
  const toast = useToast();
  return (
    <ConfirmDialog
      open={!!project}
      onClose={onClose}
      danger
      confirmLabel="Move to trash"
      title={`Move ${project?.name ?? 'project'} to the trash?`}
      description="Running sessions in it are stopped. The folder and its sessions stay in the trash for a few days and can be restored from the Projects page; after that they are removed for good."
      onConfirm={async () => {
        if (!project) return;
        try {
          const res = await api.projects.remove(project.id);
          invalidateQueries('agents:project');
          invalidateQueries('agents:projects');
          invalidateQueries('agents:trash');
          toast.ok('Moved to the trash', res?.purge_after_days != null ? `${project.name} can be restored for ${res.purge_after_days} ${res.purge_after_days === 1 ? 'day' : 'days'}.` : project.name);
          onDeleted?.();
        } catch (e) {
          toast.error('Could not move the project to the trash', e instanceof Error ? e.message : undefined);
        }
      }}
    >
      {project && (
        <p className="ag-form__note mp-num">
          {project.file_count} files · {formatBytes(project.size_bytes)} · {project.session_count} {project.session_count === 1 ? 'session' : 'sessions'}
        </p>
      )}
    </ConfirmDialog>
  );
}
