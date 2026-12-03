/** Create or edit a schedule: When, What, If…, Tell me. One component for both; the preview follows every change. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { BellRing, Bot, CalendarClock, GitBranch, Hand, Info, KeyRound, LifeBuoy, Lock, Mail, Sparkles, Webhook } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, Dialog, Field, Input, Segmented, Select, Switch, Textarea, useToast, DialogClose } from '@moonpie/ui';
import { ApiError, api, isAbortError } from '../../api';
import type { AgentPermissionMode, AgentsInfo, LlmModelInfo, Project, Schedule, ScheduleAgentMode, ScheduleNotifyOn, SchedulePolicies, SchedulePreview, SchedulesInfo } from '../../api';
import { PERMISSION_META } from '../agents/shared';
import {
  blockingMessage, buildCreate, buildUpdate, defaultEditor, editorFromSchedule, localPreview, modesAllowed, previewRequest, timingKey, validateEditor, PreviewPanel, WhenEditor,
} from '@moonpie/ui/schedules';
import type { EditorState, FieldErrors, FreshSource, ProjectMode, TaskState } from '@moonpie/ui/schedules';

export interface ScheduleEditorProps {
  open: boolean;
  onClose: () => void;
  /** Edit this one; without it the editor creates a new schedule. */
  schedule?: Schedule | null;
  info: SchedulesInfo | undefined;
  agents: AgentsInfo | undefined;
  projects: readonly Project[];
  models: readonly LlmModelInfo[];
  onSaved: (schedule: Schedule) => void;
}

function Section({ n, title, icon, children, sub }: { n: number; title: string; icon: ReactNode; sub?: string; children: ReactNode }) {
  return (
    <section className="sc-sec" aria-labelledby={`sc-sec-${n}`}>
      <header className="sc-sec__head">
        <span className="sc-sec__n" aria-hidden>{icon}</span>
        <div>
          <h3 id={`sc-sec-${n}`} className="sc-sec__title">{title}</h3>
          {sub && <p className="sc-sec__sub">{sub}</p>}
        </div>
      </header>
      <div className="sc-sec__body">{children}</div>
    </section>
  );
}

function OptionalNumber({ value, onChange, label, placeholder, error, hint, suffix }: { value: string; onChange: (v: string) => void; label: string; placeholder: string; error?: string | undefined; hint?: string; suffix?: string }) {
  return (
    <Field label={label} optional error={error} hint={hint}>
      <Input type="number" inputMode="numeric" min={1} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} {...(suffix ? { suffix: <span className="sc-suffix">{suffix}</span> } : {})} />
    </Field>
  );
}

const clampInt = (text: string, min: number, max: number, fallback: number): number => {
  const n = Math.round(Number(text));
  return Number.isFinite(n) && text !== '' ? Math.max(min, Math.min(max, n)) : fallback;
};

const BACKOFF = [
  { value: '30', label: '30 s' }, { value: '60', label: '1 min' }, { value: '300', label: '5 min' }, { value: '600', label: '10 min' }, { value: '1800', label: '30 min' }, { value: '3600', label: '1 hour' },
];

const MODE_NAME: Record<ScheduleAgentMode, string> = { single: 'One agent', swarm: 'Swarm', orchestrator: 'Orchestrator' };

