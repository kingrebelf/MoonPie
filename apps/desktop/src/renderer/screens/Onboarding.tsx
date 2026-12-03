import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowLeft, ArrowRight, Boxes, Check, Eye, EyeOff, Hand, KeyRound, LayoutGrid, LockOpen, Minus, PlugZap, ShieldCheck, TerminalSquare, X } from 'lucide-react';
import { Badge, Button, Callout, Field, HeroOrbit, IconTile, Input, Logo, NightSky, SuccessSlice, Switch, Tooltip } from '@moonpie/ui';
import { MODEL_PRESETS, PERMISSION_MODES, type ConnectionTest, type PermissionMode } from '../../shared/types';
import { sendsKeyInClearText } from '../../shared/deeplink';
import { call, errorMessage } from '../lib/ipc';
import { sameProbe } from '../lib/sequence';
import { useApp } from '../lib/store';
import { BypassConfirm, MODE_ICONS } from '../components/common';
import './onboarding.css';

/** Shown under a server address that would carry the API key across a network unencrypted. */
export function ClearTextWarning() {
  return (
    <div data-testid="cleartext-warning">
      <Callout tone="warn" title="This address is not encrypted" icon={<LockOpen size={17} aria-hidden />}>
      With <code>http://</code> to a server outside your own network, the API key and everything the agents send travel in plain text: anyone on the way can read them and use the key. Use the server's <code>https://</code> address (a Cloudflare Tunnel, Tailscale or a reverse proxy gives it one).
      </Callout>
    </div>
  );
}

const STEPS = ['Server', 'Model', 'Permissions', 'Ready'];

