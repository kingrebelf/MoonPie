/**
 * Settings pieces for custom instructions (global and per workspace) and the sampling of one model. Kept apart from
 * Settings.tsx so that screen stays a list of sections.
 */
import { useEffect, useMemo, useState } from 'react';
import { Cloud, FolderOpen, Globe, Laptop, Plus, RotateCcw, ScrollText, Server, SlidersHorizontal, Trash2 } from 'lucide-react';
import { Badge, Button, Callout, Dialog, IconButton, Select, Textarea, Tooltip } from '@moonpie/ui';
import { MAX_INSTRUCTIONS, overrideCount, type SamplingOverride } from '../../shared/agent-prefs';
import { workspaceKey, type EnvSpec, type Settings } from '../../shared/types';
import { useApp, useSettings } from '../lib/store';
import { envLabel, Section } from '../components/common';
import { SamplingEditor } from '../components/SamplingEditor';
import '../components/agent-prefs.css';

/* ------------------------------------------------------------ instructions */

/** A text box that saves on blur and with its Save button; shows how much of the limit is used. */
export function InstructionBox({ value, onSave, placeholder, testId, label }: { value: string; onSave: (text: string) => void | Promise<void>; placeholder: string; testId?: string; label: string }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const dirty = draft !== value;
  return (
    <>
      <Textarea aria-label={label} value={draft} onChange={(e) => setDraft(e.target.value.slice(0, MAX_INSTRUCTIONS))} onBlur={() => dirty && void onSave(draft)} placeholder={placeholder} rows={5} data-testid={testId} />
      <div className="instr__add">
        <span className="muted tiny">{draft.length ? `${draft.length.toLocaleString()} / ${MAX_INSTRUCTIONS.toLocaleString()} characters` : 'Empty: nothing is added.'}</span>
        {dirty && (
          <>
            <Button size="sm" variant="ghost" icon={<RotateCcw size={13} />} onClick={() => setDraft(value)}>
              Undo
            </Button>
            <Button size="sm" variant="primary" onClick={() => void onSave(draft)} data-testid={testId ? `${testId}-save` : undefined}>
              Save
            </Button>
          </>
        )}
      </div>
    </>
  );
}

export interface WorkspaceChoice {
  key: string;
  label: string;
  kind: EnvSpec['kind'];
}

/** A readable name of a workspace key (`local:/path`, `ssh:host:/path`, `project:server:id`). */
export function workspaceChoiceOf(key: string, settings: Settings, home: string, known: Map<string, EnvSpec>): WorkspaceChoice {
  const env = known.get(key);
  if (env) return { key, label: envLabel(env, settings, home), kind: env.kind };
  if (key.startsWith('local:')) return { key, label: envLabel({ kind: 'local', cwd: key.slice(6) }, settings, home), kind: 'local' };
  if (key.startsWith('ssh:')) {
    const rest = key.slice(4);
    const i = rest.indexOf(':');
    const host = settings.ssh.hosts.find((h) => h.id === rest.slice(0, i));
    return { key, label: `${host?.name ?? 'unknown host'}:${rest.slice(i + 1)}`, kind: 'ssh' };
  }
  return { key, label: `${key.split(':').slice(2).join(':') || key} · server project`, kind: 'project' };
}

function kindIcon(kind: EnvSpec['kind'], size = 15) {
  return kind === 'local' ? <Laptop size={size} /> : kind === 'ssh' ? <Server size={size} /> : <Cloud size={size} />;
}

/** Workspaces known to the app: those of sessions, then recent folders. */
function useWorkspaces(): { known: Map<string, EnvSpec>; candidates: string[] } {
  const settings = useSettings();
  const sessions = useApp((s) => s.sessions);
  return useMemo(() => {
    const known = new Map<string, EnvSpec>();
    for (const s of Object.values(sessions)) if (!s.incognito) known.set(workspaceKey(s.env), s.env);
    for (const cwd of settings.recentFolders) {
      const env: EnvSpec = { kind: 'local', cwd };
      if (!known.has(workspaceKey(env))) known.set(workspaceKey(env), env);
    }
    return { known, candidates: [...known.keys()] };
  }, [sessions, settings.recentFolders]);
}

