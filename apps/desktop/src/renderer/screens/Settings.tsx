import { AppearancePanel } from '@moonpie/ui/appearance';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Activity,
  Bell,
  Bot,
  Check,
  Cpu,
  Database,
  Dices,
  Download,
  EyeOff,
  FolderOpen,
  HardDrive,
  Keyboard,
  KeyRound,
  Lock,
  MessagesSquare,
  MonitorCog,
  MonitorDown,
  Network,
  Palette,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Repeat,
  ScrollText,
  Server,
  Settings as SettingsIcon,
  ShieldCheck,
  SlidersHorizontal,
  Stethoscope,
  TerminalSquare,
  Trash2,
  Wand2,
  Wrench,
} from 'lucide-react';
import { Badge, Button, Callout, Card, ConfirmDialog, Dialog, Field, IconTile, Input, Kbd, Meter, Segmented, Select, Switch, type AccentTone, type IconLike } from '@moonpie/ui';
import { formatRelativeTime } from '@moonpie/ui/format';
import { MAX_FLEET_CONCURRENCY, PERMISSION_MODES, type ConnectionTest, type PermissionMode, type ServerProfile, type UpdateStatus } from '../../shared/types';
import { checkUpdateUrl, derivedFeedUrl, isDerivedFeed } from '../../shared/updates';
import { call, errorMessage, platform } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { BypassConfirm, MODE_ICONS, PageHeader, PathField, Section, useModels } from '../components/common';
import { DesktopHelp } from '../components/HelpTip';
import { BrowserSettingsCard } from '../components/BrowserSettings';
import { AgentProfilesSection } from './AgentProfiles';
import { RollbackCard } from '../components/RollbackCard';
import { AboutVersions, VersionHero } from '../components/AppVersion';
import { ClearTextWarning, ConnectionChecks } from './Onboarding';
import { sendsKeyInClearText } from '../../shared/deeplink';
import { acceleratorParts, primaryModifier } from '../../shared/accelerator';
import { AgentTuningSection } from './settings/AgentTuningSection';
import { InstructionsSection, ModelSamplingButton } from './SettingsAgentPrefs';
import './settings.css';
import { DesktopSection } from './DesktopExtras';
import { callOrToast } from '../lib/call-or-toast';

type SectionId = 'servers' | 'models' | 'tuning' | 'instructions' | 'swarm' | 'profiles' | 'appearance' | 'permissions' | 'tools' | 'shell' | 'data' | 'desktop' | 'notifications' | 'updates' | 'privacy' | 'diagnostics' | 'shortcuts';

const SECTIONS: { id: SectionId; label: string; description: string; Icon: IconLike; tone: AccentTone }[] = [
  { id: 'servers', label: 'Servers and keys', description: 'Where the model runs, and the keys that let you in.', Icon: Server, tone: 'mint' },
  { id: 'models', label: 'Models and sampling', description: 'Which model agents use and how it samples.', Icon: Cpu, tone: 'orchid' },
  { id: 'tuning', label: 'Agent tuning', description: 'Limits of the agent loop: context compaction, loop detection, tool output, sub-agents, web fetch and model retries.', Icon: Wand2, tone: 'violet' },
  { id: 'instructions', label: 'Custom instructions', description: 'What every agent should know or do: for all sessions, and for one workspace.', Icon: ScrollText, tone: 'ice' },
  { id: 'swarm', label: 'Swarm mode', description: 'Split big agentic work over many parallel sessions and GPUs, and the defaults of orchestrator sessions.', Icon: Network, tone: 'orchid' },
  { id: 'profiles', label: 'Sub-agent profiles', description: 'Named specialists the agent can hand tasks to, each with its own model, tools, permissions and instructions.', Icon: Bot, tone: 'violet' },
  { id: 'appearance', label: 'Appearance', description: 'Changes apply at once.', Icon: Palette, tone: 'rose' },
  { id: 'permissions', label: 'Permissions', description: 'How much agents may do before they ask.', Icon: ShieldCheck, tone: 'mint' },
  { id: 'tools', label: 'Tools', description: 'What agents may use at all. A tool that is off is not offered to the model, in sessions and fleets alike. Whether a tool has to ask first is decided by the permission mode and rules.', Icon: Wrench, tone: 'gold' },
  { id: 'shell', label: 'Shell', description: "The program that runs the agent's commands on this computer. SSH hosts and server projects use their own shell.", Icon: TerminalSquare, tone: 'neutral' },
  { id: 'data', label: 'Data folder', description: 'Everything Moon-Pie keeps on this computer is in one folder.', Icon: HardDrive, tone: 'ice' },
  { id: 'desktop', label: 'Desktop', description: 'Start at login, keep the computer awake, the quick-ask shortcut, the tray menu and links.', Icon: MonitorDown, tone: 'violet' },
  { id: 'notifications', label: 'Notifications', description: 'System notifications are shown when the Moon-Pie window is not in front.', Icon: Bell, tone: 'gold' },
  { id: 'updates', label: 'Updates', description: 'Where new versions come from, and what happens when one is out.', Icon: Download, tone: 'mint' },
  { id: 'privacy', label: 'Privacy', description: 'What leaves this computer, and what does not.', Icon: EyeOff, tone: 'neutral' },
  { id: 'diagnostics', label: 'Diagnostics', description: 'One file to send along when something goes wrong, and what this build is.', Icon: Stethoscope, tone: 'rose' },
  { id: 'shortcuts', label: 'Keyboard shortcuts', description: 'Everything you can do without the mouse.', Icon: Keyboard, tone: 'neutral' },
];

/* ------------------------------------------------------------------ pieces */

function Row({ title, hint, children }: { title: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="setrow">
      <div className="setrow__text">
        <div className="setrow__title">{title}</div>
        {hint && <div className="setrow__hint">{hint}</div>}
      </div>
      <div className="setrow__ctl">{children}</div>
    </div>
  );
}

/** Number box that commits on blur or Enter. Empty means "not set" when `nullable`. */
function NumberBox({ value, onCommit, min, max, step = 1, nullable, placeholder, width = 130, testId, suffix }: { value: number | null; onCommit: (v: number | null) => void; min: number; max: number; step?: number; nullable?: boolean; placeholder?: string; width?: number; testId?: string; suffix?: string }) {
  const [text, setText] = useState(value === null ? '' : String(value));
  useEffect(() => setText(value === null ? '' : String(value)), [value]);
  const commit = () => {
    const raw = text.trim();
    if (raw === '') {
      if (nullable) {
        if (value !== null) onCommit(null);
      } else setText(value === null ? '' : String(value));
      return;
    }
    let n = Number(raw);
    if (!Number.isFinite(n)) return setText(value === null ? '' : String(value));
    n = Math.min(max, Math.max(min, step >= 1 ? Math.round(n) : n));
    setText(String(n));
    if (n !== value) onCommit(n);
  };
  return (
    <div style={{ width }}>
      <Input
        className="mp-num"
        inputMode="decimal"
        value={text}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        data-testid={testId}
        suffix={suffix ? <span className="muted tiny">{suffix}</span> : undefined}
      />
    </div>
  );
}

/* ----------------------------------------------------------------- servers */

