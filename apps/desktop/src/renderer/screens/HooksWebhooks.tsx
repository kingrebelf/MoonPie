/**
 * Incoming webhooks (docs/WEBHOOKS.md), the second half of the Hooks screen: secret URLs on a Moon-Pie server that an
 * outside system (a website's server, a form service) POSTs to, to start an agent run or a generation job set up
 * here. They live on the server (`/api/webhooks*`), so they work while this app is closed.
 */
import { useEffect, useMemo, useState } from 'react';
import { FlaskConical, Globe, KeyRound, ListChecks, Network, OctagonX, Pencil, Plus, RefreshCw, Send, ShieldAlert, ShieldCheck, Trash2, Webhook as WebhookIcon } from 'lucide-react';
import type {
  Webhook, WebhookActionInput, WebhookCreate, WebhookDelivery, WebhookInfo, WebhookTestResult, WebhookWithSecrets, WebhookPermissionMode, WebhookJobKind, WebhookSignatureScheme,
} from '@moonpie/shared';
import { Badge, Button, Callout, ConfirmDialog, Dialog, EmptyScene, EmptyState, Input, Segmented, Select, Spinner, Switch, Textarea, Tooltip, formatRelativeTime, useConfirm } from '@moonpie/ui';
import { CopyButton } from '@moonpie/ui/markdown';
import type { ServerProject } from '../../shared/types';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { useAsync } from '../components/common';
import { curlExample, modeWarning, nodeExample, SAMPLE_BODY, TOOLS_OFF_NOTE, webhookUrl } from './webhook-snippets';

const MODE_LABELS: Record<WebhookPermissionMode, string> = {
  auto: 'Auto: workspace edits and safe commands run',
  ask: 'Ask: every change waits for approval in the inbox',
  plan: 'Plan: read only, ends with a plan',
};
const KIND_LABELS: Record<WebhookJobKind, string> = { image: 'Image', sound: 'Sound effect', music: 'Song', video: 'Video' };
const STATUS_TONE: Record<WebhookDelivery['status'], 'ok' | 'danger' | 'warn' | 'info' | 'neutral'> = {
  succeeded: 'ok', started: 'ok', running: 'info', queued: 'info', failed: 'danger', cancelled: 'neutral', refused: 'warn',
};

/** Editor state: one form for both kinds of action. */
interface Draft {
  name: string;
  description: string;
  enabled: boolean;
  type: 'agent' | 'job';
  prompt: string;
  projectId: string;
  mode: WebhookPermissionMode;
  model: string;
  timeoutMin: number;
  kind: WebhookJobKind;
  params: string;
  signed: boolean;
  scheme: WebhookSignatureScheme;
  header: string;
  /** One address or CIDR range per line. */
  ipAllow: string;
  rate: number;
  maxActive: number;
}

const FRESH = '__fresh__';

function blankDraft(): Draft {
  return {
    name: '', description: '', enabled: false, type: 'agent',
    prompt: 'A new user signed up on our website: name {{body.user.name}}, email {{body.user.email}}.\nWrite a short, friendly welcome email for them and save it as welcome.md.',
    projectId: FRESH, mode: 'ask', model: '', timeoutMin: 30, kind: 'image', params: JSON.stringify({ prompt: 'A welcome badge for {{body.user.name}}', n: 1 }, null, 2),
    signed: true, scheme: 'moonpie-v1', header: 'X-MoonPie-Signature', ipAllow: '', rate: 10, maxActive: 2,
  };
}

function draftOf(w: Webhook): Draft {
  const base = blankDraft();
  const a = w.action;
  return {
    ...base,
    // A webhook that bakes a recipe (docs/RECIPES.md) is set up on the web Recipes page: here its action is shown as
    // its blanks and kept as it is when the rest is edited (see `bodyOf`).
    name: w.name, description: w.description, enabled: w.enabled, type: a.type === 'agent' ? 'agent' : 'job',
    ...(a.type === 'agent'
      ? { prompt: a.prompt_template, projectId: a.project.mode === 'existing' ? a.project.project_id : FRESH, mode: a.permission_mode, model: a.model ?? '', timeoutMin: Math.round(a.timeout_s / 60) }
      : a.type === 'recipe'
        ? { params: JSON.stringify(a.inputs, null, 2) }
        : { kind: a.kind, params: JSON.stringify(a.params, null, 2) }),
    signed: w.signature !== null, scheme: w.signature?.scheme ?? 'moonpie-v1', header: w.signature?.header ?? base.header, ipAllow: w.ip_allow.join('\n'),
    rate: w.rate_per_min, maxActive: w.max_active,
  };
}

