import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BookOpen, Check, Code2, Eye, FileArchive, FileText, Folder, FolderOpen, Globe2, Import, Package, Plus, Save, Search, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import { Badge, Button, Callout, ConfirmDialog, Dialog, EmptySearch, EmptyState, Field, Input, Segmented, Spinner, Switch, Textarea, Tooltip } from '@moonpie/ui';
import { Markdown } from '@moonpie/ui/markdown';
import { formatBytes } from '@moonpie/ui/format';
import type { EnvSpec, SkillImportResult, SkillInfo, SkillTemplate } from '../../shared/types';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { PathField, envIcon, envLabel, useAsync } from '../components/common';
import { EnvPicker } from '../components/EnvPicker';
import './skills.css';

const ORIGINS: { id: SkillInfo['origin']; label: string; hint: string }[] = [
  { id: 'project', label: 'This workspace', hint: 'In .moonpie/skills of the workspace. Overrides the others.' },
  { id: 'global', label: 'Yours', hint: 'In the app data folder. Available everywhere.' },
  { id: 'host', label: 'Host', hint: 'Provided by the app.' },
  { id: 'builtin', label: 'Built in', hint: 'Shipped with Moon-Pie.' },
];

const TEMPLATES: { id: SkillTemplate; label: string; blurb: string; outline: string }[] = [
  { id: 'blank', label: 'Blank', blurb: 'Just the frontmatter and a title.', outline: '# Title\nYour instructions' },
  { id: 'checklist', label: 'Checklist', blurb: 'Items to tick off, then a pass/fail report.', outline: '## Before you start\n## Checklist\n## Report' },
  { id: 'workflow', label: 'Workflow', blurb: 'Numbered phases from understanding to report.', outline: '1. Understand  2. Plan\n3. Do  4. Verify  5. Report' },
  { id: 'reference', label: 'Reference', blurb: 'Conventions, commands and a file index.', outline: '## Conventions\n## Commands\n## Files in this skill' },
];

function originIcon(origin: SkillInfo['origin'], size = 15) {
  if (origin === 'builtin') return <Package size={size} />;
  if (origin === 'project') return <Folder size={size} />;
  return <Globe2 size={size} />;
}

const keyOf = (s: { name: string; origin: string }) => `${s.origin}:${s.name}`;

function CreateDialog({ open, onClose, existing, onCreated }: { open: boolean; onClose: () => void; existing: string[]; onCreated: (s: SkillInfo) => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [template, setTemplate] = useState<SkillTemplate>('workflow');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setName('');
      setDescription('');
      setTemplate('workflow');
      setError(null);
    }
  }, [open]);
  const nameError = !name ? null : !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name) ? 'Lower-case letters, digits and dashes; start with a letter or digit.' : existing.includes(name) ? 'You already have a skill with this name.' : null;
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      onCreated(await call('skills.create', { name, description: description.trim(), template }));
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New skill"
      description="A skill is a folder with a SKILL.md file: instructions an agent loads when the task matches the description."
      width={620}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!name || !!nameError || !description.trim()} onClick={() => void create()} data-testid="skill-create">
            Create skill
          </Button>
        </>
      }
    >
      <div className="stack">
        <Field label="Name" htmlFor="skill-name" error={nameError} hint="Used as the folder name and as what the agent calls it, e.g. release-notes">
          <Input id="skill-name" className="mono" value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[\s_]+/g, '-'))} placeholder="release-notes" spellCheck={false} autoFocus invalid={!!nameError} data-testid="skill-form-name" />
        </Field>
        <Field label="Description" htmlFor="skill-desc" hint="Say what it does and when to use it. The agent reads this line to decide whether to load the skill.">
          <Textarea id="skill-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Write release notes from the git log. Use when asked for a changelog or release notes." data-testid="skill-form-description" />
        </Field>
        <Field label="Start from">
          <div className="skilltpl" data-testid="skill-form-template">
            {TEMPLATES.map((t) => (
              <button key={t.id} type="button" className="tile" data-selected={template === t.id} onClick={() => setTemplate(t.id)} data-testid={`skill-template-${t.id}`}>
                {template === t.id && (
                  <span className="tile__check">
                    <Check size={13} strokeWidth={3} />
                  </span>
                )}
                <span className="tile__title">{t.label}</span>
                <span className="tile__desc">{t.blurb}</span>
                <pre>{t.outline}</pre>
              </button>
            ))}
          </div>
        </Field>
        {error && (
          <Callout tone="danger" title="Could not create the skill">
            {error}
          </Callout>
        )}
      </div>
    </Dialog>
  );
}