function ServerDialog({ editing, onClose, initialUrl }: { editing: ServerProfile | 'new' | null; onClose: () => void; initialUrl?: string | null }) {
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const setSettings = useApp((s) => s.setSettings);
  const existing = editing && editing !== 'new' ? editing : null;
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [test, setTest] = useState<ConnectionTest | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) return;
    setName(existing?.name ?? '');
    setUrl(existing?.url ?? initialUrl ?? '');
    setApiKey('');
    setTest(null);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);
  useEffect(() => setTest(null), [url, apiKey]);

  const unchanged = !!existing && !apiKey.trim() && url.trim().replace(/\/+$/, '') === existing.url;
  const runTest = async () => {
    setTesting(true);
    setError(null);
    try {
      setTest(await call('servers.test', unchanged ? { serverId: existing!.id } : { url: url.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setTesting(false);
    }
  };
  const save = async () => {
    setSaving(true);
    try {
      let host = 'Moon-Pie server';
      try {
        host = new URL(/^https?:/i.test(url.trim()) ? url.trim() : `https://${url.trim()}`).host;
      } catch {
        /* keep */
      }
      await call('servers.save', { ...(existing ? { id: existing.id } : {}), name: name.trim() || host, url: url.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), ...(test?.keyValid ? { scopes: test.scopes } : {}) });
      setSettings(await call('settings.get'));
      toast('ok', existing ? 'Server updated' : 'Server added');
      onClose();
    } catch (err) {
      fail(err, 'Could not save the server');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={editing !== null}
      onClose={onClose}
      title={existing ? `Edit ${existing.name}` : 'Add a server'}
      width={600}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={!url.trim() || (!existing && !apiKey.trim())} onClick={() => void save()} data-testid="server-save">
            {existing ? 'Save' : 'Add server'}
          </Button>
        </>
      }
    >
      <div className="stack">
        <Field label="Name" optional htmlFor="srv-name">
          <Input id="srv-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Shown in the title bar" data-testid="server-form-name" />
        </Field>
        <Field label="Server address" htmlFor="srv-url">
          <Input id="srv-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://moonpie.example.com" spellCheck={false} data-testid="server-form-url" prefix={<PlugZap size={15} />} />
        </Field>
        {sendsKeyInClearText(url) && <ClearTextWarning />}
        <Field label={<>API key <DesktopHelp helpKey="ui.desktop.server_key" label="Server API key" /></>} htmlFor="srv-key" hint={existing?.hasKey ? `A key ending in ${existing.keyTail ?? '…'} is stored. Leave this empty to keep it; it cannot be shown again.` : 'Stored in your system keychain. It is never shown again.'}>
          <Input id="srv-key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={existing?.hasKey ? 'Enter a new key to replace the stored one' : 'mp_…'} spellCheck={false} autoComplete="off" data-testid="server-form-key" prefix={<KeyRound size={15} />} />
        </Field>
        <div className="row">
          <Button loading={testing} disabled={!url.trim()} icon={<PlugZap size={15} />} onClick={() => void runTest()} data-testid="server-test">
            Test connection
          </Button>
          {test && <Badge tone={test.ok ? 'ok' : 'danger'} dot>{test.ok ? 'Works' : 'Does not work yet'}</Badge>}
        </div>
        {error && (
          <Callout tone="danger" title="The test could not run">
            {error}
          </Callout>
        )}
        {test && <ConnectionChecks test={test} />}
      </div>
    </Dialog>
  );
}

function ServersSection() {
  const settings = useSettings();
  const app = useApp((s) => s.app)!;
  const updateSettings = useApp((s) => s.updateSettings);
  const setSettings = useApp((s) => s.setSettings);
  const fail = useApp((s) => s.fail);
  const [editing, setEditing] = useState<ServerProfile | 'new' | null>(null);
  // A `moonpie://connect` link opened the add-server form with that server's address; nothing is saved by itself.
  const connectServer = useApp((s) => s.connectServer);
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!connectServer) return;
    setLinkUrl(connectServer);
    setEditing('new');
    useApp.getState().setConnectServer(null);
  }, [connectServer]);
  const [removing, setRemoving] = useState<ServerProfile | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const sec = app.secrets;

  const retest = async (s: ServerProfile) => {
    setBusy(s.id);
    try {
      const res = await call('servers.test', { serverId: s.id });
      setSettings(await call('settings.get'));
      useApp.getState().toast(res.ok ? 'ok' : 'warn', res.ok ? `${s.name} is reachable` : `${s.name} did not pass the test`, res.steps.find((x) => x.ok === false)?.detail);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Section title="Servers" description="Each server is a Moon-Pie address with its own API key. New sessions use the active one." actions={<Button variant="primary" icon={<Plus size={15} />} onClick={() => setEditing('new')} data-testid="server-add">Add server</Button>}>
        <div className="stack stack--tight">
          {settings.servers.length === 0 && <Callout tone="warn" title="No server yet">Add one to run agents.</Callout>}
          {settings.servers.map((s) => {
            const active = s.id === settings.activeServerId;
            return (
              <div key={s.id} className="srvrow" data-testid="server-row" data-id={s.id} data-active={active}>
                <span className="srvrow__icon">
                  <Server size={18} />
                </span>
                <div className="grow stack stack--tight" style={{ gap: 4 }}>
                  <div className="row row--wrap">
                    <strong className="truncate">{s.name}</strong>
                    {active && <Badge tone="ok" size="sm" dot>Active</Badge>}
                    <span className="mono muted small truncate">{s.url}</span>
                  </div>
                  <div className="row row--wrap small">
                    <span className="keytail mono" data-testid="key-tail" title="Only the last characters are kept for display">
                      <Lock size={12} /> {s.hasKey ? `••••${s.keyTail ?? ''}` : 'no key'}
                    </span>
                    {s.scopes.map((sc) => (
                      <Badge key={sc} size="sm" tone={sc === 'admin' ? 'gold' : 'accent'}>
                        {sc}
                      </Badge>
                    ))}
                    <span className="muted tiny">{s.lastOkAt ? `checked ${formatRelativeTime(s.lastOkAt)}` : 'never checked'}</span>
                  </div>
                </div>
                <div className="row">
                  {!active && (
                    <Button size="sm" onClick={() => void updateSettings({ activeServerId: s.id })} data-testid="server-activate">
                      Make active
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" loading={busy === s.id} icon={<RefreshCw size={14} />} onClick={() => void retest(s)} data-testid="server-retest">
                    Test
                  </Button>
                  <Button size="sm" variant="ghost" icon={<Pencil size={14} />} onClick={() => setEditing(s)} data-testid="server-edit">
                    Edit
                  </Button>
                  <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} aria-label={`Remove ${s.name}`} onClick={() => setRemoving(s)} data-testid="server-remove" />
                </div>
              </div>
            );
          })}
        </div>
      </Section>

      <Section title="How keys are stored">
        <Card pad className="secrets" data-testid="secrets-status" data-backend={sec.backend} data-persistent={sec.persistent}>
          <div className="row row--top" style={{ gap: 14 }}>
            <span className="secrets__icon" data-tone={sec.persistent && !sec.weak ? 'ok' : 'warn'}>
              <KeyRound size={20} />
            </span>
            <div className="grow stack stack--tight">
              <div className="row row--wrap">
                <strong>{!sec.available ? 'No encryption available' : sec.weak ? 'No system keychain found' : 'System keychain'}</strong>
                <Badge size="sm" tone={sec.persistent && !sec.weak ? 'ok' : 'warn'}>
                  {sec.backend}
                </Badge>
                <Badge size="sm" tone={sec.persistent ? 'neutral' : 'warn'}>
                  {sec.persistent ? 'saved across restarts' : 'kept until you quit'}
                </Badge>
              </div>
              <p className="dim small">
                API keys, SSH passwords and passphrases, and MCP credentials are encrypted by the operating system (Windows DPAPI, GNOME Keyring or KWallet on Linux). Only the ciphertext is written to <span className="mono">secrets.json</span>. After you enter a secret the window never receives it again; you only see its last characters.
              </p>
              {sec.available && sec.weak && (
                <Switch
                  checked={settings.security.allowWeakSecretStorage}
                  onChange={(v) => void updateSettings({ security: { allowWeakSecretStorage: v } }).then(async () => useApp.setState({ app: { ...useApp.getState().app!, secrets: (await call('app.bootstrap')).app.secrets } }))}
                  label={<>Save secrets with weak protection <DesktopHelp helpKey="ui.desktop.weak_secrets" label="Save secrets with weak protection" chip /></>}
                  description="Without a keychain, Electron can only encrypt with a key built into the app. That stops casual reading, not someone who copies your files. Off: you enter keys again after every start."
                />
              )}
              {sec.weak && sec.persistent && !settings.security.allowWeakSecretStorage && <p className="muted small">Weak storage is currently forced on by the MOONPIE_DESKTOP_ALLOW_WEAK_SECRETS environment variable.</p>}
              {!sec.available && <p className="muted small">This system offers no way to encrypt. Secrets stay in memory and are gone when you quit.</p>}
            </div>
          </div>
        </Card>
      </Section>

      <ServerDialog editing={editing} initialUrl={editing === 'new' ? linkUrl : null} onClose={() => (setEditing(null), setLinkUrl(null))} />
      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title="Remove this server?"
        description={removing ? `"${removing.name}" and its stored API key are removed from this computer. Sessions that used it keep their transcripts but cannot run until you pick another server.` : ''}
        confirmLabel="Remove"
        danger
        onConfirm={() => {
          const s = removing!;
          setRemoving(null);
          void call('servers.remove', { serverId: s.id })
            .then(async () => setSettings(await call('settings.get')))
            .catch((err) => fail(err));
        }}
      />
    </>
  );
}

/* ------------------------------------------------------------------ models */

function ModelsSection() {
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const toast = useApp((s) => s.toast);
  const models = useModels(settings.activeServerId);
  const [testing, setTesting] = useState<string | null>(null);
  const list = models.some((m) => m.id === settings.defaults.model) ? models : [...models, { id: settings.defaults.model, label: settings.defaults.model, blurb: '', vision: null }];
  const s = settings.sampling;

  const setModelPref = (id: string, patch: { contextWindow?: number; vision?: boolean | null }) => {
    const next = { ...settings.models, [id]: { ...settings.models[id], ...patch } };
    if (patch.contextWindow === undefined && 'contextWindow' in patch) delete next[id]!.contextWindow;
    void update({ models: next });
  };
  const testVision = async (id: string) => {
    if (!settings.activeServerId) return;
    setTesting(id);
    try {
      const res = await call('servers.testVision', { serverId: settings.activeServerId, model: id });
      toast(res.vision === true ? 'ok' : res.vision === false ? 'warn' : 'info', res.vision === true ? `${id} accepts images` : res.vision === false ? `${id} does not accept images` : 'Could not tell', res.detail);
    } catch (err) {
      useApp.getState().fail(err);
    } finally {
      setTesting(null);
    }
  };

  return (
    <>
      <Section title="Default model" description="What new sessions and fleets start with. Each session can switch.">
        <div className="grid grid--2" data-testid="settings-default-model" data-value={settings.defaults.model}>
          {list.map((m) => (
            <button key={m.id} type="button" className="tile" data-selected={settings.defaults.model === m.id} data-tone={m.id.includes('uncensored') ? 'gold' : undefined} onClick={() => void update({ defaults: { model: m.id } })} data-testid={`default-model-${m.id}`}>
              {settings.defaults.model === m.id && (
                <span className="tile__check">
                  <Check size={13} strokeWidth={3} />
                </span>
              )}
              <span className="tile__title">{m.label}</span>
              <span className="mono muted tiny">{m.id}</span>
              {m.blurb && <span className="tile__desc">{m.blurb}</span>}
            </button>
          ))}
        </div>
      </Section>

      <Section title="Per model" description="Context size, image input and sampling. Values the server reports are filled in; yours win.">
        <div className="settable settable--models">
          <div className="settable__head">
            <span>Model</span>
            <span>Context window</span>
            <span>Sees images</span>
            <span>Sampling</span>
            <span />
          </div>
          {list.map((m) => {
            const prefs = settings.models[m.id] ?? {};
            const vision = prefs.vision === true ? 'yes' : prefs.vision === false ? 'no' : 'unknown';
            return (
              <div key={m.id} className="settable__row" data-testid="model-row" data-model={m.id}>
                <span className="mono truncate">{m.id}</span>
                <NumberBox value={prefs.contextWindow ?? null} nullable min={2048} max={2_000_000} placeholder={prefs.serverContextWindow ? `server (${prefs.serverContextWindow})` : `default (${settings.defaults.contextWindow})`} width={190} suffix="tokens" onCommit={(v) => setModelPref(m.id, { contextWindow: v ?? undefined })} testId="model-context" />
                <Segmented
                  size="sm"
                  aria-label={`Does ${m.id} see images`}
                  value={vision}
                  onChange={(v) => setModelPref(m.id, { vision: v === 'yes' ? true : v === 'no' ? false : null })}
                  options={[
                    { value: 'yes', label: 'Yes' },
                    { value: 'no', label: 'No' },
                    { value: 'unknown', label: 'Unknown' },
                  ]}
                />
                <ModelSamplingButton model={m.id} />
                <Button size="sm" variant="ghost" loading={testing === m.id} disabled={!settings.activeServerId} onClick={() => void testVision(m.id)} data-testid="model-vision-test">
                  Ask the server
                </Button>
              </div>
            );
          })}
        </div>
      </Section>

      <Section title="Limits">
        <Card pad variant="flat">
          <Row title="Default context window" hint="Used for models without their own value. Set it to what one slot of the model really has; the agent compacts the conversation before it overflows.">
            <NumberBox value={settings.defaults.contextWindow} min={2048} max={2_000_000} suffix="tokens" width={170} onCommit={(v) => v !== null && void update({ defaults: { contextWindow: v } })} testId="settings-context" />
          </Row>
          <Row title="Turns per run" hint="How many times the model may answer (with or without tool calls) before a run stops by itself. 0 = no limit.">
            <NumberBox value={settings.defaults.maxTurns} min={0} max={100_000} onCommit={(v) => v !== null && void update({ defaults: { maxTurns: v } })} testId="settings-max-turns" />
          </Row>
        </Card>
      </Section>

      <Section title="Sampling" description="For every model. Leave a box empty to use whatever the server is set to. A model's own values (Tune, above) and a session's win over these.">
        <Card pad variant="flat">
          <Row title="Thinking" hint="Whether the model reasons before it answers. Off is faster; on helps with hard tasks.">
            <span data-testid="settings-thinking" data-value={s.thinking}>
              <Segmented
                aria-label="Thinking"
                value={s.thinking}
                onChange={(v) => void update({ sampling: { thinking: v } })}
                options={[
                  { value: 'default', label: 'Server default' },
                  { value: 'on', label: 'On' },
                  { value: 'off', label: 'Off' },
                ]}
              />
            </span>
          </Row>
          <Row title="Temperature" hint="0 is the most predictable; higher is more varied. 0 to 2.">
            <NumberBox value={s.temperature} nullable min={0} max={2} step={0.05} placeholder="server default" onCommit={(v) => void update({ sampling: { temperature: v } })} testId="settings-temperature" />
          </Row>
          <Row title="Top-p" hint="0 to 1.">
            <NumberBox value={s.topP} nullable min={0} max={1} step={0.01} placeholder="server default" onCommit={(v) => void update({ sampling: { topP: v } })} testId="settings-top-p" />
          </Row>
          <Row title="Top-k" hint="0 turns it off.">
            <NumberBox value={s.topK} nullable min={0} max={1000} placeholder="server default" onCommit={(v) => void update({ sampling: { topK: v } })} testId="settings-top-k" />
          </Row>
          <Row title="Min-p" hint="Drops words less likely than this share of the top word. 0.05 to 0.1 trims nonsense. 0 to 1.">
            <NumberBox value={s.minP} nullable min={0} max={1} step={0.01} placeholder="server default" onCommit={(v) => void update({ sampling: { minP: v } })} testId="settings-min-p" />
          </Row>
          <Row title={<span className="row" style={{ gap: 6 }}><Repeat size={14} /> Repeat penalty</span>} hint="Above 1 makes repeating recent words less likely; 1 is off. Leave the penalties empty unless the model loops.">
            <NumberBox value={s.repeatPenalty} nullable min={0.5} max={2} step={0.01} placeholder="server default" onCommit={(v) => void update({ sampling: { repeatPenalty: v } })} testId="settings-repeat-penalty" />
          </Row>
          <Row title="Presence penalty" hint="Pushes the model towards new topics. -2 to 2; 0 is off.">
            <NumberBox value={s.presencePenalty} nullable min={-2} max={2} step={0.05} placeholder="server default" onCommit={(v) => void update({ sampling: { presencePenalty: v } })} testId="settings-presence-penalty" />
          </Row>
          <Row title="Frequency penalty" hint="The more often a word was used, the less likely it gets. -2 to 2; 0 is off.">
            <NumberBox value={s.frequencyPenalty} nullable min={-2} max={2} step={0.05} placeholder="server default" onCommit={(v) => void update({ sampling: { frequencyPenalty: v } })} testId="settings-frequency-penalty" />
          </Row>
          <Row title={<span className="row" style={{ gap: 6 }}><Dices size={14} /> Seed</span>} hint="Same seed and settings, same answer. Empty is random.">
            <NumberBox value={s.seed} nullable min={0} max={2147483647} placeholder="random" onCommit={(v) => void update({ sampling: { seed: v } })} testId="settings-seed" />
          </Row>
          <Row title="Max output tokens" hint="Per answer. A tool call cut off by this limit is not run; the model is told to send a smaller one.">
            <NumberBox value={s.maxTokens} nullable min={16} max={200_000} placeholder="server default" onCommit={(v) => void update({ sampling: { maxTokens: v } })} testId="settings-max-tokens" />
          </Row>
        </Card>
      </Section>
    </>
  );
}

/* -------------------------------------------------------------- appearance */

function AppearanceSection() {
  const fail = useApp((st) => st.fail);
  const toast = useApp((st) => st.toast);
  return (
    <Section>
      <div data-testid="appearance-panel">
        <AppearancePanel
          savedNote="Saved on this computer. Signing in to a Moon-Pie account is not part of the desktop app (it uses API keys), so the choice is not synced."
          onExport={(fileName, text) =>
            void call('app.saveText', { name: fileName.replace(/[^A-Za-z0-9 ._-]/g, '-'), content: text }).then(
              (res) => res.path && toast('ok', 'Theme exported', res.path),
              (err) => fail(err),
            )
          }
        />
      </div>
    </Section>
  );
}

/* ------------------------------------------------------------- permissions */

function PermissionsSection() {
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const go = useApp((s) => s.go);
  const [confirm, setConfirm] = useState(false);
  const mode = settings.defaults.permissionMode;
  const pick = (m: PermissionMode) => (m === 'bypass' && mode !== 'bypass' ? setConfirm(true) : void update({ defaults: { permissionMode: m } }));
  return (
    <Section title="Default permission mode" description="What new sessions start in. Every session can switch, and fleets choose their own.">
      <div className="grid grid--3" data-testid="settings-default-mode" data-value={mode}>
        {PERMISSION_MODES.map((m) => (
          <button key={m.id} type="button" className="tile" data-selected={mode === m.id} data-tone={m.id === 'bypass' ? 'danger' : m.id === 'auto' ? 'ok' : undefined} onClick={() => pick(m.id)} data-testid={`default-mode-${m.id}`}>
            {mode === m.id && (
              <span className="tile__check">
                <Check size={13} strokeWidth={3} />
              </span>
            )}
            <span className="tile__icon">{MODE_ICONS[m.id](20)}</span>
            <span className="tile__title">{m.label}</span>
            <span className="tile__desc">{m.blurb}</span>
          </button>
        ))}
      </div>
      <p className="dim small row row--wrap" style={{ gap: 4 }} data-testid="settings-mode-help">
        What each mode allows:
        {PERMISSION_MODES.map((m) => <span key={m.id} className="row" style={{ gap: 0 }}>{m.label}<DesktopHelp helpKey={`ui.desktop.modes.${m.id}`} label={m.label} /></span>)}
      </p>
      {mode === 'bypass' && (
        <Callout tone="danger" title="New sessions will not ask before acting">
          Deny rules and protected paths still apply. A red marker stays on screen while a session runs in this mode.
        </Callout>
      )}
      <div className="row">
        <Button variant="primary" icon={<SlidersHorizontal size={15} />} onClick={() => go('permissions', 'auto')} data-testid="settings-auto-mode">
          Choose what Auto mode may do without asking
        </Button>
        <Button icon={<ShieldCheck size={15} />} onClick={() => go('permissions')}>
          Rules, protected paths and the decision log
        </Button>
      </div>
      <BypassConfirm
        open={confirm}
        onClose={() => setConfirm(false)}
        subject="every new session"
        onConfirm={() => {
          setConfirm(false);
          void update({ defaults: { permissionMode: 'bypass' } });
        }}
      />
    </Section>
  );
}

/* ------------------------------------------------------------------- tools */

const TOOLS: { group: string; items: { name: string; risk: string; text: string; needs?: string }[] }[] = [
  {
    group: 'Shell',
    items: [
      { name: 'bash', risk: 'exec', text: 'Run a command, or start it in the background.' },
      { name: 'bash_output', risk: 'read', text: 'Read new output of a background process.' },
      { name: 'kill_bash', risk: 'exec', text: 'Stop a background process.' },
    ],
  },
  {
    group: 'Files',
    items: [
      { name: 'read', risk: 'read', text: 'Read a file as numbered lines; images come back as pictures.' },
      { name: 'write', risk: 'write', text: 'Create or overwrite a file.' },
      { name: 'edit', risk: 'write', text: 'Replace an exact piece of text in a file.' },
      { name: 'multi_edit', risk: 'write', text: 'Several edits to one file, all or nothing.' },
      { name: 'glob', risk: 'read', text: 'Find files by pattern, newest first.' },
      { name: 'grep', risk: 'read', text: 'Search file contents with a regular expression.' },
      { name: 'ls', risk: 'read', text: 'List a folder.' },
    ],
  },
  {
    group: 'Web',
    items: [
      { name: 'web_fetch', risk: 'network', text: 'Fetch a public page as Markdown or text. Private and local addresses are refused.' },
      { name: 'web_search', risk: 'network', text: 'Search the web through the Moon-Pie server.', needs: 'agents' },
      { name: 'browser', risk: 'network', text: 'A private Chromium window for sites that need JavaScript: open, read, click, type, screenshot. Asks before sending a form.' },
    ],
  },
  {
    group: 'Planning and helpers',
    items: [
      { name: 'todo_write', risk: 'read', text: 'Keep the task list you see next to the conversation.' },
      { name: 'memory', risk: 'write', text: 'List, read, write and delete memories.' },
      { name: 'skill', risk: 'read', text: "Load a skill's instructions." },
      { name: 'agent', risk: 'read', text: 'Hand a task to one sub-agent and get its report.' },
      { name: 'batch', risk: 'read', text: 'Run several sub-agents in parallel.' },
      { name: 'ask_user', risk: 'read', text: 'Ask you a question, with choices.' },
    ],
  },
  {
    group: 'Notify and schedule',
    items: [
      { name: 'notify_me', risk: 'network', text: 'Message you on the chat apps linked to the server (Telegram, Discord, Slack, Matrix). Needs "Chat apps" under Notifications.', needs: 'agents' },
      { name: 'schedule_task', risk: 'exec', text: 'Draft a scheduled task that runs later by itself. Always asks you first (unless Don\'t ask mode).' },
    ],
  },
  { group: 'Computer', items: [{ name: 'computer', risk: 'computer', text: 'Screenshot, click, type, scroll, drag and press keys. Only in sessions where you turn computer control on.' }] },
];

function ToolsSection() {
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const disabled = new Set(settings.tools.disabled);
  const scopes = settings.servers.find((s) => s.id === settings.activeServerId)?.scopes ?? [];
  const toggle = (name: string, on: boolean) => {
    const next = new Set(disabled);
    if (on) next.delete(name);
    else next.add(name);
    void update({ tools: { disabled: [...next].sort() } });
  };
  return (
    <Section>
      {TOOLS.map((g) => (
        <Card key={g.group} variant="flat" title={g.group}>
          <div className="toollist">
            {g.items.map((t) => {
              const missing = t.needs && !scopes.includes(t.needs) && !scopes.includes('admin');
              return (
                <div key={t.name} className="toolrow" data-testid="tool-toggle" data-tool={t.name} data-enabled={!disabled.has(t.name)}>
                  <div className="grow">
                    <div className="row row--wrap">
                      <span className="mono toolrow__name">{t.name}</span>
                      <Badge size="sm" tone={t.risk === 'read' ? 'neutral' : t.risk === 'computer' ? 'gold' : t.risk === 'network' ? 'info' : 'warn'}>
                        {t.risk}
                      </Badge>
                      {missing && (
                        <Badge size="sm" tone="warn" outline>
                          needs the {t.needs} scope on your key
                        </Badge>
                      )}
                    </div>
                    <div className="muted small">{t.text}</div>
                  </div>
                  <Switch checked={!disabled.has(t.name)} onChange={(v) => toggle(t.name, v)} aria-label={`Enable ${t.name}`} />
                </div>
              );
            })}
          </div>
        </Card>
      ))}
      <BrowserSettingsCard />
      <p className="muted small">MCP tools are switched on the MCP screen. Saving memories on its own is switched on the Memory screen.</p>
    </Section>
  );
}

/* ------------------------------------------------------------------- shell */

function ShellSection() {
  const settings = useSettings();
  const app = useApp((s) => s.app)!;
  const update = useApp((s) => s.updateSettings);
  const [path, setPath] = useState(settings.shell.path ?? '');
  useEffect(() => setPath(settings.shell.path ?? ''), [settings.shell.path]);
  const dirty = (settings.shell.path ?? '') !== path.trim();
  const valid = path.trim() === '' || path.trim().startsWith('/') || /^[A-Za-z]:[\\/]/.test(path.trim());
  return (
    <Section>
      <Card pad variant="flat">
        <div className="stack">
          <Field label="Shell program" hint={`Empty uses the system default: ${app.platform === 'win32' ? 'PowerShell' : 'bash, or sh when bash is missing'}.`} error={!valid ? 'Enter the full path of the program.' : undefined}>
            <PathField value={path} onChange={setPath} kind="file" placeholder={app.platform === 'win32' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : '/bin/zsh'} title="Choose a shell" testId="settings-shell" />
          </Field>
          <div className="row">
            <Button variant="primary" disabled={!dirty || !valid} onClick={() => void update({ shell: { path: path.trim() || null } })} data-testid="settings-shell-save">
              Save
            </Button>
            {settings.shell.path && (
              <Button variant="ghost" onClick={() => void update({ shell: { path: null } })}>
                Use the system default
              </Button>
            )}
          </div>
          <p className="muted small">The permission rules understand bash-style shells and PowerShell. With another shell, more commands are treated as unknown and ask first.</p>
        </div>
      </Card>
    </Section>
  );
}

/* -------------------------------------------------------------------- data */

function DataSection() {
  const app = useApp((s) => s.app)!;
  const fail = useApp((s) => s.fail);
  const [path, setPath] = useState(app.dataDir);
  const [restart, setRestart] = useState(false);
  const custom = app.dataDir !== app.defaultDataDir;
  const [mode, setMode] = useState<'copy' | 'use-existing'>('copy');
  const [busy, setBusy] = useState(false);
  const progress = useApp((st) => st.dataCopy);
  const apply = async (target: string | null) => {
    setBusy(true);
    useApp.setState({ dataCopy: null });
    try {
      const res = await call('app.setDataDir', { path: target, mode });
      if (res.copied) useApp.getState().toast('ok', 'Data copied and verified', `${res.copied.files} files, ${(res.copied.bytes / 1024 / 1024).toFixed(1)} MB. The old folder was left as it is.`);
      if (res.restartRequired) setRestart(true);
      else useApp.getState().toast('info', 'Already using that folder');
    } catch (err) {
      fail(err, 'Could not change the data folder');
    } finally {
      setBusy(false);
    }
  };
  const STORED: [string, string][] = [
    ['settings.json', 'Your settings, server profiles (without keys), SSH hosts and MCP servers.'],
    ['secrets.json', 'Ciphertext only: keys and passwords encrypted by the system keychain.'],
    ['sessions/ and events/', 'Transcripts and the replay log of every session.'],
    ['fleets/', 'Fleet definitions, per-agent logs and results.'],
    ['harness/', 'Global memory, your skills, and the "always allow" rules.'],
    ['known_hosts', 'SSH host keys you trusted in the app.'],
    ['logs/', 'The app log and the permission decision log.'],
  ];
  return (
    <Section>
      <Card pad variant="flat">
        <div className="stack">
          <Field label="Location" hint={custom ? `The default is ${app.defaultDataDir}` : 'This is the default location.'}>
            <PathField value={path} onChange={setPath} title="Choose a data folder" testId="settings-datadir" />
          </Field>
          <Segmented<'copy' | 'use-existing'>
            aria-label="What to do with the data"
            value={mode}
            onChange={setMode}
            options={[
              { value: 'copy', label: <span data-testid="datadir-mode-copy">Copy my data there</span>, title: 'Copies settings, sessions, fleets, memory, skills and stored keys, then checks every file' },
              { value: 'use-existing', label: <span data-testid="datadir-mode-existing">Use what is there (or start fresh)</span>, title: 'Only points the app at the folder; nothing is copied' },
            ]}
          />
          {busy && progress && (
            <div className="stack stack--tight" data-testid="datadir-progress">
              <Meter value={progress.total ? progress.done / progress.total : undefined} label="Copying" />
              <span className="muted tiny mono truncate">
                {progress.done} / {progress.total} · {progress.file}
              </span>
            </div>
          )}
          <div className="row row--wrap">
            <Button variant="primary" loading={busy} disabled={path.trim() === app.dataDir || !path.trim()} onClick={() => void apply(path.trim())} data-testid="settings-datadir-apply">
              {mode === 'copy' ? 'Copy and switch' : 'Use this folder'}
            </Button>
            {custom && (
              <Button onClick={() => void apply(null)} data-testid="settings-datadir-reset">
                Back to the default
              </Button>
            )}
            <Button variant="ghost" icon={<FolderOpen size={15} />} onClick={() => void callOrToast('app.openFolder', { path: app.dataDir }, 'Could not open the folder').then((ok) => ok === false && useApp.getState().toast('warn', 'Could not open the folder'))}>
              Open folder
            </Button>
          </div>
          <p className="muted small">"Copy my data there" copies everything listed below into the new folder and checks each file against the original before the switch; if anything differs, nothing changes. The old folder is never deleted: remove it yourself once you are happy. "Use what is there" copies nothing. Stored keys stay tied to this computer's keychain. The switch takes effect after a restart.</p>
          <dl className="kv">
            {STORED.map(([k, v]) => (
              <div key={k} style={{ display: 'contents' }}>
                <dt className="mono">{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      </Card>
      <ConfirmDialog open={restart} onClose={() => setRestart(false)} title="Restart to switch folders?" description="Moon-Pie uses the new data folder after a restart. Running agents are stopped." confirmLabel="Restart now" onConfirm={() => void callOrToast('app.relaunch', undefined, 'Could not restart')} />
    </Section>
  );
}

/* ----------------------------------------------------------- notifications */

/* ------------------------------------------------------------------- swarm */

function SwarmSection() {
  const settings = useSettings();
  const sw = settings.swarm;
  const update = useApp((s) => s.updateSettings);
  const models = useModels(settings.activeServerId);
  const [capacity, setCapacity] = useState<{ swarm: { max_sessions: number; enabled: boolean }; models: { id: string; parallel_now: number; parallel_max: number; slots_per_replica: number; replicas: number; can_add_max: number }[] } | null>(null);
  useEffect(() => {
    void call('server.capacity', { serverId: settings.activeServerId }).then((c) => setCapacity(c as never)).catch(() => setCapacity(null));
  }, [settings.activeServerId]);
  const model = capacity?.models.find((m) => m.id === (sw.workerModel ?? settings.defaults.model)) ?? capacity?.models[0];
  const modelOptions = [{ value: '', label: "The session's model" }, ...models.map((m) => ({ value: m.id, label: m.label === m.id ? m.id : `${m.label} (${m.id})` }))];
  return (
    <Section>
      <Card pad variant="flat">
        <Row title="Swarm mode" hint="Auto: when you give agentic work, a planner decides whether splitting it pays off (small or step-by-step tasks run as one agent, and the session says so). Always: split whenever the planner can. Each session can override this in its composer.">
          <Segmented<'off' | 'auto' | 'always'>
            size="sm"
            aria-label="Swarm mode"
            value={sw.mode}
            onChange={(v) => void update({ swarm: { mode: v } })}
            options={[
              { value: 'off', label: 'Off' },
              { value: 'auto', label: 'Auto' },
              { value: 'always', label: 'Always' },
            ]}
          />
        </Row>
        <Row
          title="Parallel sessions"
          hint={
            capacity && model
              ? `The server can run ${model.parallel_now} at once now and up to ${model.parallel_max} when it adds replicas (${model.slots_per_replica} per GPU); your key may announce ${capacity.swarm.max_sessions}. Empty = use what the server reports (at most 16).`
              : 'Empty = use what the server reports (at most 16).'
          }
        >
          <NumberBox value={sw.maxParallel || null} nullable min={1} max={64} placeholder="as the server says" width={170} onCommit={(v) => void update({ swarm: { maxParallel: v ?? 0 } })} testId="settings-swarm-parallel" />
        </Row>
        <Row title="GPUs to use" hint="Caps a swarm at this many model replicas' worth of sessions. Empty = as many as the work needs; the server never takes a card from work that is running, and gives cards back when image, 3D, sound or video jobs arrive.">
          <NumberBox value={sw.maxGpus} nullable min={1} max={16} placeholder="as needed" width={130} onCommit={(v) => void update({ swarm: { maxGpus: v } })} testId="settings-swarm-gpus" />
        </Row>
        <Row title="Isolation" hint="File locks: workers share the folder and never edit the same file at once. Git worktrees: each worker gets its own checkout; results are merged back at the end, and conflicts go to the integrator.">
          <Segmented<'locks' | 'worktrees'>
            size="sm"
            aria-label="Isolation"
            value={sw.isolation}
            onChange={(v) => void update({ swarm: { isolation: v } })}
            options={[
              { value: 'locks', label: 'File locks' },
              { value: 'worktrees', label: 'Git worktrees' },
            ]}
          />
        </Row>
        <Row title="Budget per task" hint="A swarm stops cleanly when it reaches any of these.">
          <div className="row" style={{ gap: 8 }}>
            <NumberBox value={sw.budget.maxAgents} min={2} max={64} width={110} suffix="agents" onCommit={(v) => v !== null && void update({ swarm: { budget: { ...sw.budget, maxAgents: v } } })} testId="settings-swarm-agents" />
            <NumberBox value={sw.budget.maxTokens} min={10000} max={100000000} step={100000} width={170} suffix="tokens" onCommit={(v) => v !== null && void update({ swarm: { budget: { ...sw.budget, maxTokens: v } } })} testId="settings-swarm-tokens" />
            <NumberBox value={sw.budget.maxMinutes} min={1} max={1440} width={110} suffix="min" onCommit={(v) => v !== null && void update({ swarm: { budget: { ...sw.budget, maxMinutes: v } } })} testId="settings-swarm-minutes" />
          </div>
        </Row>
      </Card>
      <Card pad variant="flat">
        <Row title="Orchestrator model" hint="The coordinator of new orchestrator sessions: it plans, briefs workers, relays between them and talks with you. Each session can change it.">
          <Select<string> value={sw.orchestratorModel ?? ''} onChange={(v) => void update({ swarm: { orchestratorModel: v || null } })} aria-label="Orchestrator model" options={modelOptions} />
        </Row>
        <Row title="Worker model" hint="The model workers (and swarm sub-agents) run on. A larger coordinator with smaller, faster workers, or the other way round.">
          <Select<string> value={sw.workerModel ?? ''} onChange={(v) => void update({ swarm: { workerModel: v || null } })} aria-label="Worker model" options={modelOptions} />
        </Row>
      </Card>
    </Section>
  );
}

function NotificationsSection() {
  const n = useSettings().notifications;
  const update = useApp((s) => s.updateSettings);
  const toast = useApp((s) => s.toast);
  return (
    <Section>
      <Card pad variant="flat">
        <Row title="An agent needs approval" hint="Also counted on the tray icon and the bell in the title bar.">
          <Switch checked={n.approval} onChange={(v) => void update({ notifications: { approval: v } })} aria-label="Notify when an agent needs approval" />
        </Row>
        <Row title="An agent or fleet finished">
          <Switch checked={n.finished} onChange={(v) => void update({ notifications: { finished: v } })} aria-label="Notify when an agent finishes" />
        </Row>
        <Row
          title={
            <span className="row">
              <MessagesSquare size={15} aria-hidden /> Chat apps
            </span>
          }
          hint="Agents may message you on the chat apps linked to your server (notify_me), and local schedules send their results there too. Link a chat on the server under Settings → Channels."
        >
          <Switch checked={n.chats} onChange={(v) => void update({ notifications: { chats: v } })} aria-label="Agents and local schedules may message my chat apps" />
        </Row>
        <Row
          title={
            <span className="row">
              <Activity size={15} aria-hidden /> Server health alerts
            </span>
          }
          hint="Problems the health watchdog of your servers finds (site down, tunnel, disk, GPU errors), and when they are fixed. Clicking one opens the incident in the browser. Needs a key with the monitor:read scope; which alerts reach this app is set on the server under Watchdog."
        >
          <Switch checked={n.serverAlerts} onChange={(v) => void update({ notifications: { serverAlerts: v } })} aria-label="Show server health alerts" />
        </Row>
        <Row title="Try it" hint="Sends one notification now.">
          <Button icon={<Bell size={15} />} onClick={() => void callOrToast('app.notifyTest', undefined, 'Could not send the notification').then((ok) => ok !== undefined && toast(ok ? 'ok' : 'warn', ok ? 'Notification sent' : 'This desktop does not show notifications'))} data-testid="notify-test">
            Send a test
          </Button>
        </Row>
      </Card>
    </Section>
  );
}

/* ----------------------------------------------------------------- updates */

function UpdatesSection() {
  const settings = useSettings();
  const app = useApp((s) => s.app)!;
  const status = useApp((s) => s.update);
  const update = useApp((s) => s.updateSettings);
  const setSettings = useApp((s) => s.setSettings);
  const fail = useApp((s) => s.fail);
  const server = settings.servers.find((s) => s.id === settings.activeServerId) ?? null;
  const derived = server ? derivedFeedUrl(server.url) : '';
  const isCustom = !!server?.updateUrl && !isDerivedFeed(server.updateUrl, server.url);
  const [custom, setCustom] = useState(isCustom);
  const [url, setUrl] = useState(server?.updateUrl ?? '');
  const [checking, setChecking] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; url: string; version: string | null; error: string | null } | null>(null);
  // The address follows the active server profile: switching profiles switches the feed.
  useEffect(() => {
    setCustom(isCustom);
    setUrl(server?.updateUrl ?? '');
    setTest(null);
  }, [server?.id, server?.updateUrl]);
  const urlError = custom ? checkUpdateUrl(url) : null;
  const u = settings.updates;
  const check = async () => {
    setChecking(true);
    try {
      useApp.setState({ update: await call('updates.check') });
    } catch (err) {
      fail(err);
    } finally {
      setChecking(false);
    }
  };
  const runTest = async () => {
    setTesting(true);
    try {
      setTest(await call('updates.test', custom && url.trim() && !urlError ? { url: url.trim() } : undefined));
    } catch (err) {
      fail(err);
    } finally {
      setTesting(false);
    }
  };
  const saveCustom = async (value: string | null) => {
    if (!server) return;
    try {
      await call('servers.setUpdateUrl', { id: server.id, url: value });
      setSettings(await call('settings.get'));
    } catch (err) {
      fail(err, 'Could not save the update address');
    }
  };
  const state = u.source === 'off' ? 'disabled' : status?.state === 'disabled' ? 'idle' : (status?.state ?? 'idle');
  const LABEL: Record<string, string> = { disabled: 'Off', idle: 'Not checked yet', checking: 'Checking…', available: 'Update available', 'not-available': 'Up to date', 'no-feed': 'No updates published yet', downloading: 'Downloading', downloaded: 'Ready to install', error: 'Check failed' };
  return (
    <Section>
      <VersionHero app={app} status={status ?? null} state={state} />
      <Card pad variant="flat">
        <Row title={<>Get updates from <DesktopHelp helpKey="ui.desktop.updates" label="Updates" chip /></>} hint="Automatic tries your server first, then the GitHub Releases of Moon-Pie (public repositories only). Checks a few seconds after start and every six hours.">
          <span data-testid="updates-source" data-value={u.source}>
            <Select<'auto' | 'server' | 'github' | 'off'>
              value={u.source}
              onChange={(v) => void update({ updates: { source: v } })}
              aria-label="Update source"
              options={[
                { value: 'auto', label: 'Automatic (server, then GitHub)' },
                { value: 'server', label: 'My server only' },
                { value: 'github', label: 'GitHub only' },
                { value: 'off', label: 'Off' },
              ]}
              style={{ width: 260 }}
            />
          </span>
        </Row>
        <Row title="Channel" hint="Pre-releases are test builds; they can be less stable.">
          <Segmented size="sm" aria-label="Channel" value={u.channel} onChange={(v) => void update({ updates: { channel: v as 'stable' | 'prerelease' } })} options={[{ value: 'stable', label: 'Stable' }, { value: 'prerelease', label: 'Pre-release' }]} />
        </Row>
        <Row title="Download updates in the background" hint="Off: only tell me when a new version is out.">
          <Switch checked={u.autoDownload} onChange={(v) => void update({ updates: { autoDownload: v } })} aria-label="Download updates in the background" />
        </Row>
        <Row title="Update address" hint={server ? `Follows the server you are connected to (${server.name}).` : 'Add a server first; its address gives the update address.'}>
          <div className="stack stack--tight" style={{ width: 400 }}>
            <div className="row">
              <code className="mono selectable grow truncate" data-testid="updates-derived" title={custom ? url : derived}>{custom ? url || '…' : derived || '—'}</code>
              <Button size="sm" loading={testing} disabled={!server || (custom && !!urlError)} onClick={() => void runTest()} data-testid="updates-test">
                Test
              </Button>
            </div>
            <label className="row" style={{ gap: 8 }}>
              <Switch
                checked={custom}
                disabled={!server}
                onChange={(v) => {
                  setCustom(v);
                  if (!v && server?.updateUrl) void saveCustom(null);
                }}
                aria-label="Use a custom update address"
              />
              <span className="small">Use a custom update address</span>
            </label>
            {custom && (
              <div className="row">
                <Input className="mono grow" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://downloads.example.com/moonpie/" invalid={!!url.trim() && !!urlError} spellCheck={false} data-testid="updates-url" />
                <Button size="sm" disabled={!!urlError || url.trim() === (server?.updateUrl ?? '')} onClick={() => void saveCustom(url.trim())}>
                  Save
                </Button>
              </div>
            )}
            {custom && url.trim() && urlError && <span className="small danger">{urlError}</span>}
            {test && (
              <span className="small" data-testid="updates-test-result" data-ok={test.ok}>
                {test.ok ? `Found version ${test.version} at ${test.url}` : `${test.url}: ${test.error}`}
              </span>
            )}
          </div>
        </Row>
        <Row
          title={
            <span className="row">
              Status <Badge tone={state === 'error' ? 'danger' : state === 'available' || state === 'downloaded' ? 'gold' : state === 'not-available' ? 'ok' : 'neutral'} data-testid="updates-status" data-state={state}>{status?.downgrade && (state === 'downloading' || state === 'downloaded' || state === 'checking') ? 'Going back' : status?.held && state === 'available' ? 'Skipped (you went back)' : LABEL[state]}{status?.version && state !== 'disabled' ? ` · ${status.version}` : ''}{state === 'downloading' && status?.percent !== undefined ? ` · ${status.percent}%` : ''}</Badge>
            </span>
          }
          hint={state === 'error' || state === 'no-feed' ? status?.error : `This is version ${app.version}.${status?.url ? ` Feed: ${status.url}.` : ''}`}
        >
          <div className="row">
            <Button loading={checking} disabled={u.source === 'off'} icon={<RefreshCw size={15} />} onClick={() => void check()} data-testid="updates-check">
              Check for updates
            </Button>
          </div>
        </Row>
        {status?.skipped && status.skipped.length > 0 && (
          <div className="muted small" data-testid="updates-skipped">
            {status.skipped.map((x) => (
              <div key={x.feed}>Skipped {x.feed}: {x.error}</div>
            ))}
          </div>
        )}
      </Card>
      <RollbackCard />
      <Callout tone="info" title="How this copy updates">
        {status?.kind ? updateCapabilityText(status) : 'Updates work in the installed app only.'}
      </Callout>
    </Section>
  );
}

function updateCapabilityText(status: UpdateStatus): string {
  const lines: Record<string, string> = {
    nsis: 'Installed with the Windows installer: new versions download in the background and install when you restart Moon-Pie.',
    appimage: 'AppImage: new versions download in the background and replace the AppImage file when you restart.',
    'mac-signed': 'Signed Mac app: new versions download in the background and install when you restart.',
    portable: 'Portable Windows app: it cannot replace itself. You are told when a new version is out and get a link to the file.',
    deb: 'Installed from a .deb package: you are told when a new version is out, with the file and the apt command to install it.',
    rpm: 'Installed from an .rpm package: you are told when a new version is out, with the file and the dnf command.',
    'mac-unsigned': 'This Mac build is not signed with an Apple certificate, so macOS will not let it replace itself. You are told when a new version is out and get the disk image.',
    other: 'You are told when a new version is out and get a link to the file.',
    dev: 'Development build: updates only work in the installed app.',
  };
  return lines[status.kind ?? 'other'] ?? lines.other!;
}

/* ----------------------------------------------------------------- privacy */

function PrivacySection() {
  return (
    <Section>
      <Card pad className="privacy" data-testid="telemetry-none">
        <div className="row row--top" style={{ gap: 14 }}>
          <span className="secrets__icon" data-tone="ok">
            <EyeOff size={20} />
          </span>
          <div className="stack stack--tight">
            <h3>Telemetry: none.</h3>
            <p className="dim">Moon-Pie collects nothing about you or your work. There is no analytics, no usage statistics and no crash reporting, and there is no account.</p>
          </div>
        </div>
      </Card>
      <Card variant="flat" title="Where the app connects">
        <ul className="plainlist">
          <li>
            <strong>The Moon-Pie servers you add.</strong> Conversations, tool results and screenshots an agent takes go to the model there, with your API key.
          </li>
          <li>
            <strong>SSH hosts you add,</strong> when a session or fleet works on them.
          </li>
          <li>
            <strong>MCP servers you configure,</strong> when they are enabled.
          </li>
          <li>
            <strong>Websites an agent fetches</strong> with the web tools, subject to the permission mode.
          </li>
          <li>
            <strong>The update address,</strong> only if you turn updates on.
          </li>
        </ul>
        <p className="muted small" style={{ marginTop: 10 }}>The window itself has no network access at all: every connection is made by the app's main process, and only to the places above. What the server stores about requests is up to whoever runs it.</p>
      </Card>
    </Section>
  );
}

/* ------------------------------------------------------------- diagnostics */

function DiagnosticsSection() {
  const app = useApp((s) => s.app)!;
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const [busy, setBusy] = useState(false);
  const exportIt = async () => {
    setBusy(true);
    try {
      const res = await call('app.diagnostics');
      if (res.path) toast('ok', 'Diagnostics saved', res.path);
    } catch (err) {
      fail(err, 'Could not export diagnostics');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Section>
        <Card pad variant="flat">
          <Row title="Export diagnostics" hint="Versions, settings, connection states and the recent app log. API keys, passwords, tokens and private keys are removed, and your home folder is written as ~. No transcripts are included.">
            <Button variant="primary" loading={busy} icon={<Download size={15} />} onClick={() => void exportIt()} data-testid="settings-diagnostics">
              Export…
            </Button>
          </Row>
          {!app.packaged && (
            <Row title="Developer tools" hint="Opens the browser inspector for this window (development builds only).">
              <Button variant="ghost" icon={<MonitorCog size={15} />} onClick={() => void call('app.window', { action: 'devtools' }).catch(() => undefined)}>
                Toggle
              </Button>
            </Row>
          )}
        </Card>
      </Section>
      <Section title="About">
        <AboutVersions app={app} />
        {app.packaged && <RollbackCard />}
      </Section>
      <Section title="Fleet">
        <Card pad variant="flat">
          <Row title="Default agents at a time" hint="The starting value in the fleet launcher. The server's queue decides how many really run at once.">
            <NumberBox value={settings.fleet.defaultConcurrency} min={1} max={MAX_FLEET_CONCURRENCY} onCommit={(v) => v !== null && void update({ fleet: { defaultConcurrency: v } })} testId="settings-fleet-concurrency" />
          </Row>
        </Card>
      </Section>
    </>
  );
}

/* --------------------------------------------------------------- shortcuts */

const ACCEL_MODS = new Set(['Control', 'Ctrl', 'CommandOrControl', 'CmdOrCtrl', 'Alt', 'AltGr', 'Shift', 'Super', 'Meta', 'Command', 'Cmd', 'Option']);
const ACCEL_KEYS = /^([A-Z0-9]|F([1-9]|1[0-9]|2[0-4])|Escape|Esc|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Pause|PrintScreen|Plus|[`\-=[\];',./\\])$/;

/** Electron accelerator: at least one modifier, then exactly one key. */
export function checkAccelerator(text: string): string | null {
  const parts = text.split('+').map((p) => p.trim());
  if (parts.length < 2 || parts.some((p) => !p)) return 'Use at least one modifier and a key, for example Control+Alt+Escape.';
  const key = parts[parts.length - 1]!;
  const mods = parts.slice(0, -1);
  const bad = mods.find((m) => !ACCEL_MODS.has(m));
  if (bad) return `"${bad}" is not a modifier. Use Control, Alt, Shift, Super or (on a Mac) Command and Option.`;
  if (new Set(mods).size !== mods.length) return 'A modifier is listed twice.';
  if (!ACCEL_KEYS.test(key)) return `"${key}" is not a key name. Use a letter, a digit, F1 to F24, or a name such as Escape, Space or Pause.`;
  return null;
}

function prettyKeys(accel: string): ReactNode {
  return acceleratorParts(accel, platform).map((p, i) => (
    <span key={i} className="row" style={{ gap: 4 }}>
      {i > 0 && <span className="muted">+</span>}
      <Kbd>{p}</Kbd>
    </span>
  ));
}

function ShortcutsSection() {
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const [hotkey, setHotkey] = useState(settings.computer.panicHotkey);
  const [registered, setRegistered] = useState<boolean | null>(null);
  useEffect(() => setHotkey(settings.computer.panicHotkey), [settings.computer.panicHotkey]);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => void call('computer.capabilities').then((c) => live && setRegistered(c.panicHotkeyRegistered), () => {}), 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [settings.computer.panicHotkey]);
  const error = checkAccelerator(hotkey.trim());
  const ROWS: [ReactNode, string][] = [
    [<Kbd key="k">Enter</Kbd>, 'Send the message. While the agent works, it steers the agent instead.'],
    [<span key="k" className="row" style={{ gap: 4 }}><Kbd>Shift</Kbd><span className="muted">+</span><Kbd>Enter</Kbd></span>, 'New line in the message box.'],
    [<Kbd key="k">Esc</Kbd>, 'Interrupt the agent in the session on screen. Also closes dialogs and menus.'],
    [<span key="k" className="row" style={{ gap: 4 }}><Kbd>{primaryModifier(platform)}</Kbd><span className="muted">+</span><Kbd>K</Kbd></span>, 'Search screens, sessions and actions.'],
    [<Kbd key="k">/</Kbd>, 'At the start of a message: commands such as /model, /mode, /clear, /compact, /memory, /skills, /agents.'],
    [<Kbd key="k">@</Kbd>, 'Mention a file from the working folder, with fuzzy search.'],
    [<span key="k" className="row" style={{ gap: 4 }}><Kbd>↑</Kbd><Kbd>↓</Kbd><Kbd>Tab</Kbd></span>, 'Move through and pick from the command and file lists.'],
  ];
  return (
    <>
      <Section>
        <Card pad variant="flat">
          <div className="shortcuts">
            {ROWS.map(([keys, text], i) => (
              <div key={i} className="shortcuts__row">
                <span className="shortcuts__keys">{keys}</span>
                <span className="dim">{text}</span>
              </div>
            ))}
            <div className="shortcuts__row">
              <span className="shortcuts__keys">{prettyKeys(settings.computer.panicHotkey)}</span>
              <span className="dim">
                <strong>Panic:</strong> stop every agent at once. Works from any application, even when Moon-Pie is in the background.
              </span>
            </div>
          </div>
        </Card>
      </Section>
      <Section title="Panic hotkey" description="A system-wide shortcut. Pick something no other program uses.">
        <Card pad variant="flat">
          <div className="stack">
            <Field label="Shortcut" error={hotkey.trim() !== settings.computer.panicHotkey && error ? error : undefined} hint="Written as names joined by +. Modifiers: Control, Alt, Shift, Super. Then one key: a letter, a digit, F1 to F24, Escape, Space, Pause…">
              <div className="row">
                <Input className="mono" style={{ width: 300 }} value={hotkey} onChange={(e) => setHotkey(e.target.value)} spellCheck={false} data-testid="panic-hotkey" invalid={!!error} />
                <Button variant="primary" disabled={!!error || hotkey.trim() === settings.computer.panicHotkey} onClick={() => void update({ computer: { panicHotkey: hotkey.trim() } })} data-testid="panic-hotkey-save">
                  Save
                </Button>
                {registered !== null && (
                  <Badge tone={registered ? 'ok' : 'warn'} dot data-testid="panic-hotkey-state" data-registered={registered}>
                    {registered ? 'Active' : 'Could not be registered'}
                  </Badge>
                )}
              </div>
            </Field>
            {registered === false && <p className="muted small">The system refused this shortcut: another program may hold it, or this desktop does not allow global shortcuts (some Wayland sessions). "Stop all" in the title bar and in the tray menu always works.</p>}
          </div>
        </Card>
      </Section>
    </>
  );
}

/* ------------------------------------------------------------------ screen */

const RENDER: Record<SectionId, () => ReactNode> = {
  servers: () => <ServersSection />,
  models: () => <ModelsSection />,
  tuning: () => <AgentTuningSection />,
  instructions: () => <InstructionsSection />,
  swarm: () => <SwarmSection />,
  profiles: () => <AgentProfilesSection />,
  appearance: () => <AppearanceSection />,
  permissions: () => <PermissionsSection />,
  tools: () => <ToolsSection />,
  shell: () => <ShellSection />,
  data: () => <DataSection />,
  desktop: () => <DesktopSection />,
  notifications: () => <NotificationsSection />,
  updates: () => <UpdatesSection />,
  privacy: () => <PrivacySection />,
  diagnostics: () => <DiagnosticsSection />,
  shortcuts: () => <ShortcutsSection />,
};

export default function SettingsScreen() {
  const routeArg = useApp((s) => s.routeArg);
  const isSection = (v: unknown): v is SectionId => typeof v === 'string' && SECTIONS.some((s) => s.id === v);
  const [section, setSection] = useState<SectionId>(() => (isSection(routeArg) ? routeArg : isSection(useApp.getState().ui.settingsSection) ? (useApp.getState().ui.settingsSection as SectionId) : 'servers'));
  useEffect(() => {
    if (isSection(routeArg)) setSection(routeArg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeArg]);
  const pick = (id: SectionId) => {
    setSection(id);
    void call('app.saveUi', { state: { settingsSection: id } }).catch(() => {});
  };
  const current = useMemo(() => SECTIONS.find((s) => s.id === section)!, [section]);
  return (
    <div className="split settings" data-testid="settings-screen" data-section={section}>
      <nav className="split__side settings__nav" aria-label="Settings sections">
        <div className="settings__navhead">
          <SettingsIcon size={16} /> Settings
        </div>
        {SECTIONS.map((s) => (
          <button key={s.id} type="button" className="settings__navbtn" aria-current={section === s.id ? 'page' : undefined} onClick={() => pick(s.id)} data-testid={`settings-nav-${s.id}`}>
            <IconTile icon={s.Icon} tone={s.tone} size="sm" variant={section === s.id ? 'solid' : 'soft'} />
            {s.label}
          </button>
        ))}
      </nav>
      <div className="split__main">
        <div className="page">
          <div className="page__inner page__inner--narrow" key={section}>
            <PageHeader icon={section === 'servers' ? <Database size={22} /> : section === 'models' ? <SlidersHorizontal size={22} /> : <current.Icon size={22} />} tone={current.tone} title={current.label} description={current.description} />
            {RENDER[section]()}
          </div>
        </div>
      </div>
    </div>
  );
}