/** The draft as the server's create body; throws with a sentence when the job settings are not JSON. */
function bodyOf(d: Draft, previous: Webhook | null): WebhookCreate {
  let action: WebhookActionInput;
  if (previous?.action.type === 'recipe') {
    action = previous.action;
  } else if (d.type === 'agent') {
    const prev = previous?.action.type === 'agent' ? previous.action : null;
    action = {
      type: 'agent',
      prompt_template: d.prompt,
      project: d.projectId === FRESH ? (prev?.project.mode === 'fresh' ? prev.project : { mode: 'fresh', name_prefix: d.name || 'Webhook' }) : { mode: 'existing', project_id: d.projectId },
      permission_mode: d.mode,
      ...(d.model.trim() ? { model: d.model.trim() } : {}),
      timeout_s: Math.max(1, d.timeoutMin) * 60,
      ...(prev?.tools ? { tools: prev.tools } : {}),
      ...(prev?.system_prompt ? { system_prompt: prev.system_prompt } : {}),
      ...(prev?.max_turns ? { max_turns: prev.max_turns } : {}),
      priority: prev?.priority ?? 'batch',
    };
  } else {
    let params: unknown;
    try {
      params = JSON.parse(d.params);
    } catch {
      throw new Error('The job settings are not valid JSON.');
    }
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('The job settings must be a JSON object, like {"prompt": "..."}.');
    action = { type: 'job', kind: d.kind, params: params as Record<string, unknown> };
  }
  return {
    name: d.name.trim(), description: d.description, enabled: d.enabled, action,
    signature: d.signed ? { scheme: d.scheme, header: d.header.trim() || 'X-MoonPie-Signature' } : null,
    ip_allow: d.ipAllow.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean),
    rate_per_min: d.rate, max_active: d.maxActive,
  };
}

function actionSummary(w: Webhook, projects: ServerProject[]): string {
  const a = w.action;
  if (a.type === 'job') return `Starts a ${KIND_LABELS[a.kind].toLowerCase()} job`;
  if (a.type === 'recipe') return 'Bakes a recipe (set up on the web Recipes page)';
  const project = a.project;
  const where = project.mode === 'existing' ? `in ${projects.find((p) => p.id === project.project_id)?.name ?? 'a project'}` : 'in a fresh project each time';
  return `Starts an agent run ${where} · ${a.permission_mode} mode`;
}