export function ScheduleEditor({ open, onClose, schedule, info, agents, projects, models, onSaved }: ScheduleEditorProps) {
  const toast = useToast();
  const serverZone = info?.server_timezone ?? 'UTC';
  const fresh = (): EditorState => (schedule ? editorFromSchedule(schedule, Date.now()) : defaultEditor(Date.now(), info, { projectId: projects[0]?.id ?? '' }));
  const [state, setState] = useState<EditorState>(fresh);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  /** Something was changed since the dialog opened: closing it asks first. */
  const [edited, setEdited] = useState(false);

  // A fresh form every time the dialog opens (or opens on another schedule).
  useEffect(() => {
    if (!open) return;
    setState(fresh());
    setEdited(false);
    setTried(false);
    setServerError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, schedule?.id]);
  // The default zone arrives with `info`; a new form that has not been touched takes it.
  useEffect(() => {
    if (open && !schedule && info && state.timing.timezone === 'UTC' && info.server_timezone !== 'UTC') {
      setState((s) => ({ ...s, timing: { ...s.timing, timezone: info.server_timezone } }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, info?.server_timezone]);
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [open]);

  const set = (patch: Partial<EditorState>): void => { setEdited(true); setState((s) => ({ ...s, ...patch })); };
  const setTask = (patch: Partial<TaskState>): void => { setEdited(true); setState((s) => ({ ...s, task: { ...s.task, ...patch } })); };
  const setPolicies = (patch: Partial<SchedulePolicies>): void => { setEdited(true); setState((s) => ({ ...s, policies: { ...s.policies, ...patch } })); };
  const setNotify = (patch: Partial<EditorState['notify']>): void => { setEdited(true); setState((s) => ({ ...s, notify: { ...s.notify, ...patch } })); };

  // ---- preview: at once in the browser, then confirmed by the server (debounced).
  const local = useMemo(
    () => localPreview(state.timing, {
      nowMs, count: 5, ...(schedule ? { seed: schedule.id, createdAtMs: schedule.created_at * 1000, runsSoFar: schedule.run_count } : {}),
      ...(info ? { minIntervalS: info.limits.min_interval_s } : {}),
    }),
    [state.timing, nowMs, schedule, info],
  );
  const key = timingKey(state.timing);
  const [server, setServer] = useState<{ key: string; preview: SchedulePreview } | null>(null);
  const [checking, setChecking] = useState(false);
  const validWhen = !validateEditor(state).when && !validateEditor(state).timezone;
  useEffect(() => {
    if (!open || !validWhen) return;
    const controller = new AbortController();
    setChecking(true);
    const t = setTimeout(() => {
      api.schedules.preview(previewRequest(state.timing, 5, schedule?.id), { signal: controller.signal })
        .then((preview) => setServer({ key, preview }))
        .catch((e: unknown) => { if (!isAbortError(e)) setServer(null); })
        .finally(() => { if (!controller.signal.aborted) setChecking(false); });
    }, 600);
    return () => {
      clearTimeout(t);
      controller.abort();
      setChecking(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key, validWhen]);
  const confirmed = server?.key === key && validWhen;
  // The server's answer wins when it is for this exact timing (it knows its own limits); a new schedule's interval
  // grid starts when it is saved, so its times move with the clock and the local ones are as good.
  const preview: SchedulePreview = confirmed && server ? { ...server.preview, issues: [...new Set([...server.preview.issues])] } : local;

  const errors: FieldErrors = validateEditor(state, info);
  const blockingIssues = confirmed ? preview.issues : local.issues;
  const blocking = Object.keys(errors).length > 0 || blockingIssues.length > 0;
  const block = blockingMessage(errors, blockingIssues);
  const shown = (field: keyof FieldErrors): string | undefined => (tried ? errors[field] : undefined);

  const allowed = modesAllowed(info?.max_mode ?? agents?.policy.max_mode);
  const modes = info?.modes ?? ['single'];
  const tools = agents?.tools ?? [];
  const templates = agents?.templates ?? [];

  const save = async (): Promise<void> => {
    setTried(true);
    setServerError(null);
    if (blocking) {
      // Only the time preview objects: it has no field of its own, so show the When section that it is about.
      if (block?.section === 'when') formRef.current?.querySelector('#sc-sec-1')?.closest('section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    setSaving(true);
    try {
      const saved = schedule ? await api.schedules.update(schedule.id, buildUpdate(state, schedule)) : await api.schedules.create(buildCreate(state));
      toast.ok(schedule ? 'Schedule saved' : 'Schedule created', saved.summary);
      onSaved(saved);
      onClose();
    } catch (e) {
      setServerError(e instanceof ApiError || e instanceof Error ? e.message : 'The server did not answer.');
    } finally {
      setSaving(false);
    }
  };

  const formRef = useRef<HTMLFormElement>(null);
  const t = state.task;
  const n = state.notify;
  const p = state.policies;
  const firstError = tried ? block?.text : undefined;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      confirmClose={edited && !saving}
      width={980}
      className="sc-editor"
      title={schedule ? `Edit “${schedule.name}”` : 'New schedule'}
      description="Pick a time, say what the agent should do, and how you want to hear about it."
      footer={
        <>
          {firstError && <span className="sc-editor__err" role="status">Fix this first: {firstError}</span>}
          <DialogClose />
          <Button variant="primary" icon={<CalendarClock size={16} />} loading={saving} onClick={() => void save()} aria-disabled={tried && blocking ? true : undefined}>
            {schedule ? 'Save changes' : 'Create schedule'}
          </Button>
        </>
      }
    >
      <form ref={formRef} className="sc-form" onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate>
        {serverError && <Callout tone="danger" title="The server refused it">{serverError}</Callout>}
        <div className="sc-form__name">
          <Field label="Name" error={shown('name')}>
            <Input value={state.name} maxLength={120} placeholder="Morning issue digest" onChange={(e) => set({ name: e.target.value })} autoFocus={!schedule} invalid={!!shown('name')} />
          </Field>
          <Field label="Note" optional>
            <Input value={state.description} maxLength={2000} placeholder="Why it exists, for whoever reads this later" onChange={(e) => set({ description: e.target.value })} />
          </Field>
        </div>

        <Section n={1} title="When" icon={<CalendarClock size={16} />}>
          <div className="sc-split">
            <WhenEditor timing={state.timing} onChange={(timing) => set({ timing })} serverZone={serverZone} nowMs={nowMs} errors={{ when: shown('when'), timezone: errors.timezone, window: errors.window, maxRuns: errors.maxRuns }} />
            <PreviewPanel preview={preview} nowMs={nowMs} checking={checking && !confirmed} confirmed={confirmed} zone={state.timing.timezone} />
          </div>
        </Section>

        <Section n={2} title="What" icon={<Bot size={16} />} sub="The agent starts a session with this prompt every time.">
          <Field label="Prompt" error={shown('prompt')} hint="Say what done looks like: where to write the result, and what to report back.">
            <Textarea rows={5} value={t.prompt} placeholder="Read the open issues from the last 24 hours and write a short digest to reports/digest.md." onChange={(e) => setTask({ prompt: e.target.value })} invalid={!!shown('prompt')} />
          </Field>
          <Field label="Project">
            <Segmented<ProjectMode>
              aria-label="Project"
              value={t.projectMode}
              onChange={(projectMode) => setTask({ projectMode, ...(projectMode === 'fresh' ? { session: 'new' as const } : {}) })}
              options={[{ value: 'existing', label: 'An existing project' }, { value: 'fresh', label: 'A fresh project each run' }]}
            />
          </Field>
          {t.projectMode === 'existing' ? (
            <Field label="Which project" error={shown('project')}>
              <Select value={t.projectId} onChange={(projectId) => setTask({ projectId })} options={[{ value: '', label: projects.length ? 'Pick a project…' : 'No projects yet', disabled: true }, ...projects.map((pr) => ({ value: pr.id, label: pr.name }))]} />
            </Field>
          ) : (
            <div className="sc-grid2">
              <Field label="Start from">
                <Segmented<FreshSource> aria-label="Start from" size="sm" value={t.freshSource} onChange={(freshSource) => setTask({ freshSource })} options={[{ value: 'template', label: 'Template', icon: <Sparkles size={13} /> }, { value: 'git', label: 'Git URL', icon: <GitBranch size={13} /> }]} />
              </Field>
              {t.freshSource === 'template' ? (
                <Field label="Template">
                  <Select value={t.template} onChange={(template) => setTask({ template })} options={(templates.length ? templates : [{ id: 'blank', name: 'Blank' }]).map((tp) => ({ value: tp.id, label: tp.name }))} />
                </Field>
              ) : (
                <>
                  <Field label="Git URL" error={shown('git')}>
                    <Input value={t.gitUrl} placeholder="https://github.com/you/repo.git" spellCheck={false} onChange={(e) => setTask({ gitUrl: e.target.value })} invalid={!!shown('git')} />
                  </Field>
                  <Field label="Branch" optional>
                    <Input value={t.gitBranch} placeholder="default branch" spellCheck={false} onChange={(e) => setTask({ gitBranch: e.target.value })} />
                  </Field>
                </>
              )}
              <Field label="Keep" hint="Older run projects go to the trash. 0 keeps all.">
                <Input type="number" min={0} max={1000} value={String(t.keep)} onChange={(e) => setTask({ keep: clampInt(e.target.value, 0, 1000, t.keep) })} suffix={<span className="sc-suffix">projects</span>} />
              </Field>
            </div>
          )}
          <div className="sc-grid2">
            <Field label="Model">
              <Select value={t.model} onChange={(model) => setTask({ model })} options={[{ value: '', label: 'Server default' }, ...models.map((m) => ({ value: m.id, label: m.label || m.id }))]} />
            </Field>
            <Field label="Session" error={shown('session')} hint={t.session === 'continue' ? 'Every run talks in the same session, so the agent remembers earlier runs.' : 'A clean session every run.'}>
              <Segmented<'new' | 'continue'>
                aria-label="Session"
                size="sm"
                value={t.session}
                onChange={(session) => { if (session === 'new' || t.projectMode === 'existing') setTask({ session }); }}
                options={[{ value: 'new', label: 'New each run' }, { value: 'continue', label: 'Continue one', title: t.projectMode === 'existing' ? undefined : 'Needs an existing project' }]}
              />
            </Field>
          </div>
          {t.projectMode !== 'existing' && <p className="sc-hint"><Info size={13} aria-hidden /> Continuing one session needs an existing project.</p>}

          <Field label="Permissions">
            <div className="ag-modes ag-modes--compact sc-modes" role="radiogroup" aria-label="Permission mode">
              {allowed.map((m: AgentPermissionMode) => {
                const meta = PERMISSION_META[m];
                return (
                  <button key={m} type="button" role="radio" aria-checked={t.permissionMode === m} className={clsx('ag-mode', `ag-mode--${meta.tone}`, t.permissionMode === m && 'is-on')} onClick={() => setTask({ permissionMode: m })}>
                    <span className="ag-mode__icon" aria-hidden>{meta.icon}</span>
                    <span className="ag-mode__label">{meta.label}</span>
                  </button>
                );
              })}
            </div>
          </Field>
          <p className="sc-hint">{PERMISSION_META[t.permissionMode].text}</p>
          {t.permissionMode === 'ask' && (
            <Callout tone="warn" icon={<Hand size={18} />} title="Nobody is watching a scheduled run">
              Approvals wait in the session (and your inbox) until someone answers. A run that waits too long hits its timeout and stops.
            </Callout>
          )}
          {!allowed.includes('bypass') && <p className="sc-hint"><Lock size={12} aria-hidden /> Bypass is not offered: this server allows at most “{PERMISSION_META[allowed.at(-1) ?? 'auto'].label}” for you.</p>}

          <div className="sc-grid2">
            <OptionalNumber label="Max turns" value={t.maxTurns} onChange={(maxTurns) => setTask({ maxTurns })} placeholder="server default" error={shown('maxTurns')} />
            <OptionalNumber label="Token budget" value={t.tokenBudget} onChange={(tokenBudget) => setTask({ tokenBudget })} placeholder="no budget" error={shown('tokenBudget')} hint="The run stops when the session has used this many." suffix="tokens" />
          </div>
          {modes.length > 1 && (
            <Field label="Agent mode" error={shown('mode')}>
              <Select<ScheduleAgentMode> value={t.agentMode} onChange={(agentMode) => setTask({ agentMode })} options={modes.map((m) => ({ value: m, label: MODE_NAME[m] }))} />
            </Field>
          )}
          <div className="sc-tools">
            <Switch checked={t.toolsLimited} onChange={(toolsLimited) => setTask({ toolsLimited, tools: toolsLimited && t.tools.length === 0 ? [...tools] : t.tools })} label="Only some tools" description={t.toolsLimited ? `${t.tools.length} of ${tools.length} tools allowed.` : 'Every tool the server offers.'} />
            {t.toolsLimited && (
              <div className="sc-toolgrid" role="group" aria-label="Allowed tools">
                {tools.map((tool) => (
                  <Checkbox key={tool} checked={t.tools.includes(tool)} label={<span className="mp-mono">{tool}</span>} onChange={(on) => setTask({ tools: on ? [...t.tools, tool] : t.tools.filter((x) => x !== tool) })} />
                ))}
              </div>
            )}
          </div>
        </Section>

        <Section n={3} title="If…" icon={<LifeBuoy size={16} />} sub="What happens when runs collide, the server was down, or a run fails.">
          <div className="sc-grid2">
            <Field label="A run is due while the last one still runs" hint={p.overlap === 'skip' ? 'The new one is skipped (and shows as skipped).' : p.overlap === 'queue' ? 'At most one waits for the current run to end.' : 'Several run side by side.'}>
              <Segmented<SchedulePolicies['overlap']> aria-label="Overlap" size="sm" value={p.overlap} onChange={(overlap) => setPolicies({ overlap })} options={[{ value: 'skip', label: 'Skip it' }, { value: 'queue', label: 'Queue it' }, { value: 'parallel', label: 'Run both' }]} />
            </Field>
            {p.overlap === 'parallel' && (
              <Field label="At most at once">
                <Input type="number" min={1} max={16} value={String(p.max_parallel)} onChange={(e) => setPolicies({ max_parallel: clampInt(e.target.value, 1, 16, p.max_parallel) })} />
              </Field>
            )}
            <Field label="Runs missed while the server was off" hint={p.missed === 'run_all' ? 'Each missed run, oldest first.' : p.missed === 'run_once' ? 'One catch-up run, then back on time.' : 'Wait for the next time.'}>
              <Segmented<SchedulePolicies['missed']> aria-label="Missed runs" size="sm" value={p.missed} onChange={(missed) => setPolicies({ missed })} options={[{ value: 'skip', label: 'Skip' }, { value: 'run_once', label: 'Run once' }, { value: 'run_all', label: 'Run all' }]} />
            </Field>
            {p.missed === 'run_all' && (
              <Field label="Catch up at most">
                <Input type="number" min={1} max={100} value={String(p.missed_cap)} onChange={(e) => setPolicies({ missed_cap: clampInt(e.target.value, 1, 100, p.missed_cap) })} suffix={<span className="sc-suffix">runs</span>} />
              </Field>
            )}
            <Field label="Retries after a failure">
              <Input type="number" min={0} max={10} value={String(p.retries)} onChange={(e) => setPolicies({ retries: clampInt(e.target.value, 0, 10, p.retries) })} suffix={<span className="sc-suffix">{p.retries === 1 ? 'retry' : 'retries'}</span>} />
            </Field>
            {p.retries > 0 && (
              <Field label="First retry after" hint="Doubles each time, at most an hour.">
                <Select value={String(p.retry_backoff_s)} onChange={(v) => setPolicies({ retry_backoff_s: Number(v) })} options={BACKOFF.some((b) => b.value === String(p.retry_backoff_s)) ? BACKOFF : [...BACKOFF, { value: String(p.retry_backoff_s), label: `${p.retry_backoff_s} s` }]} />
              </Field>
            )}
            <Field label="Stop a run after" hint="Waiting for a free agent slot counts too.">
              <Input type="number" min={1} max={10080} value={String(Math.round(p.timeout_s / 60))} onChange={(e) => setPolicies({ timeout_s: clampInt(e.target.value, 1, 10080, p.timeout_s / 60) * 60 })} suffix={<span className="sc-suffix">min</span>} />
            </Field>
            <Field label="Priority" hint={p.priority === 'batch' ? 'Yields to people using the server right now.' : 'Queues like an interactive request.'}>
              <Segmented<SchedulePolicies['priority']> aria-label="Priority" size="sm" value={p.priority} onChange={(priority) => setPolicies({ priority })} options={[{ value: 'batch', label: 'Background' }, { value: 'standard', label: 'Standard' }]} />
            </Field>
          </div>
        </Section>

        <Section n={4} title="Tell me" icon={<BellRing size={16} />}>
          <Field label="Notify me">
            <Segmented<ScheduleNotifyOn> aria-label="Notify on" size="sm" value={n.on} onChange={(on) => setNotify({ on })} options={[{ value: 'never', label: 'Never' }, { value: 'failure', label: 'When it fails' }, { value: 'success', label: 'When it works' }, { value: 'always', label: 'Every run' }]} />
          </Field>
          {n.on !== 'never' && (
            <div className="sc-channels">
              <Switch checked={n.inApp} onChange={(inApp) => setNotify({ inApp })} label="In the app" description="The bell on the Schedules page and the desktop app." />
              <Switch
                checked={n.email && !!info?.mail_configured}
                disabled={!info?.mail_configured}
                onChange={(email) => setNotify({ email })}
                label={<span className="sc-row"><Mail size={14} aria-hidden /> Email</span>}
                description={info?.mail_configured ? 'To your verified address.' : 'Outgoing mail is not set up on this server (Settings, Mail).'}
              />
              <div className="sc-webhook">
                <Field label={<span className="sc-row"><Webhook size={14} aria-hidden /> Webhook</span>} optional error={shown('webhook')} hint="A public http(s) URL gets a JSON POST for each notification.">
                  <Input type="url" value={n.webhookUrl} spellCheck={false} placeholder="https://hooks.example.com/moonpie" onChange={(e) => setNotify({ webhookUrl: e.target.value })} invalid={!!shown('webhook')} />
                </Field>
                {n.webhookUrl.trim() && (
                  <Field
                    label={<span className="sc-row"><KeyRound size={14} aria-hidden /> Signing secret {n.hasSecret && !n.removeSecret && !n.webhookSecret && <Badge tone="ok" size="sm">secret set</Badge>}</span>}
                    optional
                    error={shown('secret')}
                    hint={n.hasSecret ? 'Leave empty to keep the current secret. It is never shown again.' : 'Signs each request (HMAC-SHA256). Write-only.'}
                  >
                    <Input type="password" autoComplete="new-password" value={n.webhookSecret} placeholder={n.hasSecret ? '••••••••  (unchanged)' : 'at least 8 characters'} onChange={(e) => setNotify({ webhookSecret: e.target.value, removeSecret: false })} />
                  </Field>
                )}
                {n.hasSecret && n.webhookUrl.trim() && !n.webhookSecret && <Checkbox checked={n.removeSecret} onChange={(removeSecret) => setNotify({ removeSecret })} label="Remove the secret" />}
              </div>
            </div>
          )}
        </Section>
        {!schedule && <Switch checked={state.enabled} onChange={(enabled) => set({ enabled })} label="Start right away" description={state.enabled ? 'The first run comes at its time.' : 'Saved paused; resume it when you are ready.'} />}
        <button type="submit" hidden aria-hidden tabIndex={-1} />
      </form>
    </Dialog>
  );
}
