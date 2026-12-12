/**
 * Create or edit a schedule: When, What, If…, Tell me (the web UI's editor, same state and wire shapes from ./lib).
 * Local schedules also say where they run (a folder on this computer or an SSH host) and which server's models
 * they use; server schedules pick a project of that server.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { BellRing, Bot, CalendarClock, Hand, Info, LifeBuoy, MapPin } from 'lucide-react';
import { Button, Callout, Checkbox, Dialog, DialogClose, Field, Input, Segmented, Select, Switch, Textarea } from '@moonpie/ui';
import type { AgentPermissionMode, ScheduleAgentMode, ScheduleNotifyOn, SchedulePolicies, SchedulePreview, SchedulesInfo } from '@moonpie/shared';
import type { DesktopSchedule, LocalScheduleEnv, ScheduleTarget } from '../../../shared/schedules-api';
import { PERMISSION_MODES, type EnvSpec, type ServerProject } from '../../../shared/types';
import { call, errorMessage } from '../../lib/ipc';
import { useApp, useSettings } from '../../lib/store';
import { BypassConfirm, MODE_ICONS, envIcon, envLabel, useModels } from '../../components/common';
import { EnvPicker } from '../../components/EnvPicker';
import {
  buildCreate, buildUpdate, defaultEditor, editorFromSchedule, localPreview, modesAllowed, previewRequest, timingKey, validateEditor, type EditorState, type FieldErrors, type FreshSource, type ProjectMode, type TaskState, PreviewPanel, WhenEditor,
} from '@moonpie/ui/schedules';

export interface ScheduleEditorProps {
  open: boolean;
  onClose: () => void;
  target: ScheduleTarget;
  /** Edit this one; without it the editor creates a new schedule. */
  schedule: DesktopSchedule | null;
  info: SchedulesInfo | undefined;
  projects: readonly ServerProject[];
  tools: readonly string[];
  templates: readonly { id: string; name: string }[];
  onSaved: (schedule: DesktopSchedule) => void;
}

