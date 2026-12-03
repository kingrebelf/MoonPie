import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  Ban,
  Bell,
  Check,
  CircleSlash,
  Clock,
  Coins,
  Download,
  FileJson,
  FileUp,
  FolderPlus,
  Gauge,
  Hourglass,
  LayoutGrid,
  ListOrdered,
  Loader2,
  Play,
  Plus,
  Repeat,
  RotateCcw,
  Rocket,
  Send,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  Trash2,
  Variable,
  X,
} from 'lucide-react';
import { Badge, Button, Callout, ConfirmDialog, Drawer, EmptyFleet, EmptyState, Field, IconButton, Input, Segmented, Select, Slider, Spinner, Switch, Textarea, Tooltip } from '@moonpie/ui';
import { TimeSeries } from '@moonpie/ui/charts';
import { Markdown } from '@moonpie/ui/markdown';
import { formatDuration, formatRelativeTime, formatTokens } from '@moonpie/ui/format';
import type { PermissionAnswer } from '../../shared/api';
import { tasksAcrossTargets, tasksFromPrompts, tasksFromTemplate, type DraftResult, type InputFormat } from '../../shared/fleet-input';
import { emptyTranscript } from '../../shared/transcript';
import { MAX_FLEET_CONCURRENCY, PERMISSION_MODES, modeLabel, modelLabel, type EnvSpec, type FleetInfo, type FleetResult, type PermissionMode, type PoolAgentSnapshot } from '../../shared/types';
import { call } from '../lib/ipc';
import { fleetKey, useApp, useSettings } from '../lib/store';
import { ModeSwitch, PrioritySwitch, TaskChips } from './fleet/FleetControls';
import { BypassConfirm, MODE_ICONS, PageHeader, envIcon, envLabel, useModels, useNow, useStickToBottom } from '../components/common';
import { EnvPicker } from '../components/EnvPicker';
import { TranscriptView } from './sessions/Transcript';
import { FileLinksProvider } from './sessions/FileLinks';
import { fleetLinkScope } from '../../shared/file-links';
import './sessions/sessions.css';
import './fleet.css';

type InputMode = 'prompts' | 'template' | 'targets';
type CardState = PoolAgentSnapshot['state'];

const STATE_META: Record<CardState, { label: string; tone: 'neutral' | 'accent' | 'warn' | 'ok' | 'danger' }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'accent' },
  'waiting-permission': { label: 'Needs approval', tone: 'warn' },
  done: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

function stateIcon(state: CardState, size = 14): ReactNode {
  switch (state) {
    case 'queued':
      return <Hourglass size={size} />;
    case 'running':
      return <Loader2 size={size} className="spin" />;
    case 'waiting-permission':
      return <ShieldAlert size={size} />;
    case 'done':
      return <Check size={size} strokeWidth={3} />;
    case 'failed':
      return <AlertTriangle size={size} />;
    default:
      return <CircleSlash size={size} />;
  }
}

function useWrap() {
  const fail = useApp((s) => s.fail);
  return useCallback(
    async <T,>(fn: () => Promise<T>, title?: string): Promise<T | null> => {
      try {
        return await fn();
      } catch (err) {
        fail(err, title);
        return null;
      }
    },
    [fail],
  );
}

/* ---------------------------------------------------------------- launcher */

const SAMPLE_PROMPTS = 'Summarise what this folder contains in three bullet points.\nList the five largest files here and their sizes.\nCheck the README for broken links and report them.';
const SAMPLE_TEMPLATE = 'Write a short changelog entry for {{component}} describing: {{change}}';
const SAMPLE_INPUTS = 'component,change\nparser,handles quoted commas\nscheduler,fair queueing across groups\nexporter,adds JSON output';

