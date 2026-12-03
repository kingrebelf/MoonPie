import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Bot, BookOpen, Boxes, Check, ClipboardCopy, Copy, Download, ExternalLink, FileText, Globe2, KeyRound, Laptop, PlugZap, Server, Terminal } from 'lucide-react';
import { Link } from 'react-router';
import { Badge, Button, Callout, Card, Field, IconLlm, IconTunnel, Select, StatusPill, Switch, Tabs, useToast, copyText, useCopy, COPY_FAILED_HINT, type TabItem } from '@moonpie/ui';
import { CodeBlock } from '@moonpie/ui/markdown';
import {
  GENERATOR_ENDPOINTS, api, connectSnippets, endpointCurl, handoffMarkdown, isLoopbackHost, isWildcardHost, scopesAllow, useQuery,
  type ApiKey, type HandoffOptions, type LlmModelInfo, type Scope, type SnippetId,
} from '../../api';
import { useAuth } from '../../app/auth';
import { ScopeChips } from './KeyForm';
import { keyStatus, maskedKey } from './keyMeta';

const TAB_META: Record<SnippetId, { label: string; icon: ReactNode }> = {
  curl: { label: 'curl', icon: <Terminal size={14} /> },
  'openai-python': { label: 'OpenAI · Python', icon: <span className="keys-lang">PY</span> },
  'openai-js': { label: 'OpenAI · JS', icon: <span className="keys-lang">JS</span> },
  'anthropic-python': { label: 'Anthropic · Python', icon: <span className="keys-lang">PY</span> },
  'anthropic-js': { label: 'Anthropic · JS', icon: <span className="keys-lang">JS</span> },
  'claude-code': { label: 'Claude Code', icon: <Bot size={14} /> },
  env: { label: 'Other tools', icon: <Laptop size={14} /> },
  generators: { label: 'Generators', icon: <Boxes size={14} /> },
};

/** Kept for existing importers: the one clipboard helper lives in @moonpie/ui. */
export { copyText };

/** A button that copies and flips to a tick for a moment. */
export function CopyAction({ text, label = 'Copy', done = 'Copied', variant = 'default', size = 'md', icon }: { text: string | (() => string); label?: string; done?: string; variant?: 'default' | 'primary' | 'gold' | 'ghost' | 'outline'; size?: 'sm' | 'md' | 'lg'; icon?: ReactNode }) {
  const { copied: ok, failed, copy } = useCopy(1800);
  const onClick = useCallback(() => void copy(typeof text === 'function' ? text() : text), [text, copy]);
  return (
    <Button variant={variant} size={size} onClick={onClick} className="keys-copybtn" aria-live="polite" title={failed ? COPY_FAILED_HINT : undefined}
      icon={
        <span className="keys-copybtn__icon" aria-hidden>
          <AnimatePresence mode="wait" initial={false}>
            <motion.span key={ok ? 'ok' : 'idle'} initial={{ scale: 0.4, opacity: 0, rotate: -30 }} animate={{ scale: 1, opacity: 1, rotate: 0 }} exit={{ scale: 0.4, opacity: 0 }} transition={{ duration: 0.16 }}>
              {ok ? <Check size={15} strokeWidth={3} /> : (icon ?? <Copy size={15} />)}
            </motion.span>
          </AnimatePresence>
        </span>
      }
    >
      {ok ? done : failed ? 'Could not copy' : label}
    </Button>
  );
}

/** One line of "label: value [copy]". */
export function CopyRow({ label, value, icon }: { label: ReactNode; value: string; icon?: ReactNode }) {
  const { copied: ok, failed, copy } = useCopy();
  return (
    <div className="keys-copyrow">
      <span className="keys-copyrow__label">{icon}{label}</span>
      <code className="keys-copyrow__value" title={value}>{value}</code>
      <button
        type="button"
        className="keys-copyrow__btn"
        aria-label={`Copy ${typeof label === 'string' ? label : 'value'}`}
        title={failed ? COPY_FAILED_HINT : undefined}
        onClick={() => void copy(value)}
      >
        {ok ? <Check size={14} strokeWidth={3} /> : <Copy size={14} />}
      </button>
    </div>
  );
}