function ImportDialog({ open, onClose, onImported }: { open: boolean; onClose: () => void; onImported: (name: string | null) => void }) {
  const [kind, setKind] = useState<'folder' | 'zip'>('folder');
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SkillImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setPath('');
      setResult(null);
      setError(null);
    }
  }, [open]);
  useEffect(() => {
    setResult(null);
    setError(null);
  }, [kind, path]);
  const run = async (overwrite: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await call('skills.import', { kind, ...(path.trim() ? { path: path.trim() } : {}), overwrite });
      // Cancelled picker: nothing to show.
      if (!res.ok && res.errors.length === 0 && res.files === 0) setResult(null);
      else setResult(res);
      if (res.ok) onImported(res.name);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const exists = !!result && !result.ok && result.errors.some((e) => /already installed/.test(e));
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Import a skill"
      width={620}
      footer={
        <>
          <Button onClick={onClose}>{result?.ok ? 'Done' : 'Cancel'}</Button>
          {exists && (
            <Button variant="danger" loading={busy} onClick={() => void run(true)} data-testid="skill-import-replace">
              Replace the existing skill
            </Button>
          )}
          {!result?.ok && (
            <Button variant="primary" loading={busy} icon={<Import size={16} />} onClick={() => void run(false)} data-testid="skill-import-run">
              {path.trim() ? 'Check and import' : `Choose a ${kind === 'folder' ? 'folder' : 'zip file'}…`}
            </Button>
          )}
        </>
      }
    >
      <div className="stack">
        <Callout tone="info" icon={<ShieldCheck size={17} />} title="Nothing is run by importing">
          The files are checked and copied into your skills folder as plain files, without the executable bit. If a skill contains scripts, an agent can only run them through the normal permission prompts.
        </Callout>
        <div className="row" role="radiogroup" aria-label="Source">
          <button type="button" className="tile grow" style={{ padding: 12, flexDirection: 'row', alignItems: 'center' }} data-selected={kind === 'folder'} onClick={() => setKind('folder')} data-testid="skill-import-kind-folder">
            <FolderOpen size={18} /> <span className="tile__title" style={{ fontSize: 'var(--mp-text-md)' }}>A folder</span>
          </button>
          <button type="button" className="tile grow" style={{ padding: 12, flexDirection: 'row', alignItems: 'center' }} data-selected={kind === 'zip'} onClick={() => setKind('zip')} data-testid="skill-import-kind-zip">
            <FileArchive size={18} /> <span className="tile__title" style={{ fontSize: 'var(--mp-text-md)' }}>A zip archive</span>
          </button>
        </div>
        <Field label={kind === 'folder' ? 'Folder with a SKILL.md in it' : 'Zip file'} hint="Type or paste a path, or leave it empty and pick one.">
          <PathField value={path} onChange={setPath} kind={kind === 'folder' ? 'folder' : 'file'} extensions={['zip']} placeholder={kind === 'folder' ? '/path/to/skill-folder' : '/path/to/skill.zip'} testId="skill-import-path" />
        </Field>
        {error && (
          <Callout tone="danger" title="The import could not run">
            {error}
          </Callout>
        )}
        {result && (
          <div className="importres" data-ok={result.ok} data-testid="skill-import-result">
            <div className="row">
              {result.ok ? <Check size={18} style={{ color: 'var(--mp-ok)' }} /> : <AlertTriangle size={18} style={{ color: 'var(--mp-danger)' }} />}
              <strong className="grow">{result.ok ? `Imported "${result.name}"` : result.name ? `"${result.name}" was not imported` : 'Not imported'}</strong>
              <span className="muted tiny mp-num">
                {result.files} file{result.files === 1 ? '' : 's'} · {formatBytes(result.bytes)}
              </span>
            </div>
            {result.errors.length > 0 && (
              <ul data-testid="skill-import-errors" style={{ color: 'var(--mp-danger)' }}>
                {result.errors.map((e, i) => (
                  <li key={i}>{e}</li>
                ))}
              </ul>
            )}
            {result.warnings.length > 0 && (
              <ul data-testid="skill-import-warnings" style={{ color: 'var(--mp-warn)' }}>
                {result.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            )}
            {result.ok && result.dir && <div className="mono tiny muted selectable">{result.dir}</div>}
          </div>
        )}
      </div>
    </Dialog>
  );
}

