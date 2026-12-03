/**
 * Hooks screen (docs/HOOKS.md): commands that run around agent actions, everywhere or in one workspace. The hooks
 * are stored by the app (main/hooks.ts), never inside a workspace. The second tab holds a server's incoming webhooks
 * (./HooksWebhooks.tsx, docs/WEBHOOKS.md): URLs an outside system calls to start work.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  CheckSquare,
  Clock,
  FlagTriangleRight,
  FolderPlus,
  MessageSquareReply,
  Plus,
  PlayCircle,
  Power,
  PowerOff,
  Save,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
  Undo2,
  Wand2,
  Webhook,
} from 'lucide-react';
import { Badge, Button, Callout, ConfirmDialog, EmptyScene, EmptyState, IconButton, Input, Segmented, Select, Spinner, Switch, Textarea, Tooltip } from '@moonpie/ui';
import { HOOK_EXAMPLES, HOOK_EVENT_INFO, type HookSpec, type HooksState } from '../../shared/hooks';
import { workspaceKey, type EnvSpec } from '../../shared/types';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { PageHeader, useAsync } from '../components/common';
import { EnvPicker } from '../components/EnvPicker';
import { scopeLabel } from './Permissions';
import { IncomingWebhooks } from './HooksWebhooks';
import './hooks.css';

type EventName = HookSpec['event'];

const EVENT_ICONS: Record<EventName, ReactNode> = {
  session_start: <PlayCircle size={18} />,
  pre_tool: <ShieldAlert size={18} />,
  post_tool: <Wand2 size={18} />,
  run_end: <FlagTriangleRight size={18} />,
};
const EVENT_ORDER: EventName[] = ['session_start', 'pre_tool', 'post_tool', 'run_end'];

const FEEDBACK_OPTIONS: { value: NonNullable<HookSpec['feedback']>; label: string }[] = [
  { value: 'on_failure', label: 'Only when it fails' },
  { value: 'always', label: 'Always' },
  { value: 'never', label: 'Never' },
];

/** Hooks being edited carry a local key so React keeps their inputs apart. */
type Draft = HookSpec & { key: string };
let seq = 0;
const withKey = (h: HookSpec): Draft => ({ ...h, key: `h${++seq}` });
const strip = ({ key: _key, ...h }: Draft): HookSpec => h;
const same = (a: Draft[], b: HookSpec[]) => JSON.stringify(a.map(strip)) === JSON.stringify(b);

function defaultFeedback(event: EventName): NonNullable<HookSpec['feedback']> {
  return event === 'session_start' || event === 'pre_tool' ? 'always' : 'on_failure';
}