/** Tabs of ready-to-paste snippets. `keyText` replaces the placeholder on screen only. */
export function SnippetTabs({ origin, model, keyText, maxHeight = 340 }: { origin: string; model: string; keyText?: string; maxHeight?: number }) {
  const [tab, setTab] = useState<SnippetId>('curl');
  const snippets = useMemo(() => connectSnippets(keyText ? { origin, model, keyPlaceholder: keyText } : { origin, model }), [origin, model, keyText]);
  const current = snippets.find((s) => s.id === tab) ?? snippets[0];
  const tabs: TabItem<SnippetId>[] = snippets.map((s) => ({ id: s.id, label: TAB_META[s.id].label, icon: TAB_META[s.id].icon }));
  return (
    <div className="keys-snips" data-testid="connect-snippets">
      <div className="keys-snips__tabs">
        <Tabs tabs={tabs} value={tab} onChange={setTab} aria-label="Client" />
      </div>
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={tab} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.16 }}>
          {current && <CodeBlock code={current.code} language={current.language} filename={current.file} maxHeight={maxHeight} />}
          {current?.note && <p className="mp-field__hint keys-snips__note">{current.note}</p>}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

// ---------------------------------------------------------------- base URLs

export interface BaseUrlOption {
  /** The URL itself, no trailing slash. */
  value: string;
  /** Where it comes from, in a few words. */
  source: string;
  /** Who can reach it. */
  reach: 'this-machine' | 'network' | 'internet' | 'unknown';
  /** Listener profile behind it, when known. */
  profile?: string;
}

export interface StudioLink {
  /** `studio:images`, `studio:3d`, `studio:sound` or `studio:video`. */
  profile: string;
  url: string;
  loopback: boolean;
}

const REACH: Record<BaseUrlOption['reach'], string> = {
  'this-machine': 'this machine only',
  network: 'this network',
  internet: 'public',
  unknown: 'as you opened it',
};

export const baseUrlLabel = (o: BaseUrlOption): string => `${o.value.replace(/^https?:\/\//, '')} · ${o.source} · ${REACH[o.reach]}`;

/** The Base URL picker with a copy button beside it (for pasting into the desktop app or a client). */
export function BaseUrlField({ base, options, value, onChange, testId }: { base: BaseUrlOption | undefined; options: BaseUrlOption[]; value: string; onChange: (value: string) => void; testId?: string }) {
  return (
    <Field label="Base URL" hint={base ? BASE_HINT[base.reach] : undefined}>
      <div className="keys-baseurl">
        <Select data-testid={testId} value={value} onChange={onChange} options={options.map((x) => ({ value: x.value, label: baseUrlLabel(x) }))} aria-label="Base URL" />
        <CopyAction text={value} label="Copy base URL" size="md" />
      </div>
    </Field>
  );
}

function reachOf(host: string): BaseUrlOption['reach'] {
  if (isLoopbackHost(host)) return 'this-machine';
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd][0-9a-f]{2}:|fe80:)/i.test(host) || /\.(local|lan|home|internal)$/i.test(host)) return 'network';
  return 'unknown';
}

/**
 * Every address a client can use for this server, read from the server itself: the origin this page was opened on,
 * the tunnel's public hostnames (`MonitorSnapshot.tunnel.hostnames`), the listeners of `GET /api/system`, and for
 * an owner the `hosts` mapping of the settings. Studio listeners are returned apart: they serve the old
 * per-service routes and are not a base URL for the `/v1` API.
 */