function Launcher({ onLaunched, onCancel }: { onLaunched: (fleet: FleetInfo) => void; onCancel?: () => void }) {
  const settings = useSettings();
  const home = useApp((s) => s.app?.homeDir ?? '');
  const draftEnv = useApp((s) => s.draftEnv);
  const toast = useApp((s) => s.toast);
  const wrap = useWrap();
  const models = useModels(settings.activeServerId);
  const [mode, setMode] = useState<InputMode>('prompts');
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [template, setTemplate] = useState('');
  const [inputs, setInputs] = useState('');
  const [format, setFormat] = useState<InputFormat>('auto');
  const [targetPrompt, setTargetPrompt] = useState('');
  const [targets, setTargets] = useState<EnvSpec[]>([]);
  const [env, setEnv] = useState<EnvSpec | null>(draftEnv);
  const [overrides, setOverrides] = useState<Record<number, EnvSpec>>({});
  const [concurrency, setConcurrency] = useState(settings.fleet.defaultConcurrency);
  const [model, setModel] = useState(settings.defaults.model);
  const [pmode, setPmode] = useState<PermissionMode>(settings.defaults.permissionMode === 'bypass' ? 'auto' : settings.defaults.permissionMode);
  const [bypassOk, setBypassOk] = useState(false);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const [picker, setPicker] = useState<null | 'default' | 'target' | number>(null);
  const [launching, setLaunching] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const label = useCallback((e: EnvSpec) => envLabel(e, settings, home), [settings, home]);

  const draft = useMemo<DraftResult>(() => {
    if (mode === 'prompts') return text.trim() ? tasksFromPrompts(text, format) : { tasks: [], errors: [], placeholders: [], columns: [] };
    if (mode === 'template') return template.trim() || inputs.trim() ? tasksFromTemplate(template, inputs, format) : { tasks: [], errors: [], placeholders: [], columns: [] };
    if (!targetPrompt.trim() && !targets.length) return { tasks: [], errors: [], placeholders: [], columns: [] };
    const res = tasksAcrossTargets(targetPrompt, targets.map((t) => ({ label: label(t) })));
    // Card titles: the last two segments of a long path say enough.
    res.tasks = res.tasks.map((t) => ({ ...t, label: (t.vars.target ?? t.label).replace(/^.*?([^/\\]+[/\\][^/\\]+)$/, (m, tail) => (m.length > 40 ? `…/${tail}` : m)) }));
    return res;
  }, [mode, text, template, inputs, format, targetPrompt, targets, label]);

  useEffect(() => setOverrides({}), [mode, text, inputs, template]);

  const envFor = (i: number): EnvSpec | null => (mode === 'targets' ? (targets[i] ?? null) : (overrides[i] ?? env));
  const missingEnv = draft.tasks.some((_, i) => !envFor(i));
  const blocking = draft.errors.filter((e) => !/^Only the first|appears more than once|extra cells/.test(e));
  const canLaunch = draft.tasks.length > 0 && !missingEnv && (mode !== 'template' || !blocking.some((e) => /Placeholder|template/.test(e)));

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 2_000_000) return toast('warn', 'File too large', 'Input files up to 2 MB are supported.');
    const content = await file.text();
    if (mode === 'prompts') setText(content);
    else setInputs(content);
    setFormat(/\.jsonl?$/i.test(file.name) ? 'jsonl' : /\.(csv|tsv)$/i.test(file.name) ? 'csv' : 'auto');
    toast('ok', `Loaded ${file.name}`);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    void loadFile(e.dataTransfer.files[0]);
  };

  const insertPlaceholder = (col: string) => setTemplate((t) => `${t}${t && !/\s$/.test(t) ? ' ' : ''}{{${col}}}`);

  // A fleet whose tasks all use one server project can be handed to the server to run.
  const taskEnvs = draft.tasks.map((_, i) => envFor(i));
  const firstEnv = taskEnvs[0];
  const serverCapable = !!firstEnv && firstEnv.kind === 'project' && taskEnvs.every((e) => e?.kind === 'project' && e.projectId === firstEnv.projectId && e.serverId === firstEnv.serverId);
  const [runOnServer, setRunOnServer] = useState(false);
  const onServer = serverCapable && runOnServer;

  const launch = async () => {
    setLaunching(true);
    const tasks = draft.tasks.map((t, i) => ({ label: t.label, prompt: t.prompt, env: envFor(i)! }));
    const fleet = await wrap(
      () =>
        call('fleet.create', {
          name: name.trim() || `${draft.tasks.length} agents · ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
          tasks,
          concurrency,
          model,
          ...(settings.activeServerId ? { serverId: settings.activeServerId } : {}),
          permissionMode: pmode,
          ...(pmode === 'bypass' ? { confirmBypass: bypassOk } : {}),
          runOn: onServer ? 'server' : 'local',
        }),
      'Could not launch the fleet',
    );
    setLaunching(false);
    if (fleet) onLaunched(fleet);
  };

  const dropProps = { onDragOver: (e: DragEvent) => (e.preventDefault(), setDragOver(true)), onDragLeave: () => setDragOver(false), onDrop };
  const formatSelect = (
    <Select<InputFormat>
      size="sm"
      value={format}
      onChange={setFormat}
      aria-label="Input format"
      options={[
        { value: 'auto', label: 'Detect format' },
        { value: 'lines', label: 'One per line' },
        { value: 'csv', label: 'CSV / TSV' },
        { value: 'jsonl', label: 'JSON lines' },
      ]}
    />
  );
  const loadButton = (
    <Button size="sm" icon={<FileUp size={14} />} onClick={() => fileRef.current?.click()}>
      Load file
    </Button>
  );

  return (
    <div className="page" data-testid="fleet-launcher">
      <div className="page__inner">
        <PageHeader
          icon={<Rocket size={22} />}
          title="Launch a fleet"
          description="Start many agents at once. They share the server's queue, each works in its own place, and you watch them all on one board."
          actions={onCancel ? <Button onClick={onCancel}>Cancel</Button> : undefined}
        />

        <div className="launcher">
          <div className="launcher__main stack stack--loose">
            <Segmented<InputMode>
              value={mode}
              onChange={setMode}
              aria-label="How to describe the tasks"
              options={[
                { value: 'prompts', label: <span data-testid="fleet-mode-prompts">List of prompts</span>, icon: <ListOrdered size={15} /> },
                { value: 'template', label: <span data-testid="fleet-mode-template">Template × inputs</span>, icon: <Variable size={15} /> },
                { value: 'targets', label: <span data-testid="fleet-mode-targets">Same task, many places</span>, icon: <Repeat size={15} /> },
              ]}
            />
            <input ref={fileRef} type="file" hidden accept=".txt,.csv,.tsv,.jsonl,.json,.md" onChange={(e) => (void loadFile(e.target.files?.[0]), (e.target.value = ''))} />

            {mode === 'prompts' && (
              <Field
                label="Prompts"
                hint="One prompt per line. Put --- on its own line between prompts that span several lines. CSV and JSON lines with a prompt column also work."
                action={
                  <span className="row">
                    {!text && (
                      <Button size="sm" variant="ghost" onClick={() => setText(SAMPLE_PROMPTS)}>
                        Example
                      </Button>
                    )}
                    {formatSelect}
                    {loadButton}
                  </span>
                }
              >
                <div className="dropzone" data-drag={dragOver || undefined} {...dropProps}>
                  <Textarea rows={9} className="mono" value={text} onChange={(e) => setText(e.target.value)} placeholder={'Fix the lint errors in src/\nWrite tests for the parser\n…or drop a .txt, .csv or .jsonl file here'} spellCheck={false} data-testid="fleet-input" />
                </div>
              </Field>
            )}

            {mode === 'template' && (
              <>
                <Field
                  label="Prompt template"
                  hint={
                    draft.columns.length ? (
                      <span className="row row--wrap">
                        Columns:
                        {draft.columns.map((c) => (
                          <button key={c} type="button" className="chip chip--accent" onClick={() => insertPlaceholder(c)} title="Insert this placeholder">
                            {`{{${c}}}`}
                          </button>
                        ))}
                      </span>
                    ) : (
                      'Write {{name}} where a value from each input row goes. {{input}} is the whole line of a plain list.'
                    )
                  }
                  action={
                    !template && !inputs ? (
                      <Button size="sm" variant="ghost" onClick={() => (setTemplate(SAMPLE_TEMPLATE), setInputs(SAMPLE_INPUTS))}>
                        Example
                      </Button>
                    ) : undefined
                  }
                >
                  <Textarea rows={4} value={template} onChange={(e) => setTemplate(e.target.value)} placeholder="Review {{file}} for bugs and report the three most serious ones." data-testid="fleet-template" />
                </Field>
                <Field label="Inputs" hint="A plain list (one per line), CSV with a header row, or JSON lines. Paste, or drop a file." action={<span className="row">{formatSelect}{loadButton}</span>}>
                  <div className="dropzone" data-drag={dragOver || undefined} {...dropProps}>
                    <Textarea rows={7} className="mono" value={inputs} onChange={(e) => setInputs(e.target.value)} placeholder={'file,owner\nsrc/a.ts,ana\nsrc/b.ts,ben'} spellCheck={false} data-testid="fleet-input" />
                  </div>
                </Field>
                {draft.placeholders.length > 0 && (
                  <div className="row row--wrap small muted">
                    Placeholders used:
                    {draft.placeholders.map((p) => (
                      <Badge key={p} size="sm" tone={draft.columns.some((c) => c.toLowerCase() === p.toLowerCase()) || p.toLowerCase() === 'input' || /^\d+$/.test(p) ? 'ok' : 'danger'}>
                        {`{{${p}}}`}
                      </Badge>
                    ))}
                  </div>
                )}
              </>
            )}

            {mode === 'targets' && (
              <>
                <Field label="Task" hint="Every agent gets this prompt. {{target}} is replaced by the place it runs in.">
                  <Textarea rows={4} value={targetPrompt} onChange={(e) => setTargetPrompt(e.target.value)} placeholder="Update the dependencies, run the tests and report what broke." data-testid="fleet-template" />
                </Field>
                <Field
                  label={`Places (${targets.length})`}
                  action={
                    <Button size="sm" icon={<FolderPlus size={14} />} onClick={() => setPicker('target')} data-testid="fleet-add-target">
                      Add a folder, host or project
                    </Button>
                  }
                >
                  {targets.length === 0 ? (
                    <div className="launcher__notargets muted small">No places yet. Add each folder, SSH host or server project the task should run in.</div>
                  ) : (
                    <div className="stack stack--tight">
                      {targets.map((t, i) => (
                        <div key={i} className="listrow">
                          <span className="muted">{envIcon(t, 15)}</span>
                          <span className="mono small truncate grow">{label(t)}</span>
                          <IconButton label="Remove" size="sm" onClick={() => setTargets((cur) => cur.filter((_, j) => j !== i))}>
                            <X size={14} />
                          </IconButton>
                        </div>
                      ))}
                    </div>
                  )}
                </Field>
              </>
            )}

            {draft.errors.length > 0 && (
              <Callout tone="warn" title={`${draft.errors.length} thing${draft.errors.length === 1 ? '' : 's'} to check`}>
                <ul className="launcher__errors" data-testid="fleet-errors">
                  {draft.errors.slice(0, 6).map((e, i) => (
                    <li key={i}>{e}</li>
                  ))}
                  {draft.errors.length > 6 && <li>…and {draft.errors.length - 6} more</li>}
                </ul>
              </Callout>
            )}

            <div className="preview" data-testid="fleet-preview">
              <div className="preview__head">
                <strong>Preview</strong>
                <span className="muted small">
                  {draft.tasks.length === 0 ? 'Nothing to launch yet' : `${draft.tasks.length} agent${draft.tasks.length === 1 ? '' : 's'}, ${Math.min(concurrency, draft.tasks.length)} at a time`}
                </span>
              </div>
              {draft.tasks.length > 0 && (
                <div className="preview__list">
                  {draft.tasks.slice(0, 200).map((t, i) => {
                    const e = envFor(i);
                    return (
                      <div key={i} className="preview__row" data-testid="fleet-preview-row">
                        <span className="preview__n mp-num">{i + 1}</span>
                        <span className="preview__text">
                          <span className="preview__label truncate">{t.label}</span>
                          <span className="preview__prompt truncate" title={t.prompt}>
                            {t.prompt}
                          </span>
                        </span>
                        <Tooltip content={mode === 'targets' ? 'The place this agent works in' : 'Change where this one agent works'}>
                          <button type="button" className="cchip" data-tone={e ? (overrides[i] ? 'accent' : undefined) : 'warn'} disabled={mode === 'targets'} onClick={() => setPicker(i)}>
                            {e ? envIcon(e, 13) : null}
                            <span className="truncate">{e ? label(e) : 'Choose a place'}</span>
                          </button>
                        </Tooltip>
                      </div>
                    );
                  })}
                  {draft.tasks.length > 200 && <div className="muted tiny" style={{ padding: 8 }}>…{draft.tasks.length - 200} more</div>}
                </div>
              )}
            </div>
          </div>

          <aside className="launcher__side">
            <div className="launcher__card stack stack--loose">
              <Field label="Fleet name" optional htmlFor="fleet-name">
                <Input id="fleet-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Dependency bump" data-testid="fleet-name" />
              </Field>
              {mode !== 'targets' && (
                <Field label="Where they work" hint="Each row in the preview can use a different place.">
                  <button type="button" className="listrow" onClick={() => setPicker('default')} data-testid="fleet-env">
                    <span className="muted">{env ? envIcon(env, 16) : <FolderPlus size={16} />}</span>
                    <span className={`grow truncate ${env ? 'mono small' : 'muted'}`}>{env ? label(env) : 'Choose a folder, host or project'}</span>
                  </button>
                </Field>
              )}
              {serverCapable && (
                <div data-testid="fleet-run-on-server" data-on={onServer}>
                  <Switch
                    checked={runOnServer}
                    onChange={setRunOnServer}
                    label="Run on the server"
                    description="The server runs the agents in the project's sandbox and keeps going when this app is closed. Off: the agents run in this app and only their tools act on the server."
                  />
                </div>
              )}
              <div data-testid="fleet-concurrency">
                <Slider label="Agents at a time" value={concurrency} onChange={setConcurrency} min={1} max={MAX_FLEET_CONCURRENCY} format={(v) => String(v)} />
                <p className="muted tiny" style={{ marginTop: 4 }}>
                  More than the server has free slots just waits in its queue.
                </p>
              </div>
              <Field label="Model">
                <Select value={model} onChange={setModel} options={(models.some((m) => m.id === model) ? models : [...models, { id: model, label: model }]).map((m) => ({ value: m.id, label: m.label === m.id ? m.id : `${m.label} · ${m.id}` }))} data-testid="fleet-model" />
              </Field>
              <Field label="Permission mode" hint={PERMISSION_MODES.find((m) => m.id === pmode)?.short}>
                <div className="launcher__modes">
                  {PERMISSION_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="launcher__mode"
                      data-on={pmode === m.id}
                      data-tone={m.id === 'bypass' ? 'danger' : m.id === 'auto' ? 'ok' : 'accent'}
                      onClick={() => (m.id === 'bypass' && pmode !== 'bypass' ? setConfirmBypass(true) : setPmode(m.id))}
                      data-testid={`fleet-pmode-${m.id}`}
                    >
                      {MODE_ICONS[m.id](15)}
                      {m.label}
                    </button>
                  ))}
                </div>
              </Field>
              {pmode === 'ask' && <p className="muted tiny">In Ask mode every agent stops for approval. Their requests collect in the approvals inbox, where you can answer them by pattern.</p>}
              <Button variant="gold" size="lg" block icon={<Rocket size={18} />} disabled={!canLaunch} loading={launching} onClick={() => void launch()} data-testid="fleet-launch">
                Launch {draft.tasks.length > 0 ? `${draft.tasks.length} agent${draft.tasks.length === 1 ? '' : 's'}` : 'fleet'}
              </Button>
              {draft.tasks.length > 0 && missingEnv && <p className="tiny" style={{ color: 'var(--mp-warn)' }}>Choose where the agents work.</p>}
            </div>
          </aside>
        </div>
      </div>

      <EnvPicker
        open={picker !== null}
        onClose={() => setPicker(null)}
        value={picker === 'default' ? env : typeof picker === 'number' ? envFor(picker) : null}
        title={picker === 'target' ? 'Add a place' : typeof picker === 'number' ? 'Where this agent works' : 'Where the agents work'}
        onPick={(e) => {
          if (picker === 'default') setEnv(e);
          else if (picker === 'target') setTargets((cur) => [...cur, e]);
          else if (typeof picker === 'number') setOverrides((cur) => ({ ...cur, [picker]: e }));
        }}
      />
      <BypassConfirm
        open={confirmBypass}
        onClose={() => setConfirmBypass(false)}
        subject="every agent of this fleet"
        onConfirm={() => {
          setConfirmBypass(false);
          setBypassOk(true);
          setPmode('bypass');
        }}
      />
    </div>
  );
}

/* ------------------------------------------------------------ agent drawer */

function AgentDrawer({ fleet, taskId, onClose }: { fleet: FleetInfo; taskId: string | null; onClose: () => void }) {
  const settings = useSettings();
  const home = useApp((s) => s.app?.homeDir ?? '');
  const agent = useApp((s) => (taskId ? s.fleetAgents[fleet.id]?.[taskId] : undefined));
  const transcript = useApp((s) => (taskId ? s.fleetTranscripts[fleetKey(fleet.id, taskId)] : undefined));
  const openFleetAgent = useApp((s) => s.openFleetAgent);
  const fail = useApp((s) => s.fail);
  const wrap = useWrap();
  const [steer, setSteer] = useState('');
  const [result, setResult] = useState<FleetResult | null>(null);
  const task = fleet.tasks.find((t) => t.id === taskId) ?? null;
  const state: CardState = agent?.state ?? 'queued';
  const live = state === 'running' || state === 'waiting-permission';
  const t = transcript ?? emptyTranscript();
  const scroll = useStickToBottom<HTMLDivElement>(t);

  useEffect(() => {
    if (taskId) void openFleetAgent(fleet.id, taskId);
  }, [fleet.id, taskId, openFleetAgent]);

  useEffect(() => {
    setResult(null);
    if (!taskId || live || state === 'queued') return;
    let on = true;
    call('fleet.get', { fleetId: fleet.id }).then(
      (d) => on && setResult(d.results[taskId] ?? null),
      () => {},
    );
    return () => {
      on = false;
    };
  }, [fleet.id, taskId, live, state]);

  const onPermission = useCallback(
    (requestId: string, answer: PermissionAnswer) => {
      if (taskId) void call('approvals.resolve', { keys: [`f:${fleet.id}:${taskId}:${requestId}`], response: answer }).catch((err) => fail(err));
    },
    [fleet.id, taskId, fail],
  );
  const onAnswer = useCallback(
    (requestId: string, answer: string | string[], cancelled?: boolean) => {
      if (taskId) void call('fleet.answer', { fleetId: fleet.id, taskId, requestId, answer, cancelled }).catch((err) => fail(err));
    },
    [fleet.id, taskId, fail],
  );
  const sendSteer = async () => {
    const text = steer.trim();
    if (!text || !taskId) return;
    const ok = await wrap(() => call('fleet.steer', { fleetId: fleet.id, taskId, text }));
    if (ok) setSteer('');
    else if (ok === false) fail(new Error('The agent is not running any more.'), 'Could not send');
  };

  const meta = STATE_META[state];
  const cwd = task && task.env.kind !== 'project' ? task.env.cwd : undefined;
  return (
    <Drawer
      open={taskId !== null}
      onClose={onClose}
      width={720}
      title={
        <span className="row" style={{ minWidth: 0 }}>
          <span className="fcard__state" data-tone={meta.tone}>
            {stateIcon(state)}
          </span>
          <span className="truncate">{task?.label ?? 'Agent'}</span>
          <Badge tone={meta.tone === 'accent' ? 'accent' : meta.tone} size="sm">
            {meta.label}
          </Badge>
        </span>
      }
      footer={
        <div className="stack stack--tight" style={{ width: '100%' }}>
          {live && (
            <div className="row">
              <Input className="grow" value={steer} onChange={(e) => setSteer(e.target.value)} placeholder="Steer this agent while it works…" onKeyDown={(e) => e.key === 'Enter' && void sendSteer()} data-testid="fleet-steer-input" />
              <Button variant="primary" icon={<Send size={15} />} disabled={!steer.trim()} onClick={() => void sendSteer()} data-testid="fleet-steer-send">
                Send
              </Button>
            </div>
          )}
          <div className="row row--end">
            {(live || state === 'queued') && (
              <Button variant="danger" size="sm" icon={<Square size={13} />} onClick={() => taskId && void wrap(() => call('fleet.cancel', { fleetId: fleet.id, taskId }))} data-testid="fleet-agent-cancel">
                Cancel this agent
              </Button>
            )}
            {(state === 'failed' || state === 'cancelled' || state === 'done') && (
              <Button
                size="sm"
                icon={<RotateCcw size={14} />}
                onClick={() => {
                  if (!taskId) return;
                  useApp.setState((s) => {
                    const ft = { ...s.fleetTranscripts };
                    delete ft[fleetKey(fleet.id, taskId)];
                    return { fleetTranscripts: ft };
                  });
                  void wrap(() => call('fleet.retry', { fleetId: fleet.id, taskIds: [taskId] })).then(() => setTimeout(() => void openFleetAgent(fleet.id, taskId), 600));
                }}
                data-testid="fleet-agent-retry"
              >
                Run again
              </Button>
            )}
          </div>
        </div>
      }
    >
      {task && (
        <div className="fdrawer" data-testid="fleet-agent-drawer" data-state={state}>
          <div className="fdrawer__meta">
            <div className="row small muted" style={{ minWidth: 0 }}>
              {envIcon(task.env, 14)}
              <span className="mono truncate">{envLabel(task.env, settings, home)}</span>
            </div>
            <div className="fdrawer__prompt selectable">{task.prompt}</div>
            {!fleet.remote && (
              <div className="fctl-panel" data-testid="fleet-agent-controls">
                <div className="fctl-panel__row">
                  <span className="fctl-panel__label">
                    <ShieldAlert size={14} /> Permission mode
                  </span>
                  <ModeSwitch fleet={fleet} taskId={task.id} />
                </div>
                <div className="fctl-panel__row">
                  <span className="fctl-panel__label">
                    <Gauge size={14} /> Priority
                  </span>
                  <PrioritySwitch fleet={fleet} taskId={task.id} />
                </div>
                <span className="fctl-panel__hint">
                  A running agent switches mode before its next tool call. Higher priority starts sooner while it waits for a free slot; both are kept when you run it again.
                </span>
              </div>
            )}
            {agent && (
              <div className="row row--wrap tiny muted mp-num">
                <span>{agent.turns} turn{agent.turns === 1 ? '' : 's'}</span>
                <span>· {agent.toolCalls} tool call{agent.toolCalls === 1 ? '' : 's'}</span>
                <span>· {formatTokens(agent.usage.totalTokens)} tokens</span>
                {result && result.attempt > 1 && <span>· attempt {result.attempt}</span>}
              </div>
            )}
          </div>
          {(agent?.error || result?.error) && (
            <Callout tone="danger" title="This agent stopped with an error">
              <span className="selectable">{agent?.error ?? result?.error}</span>
            </Callout>
          )}
          <div className="fdrawer__scroll" ref={scroll.ref}>
            {!transcript ? (
              <div className="center" style={{ height: 160 }}>
                <Spinner />
              </div>
            ) : (
              <FileLinksProvider sessionId={fleetLinkScope(fleet.id, task.id)} transcript={t}>
                <TranscriptView
                  transcript={t}
                  onPermission={onPermission}
                  onAnswer={onAnswer}
                  cwd={cwd}
                  readOnly={!live}
                  empty={<p className="muted small" style={{ padding: 24, textAlign: 'center' }}>{state === 'queued' ? 'Waiting for a free slot. The transcript appears when the agent starts.' : 'No transcript was recorded for this agent.'}</p>}
                />
              </FileLinksProvider>
            )}
            {result?.text && !live && t.items.length === 0 && (
              <div className="fdrawer__result">
                <div className="mp-eyebrow">Result</div>
                <div className="selectable">
                  <Markdown source={result.text} relativeLinks={false} />
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </Drawer>
  );
}

/* ------------------------------------------------------------------- board */

function placeholderAgent(task: FleetInfo['tasks'][number], index: number): PoolAgentSnapshot {
  return {
    id: task.id,
    label: task.label,
    group: '',
    priority: 0,
    state: 'queued',
    queuePosition: index + 1,
    agentId: null,
    agentStatus: null,
    activity: 'Queued',
    turns: 0,
    toolCalls: 0,
    toolErrors: 0,
    activeSubagents: 0,
    lastText: '',
    todos: [],
    usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, requests: 0 },
    contextTokens: 0,
    contextWindow: 0,
    llmQueuePosition: null,
    pendingPermissions: [],
    pendingQuestion: null,
    enqueuedAt: 0,
    startedAt: null,
    finishedAt: null,
    error: null,
    resultPreview: null,
    meta: {},
  };
}

function AgentCard({ agent, envText, env, now, onOpen, chips }: { agent: PoolAgentSnapshot; envText: string; env: EnvSpec; now: number; onOpen: () => void; chips?: ReactNode }) {
  const meta = STATE_META[agent.state];
  const elapsed = agent.startedAt ? (agent.finishedAt ?? now) - agent.startedAt : 0;
  const waiting = agent.pendingPermissions.length + (agent.pendingQuestion ? 1 : 0);
  let line = agent.activity;
  if (agent.state === 'queued') line = agent.queuePosition ? `Waiting for a free agent slot · position ${agent.queuePosition}` : 'Queued';
  else if (agent.llmQueuePosition && agent.state === 'running') line = 'Waiting for the model';
  else if (agent.state === 'done') line = agent.resultPreview || agent.lastText || 'Finished';
  else if (agent.state === 'failed') line = agent.error || 'Failed';
  else if (agent.state === 'cancelled') line = agent.activity && !/^(Thinking|Queued)/.test(agent.activity) ? agent.activity : 'Cancelled';
  const doneTodos = agent.todos.filter((t) => t.status === 'completed').length;
  return (
    <motion.button
      type="button"
      layout
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ type: 'spring', stiffness: 380, damping: 32 }}
      className="fcard"
      data-state={agent.state}
      data-task-id={agent.id}
      data-testid="fleet-card"
      onClick={onOpen}
    >
      <div className="fcard__top">
        <span className="fcard__state" data-tone={meta.tone}>
          {stateIcon(agent.state)}
        </span>
        <span className="fcard__label truncate">{agent.label}</span>
        {chips}
        {waiting > 0 ? (
          <Badge tone="gold" size="sm" dot pulse>
            {agent.pendingQuestion && !agent.pendingPermissions.length ? 'Question' : 'Approve'}
          </Badge>
        ) : (
          <span className="fcard__statetext" data-tone={meta.tone}>
            {meta.label}
          </span>
        )}
      </div>
      <div className="fcard__activity" title={line}>
        {line}
      </div>
      {agent.llmQueuePosition && agent.state === 'running' ? (
        <div className="fcard__queue">
          <Hourglass size={12} /> Model queue · position {agent.llmQueuePosition}
        </div>
      ) : null}
      {agent.todos.length > 0 && (
        <div className="fcard__todos" title={`${doneTodos} of ${agent.todos.length} tasks done`}>
          <span style={{ width: `${(doneTodos / agent.todos.length) * 100}%` }} />
        </div>
      )}
      <div className="fcard__foot mp-num">
        <span className="fcard__env truncate" title={envText}>
          {envIcon(env, 12)} <span className="truncate">{envText}</span>
        </span>
        <span title="Turns">
          <Repeat size={11} /> {agent.turns}
        </span>
        <span title="Tokens">
          <Coins size={11} /> {formatTokens(agent.usage.totalTokens)}
        </span>
        <span title="Elapsed">
          <Clock size={11} /> {elapsed > 0 ? formatDuration(elapsed) : '–'}
        </span>
      </div>
    </motion.button>
  );
}

type Filter = 'all' | 'active' | 'waiting' | 'done' | 'failed';

function Board({ fleet, onRemoved }: { fleet: FleetInfo; onRemoved: () => void }) {
  const settings = useSettings();
  const home = useApp((s) => s.app?.homeDir ?? '');
  const agentsMap = useApp((s) => s.fleetAgents[fleet.id]);
  const samples = useApp((s) => s.fleetSamples[fleet.id]);
  const approvals = useApp((s) => s.approvals.filter((a) => a.fleetId === fleet.id).length);
  const setApprovalsOpen = useApp((s) => s.setApprovalsOpen);
  const toast = useApp((s) => s.toast);
  const wrap = useWrap();
  const [filter, setFilter] = useState<Filter>('all');
  const [openTask, setOpenTask] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const running = fleet.state === 'running';
  const now = useNow(1000, running);

  useEffect(() => setOpenTask(null), [fleet.id]);

  const agents = useMemo(() => fleet.tasks.map((t, i) => agentsMap?.[t.id] ?? placeholderAgent(t, i)), [fleet.tasks, agentsMap]);
  const counts = useMemo(() => {
    const c = { queued: 0, running: 0, 'waiting-permission': 0, done: 0, failed: 0, cancelled: 0 } as Record<CardState, number>;
    for (const a of agents) c[a.state]++;
    return c;
  }, [agents]);
  const shown = agents.filter((a) =>
    filter === 'all' ? true : filter === 'active' ? a.state === 'running' || a.state === 'queued' : filter === 'waiting' ? a.state === 'waiting-permission' || !!a.pendingQuestion : filter === 'done' ? a.state === 'done' : a.state === 'failed' || a.state === 'cancelled',
  );
  const tokens = agents.reduce((n, a) => n + a.usage.totalTokens, 0);
  const total = fleet.tasks.length;
  const finished = counts.done + counts.failed + counts.cancelled;
  const elapsed = (fleet.finishedAt ?? now) - fleet.createdAt;
  const retryable = counts.failed + counts.cancelled;

  const chart = useMemo(() => {
    const list = samples ?? [];
    return { times: list.map((s) => s.t), tps: list.map((s) => s.tps), running: list.map((s) => s.running) };
  }, [samples]);
  const lastTps = chart.tps.length ? chart.tps[chart.tps.length - 1]! : 0;
  const peak = chart.tps.reduce((m, v) => Math.max(m, v), 0);

  const doExport = async (format: 'md' | 'json') => {
    const res = await wrap(() => call('fleet.export', { fleetId: fleet.id, format }), 'Could not export');
    if (res?.path) toast('ok', 'Results exported', res.path);
  };

  const pct = (n: number) => `${total ? (n / total) * 100 : 0}%`;

  return (
    <div className="page" data-testid="fleet-board-page">
      <div className="page__inner fboard">
        <header className="fboard__head">
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="row">
              <h1 className="truncate" title={fleet.name}>
                {fleet.name}
              </h1>
              <Badge tone={running ? 'accent' : fleet.state === 'done' ? (counts.failed ? 'warn' : 'ok') : 'neutral'} dot pulse={running}>
                {running ? 'Running' : fleet.state === 'done' ? (counts.failed ? 'Finished with failures' : 'Finished') : 'Stopped'}
              </Badge>
              {fleet.permissionMode === 'bypass' && (
                <Badge tone="danger" size="sm">
                  Don't ask
                </Badge>
              )}
            </div>
            <p className="muted small">
              {fleet.remote ? 'Runs on the server · ' : ''}
              {modelLabel(fleet.model)} · {modeLabel(fleet.permissionMode)} mode · started {formatRelativeTime(fleet.createdAt, Math.max(now, fleet.createdAt))}
            </p>
          </div>
          <div className="row row--wrap row--end">
            {approvals > 0 && (
              <Button variant="gold" icon={<Bell size={15} />} onClick={() => setApprovalsOpen(true)} data-testid="fleet-approvals">
                {approvals} approval{approvals === 1 ? '' : 's'}
              </Button>
            )}
            {running && (
              <Button variant="danger" icon={<Ban size={15} />} onClick={() => setCancelling(true)} data-testid="fleet-cancel-all">
                Cancel all
              </Button>
            )}
            {retryable > 0 && (
              <Button icon={<RotateCcw size={15} />} onClick={() => void wrap(() => call('fleet.retry', { fleetId: fleet.id })).then((n) => n && toast('info', `Running ${n} agent${n === 1 ? '' : 's'} again`))} data-testid="fleet-retry">
                Retry failed · {retryable}
              </Button>
            )}
            <Button icon={<Download size={15} />} onClick={() => void doExport('md')} data-testid="fleet-export-md">
              Markdown
            </Button>
            <Button icon={<FileJson size={15} />} onClick={() => void doExport('json')} data-testid="fleet-export-json">
              JSON
            </Button>
            <IconButton label="Remove this fleet" onClick={() => setRemoving(true)} data-testid="fleet-remove">
              <Trash2 size={16} />
            </IconButton>
          </div>
        </header>

        <div className="fboard__summary">
          <div className="fstats" data-testid="fleet-stats" data-done={counts.done} data-failed={counts.failed} data-cancelled={counts.cancelled} data-total={total} data-state={fleet.state}>
            <div className="fstats__nums">
              <div className="fstat" data-tone="ok">
                <span className="fstat__v mp-num">{counts.done}</span>
                <span className="fstat__l">done</span>
              </div>
              <div className="fstat" data-tone="accent">
                <span className="fstat__v mp-num">{counts.running}</span>
                <span className="fstat__l">running</span>
              </div>
              <div className="fstat" data-tone="warn">
                <span className="fstat__v mp-num">{counts['waiting-permission']}</span>
                <span className="fstat__l">need approval</span>
              </div>
              <div className="fstat">
                <span className="fstat__v mp-num">{counts.queued}</span>
                <span className="fstat__l">queued</span>
              </div>
              <div className="fstat" data-tone="danger">
                <span className="fstat__v mp-num">{counts.failed}</span>
                <span className="fstat__l">failed</span>
              </div>
              {counts.cancelled > 0 && (
                <div className="fstat">
                  <span className="fstat__v mp-num">{counts.cancelled}</span>
                  <span className="fstat__l">cancelled</span>
                </div>
              )}
            </div>
            <div className="fbar" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={finished} aria-label="Fleet progress">
              <span data-tone="ok" style={{ width: pct(counts.done) }} />
              <span data-tone="danger" style={{ width: pct(counts.failed) }} />
              <span data-tone="idle" style={{ width: pct(counts.cancelled) }} />
              <span data-tone="warn" style={{ width: pct(counts['waiting-permission']) }} />
              <span data-tone="accent" data-live={running || undefined} style={{ width: pct(counts.running) }} />
            </div>
            <div className="fstats__foot mp-num">
              <span>
                <strong>{finished}</strong> of {total} finished
              </span>
              <span>
                <Coins size={12} /> {formatTokens(tokens)} tokens
              </span>
              <span>
                <Clock size={12} /> {formatDuration(Math.max(0, elapsed))}
              </span>
            </div>
            <div className="fstats__conc" data-testid="fleet-concurrency-live">
              <Slider label="Agents at a time" value={fleet.concurrency} min={1} max={MAX_FLEET_CONCURRENCY} format={(v) => String(v)} disabled={!running || !!fleet.remote} onChange={(v) => void wrap(() => call('fleet.setConcurrency', { fleetId: fleet.id, concurrency: v }))} />
            </div>
            {!fleet.remote && (
              <div className="fctl-panel__row" style={{ marginTop: 8 }}>
                <span className="fctl-panel__label" title="Changes every agent of this fleet, running or queued, and every retry. Open an agent to change only that one.">
                  <SlidersHorizontal size={14} /> Mode for all agents
                </span>
                <ModeSwitch fleet={fleet} />
              </div>
            )}
          </div>
          <div className="fchart" data-testid="fleet-chart" data-samples={chart.times.length}>
            <div className="fchart__head">
              <span className="mp-eyebrow">Throughput</span>
              <span className="fchart__now mp-num">
                <strong>{(running ? lastTps : 0).toFixed(lastTps < 10 ? 1 : 0)}</strong> tok/s
                <span className="muted"> · peak {peak.toFixed(0)}</span>
              </span>
            </div>
            {chart.times.length >= 2 ? (
              <TimeSeries
                times={chart.times}
                series={[{ id: 'tps', label: 'Tokens per second', color: 'var(--mp-gold)', data: chart.tps }]}
                version={chart.times.length}
                mode="area"
                height={132}
                yMin={0}
                yFloor={10}
                smooth
                live={running}
                windowMs={Math.max(30_000, Math.min(300_000, elapsed + 3_000))}
                yFormat={(v) => v.toFixed(0)}
                unit="tok/s"
                ariaLabel="Output tokens per second across the fleet"
              />
            ) : (
              <div className="fchart__empty muted small">{running ? 'Collecting samples…' : 'No throughput was recorded.'}</div>
            )}
          </div>
        </div>

        <div className="row row--between row--wrap">
          <Segmented<Filter>
            size="sm"
            value={filter}
            onChange={setFilter}
            aria-label="Filter agents"
            options={[
              { value: 'all', label: `All ${total}` },
              { value: 'active', label: `Active ${counts.running + counts.queued}` },
              { value: 'waiting', label: `Waiting ${counts['waiting-permission']}` },
              { value: 'done', label: `Done ${counts.done}` },
              { value: 'failed', label: `Failed ${counts.failed + counts.cancelled}` },
            ]}
          />
          <span className="muted tiny">Click a card to watch, steer or approve that agent.</span>
        </div>

        <div className="fgrid" data-testid="fleet-board">
          <AnimatePresence mode="popLayout" initial={false}>
            {shown.map((a) => {
              const task = fleet.tasks.find((t) => t.id === a.id)!;
              return <AgentCard key={a.id} agent={a} env={task.env} envText={envLabel(task.env, settings, home)} now={now} onOpen={() => setOpenTask(a.id)} chips={<TaskChips fleet={fleet} taskId={a.id} />} />;
            })}
          </AnimatePresence>
          {shown.length === 0 && <div className="fgrid__empty muted small">No agent is in this state.</div>}
        </div>
      </div>

      <AgentDrawer fleet={fleet} taskId={openTask} onClose={() => setOpenTask(null)} />
      <ConfirmDialog
        open={cancelling}
        onClose={() => setCancelling(false)}
        title="Cancel every agent?"
        description={`${counts.running + counts['waiting-permission']} running and ${counts.queued} queued agents stop now. What they already changed stays as it is; you can retry them afterwards.`}
        confirmLabel="Cancel all"
        danger
        onConfirm={() => {
          setCancelling(false);
          void wrap(() => call('fleet.cancel', { fleetId: fleet.id }));
        }}
      />
      <ConfirmDialog
        open={removing}
        onClose={() => setRemoving(false)}
        title="Remove this fleet?"
        description={`"${fleet.name}", its transcripts and results are deleted from this computer.${running ? ' Running agents are cancelled first.' : ''} Files the agents changed stay as they are.`}
        confirmLabel="Remove"
        danger
        onConfirm={() => {
          setRemoving(false);
          void wrap(() => call('fleet.remove', { fleetId: fleet.id })).then(onRemoved);
        }}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ screen */

export default function FleetScreen() {
  const fleets = useApp((s) => s.fleets);
  const activeId = useApp((s) => s.activeFleetId);
  const setActiveFleet = useApp((s) => s.setActiveFleet);
  const routeArg = useApp((s) => s.routeArg);
  const hasAgents = useApp((s) => (s.activeFleetId ? !!s.fleetAgents[s.activeFleetId] : false));
  const [creating, setCreating] = useState(routeArg === 'new');
  const now = useNow(30_000);

  const list = useMemo(() => Object.values(fleets).sort((a, b) => b.createdAt - a.createdAt), [fleets]);
  const active = activeId ? (fleets[activeId] ?? null) : null;

  useEffect(() => {
    if (routeArg === 'new') {
      setCreating(true);
      useApp.setState({ routeArg: null });
    }
  }, [routeArg]);

  // Restore the last fleet (or pick the newest) and make sure its cards are loaded.
  useEffect(() => {
    if (creating) return;
    if (!active && list[0]) setActiveFleet(list[0].id);
    else if (active && !hasAgents) setActiveFleet(active.id);
  }, [creating, active, hasAgents, list, setActiveFleet]);

  if (list.length === 0 && !creating) {
    return (
      <div className="page">
        <div className="page__inner">
          <PageHeader icon={<LayoutGrid size={22} />} title="Fleet" description="Run many agents at once: a list of prompts, one template over many inputs, or the same task in many folders and hosts." />
          <EmptyState
            illustration={<EmptyFleet />}
            artWidth={260}
            title="No fleets yet"
            description="Launch a batch of agents and watch every one of them on a live board. Approvals from the whole fleet arrive in one inbox."
            action={
              <Button variant="gold" size="lg" icon={<Rocket size={18} />} onClick={() => setCreating(true)} data-testid="fleet-new">
                Launch a fleet
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="fleet">
      <aside className="fleet__side">
        <div className="fleet__sidetop">
          <Button variant="primary" block icon={<Plus size={16} />} onClick={() => setCreating(true)} data-testid="fleet-new">
            New fleet
          </Button>
        </div>
        <div className="fleet__list">
          {list.map((f) => {
            const s = f.stats;
            const total = f.tasks.length;
            const fin = s.done + s.failed + s.cancelled;
            const live = f.state === 'running';
            return (
              <button key={f.id} type="button" className="flist" data-active={!creating && f.id === activeId} onClick={() => (setCreating(false), setActiveFleet(f.id))} data-testid="fleet-list-item" data-fleet-id={f.id} data-state={f.state}>
                <span className="flist__icon" data-state={live ? 'running' : s.failed ? 'failed' : f.state}>
                  {live ? <Play size={13} fill="currentColor" /> : s.failed ? <AlertTriangle size={13} /> : f.state === 'done' ? <Check size={13} strokeWidth={3} /> : <CircleSlash size={13} />}
                </span>
                <span className="flist__text">
                  <span className="flist__name truncate">{f.name}</span>
                  <span className="flist__sub truncate mp-num">
                    {live ? `${fin}/${total} finished · ${s.running} running${s.waitingPermission ? ` · ${s.waitingPermission} waiting` : ''}` : `${s.done}/${total} done${s.failed ? ` · ${s.failed} failed` : ''} · ${formatRelativeTime(f.createdAt, Math.max(now, f.createdAt))}`}
                  </span>
                  <span className="flist__bar">
                    <span data-tone="ok" style={{ width: `${total ? (s.done / total) * 100 : 0}%` }} />
                    <span data-tone="danger" style={{ width: `${total ? (s.failed / total) * 100 : 0}%` }} />
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </aside>
      <section className="fleet__main">
        {creating ? (
          <Launcher
            onCancel={list.length ? () => setCreating(false) : undefined}
            onLaunched={(f) => {
              // The board needs the fleet in the store before it becomes the active one.
              useApp.setState((st) => ({ fleets: { ...st.fleets, [f.id]: st.fleets[f.id] ?? f } }));
              setCreating(false);
              setActiveFleet(f.id);
            }}
          />
        ) : active ? (
          <Board key={active.id} fleet={active} onRemoved={() => setActiveFleet(null)} />
        ) : (
          <div className="center">
            <Spinner />
          </div>
        )}
      </section>
    </div>
  );
}