export function InstructionsSection() {
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const home = useApp((s) => s.app?.homeDir ?? '');
  const { known, candidates } = useWorkspaces();
  const ins = settings.instructions;
  const [added, setAdded] = useState<string[]>([]);
  const shown = [...new Set([...Object.keys(ins.workspaces), ...added])];
  const free = candidates.filter((k) => !shown.includes(k));
  const [pick, setPick] = useState('');
  useEffect(() => {
    if (!free.includes(pick)) setPick(free[0] ?? '');
  }, [free, pick]);

  const saveWorkspace = async (key: string, text: string) => {
    const next = { ...ins.workspaces };
    if (text.trim()) next[key] = text;
    else delete next[key];
    await update({ instructions: { workspaces: next } });
  };
  const remove = async (key: string) => {
    setAdded((a) => a.filter((k) => k !== key));
    if (key in ins.workspaces) await saveWorkspace(key, '');
  };

  return (
    <>
      <Callout tone="info" icon={<ScrollText size={16} />} title="How instructions add up">
        Every agent gets the instructions for every session, then those of the workspace it works in, then its session's own (the sliders button at the
        top of a session). The more specific ones win where they disagree. Instruction files in the project (such as AGENTS.md) still apply as well.
      </Callout>
      <Section title="For every session" description="Added to the system prompt of every session, fleet task and scheduled run.">
        <div className="instr__card">
          <div className="instr__head">
            <span className="samp__icon"><Globe size={16} /></span>
            <span className="instr__name">All workspaces</span>
            {ins.global.trim() && <Badge size="sm" tone="accent">On</Badge>}
          </div>
          <InstructionBox label="Instructions for every session" value={ins.global} onSave={(t) => update({ instructions: { global: t } })} placeholder="Answer in British English. Explain what you changed in two or three plain sentences at the end." testId="instructions-global" />
        </div>
      </Section>
      <Section title="Per workspace" description="Only for agents working in that folder, SSH folder or server project.">
        <div className="instr">
          {shown.length === 0 && <p className="muted">No workspace has its own instructions yet.</p>}
          {shown.map((key) => {
            const c = workspaceChoiceOf(key, settings, home, known);
            return (
              <div key={key} className="instr__card" data-testid="instructions-workspace" data-key={key}>
                <div className="instr__head">
                  <span className="samp__icon">{kindIcon(c.kind)}</span>
                  <span className="instr__name truncate" title={c.label}>{c.label}</span>
                  <span className="grow" />
                  <Tooltip content="Remove this workspace's instructions">
                    <IconButton label={`Remove the instructions of ${c.label}`} size="sm" variant="ghost" onClick={() => void remove(key)}>
                      <Trash2 size={14} />
                    </IconButton>
                  </Tooltip>
                </div>
                <InstructionBox label={`Instructions for ${c.label}`} value={ins.workspaces[key] ?? ''} onSave={(t) => saveWorkspace(key, t)} placeholder="Run the tests with npm test before you say you are done." />
              </div>
            );
          })}
          <div className="instr__add">
            {free.length ? (
              <Select<string> value={pick} onChange={setPick} aria-label="Workspace" options={free.map((k) => ({ value: k, label: workspaceChoiceOf(k, settings, home, known).label }))} />
            ) : (
              <span className="muted tiny">
                <FolderOpen size={13} /> Open a session in a folder first; its workspace shows up here.
              </span>
            )}
            <Button icon={<Plus size={14} />} disabled={!pick} onClick={() => pick && setAdded((a) => [...a, pick])} data-testid="instructions-add">
              Add workspace
            </Button>
          </div>
        </div>
      </Section>
    </>
  );
}

/* ---------------------------------------------------------- model sampling */

/** The "Sampling" cell of a model's row: a button with how many values the model sets, and its editor. */
export function ModelSamplingButton({ model }: { model: string }) {
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<SamplingOverride | null>({});
  const [round, setRound] = useState(0);
  const current = settings.models[model]?.sampling ?? {};
  const count = overrideCount(current);

  const show = () => {
    setDraft(current);
    setRound((r) => r + 1);
    setOpen(true);
  };
  const save = async (layer: SamplingOverride) => {
    const prefs = { ...settings.models[model] };
    if (overrideCount(layer)) prefs.sampling = layer;
    else delete prefs.sampling;
    await update({ models: { ...settings.models, [model]: prefs } });
    setOpen(false);
  };

  return (
    <>
      <Tooltip content={count ? `${model} has ${count} sampling value${count === 1 ? '' : 's'} of its own` : `Give ${model} sampling values of its own`}>
        <Button size="sm" variant={count ? 'outline' : 'ghost'} icon={<SlidersHorizontal size={14} />} onClick={show} data-testid="model-sampling" data-count={count}>
          {count ? `${count} set` : 'Tune'}
        </Button>
      </Tooltip>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={`Sampling of ${model}`}
        description="Blank boxes use the values from Sampling below. A session can still override these."
        width={620}
        footer={
          <>
            <Button variant="ghost" icon={<RotateCcw size={14} />} onClick={() => void save({})} disabled={!count}>
              Clear all
            </Button>
            <span className="grow" />
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!draft} onClick={() => draft && void save(draft)} data-testid="model-sampling-save">
              Save
            </Button>
          </>
        }
      >
        <SamplingEditor value={current} inherited={settings.sampling} inheritedFrom="Settings" onChange={setDraft} resetKey={round} testId="model-sampling-editor" />
      </Dialog>
    </>
  );
}