export default function SkillsScreen() {
  const settings = useSettings();
  const home = useApp((s) => s.app?.homeDir ?? '');
  const sessionEnv = useApp((s) => (s.activeSessionId ? (s.sessions[s.activeSessionId]?.env ?? null) : null));
  const draftEnv = useApp((s) => s.draftEnv);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const [env, setEnv] = useState<EnvSpec | null>(sessionEnv ?? draftEnv);
  const [envOpen, setEnvOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<'view' | 'raw'>('view');
  const [raw, setRaw] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const envKey = env ? JSON.stringify(env) : '';

  const list = useAsync(() => call('skills.list', env ? { env } : {}), [envKey]);
  const skills = list.data?.skills ?? [];
  const current = skills.find((s) => keyOf(s) === selected) ?? null;
  const doc = useAsync(async () => (current ? call('skills.read', { name: current.name, ...(env ? { env } : {}) }) : null), [current?.name, current?.origin, envKey]);

  // Keep something selected: the first effective skill.
  useEffect(() => {
    if (!current && skills.length) setSelected(keyOf(skills.find((s) => !s.shadowed) ?? skills[0]!));
  }, [current, skills]);
  useEffect(() => {
    setRaw(doc.data?.raw ?? '');
    setSaveError(null);
  }, [doc.data]);
  useEffect(() => setTab('view'), [selected]);

  const q = query.trim().toLowerCase();
  const groups = useMemo(
    () =>
      ORIGINS.map((o) => ({ ...o, items: skills.filter((s) => s.origin === o.id && (!q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))) })).filter((g) => g.items.length > 0),
    [skills, q],
  );
  const disabledCount = skills.filter((s) => !s.enabled).length;

  const toggle = async (s: SkillInfo, enabled: boolean) => {
    try {
      await call('skills.setEnabled', { name: s.name, enabled });
      list.reload();
    } catch (err) {
      fail(err);
    }
  };

  const shown = doc.data && current && doc.data.name === current.name ? doc.data : null;
  // A shadowed entry cannot be read on its own: the registry returns the overriding skill.
  const viewingOverride = !!shown && !!current && shown.origin !== current.origin;
  const dirty = !!shown && raw !== shown.raw;
  const canOpenFolder = !!current && (current.origin !== 'project' || env?.kind === 'local');

  const save = async () => {
    if (!shown) return;
    setSaving(true);
    setSaveError(null);
    try {
      const saved = await call('skills.save', { name: shown.name, raw });
      toast('ok', 'Skill saved');
      setSelected(keyOf(saved));
      list.reload();
      doc.set(saved);
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const openFolder = async () => {
    if (!current) return;
    try {
      const ok = current.origin === 'project' ? await call('app.openFolder', { path: current.dir }) : await call('skills.openFolder', { name: current.name });
      if (!ok) toast('warn', 'The folder could not be opened', current.dir);
    } catch (err) {
      fail(err);
    }
  };

  return (
    <div className="skills" data-testid="skills-screen">
      <aside className="skills__side">
        <div className="skills__top">
          <div className="row row--between">
            <h2>
              <Sparkles size={20} /> Skills
            </h2>
            <div className="row">
              <Tooltip content="Import a skill folder or zip">
                <Button size="sm" icon={<Import size={15} />} onClick={() => setImporting(true)} data-testid="skills-import">
                  Import
                </Button>
              </Tooltip>
              <Button size="sm" variant="primary" icon={<Plus size={15} />} onClick={() => setCreating(true)} data-testid="skills-new">
                New
              </Button>
            </div>
          </div>
          <Input size="sm" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search skills" prefix={<Search size={14} />} data-testid="skills-search" />
          <Tooltip content="Workspace whose own skills (.moonpie/skills) are listed too">
            <button type="button" className="cchip" style={{ maxWidth: '100%', alignSelf: 'flex-start' }} onClick={() => setEnvOpen(true)} data-testid="skills-env">
              {env ? envIcon(env, 14) : <Folder size={14} />}
              <span className="truncate">{env ? envLabel(env, settings, home) : 'No workspace: global and built-in only'}</span>
            </button>
          </Tooltip>
        </div>
        <div className="skills__list">
          {list.loading && !list.data ? (
            <div className="center" style={{ height: 160 }}>
              <Spinner />
            </div>
          ) : list.error ? (
            <Callout tone="danger" title="Could not list skills">
              {list.error}
            </Callout>
          ) : groups.length === 0 ? (
            <EmptyState compact illustration={<EmptySearch />} artWidth={130} title={q ? 'No skill matches' : 'No skills'} />
          ) : (
            groups.map((g) => (
              <div key={g.id} className="skills__group">
                <div className="skills__grouphead" title={g.hint}>
                  {originIcon(g.id, 12)}
                  <span>{g.label}</span>
                  <span>{g.items.length}</span>
                </div>
                {g.items.map((s) => (
                  <div key={keyOf(s)} className="skillrow" data-active={keyOf(s) === selected} data-testid="skill-row" data-name={s.name} data-origin={s.origin} data-enabled={s.enabled}>
                    <button type="button" className="skillrow__main" onClick={() => setSelected(keyOf(s))} data-testid="skill-view">
                      <span className="skillrow__icon" data-origin={s.origin}>
                        {originIcon(s.origin)}
                      </span>
                      <span className="grow" style={{ minWidth: 0 }}>
                        <span className="skillrow__name">
                          <span className="mono truncate">{s.name}</span>
                          {s.shadowed && (
                            <Badge size="sm" tone="warn" title="A skill with the same name in a nearer place is used instead">
                              overridden
                            </Badge>
                          )}
                        </span>
                        <span className="skillrow__desc">{s.description || 'No description.'}</span>
                      </span>
                    </button>
                    <span data-testid="skill-toggle" title={s.enabled ? 'Agents can load this skill' : 'Hidden from agents'}>
                      <Switch checked={s.enabled} onChange={(v) => void toggle(s, v)} aria-label={`${s.enabled ? 'Disable' : 'Enable'} ${s.name}`} />
                    </span>
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
        <div className="row tiny muted" style={{ padding: '10px 16px', borderTop: '1px solid var(--mp-line-1)' }}>
          <span className="grow">
            {skills.length} skill{skills.length === 1 ? '' : 's'}
            {disabledCount ? ` · ${disabledCount} off` : ''}
          </span>
          <button type="button" className="mp-btn mp-btn--ghost mp-btn--sm" onClick={() => void call('skills.openFolder', {}).catch(fail)} data-testid="skills-open-global">
            <FolderOpen size={14} /> Your skills folder
          </button>
        </div>
      </aside>

      <section className="skills__main">
        {!current ? (
          <div className="center">
            <EmptyState illustration={<EmptySearch />} artWidth={200} title="Skills teach agents how you work" description="Each skill is a folder with a SKILL.md. Agents see the name and description of every enabled skill and load the full instructions when a task calls for them." action={<Button variant="primary" icon={<Plus size={16} />} onClick={() => setCreating(true)}>New skill</Button>} />
          </div>
        ) : (
          <div className="skilldoc">
            <header className="skilldoc__head">
              <span className="pagehead__icon" aria-hidden>
                {originIcon(current.origin, 22)}
              </span>
              <div className="grow" style={{ minWidth: 0 }}>
                <h1 className="mono">{current.name}</h1>
                <p>{current.description || 'No description.'}</p>
                <div className="row row--wrap" style={{ marginTop: 10 }}>
                  <Badge tone={current.origin === 'builtin' ? 'gold' : current.origin === 'project' ? 'ok' : 'accent'} icon={originIcon(current.origin, 12)}>
                    {ORIGINS.find((o) => o.id === current.origin)?.label}
                  </Badge>
                  <Badge tone={current.enabled ? 'ok' : 'neutral'} dot>
                    {current.enabled ? 'Enabled' : 'Disabled'}
                  </Badge>
                  {current.shadowed && <Badge tone="warn">Overridden by a nearer skill</Badge>}
                  {shown && !shown.editable && <Badge>Read only</Badge>}
                </div>
              </div>
              <div className="row">
                {canOpenFolder && (
                  <Button icon={<FolderOpen size={15} />} onClick={() => void openFolder()} data-testid="skill-open-folder">
                    Open folder
                  </Button>
                )}
                {shown?.editable && !viewingOverride && (
                  <Button variant="ghost" icon={<Trash2 size={15} />} onClick={() => setDeleting(true)} data-testid="skill-delete">
                    Delete
                  </Button>
                )}
              </div>
            </header>
            <div className="mono tiny muted selectable" style={{ overflowWrap: 'anywhere' }}>
              {current.dir}
            </div>
            {viewingOverride && (
              <Callout tone="warn" title="Showing the skill that overrides this one">
                Agents use the {ORIGINS.find((o) => o.id === shown!.origin)?.label.toLowerCase()} skill named "{shown!.name}" instead of this {ORIGINS.find((o) => o.id === current.origin)?.label.toLowerCase()} one.
              </Callout>
            )}
            <div className="row row--between">
              <Segmented
                value={tab}
                onChange={setTab}
                size="sm"
                aria-label="View"
                options={[
                  { value: 'view', label: 'Instructions', icon: <Eye size={14} /> },
                  { value: 'raw', label: shown?.editable ? 'Edit SKILL.md' : 'SKILL.md', icon: <Code2 size={14} /> },
                ]}
              />
              {tab === 'raw' && shown?.editable && (
                <div className="row">
                  {dirty && (
                    <Button size="sm" onClick={() => setRaw(shown.raw)}>
                      Discard
                    </Button>
                  )}
                  <Button size="sm" variant="primary" icon={<Save size={15} />} loading={saving} disabled={!dirty} onClick={() => void save()} data-testid="skill-save">
                    Save
                  </Button>
                </div>
              )}
            </div>
            {doc.loading && !shown ? (
              <div className="center" style={{ height: 200 }}>
                <Spinner />
              </div>
            ) : doc.error ? (
              <Callout tone="danger" title="Could not read the skill">
                {doc.error}
              </Callout>
            ) : !shown ? (
              <Callout tone="warn" title="This skill could not be loaded">
                Its SKILL.md may be missing or unreadable.
              </Callout>
            ) : tab === 'view' ? (
              <div className="skilldoc__body" data-testid="skill-body">
                <Markdown source={shown.body} />
              </div>
            ) : (
              <>
                {saveError && (
                  <Callout tone="danger" title="Not saved">
                    <span data-testid="skill-save-error">{saveError}</span>
                  </Callout>
                )}
                <textarea className="skilldoc__raw" value={raw} onChange={(e) => setRaw(e.target.value)} readOnly={!shown.editable} spellCheck={false} data-testid="skill-raw" />
                {!shown.editable && <p className="muted small">{shown.origin === 'builtin' ? 'Built-in skills cannot be changed. Create a skill of your own with the same name to override one.' : 'Skills that live in a workspace are edited there, in .moonpie/skills.'}</p>}
              </>
            )}
            {shown && shown.resources.length > 0 && (
              <div className="stack stack--tight">
                <div className="mp-eyebrow">
                  <BookOpen size={12} style={{ display: 'inline', verticalAlign: -2 }} /> Other files in this skill
                </div>
                <div className="skilldoc__files" data-testid="skill-resources">
                  {shown.resources.map((r) => (
                    <span key={r} className="skilldoc__file">
                      <FileText size={12} /> {r}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      <CreateDialog
        open={creating}
        onClose={() => setCreating(false)}
        existing={skills.filter((s) => s.origin === 'global').map((s) => s.name)}
        onCreated={(s) => {
          list.reload();
          setSelected(keyOf(s));
          toast('ok', `Created "${s.name}"`, 'Edit its SKILL.md to write the instructions.');
          setTimeout(() => setTab('raw'), 50);
        }}
      />
      <ImportDialog
        open={importing}
        onClose={() => setImporting(false)}
        onImported={(name) => {
          list.reload();
          if (name) setSelected(`global:${name}`);
        }}
      />
      <EnvPicker open={envOpen} onClose={() => setEnvOpen(false)} value={env} onPick={setEnv} title="Show skills of which workspace?" />
      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        title="Delete this skill?"
        description={current ? `The folder ${current.dir} and everything in it is removed.` : ''}
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          const s = current;
          setDeleting(false);
          if (!s) return;
          void call('skills.remove', { name: s.name }).then(
            () => {
              setSelected(null);
              list.reload();
              toast('ok', `Deleted "${s.name}"`);
            },
            (err) => fail(err),
          );
        }}
      />
    </div>
  );
}