function HookCard({ hook, selected, onSelect, onChange, onRemove }: { hook: Draft; selected: boolean; onSelect: (on: boolean) => void; onChange: (h: Draft) => void; onRemove: () => void }) {
  const aroundTool = hook.event === 'pre_tool' || hook.event === 'post_tool';
  const set = (patch: Partial<HookSpec>) => onChange({ ...hook, ...patch });
  const off = hook.enabled === false;
  return (
    <div className="hk-card" data-event={hook.event} data-off={off || undefined} data-selected={selected || undefined} data-testid="hook-card">
      <div className="hk-card__head">
        <button type="button" className="hk-card__check" aria-label={selected ? 'Unselect this hook' : 'Select this hook'} aria-pressed={selected} onClick={() => onSelect(!selected)} data-testid="hook-select">
          {selected ? <CheckSquare size={16} /> : <Square size={16} />}
        </button>
        <span className="hk-card__icon" aria-hidden>
          {EVENT_ICONS[hook.event]}
        </span>
        <Input className="grow" value={hook.name ?? ''} onChange={(e) => set({ name: e.target.value })} placeholder="Name, e.g. Run the tests" aria-label="Hook name" maxLength={80} data-testid="hook-name" />
        <Select<EventName>
          value={hook.event}
          onChange={(event) => set({ event })}
          options={EVENT_ORDER.map((e) => ({ value: e, label: HOOK_EVENT_INFO[e].label }))}
          aria-label="When it runs"
          style={{ width: 210 }}
          data-testid="hook-event"
        />
        <Tooltip content={off ? 'Turned off: it does not run' : 'Turned on'}>
          <span>
            <Switch checked={!off} onChange={(on) => set({ enabled: on ? undefined : false })} aria-label="Turn this hook on or off" />
          </span>
        </Tooltip>
        <IconButton label="Delete this hook" onClick={onRemove} data-testid="hook-remove">
          <Trash2 size={15} />
        </IconButton>
      </div>
      <p className="muted tiny hk-card__hint">{HOOK_EVENT_INFO[hook.event].hint}</p>
      <label className="hk-field">
        <span className="hk-field__label">
          <Terminal size={13} /> Command
        </span>
        <Textarea
          className="mono"
          rows={2}
          value={hook.command}
          onChange={(e) => set({ command: e.target.value })}
          placeholder={'npm test --silent'}
          spellCheck={false}
          invalid={!hook.command.trim()}
          aria-label="Command"
          data-testid="hook-command"
        />
      </label>
      <div className="hk-card__row">
        {aroundTool && (
          <label className="hk-field hk-field--grow">
            <span className="hk-field__label">
              <Webhook size={13} /> Which tools
            </span>
            <Input className="mono" value={hook.matcher ?? ''} onChange={(e) => set({ matcher: e.target.value || undefined })} placeholder="edit|write  (empty = every tool)" spellCheck={false} aria-label="Which tools" data-testid="hook-matcher" />
          </label>
        )}
        <label className="hk-field">
          <span className="hk-field__label">
            <Clock size={13} /> Time limit (s)
          </span>
          <Input
            type="number"
            min={1}
            max={600}
            value={hook.timeoutSec ?? 60}
            onChange={(e) => {
              const n = Math.round(Number(e.target.value));
              set({ timeoutSec: Number.isFinite(n) ? Math.max(1, Math.min(600, n)) : undefined });
            }}
            style={{ width: 110 }}
            aria-label="Time limit in seconds"
          />
        </label>
        <label className="hk-field">
          <span className="hk-field__label">
            <MessageSquareReply size={13} /> Show output to the agent
          </span>
          <Select<NonNullable<HookSpec['feedback']>> value={hook.feedback ?? defaultFeedback(hook.event)} onChange={(feedback) => set({ feedback })} options={FEEDBACK_OPTIONS} aria-label="Show output to the agent" style={{ width: 200 }} />
        </label>
      </div>
    </div>
  );
}