export function useBaseUrls(): { options: BaseUrlOption[]; studios: StudioLink[]; loading: boolean } {
  const { has } = useAuth();
  const canMonitor = has('monitor:read');
  const sysQ = useQuery('connect:system', (signal) => api.system.info({ signal }), { enabled: canMonitor });
  const snapQ = useQuery('connect:snapshot', (signal) => api.monitor.snapshot({ signal }), { enabled: canMonitor });
  const hostsQ = useQuery('connect:hosts', async (signal) => (await api.settings.get({ signal })).config.hosts, { enabled: has('admin') });
  return useMemo(() => {
    const here = typeof window === 'undefined' ? { origin: '', hostname: '', protocol: 'http:' } : window.location;
    const options: BaseUrlOption[] = [];
    const studios: StudioLink[] = [];
    const add = (o: BaseUrlOption): void => {
      const same = options.find((x) => x.value === o.value);
      if (!same) options.push(o);
      else if (o.profile && !same.profile) {
        same.profile = o.profile;
        same.source = `${same.source}, ${o.source}`;
      }
    };
    if (here.origin) add({ value: here.origin, source: 'this page', reach: reachOf(here.hostname) });
    for (const h of snapQ.data?.tunnel.hostnames ?? []) add({ value: `https://${h.hostname}`, source: 'tunnel', reach: 'internet' });
    for (const [host, profile] of Object.entries(hostsQ.data ?? {})) {
      if (profile === 'full' || profile === 'public-api') add({ value: `https://${host}`, source: `mapped host, ${profile}`, reach: 'internet', profile });
    }
    for (const l of sysQ.data?.listeners ?? []) {
      // A wildcard bind answers on every address of the machine: use the one this page was reached on.
      const host = isWildcardHost(l.host) ? here.hostname || '127.0.0.1' : l.host;
      const url = `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${l.port}`;
      if (l.profile === 'full' || l.profile === 'public-api') add({ value: url, source: `${l.profile} listener`, reach: reachOf(host), profile: l.profile });
      else if (l.profile.startsWith('studio:')) studios.push({ profile: l.profile, url, loopback: isLoopbackHost(host) });
    }
    return { options, studios, loading: sysQ.loading || snapQ.loading };
  }, [sysQ.data, sysQ.loading, snapQ.data, snapQ.loading, hostsQ.data]);
}

// ---------------------------------------------------------------- agent handoff

export function handoffOptions(a: { origin: string; models: readonly LlmModelInfo[]; defaultModel: string | null; key?: ApiKey; secret?: string; studios: readonly StudioLink[] }): HandoffOptions {
  let host = '';
  try {
    host = new URL(a.origin).hostname;
  } catch {
    /* not a URL: leave the loopback note out */
  }
  const o: HandoffOptions = {
    origin: a.origin,
    loopback: isLoopbackHost(host),
    models: a.models.filter((m) => m.capabilities.chat).map((m) => ({ id: m.id, label: m.label, context_length: m.context_length, aliases: m.aliases, vision: m.capabilities.vision })),
    defaultModel: a.defaultModel,
    studios: a.studios.map((s) => ({ profile: s.profile, url: s.url })),
    now: Date.now(),
  };
  if (a.key) o.key = a.key;
  if (a.secret) o.secret = a.secret;
  return o;
}

function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const HANDOFF_FILE = 'moonpie-api-handoff.md';

/** Download or copy the handoff file. `options` is called at click time, so the file reflects the choices on screen. */
export function HandoffButtons({ options, size = 'md' }: { options: () => HandoffOptions; size?: 'sm' | 'md' }) {
  const toast = useToast();
  const md = useCallback(() => handoffMarkdown(options()), [options]);
  return (
    <div className="mp-row mp-row--wrap">
      <Button
        size={size} variant="primary" data-testid="handoff-download" icon={<Download size={15} />}
        onClick={() => {
          const o = options();
          downloadText(HANDOFF_FILE, handoffMarkdown(o));
          toast.ok('Handoff file saved', o.secret ? `${HANDOFF_FILE} contains the key. Keep it private.` : `${HANDOFF_FILE} holds URLs, models and limits, not the key.`);
        }}
      >
        Download handoff file
      </Button>
      <CopyAction size={size} text={md} label="Copy as text" icon={<ClipboardCopy size={15} />} />
    </div>
  );
}

/** The handoff card: what the file is, what is in it, and the two ways to take it. */
export function HandoffCard({ options, hasKey, children }: { options: () => HandoffOptions; hasKey: boolean; children?: ReactNode }) {
  return (
    <Card className="keys-handoff" title="Agent handoff" icon={<Bot size={16} />} subtitle="One Markdown file that tells a coding agent how to use this server.">
      <div className="keys-handoff__doc" aria-hidden>
        <FileText size={18} />
        <div>
          <strong>{HANDOFF_FILE}</strong>
          <span>Base URL · models and context sizes · endpoints · this key's limits · examples</span>
        </div>
        <Badge tone={hasKey ? 'warn' : 'ok'} size="sm" icon={hasKey ? <KeyRound size={11} /> : <Check size={11} strokeWidth={3} />}>{hasKey ? 'Key inside' : 'No key inside'}</Badge>
      </div>
      {children}
      <HandoffButtons options={options} />
    </Card>
  );
}