function Sec({ n, title, icon, children, sub }: { n: number; title: string; icon: ReactNode; sub?: string; children: ReactNode }) {
  return (
    <section className="sc-sec" aria-labelledby={`dsc-sec-${n}`}>
      <header className="sc-sec__head">
        <span className="sc-sec__n" aria-hidden>{icon}</span>
        <div>
          <h3 id={`dsc-sec-${n}`} className="sc-sec__title">{title}</h3>
          {sub && <p className="sc-sec__sub">{sub}</p>}
        </div>
      </header>
      <div className="sc-sec__body">{children}</div>
    </section>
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
/** Local schedules keep the editor's project fields valid with a placeholder: the place is `env`. */
const LOCAL_PROJECT = 'local';

const isLocalEnv = (env: EnvSpec | null | undefined): env is LocalScheduleEnv => !!env && (env.kind === 'local' || env.kind === 'ssh');

export function ScheduleEditor({ open, onClose, target, schedule, info, projects, tools, templates, onSaved }: ScheduleEditorProps) {
  const settings = useSettings();
  const home = useApp((s) => s.app?.homeDir ?? '');
  const draftEnv = useApp((s) => s.draftEnv);
  const toast = useApp((s) => s.toast);
  const isLocal = target.where === 'local';
  const serverZone = info?.server_timezone ?? 'UTC';

  const fresh = (): EditorState => {
    const base = schedule ? editorFromSchedule(schedule, Date.now()) : defaultEditor(Date.now(), info, { projectId: isLocal ? LOCAL_PROJECT : (projects[0]?.id ?? '') });
    // A local schedule runs where `env` says; its project fields only keep the shared checks happy.
    return isLocal ? { ...base, task: { ...base.task, projectMode: 'existing', projectId: LOCAL_PROJECT } } : base;
  };
  const freshEnv = (): LocalScheduleEnv | null => schedule?.local?.env ?? (isLocalEnv(draftEnv) ? draftEnv : home ? { kind: 'local', cwd: settings.recentFolders[0] ?? home } : null);
  const [state, setState] = useState<EditorState>(fresh);
  const [env, setEnv] = useState<LocalScheduleEnv | null>(freshEnv);
  const [modelServer, setModelServer] = useState<string | null>(schedule?.local?.serverId ?? settings.activeServerId);
  const [pickEnv, setPickEnv] = useState(false);
  const [envError, setEnvError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  /** Something was changed since the editor opened: closing asks first (Escape, backdrop, X and Cancel). */
  const [edited, setEdited] = useState(false);

  useEffect(() => {
    if (!open) return;
    setState(fresh());
    setEdited(false);
    setEnv(freshEnv());
    setModelServer(schedule?.local?.serverId ?? settings.activeServerId);
    setTried(false);
    setServerError(null);
    setEnvError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, schedule?.id]);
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

  // ---- preview: at once with the shared engine; a server schedule is also checked by its server (debounced).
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
    if (!open || !validWhen || isLocal) return;
    let live = true;
    setChecking(true);
    const t = setTimeout(() => {
      call('schedules.preview', { target, request: previewRequest(state.timing, 5, schedule?.id) })
        .then((preview) => live && setServer({ key, preview }))
        .catch(() => live && setServer(null))
        .finally(() => live && setChecking(false));
    }, 600);
    return () => {
      live = false;
      clearTimeout(t);
      setChecking(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key, validWhen, isLocal]);
  const confirmed = !isLocal && server?.key === key && validWhen;
  const preview: SchedulePreview = confirmed && server ? server.preview : local;

  const errors: FieldErrors = validateEditor(state, info);
  const placeMissing = isLocal && !env;
  const blocking = Object.keys(errors).length > 0 || placeMissing || (confirmed && preview.issues.length > 0) || (!confirmed && local.issues.length > 0);
  const shown = (field: keyof FieldErrors): string | undefined => (tried ? errors[field] : undefined);

  const allowed: AgentPermissionMode[] = isLocal ? ['ask', 'auto', 'bypass'] : modesAllowed(info?.max_mode);
  const agentModes = isLocal ? (['single'] as ScheduleAgentMode[]) : (info?.modes ?? ['single']);
  const models = useModels(isLocal ? modelServer : target.serverId);
  const t = state.task;
  const n = state.notify;
  const p = state.policies;

  const save = async (bypassOk = false): Promise<void> => {
    setTried(true);
    setServerError(null);
    if (blocking) return;
    const needsConfirm = isLocal && t.permissionMode === 'bypass' && schedule?.task.permission_mode !== 'bypass';
    if (needsConfirm && !bypassOk) {
      setConfirmBypass(true);
      return;
    }
    setSaving(true);
    try {
      const extra = isLocal ? { env: env ?? undefined, serverId: modelServer, ...(bypassOk ? { confirmBypass: true } : {}) } : {};
      const saved = schedule
        ? await call('schedules.update', { target, id: schedule.id, patch: buildUpdate(state, schedule), ...extra })
        : await call('schedules.create', { target, schedule: buildCreate(state), ...extra });
      toast('ok', schedule ? 'Schedule saved' : 'Schedule created', saved.summary);
      onSaved(saved);
      onClose();
    } catch (e) {
      setServerError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const firstError = tried ? (placeMissing ? 'pick where it runs' : Object.values(errors)[0]) : undefined;

  return (
    <>
      <Dialog
        open={open}
        onClose={onClose}
        confirmClose={edited && !saving}
        width={980}
        className="sc-editor dsc-editor"
        title={schedule ? `Edit “${schedule.name}”` : isLocal ? 'New schedule on this computer' : 'New server schedule'}
        description={isLocal ? 'Runs inside this app while it is open (the tray keeps it open when you close the window).' : 'Runs on the server, whether or not this app is open.'}
        footer={
          <>
            {firstError && <span className="sc-editor__err" role="status">Fix this first: {firstError}</span>}
            <DialogClose />
            <Button variant="primary" icon={<CalendarClock size={16} />} loading={saving} onClick={() => void save()} data-testid="schedule-save">
              {schedule ? 'Save changes' : 'Create schedule'}
            </Button>
          </>
        }
      >
        <form className="sc-form" onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate data-testid="schedule-editor">
          {serverError && <Callout tone="danger" title={isLocal ? 'That did not work' : 'The server refused it'}>{serverError}</Callout>}
          <div className="sc-form__name">
            <Field label="Name" error={shown('name')}>
              <Input value={state.name} maxLength={120} placeholder="Morning issue digest" onChange={(e) => set({ name: e.target.value })} autoFocus={!schedule} invalid={!!shown('name')} data-testid="schedule-name" />
            </Field>
            <Field label="Note" optional>
              <Input value={state.description} maxLength={2000} placeholder="Why it exists, for whoever reads this later" onChange={(e) => set({ description: e.target.value })} />
            </Field>
          </div>

          <Sec n={1} title="When" icon={<CalendarClock size={16} />}>
            <div className="sc-split">
              <WhenEditor timing={state.timing} onChange={(timing) => set({ timing })} serverZone={serverZone} serverLabel={isLocal ? 'Here' : 'Server'} nowMs={nowMs} errors={{ when: shown('when'), timezone: errors.timezone, window: errors.window, maxRuns: errors.maxRuns }} />
              <PreviewPanel preview={preview} nowMs={nowMs} checking={checking && !confirmed} confirmed={confirmed} zone={state.timing.timezone} local={isLocal} />
            </div>
          </Sec>

          <Sec n={2} title="What" icon={<Bot size={16} />} sub={isLocal ? 'Each run is a session in the Sessions screen, started with this prompt.' : 'The agent starts a session with this prompt every time.'}>
            <Field label="Prompt" error={shown('prompt')} hint="Say what done looks like: where to write the result, and what to report back.">
              <Textarea rows={5} value={t.prompt} placeholder="Read the open issues from the last 24 hours and write a short digest to reports/digest.md." onChange={(e) => setTask({ prompt: e.target.value })} invalid={!!shown('prompt')} data-testid="schedule-prompt" />
            </Field>

            {isLocal ? (
              <div className="sc-grid2">
                <Field label="Runs in" error={tried && placeMissing ? 'pick a folder on this computer or an SSH host' : (envError ?? undefined)}>
                  <button type="button" className="dsc-place" onClick={() => setPickEnv(true)} data-testid="schedule-place">
                    {env ? envIcon(env, 15) : <MapPin size={15} />}
                    <span className="truncate">{env ? envLabel(env, settings, home) : 'Choose a folder or an SSH host…'}</span>
                  </button>
                </Field>
                <Field label="Models from" hint="The server whose models the agent uses.">
                  <Select
                    value={modelServer ?? ''}
                    onChange={(v) => { setEdited(true); setModelServer(v || null); }}
                    options={settings.servers.length ? settings.servers.map((s) => ({ value: s.id, label: s.name })) : [{ value: '', label: 'No server set up', disabled: true }]}
                  />
                </Field>
              </div>
            ) : (
              <>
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
                      <Segmented<FreshSource> aria-label="Start from" size="sm" value={t.freshSource} onChange={(freshSource) => setTask({ freshSource })} options={[{ value: 'template', label: 'Template' }, { value: 'git', label: 'Git URL' }]} />
                    </Field>
                    {t.freshSource === 'template' ? (
                      <Field label="Template">
                        <Select value={t.template} onChange={(template) => setTask({ template })} options={(templates.length ? templates : [{ id: 'blank', name: 'Blank' }]).map((tp) => ({ value: tp.id, label: tp.name }))} />
                      </Field>
                    ) : (
                      <Field label="Git URL" error={shown('git')}>
                        <Input value={t.gitUrl} placeholder="https://github.com/you/repo.git" spellCheck={false} onChange={(e) => setTask({ gitUrl: e.target.value })} invalid={!!shown('git')} />
                      </Field>
                    )}
                    <Field label="Keep" hint="Older run projects go to the trash. 0 keeps all.">
                      <Input type="number" min={0} max={1000} value={String(t.keep)} onChange={(e) => setTask({ keep: clampInt(e.target.value, 0, 1000, t.keep) })} suffix={<span className="sc-suffix">projects</span>} />
                    </Field>
                  </div>
                )}
              </>
            )}

            <div className="sc-grid2">
              <Field label="Model">
                <Select value={t.model} onChange={(model) => setTask({ model })} options={[{ value: '', label: isLocal ? `Default (${settings.defaults.model})` : 'Server default' }, ...models.map((m) => ({ value: m.id, label: m.label === m.id ? m.id : `${m.label} · ${m.id}` }))]} />
              </Field>
              <Field label="Session" error={shown('session')} hint={t.session === 'continue' ? 'Every run talks in the same session, so the agent remembers earlier runs.' : 'A clean session every run.'}>
                <Segmented<'new' | 'continue'>
                  aria-label="Session"
                  size="sm"
                  value={t.session}
                  onChange={(session) => { if (session === 'new' || t.projectMode === 'existing') setTask({ session }); }}
                  options={[{ value: 'new', label: 'New each run' }, { value: 'continue', label: 'Continue one' }]}
                />
              </Field>
            </div>
            {!isLocal && t.projectMode !== 'existing' && <p className="sc-hint"><Info size={13} aria-hidden /> Continuing one session needs an existing project.</p>}

            <Field label="Permissions">
              <Segmented<AgentPermissionMode>
                aria-label="Permission mode"
                value={t.permissionMode}
                onChange={(permissionMode) => setTask({ permissionMode })}
                options={PERMISSION_MODES.filter((m) => allowed.includes(m.id)).map((m) => ({ value: m.id, label: m.label, icon: MODE_ICONS[m.id](14) }))}
              />
            </Field>
            <p className="sc-hint">{PERMISSION_MODES.find((m) => m.id === t.permissionMode)?.blurb}</p>
            {t.permissionMode === 'ask' && (
              <Callout tone="warn" icon={<Hand size={18} />} title="Nobody is watching a scheduled run">
                Approvals wait in the session and the approvals inbox until someone answers. A run that waits too long hits its timeout and stops.
              </Callout>
            )}

            <div className="sc-grid2">
              <Field label="Max turns" optional error={shown('maxTurns')}>
                <Input type="number" inputMode="numeric" min={1} placeholder={isLocal ? `default (${settings.defaults.maxTurns || "no limit"})` : 'server default'} value={t.maxTurns} onChange={(e) => setTask({ maxTurns: e.target.value })} />
              </Field>
              <Field label="Token budget" optional error={shown('tokenBudget')} hint="The run stops when the session has used this many.">
                <Input type="number" inputMode="numeric" min={1} placeholder="no budget" value={t.tokenBudget} onChange={(e) => setTask({ tokenBudget: e.target.value })} suffix={<span className="sc-suffix">tokens</span>} />
              </Field>
            </div>
            {agentModes.length > 1 && (
              <Field label="Agent mode" error={shown('mode')}>
                <Select<ScheduleAgentMode> value={t.agentMode} onChange={(agentMode) => setTask({ agentMode })} options={agentModes.map((m) => ({ value: m, label: MODE_NAME[m] }))} />
              </Field>
            )}
            {tools.length > 0 && (
              <div className="sc-tools">
                <Switch checked={t.toolsLimited} onChange={(toolsLimited) => setTask({ toolsLimited, tools: toolsLimited && t.tools.length === 0 ? [...tools] : t.tools })} label="Only some tools" description={t.toolsLimited ? `${t.tools.length} of ${tools.length} tools allowed.` : isLocal ? 'Every tool Settings allows.' : 'Every tool the server offers.'} />
                {t.toolsLimited && (
                  <div className="sc-toolgrid" role="group" aria-label="Allowed tools">
                    {tools.map((tool) => (
                      <Checkbox key={tool} checked={t.tools.includes(tool)} label={<span className="mono">{tool}</span>} onChange={(on) => setTask({ tools: on ? [...t.tools, tool] : t.tools.filter((x) => x !== tool) })} />
                    ))}
                  </div>
                )}
              </div>
            )}
          </Sec>

          <Sec n={3} title="If…" icon={<LifeBuoy size={16} />} sub={isLocal ? 'What happens when runs collide, the app was closed, or a run fails.' : 'What happens when runs collide, the server was down, or a run fails.'}>
            <div className="sc-grid2">
              <Field label="A run is due while the last one still runs" hint={p.overlap === 'skip' ? 'The new one is skipped (and shows as skipped).' : p.overlap === 'queue' ? 'At most one waits for the current run to end.' : 'Several run side by side.'}>
                <Segmented<SchedulePolicies['overlap']> aria-label="Overlap" size="sm" value={p.overlap} onChange={(overlap) => setPolicies({ overlap })} options={[{ value: 'skip', label: 'Skip it' }, { value: 'queue', label: 'Queue it' }, { value: 'parallel', label: 'Run both' }]} />
              </Field>
              {p.overlap === 'parallel' && (
                <Field label="At most at once">
                  <Input type="number" min={1} max={16} value={String(p.max_parallel)} onChange={(e) => setPolicies({ max_parallel: clampInt(e.target.value, 1, 16, p.max_parallel) })} />
                </Field>
              )}
              <Field label={isLocal ? 'Runs missed while the app was closed' : 'Runs missed while the server was off'} hint={p.missed === 'run_all' ? 'Each missed run, oldest first.' : p.missed === 'run_once' ? 'One catch-up run, then back on time.' : 'Wait for the next time.'}>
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
              <Field label="Stop a run after" hint={isLocal ? 'Waiting for approvals counts too.' : 'Waiting for a free agent slot counts too.'}>
                <Input type="number" min={1} max={10080} value={String(Math.round(p.timeout_s / 60))} onChange={(e) => setPolicies({ timeout_s: clampInt(e.target.value, 1, 10080, p.timeout_s / 60) * 60 })} suffix={<span className="sc-suffix">min</span>} />
              </Field>
              {!isLocal && (
                <Field label="Priority" hint={p.priority === 'batch' ? 'Yields to people using the server right now.' : 'Queues like an interactive request.'}>
                  <Segmented<SchedulePolicies['priority']> aria-label="Priority" size="sm" value={p.priority} onChange={(priority) => setPolicies({ priority })} options={[{ value: 'batch', label: 'Background' }, { value: 'standard', label: 'Standard' }]} />
                </Field>
              )}
            </div>
          </Sec>

          <Sec n={4} title="Tell me" icon={<BellRing size={16} />}>
            <Field label="Notify me">
              <Segmented<ScheduleNotifyOn> aria-label="Notify on" size="sm" value={n.on} onChange={(on) => setNotify({ on })} options={[{ value: 'never', label: 'Never' }, { value: 'failure', label: 'When it fails' }, { value: 'success', label: 'When it works' }, { value: 'always', label: 'Every run' }]} />
            </Field>
            {n.on !== 'never' && (
              <div className="sc-channels">
                <Switch checked={n.inApp} onChange={(inApp) => setNotify({ inApp })} label="In the app" description={isLocal ? 'The list on the Schedules screen. A desktop notification comes either way.' : 'The bell on the Schedules page and this app.'} />
                {!isLocal && (
                  <>
                    <Switch checked={n.email && !!info?.mail_configured} disabled={!info?.mail_configured} onChange={(email) => setNotify({ email })} label="Email" description={info?.mail_configured ? 'To your verified address.' : 'Outgoing mail is not set up on this server.'} />
                    <Field label="Webhook" optional error={shown('webhook')} hint="A public http(s) URL gets a JSON POST for each notification. Set its signing secret in the web UI.">
                      <Input type="url" value={n.webhookUrl} spellCheck={false} placeholder="https://hooks.example.com/moonpie" onChange={(e) => setNotify({ webhookUrl: e.target.value })} invalid={!!shown('webhook')} />
                    </Field>
                  </>
                )}
              </div>
            )}
          </Sec>
          {!schedule && <Switch checked={state.enabled} onChange={(enabled) => set({ enabled })} label="Start right away" description={state.enabled ? 'The first run comes at its time.' : 'Saved paused; resume it when you are ready.'} />}
          <button type="submit" hidden aria-hidden tabIndex={-1} />
        </form>
      </Dialog>
      {isLocal && (
        <EnvPicker
          open={pickEnv}
          onClose={() => setPickEnv(false)}
          value={env}
          title="Where does the scheduled agent work?"
          onPick={(picked) => {
            if (isLocalEnv(picked)) {
              setEdited(true);
              setEnv(picked);
              setEnvError(null);
            } else setEnvError('A server project runs on the server: pick that server at the top of the Schedules screen.');
          }}
        />
      )}
      <BypassConfirm open={confirmBypass} onClose={() => setConfirmBypass(false)} subject="every run of this schedule" onConfirm={() => { setConfirmBypass(false); void save(true); }} />
    </>
  );
}