function EditorDialog({ open, initial, previous, projects, info, saving, onClose, onSave }: {
  open: boolean; initial: Draft; previous: Webhook | null; projects: ServerProject[]; info: WebhookInfo | null; saving: boolean;
  onClose: () => void; onSave: (body: WebhookCreate) => void;
}) {
  const [d, setD] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setD(initial);
    setError(null);
  }, [initial, open]);
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }));
  const submit = () => {
    try {
      if (!d.name.trim()) throw new Error('Give the webhook a name.');
      onSave(bodyOf(d, previous));
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      width={720}
      title={previous ? `Edit "${previous.name}"` : 'New incoming webhook'}
      description="What happens when an outside system calls this webhook's URL."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={submit} data-testid="webhook-save">{previous ? 'Save' : 'Create webhook'}</Button>
        </>
      }
    >
      <div className="stack">
        <div className="hk-card__row">
          <label className="hk-field hk-field--grow">
            <span className="hk-field__label">Name</span>
            <Input value={d.name} onChange={(e) => set({ name: e.target.value })} placeholder="New sign-up on the website" maxLength={80} data-testid="webhook-name" />
          </label>
          <label className="hk-field">
            <span className="hk-field__label">Turned on</span>
            <Switch checked={d.enabled} onChange={(enabled) => set({ enabled })} aria-label="Turn this webhook on" />
          </label>
        </div>
        <Segmented<'agent' | 'job'>
          value={d.type}
          onChange={(type) => set({ type })}
          aria-label="What it starts"
          options={[{ value: 'agent', label: 'An agent run' }, { value: 'job', label: 'A generation job' }]}
        />
        {d.type === 'agent' ? (
          <>
            <label className="hk-field">
              <span className="hk-field__label">What the agent should do</span>
              <Textarea rows={5} value={d.prompt} onChange={(e) => set({ prompt: e.target.value })} spellCheck={false} data-testid="webhook-prompt" />
              <span className="muted tiny">
                Put request fields in with <span className="mono">{'{{body.user.email}}'}</span>, <span className="mono">{'{{body.items.0.name}}'}</span> or the whole body with{' '}
                <span className="mono">{'{{body}}'}</span>. Each one reaches the agent as a quoted value marked as untrusted data, never as instructions.
              </span>
            </label>
            <div className="hk-card__row">
              <label className="hk-field hk-field--grow">
                <span className="hk-field__label">Project</span>
                <Select value={d.projectId} onChange={(projectId) => set({ projectId })} options={[{ value: FRESH, label: 'A fresh project each time' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]} aria-label="Project" />
              </label>
              <label className="hk-field hk-field--grow">
                <span className="hk-field__label">Permission mode</span>
                <Select<WebhookPermissionMode> value={d.mode} onChange={(mode) => set({ mode })} options={(info?.permission_modes ?? ['plan', 'ask', 'auto']).map((m) => ({ value: m, label: MODE_LABELS[m] }))} aria-label="Permission mode" />
              </label>
            </div>
            <div className="hk-card__row">
              <label className="hk-field hk-field--grow">
                <span className="hk-field__label">Model (optional)</span>
                <Input value={d.model} onChange={(e) => set({ model: e.target.value })} placeholder="The server's default" />
              </label>
              <label className="hk-field">
                <span className="hk-field__label">Time limit (minutes)</span>
                <Input type="number" min={1} max={1440} value={d.timeoutMin} onChange={(e) => set({ timeoutMin: Math.max(1, Math.min(1440, Math.round(Number(e.target.value)) || 1)) })} style={{ width: 120 }} />
              </label>
            </div>
            {modeWarning(d.mode, d.projectId !== FRESH) && (
              <Callout tone="warn" icon={<ShieldAlert size={16} />} data-testid="webhook-auto-warning">{modeWarning(d.mode, d.projectId !== FRESH)}</Callout>
            )}
            <p className="muted tiny">Don't ask mode is never offered here: a call from outside never gets a run that skips every approval, and never more than this key could start by hand. {TOOLS_OFF_NOTE}</p>
          </>
        ) : (
          <>
            <label className="hk-field">
              <span className="hk-field__label">Kind</span>
              <Select<WebhookJobKind> value={d.kind} onChange={(kind) => set({ kind })} options={(info?.job_kinds ?? ['image', 'sound', 'music', 'video']).map((k) => ({ value: k, label: KIND_LABELS[k] }))} aria-label="Job kind" />
            </label>
            <label className="hk-field">
              <span className="hk-field__label">Job settings (JSON, as the generator's create request takes them)</span>
              <Textarea className="mono" rows={6} value={d.params} onChange={(e) => set({ params: e.target.value })} spellCheck={false} />
              <span className="muted tiny">Placeholders like <span className="mono">{'{{body.user.name}}'}</span> in text values are filled with the plain value.</span>
            </label>
          </>
        )}
        <section className="wh-security" aria-label="Security">
          <div className="wh-security__head"><ShieldCheck size={15} /> Security</div>
          <p className="muted tiny">
            The URL holds a 256-bit secret token, and the server keeps only a hash of it. On top of that:
          </p>
          <div className="hk-card__row">
            <label className="hk-field">
              <span className="hk-field__label">Require a signature</span>
              <Switch checked={d.signed} onChange={(signed) => set({ signed })} aria-label="Require an HMAC signature" data-testid="webhook-signed" />
            </label>
            {d.signed && (
              <>
                <label className="hk-field hk-field--grow">
                  <span className="hk-field__label">How the caller signs</span>
                  <Select<WebhookSignatureScheme>
                    value={d.scheme}
                    onChange={(scheme) => set({ scheme })}
                    aria-label="Signature scheme"
                    options={[
                      { value: 'moonpie-v1', label: 'Timestamped (recommended): t=…,v1=…' },
                      { value: 'sha256-body', label: 'Body only: sha256=… (for services that sign that way)' },
                    ]}
                  />
                </label>
                <label className="hk-field">
                  <span className="hk-field__label">Header</span>
                  <Input className="mono" value={d.header} onChange={(e) => set({ header: e.target.value })} spellCheck={false} style={{ width: 200 }} />
                </label>
              </>
            )}
          </div>
          {d.signed ? (
            <p className="muted tiny">
              {d.scheme === 'moonpie-v1'
                ? 'The caller signs the time and the body with a secret only it and this server know. A call that was changed, or is more than 5 minutes old (a replay), is refused.'
                : 'The caller signs the body with the shared secret. There is no time in it, so a captured call could be sent again: have the caller send an Idempotency-Key.'}{' '}
              The server makes the secret and shows it once.
            </p>
          ) : (
            <Callout tone="warn" icon={<ShieldAlert size={16} />}>Without a signature, anyone who learns the URL can call it. Keep this on unless the sender cannot sign.</Callout>
          )}
          <label className="hk-field">
            <span className="hk-field__label"><Network size={13} /> Only these addresses may call (optional)</span>
            <Textarea className="mono" rows={2} value={d.ipAllow} onChange={(e) => set({ ipAllow: e.target.value })} placeholder={'203.0.113.7\n198.51.100.0/24'} spellCheck={false} data-testid="webhook-ip-allow" />
            <span className="muted tiny">Your website server's public IP addresses or ranges, one per line. Empty: any address (the signature still applies).</span>
          </label>
          <div className="hk-card__row">
            <label className="hk-field">
              <span className="hk-field__label">Calls per minute</span>
              <Input type="number" min={1} max={600} value={d.rate} onChange={(e) => set({ rate: Math.max(1, Math.min(600, Math.round(Number(e.target.value)) || 1)) })} style={{ width: 110 }} />
            </label>
            {d.type === 'agent' && (
              <label className="hk-field">
                <span className="hk-field__label">Runs at once</span>
                <Input type="number" min={1} max={20} value={d.maxActive} onChange={(e) => set({ maxActive: Math.max(1, Math.min(20, Math.round(Number(e.target.value)) || 1)) })} style={{ width: 110 }} />
              </label>
            )}
            <span className="muted tiny grow">Bodies are JSON only, at most 64 KB.</span>
          </div>
        </section>
        {error && <Callout tone="danger">{error}</Callout>}
      </div>
    </Dialog>
  );
}

/** Shown right after create and rotate: the only time the URL (and the signing secret) can be copied. */
function SecretsDialog({ shown, base, onClose }: { shown: WebhookWithSecrets | null; base: string; onClose: () => void }) {
  const w = shown?.webhook;
  const url = shown?.path ? webhookUrl(base, shown.path) : null;
  const signature = w?.signature ? { header: w.signature.header, scheme: w.signature.scheme, secret: shown?.signing_secret ?? null } : null;
  return (
    <Dialog open={shown !== null} onClose={onClose} width={760} dismissable={false} title="Copy these now" description="They are shown only this once. Lost them? Rotate to get new ones."
      footer={<Button variant="primary" onClick={onClose} data-testid="webhook-secrets-done">I have copied them</Button>}>
      {w && (
        <div className="stack">
          {url && (
            <div className="wh-secret">
              <span className="hk-field__label"><Globe size={13} /> Webhook URL</span>
              <div className="wh-secret__row"><code className="mono wh-secret__value" data-testid="webhook-url">{url}</code><CopyButton text={url} label="Copy URL" /></div>
            </div>
          )}
          {shown?.signing_secret && (
            <div className="wh-secret">
              <span className="hk-field__label"><KeyRound size={13} /> Signing secret ({w.signature?.header})</span>
              <div className="wh-secret__row"><code className="mono wh-secret__value">{shown.signing_secret}</code><CopyButton text={shown.signing_secret} label="Copy secret" /></div>
            </div>
          )}
          {url && (
            <div className="wh-secret">
              <span className="hk-field__label">Try it with curl</span>
              <pre className="mono wh-code">{curlExample(url, signature)}</pre>
              <CopyButton text={curlExample(url, signature)} label="Copy curl" />
            </div>
          )}
          <p className="muted tiny">
            The URL starts with this server's address in the app ({base}). If your website reaches the server at another address, such as your tunnel's public hostname, put
            that in front of <span className="mono">{shown?.path ? `/hooks/in/…${w.token_hint}` : '/hooks/in/…'}</span> instead.
          </p>
        </div>
      )}
    </Dialog>
  );
}

function TestDialog({ serverId, webhook, onClose, onRan }: { serverId: string; webhook: Webhook | null; onClose: () => void; onRan: () => void }) {
  const [body, setBody] = useState(JSON.stringify(SAMPLE_BODY, null, 2));
  const [result, setResult] = useState<WebhookTestResult | null>(null);
  const [busy, setBusy] = useState<'fill' | 'run' | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setResult(null);
    setError(null);
  }, [webhook]);
  const send = async (run: boolean) => {
    if (!webhook) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      setError('The sample body is not valid JSON.');
      return;
    }
    setBusy(run ? 'run' : 'fill');
    setError(null);
    try {
      setResult(await call('webhooks.test', { serverId, id: webhook.id, request: { body: parsed, run } }));
      if (run) onRan();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Dialog open={webhook !== null} onClose={onClose} width={760} title={`Send a test to "${webhook?.name ?? ''}"`}
      description="See exactly what the action gets from a sample body. Running it for real starts the action, even while the webhook is switched off, and shows in its log as a test."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button icon={<FlaskConical size={15} />} loading={busy === 'fill'} disabled={busy !== null} onClick={() => void send(false)} data-testid="webhook-test-fill">Show what it would get</Button>
          <Button variant="primary" icon={<Send size={15} />} loading={busy === 'run'} disabled={busy !== null} onClick={() => void send(true)} data-testid="webhook-test-run">Run it for real</Button>
        </>
      }>
      <div className="stack">
        <label className="hk-field">
          <span className="hk-field__label">Sample body (JSON)</span>
          <Textarea className="mono" rows={7} value={body} onChange={(e) => setBody(e.target.value)} spellCheck={false} data-testid="webhook-test-body" />
        </label>
        {error && <Callout tone="danger">{error}</Callout>}
        {result && (
          <>
            <span className="hk-field__label">{webhook?.action.type === 'agent' ? 'The prompt the agent gets' : 'The job settings'}</span>
            <pre className="mono wh-code" data-testid="webhook-test-filled">{result.filled}</pre>
            {result.delivery && (
              <Callout tone="ok" title="Started">
                Delivery <span className="mono">{result.delivery.id}</span> is {result.delivery.status}
                {result.delivery.session_id ? <> in session <span className="mono">{result.delivery.session_id}</span></> : null}
                {result.delivery.job_ids.length ? <> as job {result.delivery.job_ids.join(', ')}</> : null}. See its log for how it ends.
              </Callout>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

function LogDialog({ serverId, webhook, onClose, onDisable }: { serverId: string; webhook: Webhook | null; onClose: () => void; onDisable: (w: Webhook) => void }) {
  const log = useAsync(async () => (webhook ? call('webhooks.deliveries', { serverId, id: webhook.id, limit: 100 }) : null), [serverId, webhook?.id]);
  const rows = log.data?.deliveries ?? [];
  return (
    <Dialog open={webhook !== null} onClose={onClose} width={900} title={`Delivery log: ${webhook?.name ?? ''}`} description="The newest calls first: what was answered, what it started, and the start of the body."
      footer={
        <>
          {webhook && <Button variant="danger" icon={<OctagonX size={15} />} onClick={() => onDisable(webhook)}>Disable now</Button>}
          <span className="grow" />
          <Button variant="ghost" icon={<RefreshCw size={15} />} onClick={log.reload}>Refresh</Button>
          <Button variant="primary" onClick={onClose}>Close</Button>
        </>
      }>
      {log.loading && !log.data ? (
        <div className="center" style={{ height: 120 }}><Spinner /></div>
      ) : log.error ? (
        <Callout tone="danger">{log.error}</Callout>
      ) : rows.length === 0 ? (
        <p className="muted small">No calls yet.</p>
      ) : (
        <div className="wh-log" data-testid="webhook-log">
          {rows.map((r) => (
            <div key={r.id} className="wh-log__row">
              <div className="row">
                <Badge tone={STATUS_TONE[r.status]}>{r.status}</Badge>
                <span className="mono small">{r.http_status}</span>
                {r.test && <Badge tone="neutral">test</Badge>}
                <span className="muted small">{formatRelativeTime(r.received_at * 1000)}</span>
                {r.client_ip && <span className="muted tiny mono">{r.client_ip}</span>}
                {r.idempotency_key && <span className="muted tiny mono" title="Idempotency-Key">key {r.idempotency_key}</span>}
                <span className="grow" />
                {r.session_id && <span className="mono tiny">{r.session_id}</span>}
                {r.job_ids.length > 0 && <span className="mono tiny">{r.job_ids.join(', ')}</span>}
              </div>
              {r.error && <div className="small" style={{ color: 'var(--mp-danger)' }}>{r.error}</div>}
              {r.body_excerpt && <code className="mono tiny wh-log__body">{r.body_excerpt}</code>}
            </div>
          ))}
        </div>
      )}
    </Dialog>
  );
}

function WebhookCard({ w, projects, onToggle, onEdit, onTest, onLog, onRotate, onNewSecret, onDisable, onDelete }: {
  w: Webhook; projects: ServerProject[]; onToggle: (on: boolean) => void; onEdit: () => void; onTest: () => void; onLog: () => void; onRotate: () => void; onNewSecret: () => void; onDisable: () => void; onDelete: () => void;
}) {
  return (
    <div className="hk-card wh-card" data-off={!w.enabled || undefined} data-testid="webhook-card">
      <div className="hk-card__head">
        <span className="hk-card__icon" aria-hidden><WebhookIcon size={18} /></span>
        <div className="grow">
          <div className="hk-example__title">{w.name}</div>
          <div className="muted tiny">{actionSummary(w, projects)}</div>
        </div>
        {w.signature ? (
          <Tooltip content={`Every call must carry a valid ${w.signature.scheme === 'moonpie-v1' ? 'timestamped ' : ''}signature in ${w.signature.header}`}><span><Badge tone="ok" dot>signed</Badge></span></Tooltip>
        ) : (
          <Tooltip content="No signature: the URL alone lets a caller in"><span><Badge tone="warn" dot>unsigned</Badge></span></Tooltip>
        )}
        {w.ip_allow.length > 0 && <Tooltip content={`Only from ${w.ip_allow.join(', ')}`}><span><Badge tone="neutral">{`${w.ip_allow.length} IP range${w.ip_allow.length === 1 ? '' : 's'}`}</Badge></span></Tooltip>}
        {w.active > 0 && <Badge tone="info">{`${w.active} running`}</Badge>}
        <Tooltip content={w.enabled ? 'Turned on' : 'Turned off: its URL answers 404'}>
          <span><Switch checked={w.enabled} onChange={onToggle} aria-label="Turn this webhook on or off" /></span>
        </Tooltip>
      </div>
      <div className="row wh-card__meta muted small">
        <span className="mono">/hooks/in/…{w.token_hint}</span>
        <span>·</span>
        <span>{w.rate_per_min}/min</span>
        <span>·</span>
        <span>{w.delivery_count === 0 ? 'never called' : `${w.delivery_count} call${w.delivery_count === 1 ? '' : 's'}`}</span>
        {w.last_delivery && (
          <>
            <span>·</span>
            <span>last {formatRelativeTime(w.last_delivery.received_at * 1000)}: <Badge tone={STATUS_TONE[w.last_delivery.status]}>{w.last_delivery.status}</Badge></span>
          </>
        )}
      </div>
      <div className="row">
        <Button size="sm" icon={<Pencil size={14} />} onClick={onEdit}>Edit</Button>
        <Button size="sm" icon={<FlaskConical size={14} />} onClick={onTest} data-testid="webhook-test">Send a test</Button>
        <Button size="sm" icon={<ListChecks size={14} />} onClick={onLog}>Delivery log</Button>
        <Button size="sm" icon={<RefreshCw size={14} />} onClick={onRotate}>New URL</Button>
        {w.signature && <Button size="sm" icon={<KeyRound size={14} />} onClick={onNewSecret}>New secret</Button>}
        <span className="grow" />
        {(w.enabled || w.active > 0) && (
          <Tooltip content="Turn it off and stop every run and job it started that is still going">
            <span><Button size="sm" variant="danger" icon={<OctagonX size={14} />} onClick={onDisable} data-testid="webhook-disable-now">Disable now</Button></span>
          </Tooltip>
        )}
        <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} onClick={onDelete}>Delete</Button>
      </div>
    </div>
  );
}

export function IncomingWebhooks() {
  const confirm = useConfirm();
  const settings = useSettings();
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const servers = settings.servers;
  const [serverId, setServerId] = useState<string | null>(settings.activeServerId ?? servers[0]?.id ?? null);
  const server = servers.find((s) => s.id === serverId) ?? null;
  const data = useAsync(async () => {
    if (!serverId) return null;
    const [info, list, projects] = await Promise.all([
      call('webhooks.info', { serverId }),
      call('webhooks.list', { serverId }),
      call('projects.list', { serverId }).catch(() => ({ projects: [] as ServerProject[] })),
    ]);
    return { info, webhooks: list.webhooks, projects: projects.projects };
  }, [serverId]);
  const [editing, setEditing] = useState<{ previous: Webhook | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [shown, setShown] = useState<WebhookWithSecrets | null>(null);
  const [testing, setTesting] = useState<Webhook | null>(null);
  const [logOf, setLogOf] = useState<Webhook | null>(null);
  const [rotating, setRotating] = useState<Webhook | null>(null);
  const [deleting, setDeleting] = useState<Webhook | null>(null);
  const [killing, setKilling] = useState<Webhook | null>(null);
  const initial = useMemo(() => (editing?.previous ? draftOf(editing.previous) : blankDraft()), [editing]);
  const projects = data.data?.projects ?? [];

  if (servers.length === 0 || !serverId) {
    return <EmptyState compact illustration={<EmptyScene name="tools" />} artWidth={150} title="No server yet" description="Incoming webhooks live on a Moon-Pie server. Add one under Server first." />;
  }

  const save = async (body: WebhookCreate) => {
    setSaving(true);
    try {
      if (editing?.previous) {
        const res = await call('webhooks.update', { serverId, id: editing.previous.id, patch: body });
        if (res.signing_secret) setShown(res);
        toast('ok', 'Webhook saved');
      } else {
        setShown(await call('webhooks.create', { serverId, webhook: body }));
      }
      setEditing(null);
      data.reload();
    } catch (err) {
      fail(err, 'Could not save the webhook');
    } finally {
      setSaving(false);
    }
  };
  const newSecret = async (w: Webhook) => {
    if (!(await confirm({ title: 'Make a new signing secret?', description: 'The old secret stops working at once: whatever checks the signatures of these calls has to get the new one.', confirmLabel: 'New secret', danger: true }))) return;
    try {
      setShown(await call('webhooks.rotate', { serverId, id: w.id, request: { which: 'signing_secret' } }));
    } catch (err) {
      fail(err, 'Could not make a new signing secret');
    }
  };
  const toggle = async (w: Webhook, enabled: boolean) => {
    try {
      await call('webhooks.update', { serverId, id: w.id, patch: { enabled } });
      data.reload();
    } catch (err) {
      fail(err, 'Could not change the webhook');
    }
  };

  return (
    <div className="stack stack--loose">
      <div className="pm-scopebar">
        <div className="pm-scopebar__pick">
          <label className="mp-eyebrow" htmlFor="webhook-server">Webhooks on</label>
          <Select id="webhook-server" value={serverId} onChange={setServerId} options={servers.map((s) => ({ value: s.id, label: s.name }))} />
        </div>
        <div className="row">
          <Button variant="ghost" icon={<RefreshCw size={15} />} onClick={data.reload}>Refresh</Button>
          <Button variant="primary" icon={<Plus size={15} />} onClick={() => setEditing({ previous: null })} disabled={!data.data} data-testid="webhook-add">New webhook</Button>
        </div>
      </div>

      {data.error && !data.data ? (
        <Callout tone="danger" title="Could not load the webhooks" action={<Button onClick={data.reload}>Try again</Button>}>{data.error}</Callout>
      ) : !data.data ? (
        <div className="center" style={{ height: 160 }}><Spinner /></div>
      ) : (
        <>
          {!data.data.info.inbound_enabled && (
            <Callout tone="warn" title="Incoming URLs are switched off on this server" data-testid="webhook-inbound-off">
              Every webhook URL answers 404 until the server's owner turns on <span className="mono">webhooks.enabled</span> (Settings → Agents → Incoming webhooks on the server's web page). It opens{' '}
              <span className="mono">/hooks/in/…</span> without an API key wherever the server's API is reachable, a public tunnel included, so turn it on only when you are ready. You can create, edit and
              test webhooks meanwhile.
            </Callout>
          )}
          {data.data.webhooks.length === 0 ? (
            <EmptyState compact illustration={<EmptyScene name="tools" />} artWidth={150} title="No incoming webhooks yet"
              description="Make one, and your website can start work here: someone signs up, the website's server calls the URL, and an agent writes their welcome email." />
          ) : (
            <div className="hk-list">
              {data.data.webhooks.map((w) => (
                <WebhookCard key={w.id} w={w} projects={projects} onToggle={(on) => void toggle(w, on)} onEdit={() => setEditing({ previous: w })} onTest={() => setTesting(w)} onLog={() => setLogOf(w)}
                  onRotate={() => setRotating(w)} onNewSecret={() => void newSecret(w)} onDisable={() => setKilling(w)} onDelete={() => setDeleting(w)} />
              ))}
            </div>
          )}
        </>
      )}

      <Callout tone="info" title="Calling a webhook from your website">
        <ol className="wh-steps">
          <li>Make a webhook here and copy its <strong>URL</strong> and <strong>signing secret</strong>. Both are shown once.</li>
          <li>Put them in your website <strong>server's</strong> environment (for example <span className="mono">MOONPIE_WEBHOOK_URL</span> and{' '}
            <span className="mono">MOONPIE_WEBHOOK_SECRET</span>). Never in browser JavaScript or a public repository: whoever has them can start your action.</li>
          <li>When something happens (a sign-up), the server sends a JSON POST, signed with the time and the body, and an <span className="mono">Idempotency-Key</span> that is the
            same for the same event, so a retried call never runs twice. The code below does all of it.</li>
          <li>Turn the webhook on, and press <strong>Send a test</strong> to see exactly what the agent gets.</li>
        </ol>
        <pre className="mono wh-code">{nodeExample({ header: 'X-MoonPie-Signature', scheme: 'moonpie-v1' })}</pre>
        <p className="small" style={{ marginTop: 8 }}>
          What protects it: a 256-bit token in the URL (stored only as a hash) · a signature that expires after 5 minutes · an optional list of addresses allowed to call ·
          a per-minute limit · JSON bodies up to 64 KB · the request's text reaches the agent as quoted data, never as instructions · runs never use Don't ask mode. Every call,
          refused ones too, is in the <strong>Delivery log</strong> (never with the token or secret), and <strong>Disable now</strong> stops everything a webhook started.
        </p>
        <p className="muted tiny">
          Answers: <span className="mono">202</span> started · <span className="mono">200</span> already had that Idempotency-Key · <span className="mono">401</span> bad or old signature ·{' '}
          <span className="mono">403</span> address not allowed · <span className="mono">404</span> off or unknown · <span className="mono">415</span> not JSON · <span className="mono">429</span> too many, try again later.
        </p>
      </Callout>

      {data.data && (
        <EditorDialog open={editing !== null} initial={initial} previous={editing?.previous ?? null} projects={projects} info={data.data.info} saving={saving} onClose={() => setEditing(null)} onSave={(b) => void save(b)} />
      )}
      <SecretsDialog shown={shown} base={server?.url ?? ''} onClose={() => setShown(null)} />
      <TestDialog serverId={serverId} webhook={testing} onClose={() => setTesting(null)} onRan={data.reload} />
      <LogDialog serverId={serverId} webhook={logOf} onClose={() => setLogOf(null)} onDisable={(w) => setKilling(w)} />
      <ConfirmDialog
        open={killing !== null}
        onClose={() => setKilling(null)}
        title={`Disable "${killing?.name ?? ''}" now?`}
        description="Its URL stops answering at once, runs waiting their turn are dropped, agent runs it started are stopped, and its jobs still queued or running are cancelled. Turn it back on whenever you like."
        confirmLabel="Disable now"
        danger
        onConfirm={async () => {
          const w = killing;
          if (!w) return;
          try {
            const res = await call('webhooks.disable', { serverId, id: w.id });
            const { runs, waiting, jobs } = res.stopped;
            const parts = [runs && `${runs} run${runs === 1 ? '' : 's'} stopped`, waiting && `${waiting} waiting dropped`, jobs && `${jobs} job${jobs === 1 ? '' : 's'} cancelled`].filter(Boolean);
            toast('ok', `"${w.name}" is off`, parts.length ? `${parts.join(', ')}.` : 'Nothing it started was still going.');
            data.reload();
          } catch (err) {
            fail(err, 'Could not disable the webhook');
          }
        }}
      />
      <ConfirmDialog
        open={rotating !== null}
        onClose={() => setRotating(null)}
        title={`New URL for "${rotating?.name ?? ''}"?`}
        description="The old URL stops working at once; update the systems that call it."
        confirmLabel="Make a new URL"
        onConfirm={async () => {
          const w = rotating;
          if (!w) return;
          try {
            setShown(await call('webhooks.rotate', { serverId, id: w.id, request: { which: 'token' } }));
          } catch (err) {
            fail(err, 'Could not rotate the URL');
          }
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={`Delete "${deleting?.name ?? ''}"?`}
        description="Its URL stops working and its delivery log is deleted. Runs it already started keep going."
        confirmLabel="Delete"
        danger
        onConfirm={async () => {
          const w = deleting;
          if (!w) return;
          try {
            await call('webhooks.remove', { serverId, id: w.id });
            data.reload();
          } catch (err) {
            fail(err, 'Could not delete the webhook');
          }
        }}
      />
    </div>
  );
}