function Lifecycle({ hooks, onAdd }: { hooks: Draft[]; onAdd: (event: EventName) => void }) {
  return (
    <div className="hk-flow" aria-label="When hooks run">
      {EVENT_ORDER.map((event, i) => {
        const n = hooks.filter((h) => h.event === event && h.enabled !== false).length;
        return (
          <div key={event} className="hk-flow__step" data-event={event}>
            {i > 0 && <span className="hk-flow__arrow" aria-hidden />}
            <button type="button" className="hk-flow__card" onClick={() => onAdd(event)} data-testid={`hook-add-${event}`}>
              <span className="hk-flow__icon">{EVENT_ICONS[event]}</span>
              <span className="hk-flow__label">{HOOK_EVENT_INFO[event].label}</span>
              <span className="hk-flow__count mp-num">{n === 0 ? 'none yet' : `${n} hook${n === 1 ? '' : 's'}`}</span>
              <span className="hk-flow__add">
                <Plus size={13} /> Add
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
}

function HooksEditor({ state, onState }: { state: HooksState; onState: (s: HooksState) => void }) {
  const settings = useSettings();
  const home = useApp((s) => s.app?.homeDir ?? '');
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const [scope, setScope] = useState('global');
  const [extraScopes, setExtraScopes] = useState<string[]>([]);
  const saved = scope === 'global' ? state.global : (state.workspaces[scope] ?? []);
  const [draft, setDraft] = useState<Draft[]>(() => saved.map(withKey));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [picker, setPicker] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const scopes = useMemo(() => ['global', ...new Set([...Object.keys(state.workspaces), ...extraScopes])], [state.workspaces, extraScopes]);
  const dirty = !same(draft, saved);
  const invalid = draft.some((h) => !h.command.trim());

  useEffect(() => {
    setDraft((scope === 'global' ? state.global : (state.workspaces[scope] ?? [])).map(withKey));
    setSelected(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, state]);

  const add = (hook: HookSpec) => setDraft((d) => [...d, withKey(hook)]);
  const save = async () => {
    setSaving(true);
    try {
      onState(await call('hooks.set', { scope, hooks: draft.map(strip) }));
      toast('ok', 'Hooks saved', 'New sessions use them; open sessions pick them up when they restart.');
    } catch (err) {
      fail(err, 'Could not save the hooks');
    } finally {
      setSaving(false);
    }
  };
  const addWorkspace = (env: EnvSpec) => {
    const key = workspaceKey(env);
    setExtraScopes((s) => (s.includes(key) ? s : [...s, key]));
    setScope(key);
  };
  const bulk = (fn: (h: Draft) => Draft | null) => {
    setDraft((d) => d.map((h) => (selected.has(h.key) ? fn(h) : h)).filter((h): h is Draft => h !== null));
    setSelected(new Set());
  };
  const allSelected = draft.length > 0 && draft.every((h) => selected.has(h.key));

  return (
    <div className="stack stack--loose">
      <div className="pm-scopebar">
        <div className="pm-scopebar__pick">
          <label className="mp-eyebrow" htmlFor="hook-scope">
            Hooks for
          </label>
          <Select id="hook-scope" value={scope} onChange={setScope} options={scopes.map((s) => ({ value: s, label: scopeLabel(s, settings, home) }))} data-testid="hook-scope" />
          <Button icon={<FolderPlus size={15} />} onClick={() => setPicker(true)} data-testid="hook-scope-add">
            Add a workspace
          </Button>
        </div>
        <div className="row">
          {dirty && (
            <Badge tone="gold" dot>
              Unsaved changes
            </Badge>
          )}
          <Button variant="ghost" icon={<Undo2 size={15} />} disabled={!dirty} onClick={() => setDraft(saved.map(withKey))}>
            Revert
          </Button>
          <Button variant="primary" icon={<Save size={15} />} disabled={!dirty || invalid} loading={saving} onClick={() => void save()} data-testid="hook-save">
            Save hooks
          </Button>
        </div>
      </div>
      <p className="muted small pm-scopehint">
        {scope === 'global' ? 'Global hooks run in every folder, host and project.' : 'Workspace hooks run only when an agent works in this place, after the global ones.'}
      </p>

      <Lifecycle hooks={draft} onAdd={(event) => add({ event, command: '', feedback: defaultFeedback(event) })} />

      {draft.length > 0 && (
        <div className="hk-bulk" data-testid="hook-bulk">
          <Button size="sm" variant="ghost" icon={allSelected ? <CheckSquare size={14} /> : <Square size={14} />} onClick={() => setSelected(allSelected ? new Set() : new Set(draft.map((h) => h.key)))}>
            {allSelected ? 'Select none' : 'Select all'}
          </Button>
          <span className="muted small">{selected.size > 0 ? `${selected.size} selected` : 'Select hooks to change several at once.'}</span>
          <span className="grow" />
          <Button size="sm" icon={<Power size={14} />} disabled={selected.size === 0} onClick={() => bulk((h) => ({ ...h, enabled: undefined }))}>
            Turn on
          </Button>
          <Button size="sm" icon={<PowerOff size={14} />} disabled={selected.size === 0} onClick={() => bulk((h) => ({ ...h, enabled: false }))}>
            Turn off
          </Button>
          <Button size="sm" variant="danger" icon={<Trash2 size={14} />} disabled={selected.size === 0} onClick={() => setConfirmDelete(true)} data-testid="hook-bulk-delete">
            Delete
          </Button>
        </div>
      )}

      {draft.length === 0 ? (
        <EmptyState compact illustration={<EmptyScene name="tools" />} artWidth={170} title="No hooks here yet" description="Pick a moment above, or start from one of the examples below." />
      ) : (
        <div className="hk-list">
          {draft.map((h, i) => (
            <HookCard
              key={h.key}
              hook={h}
              selected={selected.has(h.key)}
              onSelect={(on) => setSelected((s) => {
                const next = new Set(s);
                if (on) next.add(h.key);
                else next.delete(h.key);
                return next;
              })}
              onChange={(next) => setDraft((d) => d.map((x, j) => (j === i ? next : x)))}
              onRemove={() => setDraft((d) => d.filter((_, j) => j !== i))}
            />
          ))}
        </div>
      )}

      <section className="hk-examples">
        <h2 className="mp-eyebrow">Examples</h2>
        <div className="hk-examples__grid">
          {HOOK_EXAMPLES.map((ex) => (
            <div key={ex.title} className="hk-example" data-event={ex.hook.event}>
              <span className="hk-example__icon" aria-hidden>
                {EVENT_ICONS[ex.hook.event]}
              </span>
              <div className="grow">
                <div className="hk-example__title">{ex.title}</div>
                <div className="muted tiny">{ex.description}</div>
                <code className="hk-example__cmd mono">{ex.hook.command}</code>
              </div>
              <Button size="sm" icon={<Plus size={14} />} onClick={() => add(ex.hook)} data-testid="hook-example-add">
                Add
              </Button>
            </div>
          ))}
        </div>
      </section>

      <Callout tone="info" title="How hooks run">
        A hook runs with the session's shell in the workspace folder, on the same machine as the agent's own commands (this computer, the SSH host or the server
        project). It runs only where the agent may run commands: if command tools are switched off, or a <strong>deny</strong> rule or a protected path blocks the
        command, the hook is skipped. You wrote it, so it does not ask for approval. The details come in environment variables: <span className="mono">$MOONPIE_TOOL_NAME</span>,{' '}
        <span className="mono">$MOONPIE_TOOL_PATH</span>, <span className="mono">$MOONPIE_TOOL_ARGS</span> (JSON), <span className="mono">$MOONPIE_HOOK_EVENT</span> and more (on Windows use{' '}
        <span className="mono">$env:MOONPIE_TOOL_PATH</span>). A "Before a tool" hook that exits with code <strong>2</strong> stops the tool; what it printed tells the agent why.
      </Callout>
      {state.errors.length > 0 && (
        <Callout tone="warn" title="Some saved hooks were ignored">
          {state.errors.slice(0, 5).join(' · ')}
        </Callout>
      )}

      <EnvPicker open={picker} onClose={() => setPicker(false)} value={null} onPick={addWorkspace} title="Hooks for which workspace?" />
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete ${selected.size} hook${selected.size === 1 ? '' : 's'}?`}
        description="They are removed from the list. Nothing changes until you press Save hooks."
        confirmLabel="Delete"
        danger
        onConfirm={() => bulk(() => null)}
      />
    </div>
  );
}

export default function HooksScreen() {
  const hooks = useAsync(() => call('hooks.get'), []);
  const state = hooks.data;
  const [tab, setTab] = useState<'agent' | 'incoming'>('agent');
  const count = state ? state.global.length + Object.values(state.workspaces).reduce((n, l) => n + l.length, 0) : 0;
  return (
    <div className="page" data-testid="hooks-screen">
      <div className="page__inner">
        <PageHeader
          icon={<Webhook size={24} />}
          tone="orchid"
          title="Hooks"
          description="Your own commands that run around what the agent does, and incoming webhooks: URLs a website or another system calls to start work here."
          actions={state && count > 0 && tab === 'agent' ? <Badge tone="accent">{`${count} hook${count === 1 ? '' : 's'}`}</Badge> : undefined}
        />
        <Segmented<'agent' | 'incoming'>
          value={tab}
          onChange={setTab}
          aria-label="Which hooks"
          className="hk-tabs"
          options={[
            { value: 'agent', label: 'Around agent actions', icon: <Terminal size={14} /> },
            { value: 'incoming', label: 'Incoming webhooks', icon: <Webhook size={14} /> },
          ]}
        />
        {tab === 'incoming' ? (
          <IncomingWebhooks />
        ) : hooks.error && !state ? (
          <Callout tone="danger" title="Could not load the hooks" action={<Button onClick={hooks.reload}>Try again</Button>}>
            {errorMessage(hooks.error)}
          </Callout>
        ) : !state ? (
          <div className="center" style={{ height: 240 }}>
            <Spinner />
          </div>
        ) : (
          <HooksEditor state={state} onState={hooks.set} />
        )}
      </div>
    </div>
  );
}