// ---------------------------------------------------------------- generator endpoints

/** The generator routes with a curl example each, greyed out where the key lacks the scope, and the studio docs links. */
export function GeneratorEndpoints({ origin, scopes, studios }: { origin: string; scopes?: readonly Scope[]; studios: readonly StudioLink[] }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Card title="Generator endpoints" icon={<Boxes size={16} />} subtitle="Images, 3D, sound, video and speech on the same base URL and key. Each create call answers with a job.">
      <ul className="keys-eps">
        {GENERATOR_ENDPOINTS.map((e) => {
          const allowed = e.scope === null || !scopes || scopesAllow(scopes, e.scope);
          const studio = e.studio ? studios.find((s) => s.profile === e.studio) : undefined;
          const expanded = open === e.id;
          return (
            <li key={e.id} className="keys-ep" data-off={!allowed || undefined}>
              <button type="button" className="keys-ep__head" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : e.id)}>
                <span className={`keys-verb keys-verb--${e.method.toLowerCase()}`}>{e.method}</span>
                <code className="keys-ep__path">{e.path}</code>
                <span className="keys-ep__title">{e.title}</span>
                {e.scope && <Badge size="sm" tone={allowed ? 'neutral' : 'warn'}>{allowed ? e.scope : `needs ${e.scope}`}</Badge>}
              </button>
              <AnimatePresence initial={false}>
                {expanded && (
                  <motion.div className="keys-ep__body" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.18 }}>
                    <p>{e.summary}</p>
                    {!allowed && <p className="keys-ep__warn">The chosen key does not have the {e.scope} scope: this call answers 403.</p>}
                    <CodeBlock language="bash" filename="terminal" code={endpointCurl(e, origin)} />
                    {studio && (
                      <a className="keys-ep__link" href={`${studio.url}/docs`} target="_blank" rel="noreferrer">
                        <ExternalLink size={13} aria-hidden /> Legacy {e.studio?.replace('studio:', '')} studio routes: {studio.url.replace(/^https?:\/\//, '')}/docs{studio.loopback ? ' (this machine only)' : ''}
                      </a>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </li>
          );
        })}
      </ul>
      <div className="keys-eps__foot">
        <Link to="/docs/generators" className="keys-ep__link"><BookOpen size={13} aria-hidden /> Full reference: API docs, Generators</Link>
        {studios.length > 0 && (
          <span className="keys-eps__studios">
            <span className="mp-muted">Legacy studio docs:</span>
            {studios.map((s) => (
              <a key={s.profile} className="keys-ep__link" href={`${s.url}/docs`} target="_blank" rel="noreferrer" title={`${s.url}/docs${s.loopback ? ' (this machine only)' : ''}`}>
                {s.profile.replace('studio:', '')} <ExternalLink size={12} aria-hidden />
              </a>
            ))}
          </span>
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- the Connect panel

export function ConnectClient({ keys, models, defaultModel, initialKeyId }: { keys: readonly ApiKey[]; models: readonly LlmModelInfo[]; defaultModel: string | null; initialKeyId?: string }) {
  const usable = useMemo(() => keys.filter((k) => keyStatus(k) === 'active' || keyStatus(k) === 'expiring'), [keys]);
  const { options, studios } = useBaseUrls();
  const llms = useMemo(() => models.filter((m) => m.capabilities.chat), [models]);
  const [keyId, setKeyId] = useState(initialKeyId ?? '');
  const [origin, setOrigin] = useState('');
  const [model, setModel] = useState('');

  const key = usable.find((k) => k.id === keyId) ?? usable[0];
  const base = options.find((o) => o.value === origin) ?? options[0];
  const allowed = useMemo(() => (key && key.models.length > 0 ? llms.filter((m) => key.models.includes(m.id) || m.aliases.some((a) => key.models.includes(a))) : llms), [key, llms]);
  const chosen = allowed.find((m) => m.id === model) ?? allowed.find((m) => m.id === defaultModel) ?? allowed[0];
  const o = base?.value ?? '';
  const m = chosen?.id ?? defaultModel ?? 'MODEL_ID';
  const canLlm = key ? scopesAllow(key.scopes, 'llm') : true;
  const handoff = useCallback(() => handoffOptions({ origin: o, models: llms, defaultModel: chosen?.id ?? defaultModel, studios, ...(key ? { key } : {}) }), [o, llms, chosen, defaultModel, studios, key]);

  return (
    <div className="keys-connect" data-testid="connect-panel">
      <Card className="keys-connect__pick" pad>
        <div className="keys-connect__steps">
          <div className="keys-step">
            <span className="keys-step__n">1</span>
            <Field label="Key" hint={key ? <span className="mp-mono">{maskedKey(key)}</span> : 'No active key yet: the snippets use a placeholder.'}>
              <Select value={key?.id ?? ''} onChange={setKeyId} options={usable.length ? usable.map((k) => ({ value: k.id, label: k.name })) : [{ value: '', label: 'No active keys' }]} disabled={!usable.length} aria-label="Key" />
            </Field>
          </div>
          <div className="keys-step">
            <span className="keys-step__n">2</span>
            <Field label="Model" hint={key && key.models.length > 0 ? 'Limited by this key\'s allow-list.' : chosen ? `${chosen.context_length.toLocaleString('en-US')} tokens of context${chosen.capabilities.vision ? ', reads images' : ', text only'}.` : 'No language model is configured on this server.'}>
              <Select value={chosen?.id ?? ''} onChange={setModel} options={allowed.length ? allowed.map((x) => ({ value: x.id, label: x.label && x.label !== x.id ? `${x.label} · ${x.id}` : x.id })) : [{ value: '', label: 'No language model' }]} disabled={!allowed.length} aria-label="Model" />
            </Field>
          </div>
          <div className="keys-step">
            <span className="keys-step__n">3</span>
            <BaseUrlField base={base} options={options} value={base?.value ?? ''} onChange={setOrigin} testId="connect-base-url" />
          </div>
        </div>
        {key && (
          <div className="keys-connect__key">
            <KeyRound size={15} aria-hidden />
            <span><strong>{key.name}</strong> can use</span>
            <ScopeChips scopes={key.scopes} size={24} max={8} />
            <StatusPill status={key.priority === 'interactive' ? 'active' : 'idle'} label={`${key.priority} class`} tone={key.priority === 'interactive' ? 'accent' : 'neutral'} />
          </div>
        )}
        {base?.reach === 'this-machine' && <Callout tone="info" title="This address works on this machine only">A client on another computer needs the server's network address or a public hostname. {options.length > 1 ? 'Pick another base URL above if one fits.' : 'Listeners are set under Settings, Network; a tunnel adds public hostnames.'}</Callout>}
        {key && !canLlm && <Callout tone="warn" title="This key has no language-model scope">The chat snippets below will answer 403. The generator endpoints and the handoff file cover what it can call.</Callout>}
      </Card>

      <div className="keys-connect__grid">
        <div className="keys-connect__side">
          <Card title="Snippets" icon={<PlugZap size={16} />} subtitle={<>Every example reads the key from <code>MOONPIE_API_KEY</code>. Paste your own key into your shell, not into code.</>}>
            <SnippetTabs origin={o} model={m} />
          </Card>
          <GeneratorEndpoints origin={o} studios={studios} {...(key ? { scopes: key.scopes } : {})} />
          <Card title="Check that it works" icon={<Terminal size={16} />} subtitle="One call that needs nothing but the key.">
            <CodeBlock language="bash" filename="terminal" code={`curl "${o}/v1/models" -H "Authorization: Bearer $MOONPIE_API_KEY"`} />
            <ul className="keys-codes">
              <li><Badge tone="ok" size="sm">200</Badge><span>A list of models. You are connected.</span></li>
              <li><Badge tone="danger" size="sm">401</Badge><span>Unknown, disabled or expired key. Check the variable is set in this shell.</span></li>
              <li><Badge tone="warn" size="sm">403</Badge><span>The key lacks the scope, or the model or the address is not on its allow-list.</span></li>
              <li><Badge tone="warn" size="sm">429</Badge><span>Over a rate limit or quota. Wait the seconds in Retry-After.</span></li>
              <li><Badge tone="info" size="sm">503</Badge><span>The queue is full or the model is loading. Try again shortly.</span></li>
            </ul>
          </Card>
        </div>

        <div className="keys-connect__side">
          <Card title="Endpoints" icon={<Server size={16} />} subtitle="Point any OpenAI or Anthropic client here.">
            <div className="keys-endpoints">
              <CopyRow label="OpenAI base" value={`${o}/v1`} icon={<Globe2 size={13} aria-hidden />} />
              <CopyRow label="Anthropic base" value={o} icon={<Globe2 size={13} aria-hidden />} />
              <CopyRow label="Model" value={m} icon={<IconLlm size={14} />} />
              <CopyRow label="Key variable" value="MOONPIE_API_KEY" icon={<KeyRound size={13} aria-hidden />} />
            </div>
            {llms.length > 0 && (
              <div className="keys-endpoints__models">
                <span className="mp-eyebrow">Model names</span>
                <div className="mp-row mp-row--wrap">
                  {llms.flatMap((x) => [x.id, ...x.aliases]).map((id) => <Badge key={id} size="sm" className="mp-mono">{id}</Badge>)}
                </div>
              </div>
            )}
          </Card>

          <HandoffCard options={handoff} hasKey={false} />

          <Card title="Addresses of this server" icon={<IconTunnel size={16} />} subtitle="Read from the server: this page, its listeners and the tunnel.">
            <ul className="keys-hosts" data-testid="connect-addresses">
              {options.map((x) => (
                <li key={x.value} data-url={x.value} data-reach={x.reach}>
                  <span className="mp-mono mp-truncate" title={x.value}>{x.value}</span>
                  <Badge size="sm" tone={x.reach === 'internet' ? 'accent' : 'neutral'}>{x.source}</Badge>
                  <span className="keys-hosts__reach" data-reach={x.reach}>{REACH[x.reach]}</span>
                </li>
              ))}
            </ul>
            {!options.some((x) => x.reach === 'internet') && <p className="mp-field__hint">No tunnel is running, so there is no public hostname. Start one under Settings, Tunnel to reach the server from outside.</p>}
          </Card>
        </div>
      </div>
    </div>
  );
}

export const BASE_HINT: Record<BaseUrlOption['reach'], string> = {
  'this-machine': 'A loopback address: works on this machine only.',
  network: 'Works for machines on the same network.',
  internet: 'Reachable from the internet.',
  unknown: 'The address this page was opened on.',
};

/** Compact Connect block for dialogs (a key that was just created or rotated): base URL picker, snippets, handoff. */
export function ConnectInline({ apiKey, secret, models, defaultModel }: { apiKey: ApiKey; secret: string; models: readonly LlmModelInfo[]; defaultModel: string | null }) {
  const { options, studios } = useBaseUrls();
  const [origin, setOrigin] = useState('');
  const [insert, setInsert] = useState(false);
  const llms = useMemo(() => models.filter((m) => m.capabilities.chat), [models]);
  const allowed = apiKey.models.length > 0 ? llms.filter((m) => apiKey.models.includes(m.id) || m.aliases.some((a) => apiKey.models.includes(a))) : llms;
  const model = allowed.find((m) => m.id === defaultModel)?.id ?? allowed[0]?.id ?? defaultModel ?? 'MODEL_ID';
  const base = options.find((o) => o.value === origin) ?? options[0];
  const o = base?.value ?? '';
  const handoff = useCallback(
    () => handoffOptions({ origin: o, models: llms, defaultModel: model, studios, key: apiKey, ...(insert ? { secret } : {}) }),
    [o, llms, model, studios, apiKey, insert, secret],
  );
  return (
    <div className="keys-reveal__connect">
      <div className="keys-reveal__connecthead">
        <div>
          <h4>Connect your tools</h4>
          <p className="mp-muted">Snippets read the key from <code>MOONPIE_API_KEY</code>.</p>
        </div>
        <Switch checked={insert} onChange={setInsert} label="Insert my new key" description="Into the snippets on screen and the handoff file." />
      </div>
      <BaseUrlField base={base} options={options} value={base?.value ?? ''} onChange={setOrigin} />
      <SnippetTabs origin={o} model={model} maxHeight={220} {...(insert ? { keyText: secret } : {})} />
      <div className="keys-reveal__handoff">
        <span className="mp-muted">
          <Bot size={14} aria-hidden /> Agent handoff: one Markdown file with the base URL, models, endpoints and this key's limits.
          {insert ? ' It will contain the key: keep it private.' : ' It will not contain the key.'}
        </span>
        <HandoffButtons options={handoff} size="sm" />
      </div>
    </div>
  );
}