function Steps({ step }: { step: number }) {
  return (
    <div className="onb__steps" aria-label={`Step ${step} of ${STEPS.length}`}>
      {STEPS.map((label, i) => {
        const n = i + 1;
        const state = n < step ? 'done' : n === step ? 'now' : 'todo';
        return (
          <div key={label} style={{ display: 'contents' }}>
            {i > 0 && <span className="onb__line" />}
            <span className="onb__step" data-state={state}>
              <i>{state === 'done' ? <Check size={12} strokeWidth={3} /> : n}</i>
              {label}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function ConnectionChecks({ test }: { test: ConnectionTest }) {
  return (
    <div className="checks" data-testid="connection-checks" data-ok={test.ok}>
      {test.steps.map((s, i) => (
        <div key={s.id} className="check" data-ok={String(s.ok)} style={{ animationDelay: `${i * 70}ms` }}>
          <span className="check__icon">{s.ok === true ? <Check size={13} strokeWidth={3} /> : s.ok === false ? <X size={13} strokeWidth={3} /> : <Minus size={13} />}</span>
          <span className="check__label">{s.label}</span>
          <span className="check__detail selectable">{s.detail}</span>
        </div>
      ))}
    </div>
  );
}

export default function Onboarding() {
  const app = useApp((s) => s.app)!;
  const settings = useApp((s) => s.settings)!;
  const setSettings = useApp((s) => s.setSettings);
  const updateSettings = useApp((s) => s.updateSettings);
  const existing = settings.servers.find((s) => s.id === settings.activeServerId) ?? null;
  const [step, setStep] = useState(0);
  const [url, setUrl] = useState(existing?.url ?? '');
  const [name, setName] = useState(existing?.name ?? '');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<ConnectionTest | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [model, setModel] = useState(settings.defaults.model);
  const [mode, setMode] = useState<PermissionMode>(settings.defaults.permissionMode === 'bypass' ? 'ask' : settings.defaults.permissionMode);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setTest(null);
    setTestError(null);
  }, [url, apiKey]);

  // Opened from a server's Downloads page (`moonpie://connect?server=...`): fill in the address, nothing more.
  const connectServer = useApp((s) => s.connectServer);
  const [fromLink, setFromLink] = useState(false);
  const [clipboardServer, setClipboardServer] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void call('app.pendingConnect').then((link) => {
      if (live && link) {
        setUrl(link.server);
        setFromLink(true);
      }
    }, () => {});
    void call('app.clipboardServer').then((clip) => live && clip && setClipboardServer(clip.server), () => {});
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (!connectServer) return;
    setUrl(connectServer);
    setFromLink(true);
    setStep((s) => (s === 0 ? 1 : s));
    useApp.getState().setConnectServer(null);
  }, [connectServer]);

  // The address and key on screen now: a test reply for other values is dropped (UI-31).
  const current = useRef({ url: '', key: '' });
  current.current = { url: url.trim(), key: apiKey.trim() };
  const runTest = async () => {
    const probe = { ...current.current };
    setTesting(true);
    setTestError(null);
    try {
      const res = await call('servers.test', { url: probe.url, ...(probe.key ? { apiKey: probe.key } : {}) });
      if (!sameProbe(probe, current.current)) return;
      setTest(res);
      if (res.ok) {
        const offered = res.models.map((m) => m.id);
        if (!offered.includes(model)) setModel(res.defaultModel && offered.includes(res.defaultModel) ? res.defaultModel : (offered[0] ?? model));
      }
    } catch (err) {
      if (sameProbe(probe, current.current)) setTestError(errorMessage(err));
    } finally {
      setTesting(false);
    }
  };

  // "Set up later": no server yet. The screens show their "No server" state and Settings can add one.
  const later = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      setSettings(await call('settings.update', { onboarded: true }));
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const finish = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      let host = 'Moon-Pie server';
      try {
        host = new URL(test?.url ?? url).host;
      } catch {
        /* keep the default */
      }
      await call('servers.save', { ...(existing ? { id: existing.id } : {}), name: name.trim() || host, url: test?.url ?? url.trim(), apiKey: apiKey.trim(), scopes: test?.scopes ?? [], makeActive: true });
      setSettings(await call('settings.update', { defaults: { model, permissionMode: mode }, onboarded: true }));
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const offered = test?.models ?? [];
  const modelChoices = [...MODEL_PRESETS, ...offered.filter((m) => !MODEL_PRESETS.some((p) => p.id === m.id)).map((m) => ({ id: m.id, label: m.id, blurb: 'Offered by this server.' }))];

  return (
    <div className="onb" data-testid="onboarding">
      <NightSky className="onb__sky" local />
      <div className="onb__bar">
        <div className="titlebar__brand">
          <Logo size={22} /> Moon-Pie
        </div>
        <div className="winctl" style={{ height: 42 }}>
          <button type="button" aria-label="Minimize" onClick={() => void call('app.window', { action: 'minimize' }).catch(() => undefined)}>
            <Minus size={15} />
          </button>
          <button type="button" aria-label="Close" data-close onClick={() => void call('app.window', { action: 'close' }).catch(() => undefined)}>
            <X size={16} />
          </button>
        </div>
      </div>
      <div className="onb__body">
        <AnimatePresence mode="wait">
          <motion.div key={step} className={`onb__card${step === 0 ? ' onb__card--wide' : ''}`} initial={{ opacity: 0, y: 18, scale: 0.985 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -12 }} transition={{ type: 'spring', stiffness: 260, damping: 26 }}>
            {step === 0 && (
              <>
                <div className="onb__hero">
                  <div>
                    <div className="mp-eyebrow">Welcome</div>
                    <h1>
                      Agents that work on <span className="mp-grad-text">your machines</span>
                    </h1>
                    <p>Moon-Pie runs coding and automation agents on this computer, on your SSH hosts or in a project on your Moon-Pie server. The model stays on the server; the work happens where you point it.</p>
                    <div className="row" style={{ marginTop: 24 }}>
                      <Button variant="gold" size="lg" iconRight={<ArrowRight size={18} />} onClick={() => setStep(1)} data-testid="onb-start">
                        Connect to a server
                      </Button>
                    </div>
                  </div>
                  <div className="onb__art">
                    <HeroOrbit />
                  </div>
                </div>
                <div className="onb__points">
                  <div className="onb__point">
                    <IconTile icon={TerminalSquare} tone="gold" size="md" />
                    <span>
                      <strong>A full tool suite</strong>Shell, files, search, web, memory, skills, MCP servers and computer control.
                    </span>
                  </div>
                  <div className="onb__point">
                    <IconTile icon={LayoutGrid} tone="orchid" size="md" />
                    <span>
                      <strong>Fleets</strong>Launch many agents at once and watch them on one board.
                    </span>
                  </div>
                  <div className="onb__point">
                    <IconTile icon={ShieldCheck} tone="mint" size="md" />
                    <span>
                      <strong>You decide</strong>Ask, Auto or Don't ask, with rules per tool and per folder.
                    </span>
                  </div>
                </div>
              </>
            )}

            {step === 1 && (
              <>
                <Steps step={1} />
                <div className="onb__title">
                  <IconTile icon={PlugZap} tone="ice" size="lg" />
                  <div>
                    <h2>Connect to your Moon-Pie server</h2>
                    <p className="onb__lead">You need the server's address and an API key from whoever runs it.</p>
                  </div>
                </div>
                <div className="stack">
                  <Field label="Server address" htmlFor="onb-url" hint={fromLink ? 'Filled in from the server you downloaded Moon-Pie from. Check it, then add your API key.' : 'For example https://moonpie.example.com or http://192.168.1.20:7700'}>
                    <Input id="onb-url" value={url} disabled={testing} onChange={(e) => setUrl(e.target.value)} placeholder="https://moonpie.example.com" spellCheck={false} autoFocus data-testid="onb-url" prefix={<PlugZap size={15} />} />
                  </Field>
                  {sendsKeyInClearText(url) && <ClearTextWarning />}
                  {clipboardServer && clipboardServer !== url.trim().replace(/\/+$/, '') && (
                    <div className="row" style={{ gap: 8 }} data-testid="onb-clipboard">
                      <span className="muted tiny">On your clipboard:</span>
                      <Button size="sm" variant="ghost" disabled={testing} onClick={() => setUrl(clipboardServer)}>
                        Use {clipboardServer}
                      </Button>
                    </div>
                  )}
                  <Field label="API key" htmlFor="onb-key" hint="Kept in your system keychain. It is never shown again after you save it.">
                    <Input
                      id="onb-key"
                      type={showKey ? 'text' : 'password'}
                      value={apiKey}
                      disabled={testing}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder="mp_…"
                      spellCheck={false}
                      autoComplete="off"
                      data-testid="onb-key"
                      prefix={<KeyRound size={15} />}
                      suffix={
                        <button type="button" className="mp-btn mp-btn--ghost mp-btn--sm mp-btn--icon" aria-label={showKey ? 'Hide key' : 'Show key'} onClick={() => setShowKey((v) => !v)}>
                          {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
                        </button>
                      }
                    />
                  </Field>
                  <Field label="Name" optional htmlFor="onb-name">
                    <Input id="onb-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Shown in the title bar, e.g. Studio server" data-testid="onb-name" />
                  </Field>
                  {!app.secrets.persistent && (
                    <Callout tone="warn" title={app.secrets.available ? 'No system keychain was found' : 'This system offers no way to encrypt the key'}>
                      {app.secrets.available ? (
                        <div className="stack stack--tight">
                          <span>Without a keychain (GNOME Keyring, KWallet) the key is kept only until you quit, and you enter it again next time.</span>
                          <Switch
                            checked={settings.security.allowWeakSecretStorage}
                            onChange={(v) => void updateSettings({ security: { allowWeakSecretStorage: v } })}
                            label="Save it anyway, with weak protection"
                            description="Encrypted with a key built into the app: it stops casual reading, not someone who copies your files."
                          />
                        </div>
                      ) : (
                        'The key is kept only until you quit, and you enter it again next time.'
                      )}
                    </Callout>
                  )}
                  <div className="row">
                    <Button variant="primary" loading={testing} disabled={!url.trim()} onClick={() => void runTest()} icon={<PlugZap size={16} />} data-testid="onb-test">
                      Test connection
                    </Button>
                    {test?.ok && (
                      <span className="row" style={{ flexWrap: 'wrap' }}>
                        {test.scopes.map((s) => (
                          <Badge key={s} tone={s === 'admin' ? 'gold' : 'accent'} size="sm">
                            {s}
                          </Badge>
                        ))}
                      </span>
                    )}
                  </div>
                  {testError && (
                    <Callout tone="danger" title="The test could not run">
                      {testError}
                    </Callout>
                  )}
                  {test && <ConnectionChecks test={test} />}
                  {saveError && <Callout tone="danger" title="Could not save">{saveError}</Callout>}
                </div>
                <div className="onb__foot">
                  <Button variant="ghost" icon={<ArrowLeft size={16} />} onClick={() => setStep(0)}>
                    Back
                  </Button>
                  <span className="row" style={{ gap: 8 }}>
                    <Tooltip content="Skip this for now: the local screens work without a server, and Settings → Servers and keys adds one later.">
                      <Button variant="ghost" loading={saving} onClick={() => void later()} data-testid="onb-later">
                        Set up later
                      </Button>
                    </Tooltip>
                    <Button variant="primary" iconRight={<ArrowRight size={16} />} disabled={!test?.ok || testing} onClick={() => setStep(2)} data-testid="onb-next">
                      Continue
                    </Button>
                  </span>
                </div>
              </>
            )}

            {step === 2 && (
              <>
                <Steps step={2} />
                <div className="onb__title">
                  <IconTile icon={Boxes} tone="orchid" size="lg" />
                  <div>
                    <h2>Pick a default model</h2>
                    <p className="onb__lead">Every session can use a different one; this is what new sessions start with.</p>
                  </div>
                </div>
                <div className="grid grid--2">
                  {modelChoices.map((m) => {
                    const info = offered.find((o) => o.id === m.id);
                    return (
                      <button key={m.id} type="button" className="tile" data-selected={model === m.id} data-tone={m.id.includes('uncensored') ? 'gold' : undefined} onClick={() => setModel(m.id)} data-testid={`onb-model-${m.id}`}>
                        {model === m.id && (
                          <span className="tile__check">
                            <Check size={13} strokeWidth={3} />
                          </span>
                        )}
                        <span className="tile__title">{m.label}</span>
                        <span className="mono muted tiny">{m.id}</span>
                        <span className="tile__desc">{m.blurb}</span>
                        <span className="row" style={{ marginTop: 4 }}>
                          {info ? <Badge tone="ok" size="sm" dot>On this server</Badge> : <Badge tone="warn" size="sm" dot>Not listed by this server</Badge>}
                          {info?.vision === true && <Badge size="sm">Sees images</Badge>}
                          {info?.contextWindow ? <Badge size="sm">{Math.round(info.contextWindow / 1024)}k context</Badge> : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div className="onb__foot">
                  <Button variant="ghost" icon={<ArrowLeft size={16} />} onClick={() => setStep(1)}>
                    Back
                  </Button>
                  <Button variant="primary" iconRight={<ArrowRight size={16} />} onClick={() => setStep(3)} data-testid="onb-next">
                    Continue
                  </Button>
                </div>
              </>
            )}

            {step === 3 && (
              <>
                <Steps step={3} />
                <div className="onb__title">
                  <IconTile icon={Hand} tone="mint" size="lg" />
                  <div>
                    <h2>How much should agents ask?</h2>
                    <p className="onb__lead">This is the default for new sessions. You can switch per session at any time, and add rules later.</p>
                  </div>
                </div>
                <div className="grid grid--3">
                  {PERMISSION_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="tile"
                      data-selected={mode === m.id}
                      data-tone={m.id === 'bypass' ? 'danger' : m.id === 'auto' ? 'ok' : undefined}
                      onClick={() => (m.id === 'bypass' ? setConfirmBypass(true) : setMode(m.id))}
                      data-testid={`onb-mode-${m.id}`}
                    >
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
                <div className="onb__foot">
                  <Button variant="ghost" icon={<ArrowLeft size={16} />} onClick={() => setStep(2)}>
                    Back
                  </Button>
                  <Button variant="primary" iconRight={<ArrowRight size={16} />} onClick={() => setStep(4)} data-testid="onb-next">
                    Continue
                  </Button>
                </div>
                <BypassConfirm
                  open={confirmBypass}
                  onClose={() => setConfirmBypass(false)}
                  subject="every new session"
                  onConfirm={() => {
                    setMode('bypass');
                    setConfirmBypass(false);
                  }}
                />
              </>
            )}

            {step === 4 && (
              <>
                <Steps step={4} />
                <div className="onb__done">
                  <div className="onb__done-art">
                    <SuccessSlice />
                  </div>
                  <h2>You are set</h2>
                  <p className="dim" style={{ maxWidth: '52ch' }}>
                    Connected to <strong>{name.trim() || test?.url}</strong>. New sessions use <strong>{MODEL_PRESETS.find((m) => m.id === model)?.label ?? model}</strong> in <strong>{PERMISSION_MODES.find((m) => m.id === mode)?.label}</strong> mode.
                  </p>
                  <p className="muted small">Moon-Pie sends nothing anywhere except to your server: no telemetry, no analytics.</p>
                  {saveError && (
                    <Callout tone="danger" title="Could not save">
                      {saveError}
                    </Callout>
                  )}
                </div>
                <div className="onb__foot">
                  <Button variant="ghost" icon={<ArrowLeft size={16} />} onClick={() => setStep(3)}>
                    Back
                  </Button>
                  <Button variant="gold" size="lg" loading={saving} onClick={() => void finish()} data-testid="onb-finish">
                    Start working
                  </Button>
                </div>
              </>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
