/**
 * A server project's agent hooks (docs/HOOKS.md): commands that run in the project's sandbox around what agents do.
 * Everyone who sees the project can read them; only its owner (or an admin) can change them.
 */
import { useEffect, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { CheckSquare, Clock, FlagTriangleRight, MessageSquareReply, PlayCircle, Plus, Power, PowerOff, ShieldAlert, Square, Terminal, Trash2, Wand2, Webhook } from 'lucide-react';
import { Button, Callout, Dialog, IconButton, Input, Select, Skeleton, Switch, Textarea, Tooltip, useToast } from '@moonpie/ui';
import { HOOK_EXAMPLES, type HookSpec } from '@moonpie/shared';
import { ApiError, api, useQuery } from '../../api';
import type { Project } from '../../api';

type EventName = HookSpec['event'];
type Feedback = NonNullable<HookSpec['feedback']>;

export const HOOK_EVENT_META: Record<EventName, { label: string; hint: string; icon: (size: number) => ReactNode }> = {
  session_start: { label: 'Session start', hint: 'Runs once when a session starts. Its output is shown to the agent.', icon: (s) => <PlayCircle size={s} /> },
  pre_tool: { label: 'Before a tool', hint: 'Runs before the agent uses a tool. Exit code 2 stops the tool and tells the agent why.', icon: (s) => <ShieldAlert size={s} /> },
  post_tool: { label: 'After a tool', hint: 'Runs after a tool finished, e.g. a formatter after an edit.', icon: (s) => <Wand2 size={s} /> },
  run_end: { label: 'When the agent finishes', hint: 'Runs when the agent is done, e.g. the tests. If it fails, the agent sees the output and keeps working.', icon: (s) => <FlagTriangleRight size={s} /> },
};
const ORDER: EventName[] = ['session_start', 'pre_tool', 'post_tool', 'run_end'];
const FEEDBACK: { value: Feedback; label: string }[] = [
  { value: 'on_failure', label: 'Only when it fails' },
  { value: 'always', label: 'Always' },
  { value: 'never', label: 'Never' },
];
const defaultFeedback = (e: EventName): Feedback => (e === 'session_start' || e === 'pre_tool' ? 'always' : 'on_failure');

type Draft = HookSpec & { key: string };
let seq = 0;
const withKey = (h: HookSpec): Draft => ({ ...h, key: `h${++seq}` });
const strip = ({ key: _key, ...h }: Draft): HookSpec => h;

export function ProjectHooksDialog({ project, canManage, onClose }: { project: Project | null; canManage: boolean; onClose: () => void }) {
  const toast = useToast();
  const q = useQuery(['agents:hooks', project?.id ?? ''], (signal) => (project ? api.projects.hooks(project.id, { signal }) : Promise.resolve(null)));
  const [draft, setDraft] = useState<Draft[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (q.data) setDraft(q.data.hooks.map(withKey));
    setSelected(new Set());
    setError(null);
  }, [q.data]);

  const readOnly = !canManage;
  const invalid = draft.some((h) => !h.command.trim());
  const set = (key: string, patch: Partial<HookSpec>) => setDraft((d) => d.map((h) => (h.key === key ? { ...h, ...patch } : h)));
  const add = (hook: HookSpec) => setDraft((d) => [...d, withKey(hook)]);
  const bulk = (fn: (h: Draft) => Draft | null) => {
    setDraft((d) => d.map((h) => (selected.has(h.key) ? fn(h) : h)).filter((h): h is Draft => h !== null));
    setSelected(new Set());
  };
  const allSelected = draft.length > 0 && draft.every((h) => selected.has(h.key));

  const save = async () => {
    if (!project) return;
    setSaving(true);
    setError(null);
    try {
      await api.projects.setHooks(project.id, draft.map(strip));
      toast.ok('Hooks saved', 'They apply to the next run of each session.');
      void q.refetch();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={!!project}
      onClose={onClose}
      title={<span className="ag-hooks__title"><Webhook size={18} aria-hidden /> Hooks</span>}
      description="Your own commands that run in this project's sandbox around what agents do: format after an edit, stop edits you never want, run the tests at the end."
      width={760}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</Button>
          {!readOnly && <Button variant="primary" loading={saving} disabled={invalid || !q.data} onClick={() => void save()}>Save hooks</Button>}
        </>
      }
    >
      {!q.data ? (
        q.error ? <Callout tone="danger" title="Could not load the hooks">{q.error.message}</Callout> : <Skeleton style={{ height: 160 }} />
      ) : (
        <div className="mp-col ag-hooks">
          {!q.data.exec_available && (
            <Callout tone="warn" title="Commands cannot run on this server">Hooks are kept, but they only run where agents may run commands.</Callout>
          )}
          {readOnly && <Callout tone="info" title="Read only">Only the project's owner or an admin can change its hooks.</Callout>}

          <div className="ag-hooks__flow" role="list" aria-label="When hooks run">
            {ORDER.map((e) => (
              <button key={e} type="button" role="listitem" className="ag-hooks__step" data-event={e} disabled={readOnly} onClick={() => add({ event: e, command: '', feedback: defaultFeedback(e) })}>
                <span className="ag-hooks__stepicon">{HOOK_EVENT_META[e].icon(16)}</span>
                <span className="ag-hooks__steplabel">{HOOK_EVENT_META[e].label}</span>
                <span className="mp-muted mp-num ag-hooks__stepcount">{draft.filter((h) => h.event === e && h.enabled !== false).length || 'none'}</span>
                {!readOnly && <span className="ag-hooks__stepadd"><Plus size={12} /> Add</span>}
              </button>
            ))}
          </div>

          {draft.length > 0 && !readOnly && (
            <div className="ag-hooks__bulk">
              <Button size="sm" variant="ghost" icon={allSelected ? <CheckSquare size={14} /> : <Square size={14} />} onClick={() => setSelected(allSelected ? new Set() : new Set(draft.map((h) => h.key)))}>
                {allSelected ? 'Select none' : 'Select all'}
              </Button>
              <span className="mp-muted mp-grow">{selected.size ? `${selected.size} selected` : 'Select hooks to change several at once.'}</span>
              <Button size="sm" icon={<Power size={14} />} disabled={!selected.size} onClick={() => bulk((h) => ({ ...h, enabled: undefined }))}>Turn on</Button>
              <Button size="sm" icon={<PowerOff size={14} />} disabled={!selected.size} onClick={() => bulk((h) => ({ ...h, enabled: false }))}>Turn off</Button>
              <Button size="sm" variant="danger" icon={<Trash2 size={14} />} disabled={!selected.size} onClick={() => bulk(() => null)}>Delete</Button>
            </div>
          )}

          {draft.length === 0 && <p className="mp-muted">No hooks yet. Pick a moment above, or start from an example below.</p>}
          {draft.map((h) => {
            const aroundTool = h.event === 'pre_tool' || h.event === 'post_tool';
            const isSel = selected.has(h.key);
            return (
              <fieldset key={h.key} className={clsx('ag-hooks__card', h.enabled === false && 'is-off', isSel && 'is-selected')} data-event={h.event} disabled={readOnly}>
                <div className="ag-hooks__head">
                  {!readOnly && (
                    <button type="button" className="ag-hooks__check" aria-pressed={isSel} aria-label={isSel ? 'Unselect this hook' : 'Select this hook'} onClick={() => setSelected((s) => { const n = new Set(s); if (isSel) n.delete(h.key); else n.add(h.key); return n; })}>
                      {isSel ? <CheckSquare size={15} /> : <Square size={15} />}
                    </button>
                  )}
                  <span className="ag-hooks__icon" aria-hidden>{HOOK_EVENT_META[h.event].icon(16)}</span>
                  <Input className="mp-grow" value={h.name ?? ''} onChange={(e) => set(h.key, { name: e.target.value })} placeholder="Name, e.g. Run the tests" aria-label="Hook name" maxLength={80} />
                  <Select<EventName> value={h.event} onChange={(event) => set(h.key, { event })} options={ORDER.map((e) => ({ value: e, label: HOOK_EVENT_META[e].label }))} aria-label="When it runs" />
                  <Tooltip content={h.enabled === false ? 'Turned off' : 'Turned on'}>
                    <span><Switch checked={h.enabled !== false} onChange={(on) => set(h.key, { enabled: on ? undefined : false })} aria-label="Turn this hook on or off" /></span>
                  </Tooltip>
                  {!readOnly && <IconButton label="Delete this hook" onClick={() => setDraft((d) => d.filter((x) => x.key !== h.key))}><Trash2 size={15} /></IconButton>}
                </div>
                <p className="mp-muted ag-hooks__hint">{HOOK_EVENT_META[h.event].hint}</p>
                <label className="ag-hooks__field">
                  <span><Terminal size={12} /> Command</span>
                  <Textarea className="mp-mono" rows={2} value={h.command} onChange={(e) => set(h.key, { command: e.target.value })} placeholder="npm test --silent" spellCheck={false} invalid={!h.command.trim()} />
                </label>
                <div className="ag-hooks__row">
                  {aroundTool && (
                    <label className="ag-hooks__field mp-grow">
                      <span><Webhook size={12} /> Which tools</span>
                      <Input className="mp-mono" value={h.matcher ?? ''} onChange={(e) => set(h.key, { matcher: e.target.value || undefined })} placeholder="edit|write  (empty = every tool)" spellCheck={false} />
                    </label>
                  )}
                  <label className="ag-hooks__field">
                    <span><Clock size={12} /> Time limit (s)</span>
                    <Input type="number" min={1} max={600} value={h.timeoutSec ?? 60} style={{ width: 100 }} onChange={(e) => { const n = Math.round(Number(e.target.value)); set(h.key, { timeoutSec: Number.isFinite(n) ? Math.max(1, Math.min(600, n)) : undefined }); }} />
                  </label>
                  <label className="ag-hooks__field">
                    <span><MessageSquareReply size={12} /> Show output to the agent</span>
                    <Select<Feedback> value={h.feedback ?? defaultFeedback(h.event)} onChange={(feedback) => set(h.key, { feedback })} options={FEEDBACK} />
                  </label>
                </div>
              </fieldset>
            );
          })}

          {!readOnly && (
            <div className="ag-hooks__examples">
              <span className="mp-eyebrow">Examples</span>
              {HOOK_EXAMPLES.map((ex) => (
                <Tooltip key={ex.title} content={`${ex.description} Command: ${ex.hook.command}`}>
                  <button type="button" className="ag-hooks__example" data-event={ex.hook.event} onClick={() => add(ex.hook)}>
                    {HOOK_EVENT_META[ex.hook.event].icon(13)} {ex.title}
                  </button>
                </Tooltip>
              ))}
            </div>
          )}
          <p className="mp-muted ag-hooks__note">
            Hooks run in the project folder inside the sandbox, only while agents may run commands there; a deny rule set by the server admin also stops them. Details arrive in
            environment variables such as <code>$MOONPIE_TOOL_NAME</code>, <code>$MOONPIE_TOOL_PATH</code> and <code>$MOONPIE_TOOL_ARGS</code> (JSON).
          </p>
          {error && <Callout tone="danger" title="Could not save the hooks">{error}</Callout>}
        </div>
      )}
    </Dialog>
  );
}
