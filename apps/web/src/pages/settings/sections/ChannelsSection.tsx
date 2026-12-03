import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { Ban, BellRing, KeyRound, Link2, MessageCircle, Plus, RotateCw, Send, Settings2, ShieldAlert, Terminal, Trash2, Unlink, Users } from 'lucide-react';
import { Badge, Button, Callout, Field, Input, Segmented, Skeleton, StatusPill, Switch, formatRelativeTime, useConfirm, useToast } from '@moonpie/ui';
import {
  CHANNEL_SCOPES, type ChannelConnector, type ChannelIdentity, type ChannelPlatform, type ChannelVerifyResult, type ChannelsOverview,
} from '@moonpie/shared';
import { ApiError, api, invalidateQueries, useQuery } from '../../../api';
import { useAuth } from '../../../app/auth';
import { SchemaFields } from '../SchemaForm';
import { ConfigGate, SetCard } from '../shared';
import './channels.css';

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);
const KEY = 'channels-overview';
const LABEL: Record<ChannelPlatform, string> = { telegram: 'Telegram', discord: 'Discord', slack: 'Slack', matrix: 'Matrix' };
const LETTER: Record<ChannelPlatform, string> = { telegram: 'T', discord: 'D', slack: 'S', matrix: 'M' };

/** Asked for, but not available: shown greyed out in the picker so nobody looks for them (docs/CHANNELS.md). */
const NOT_BUILT = [
  { id: 'whatsapp', label: 'WhatsApp', why: 'Not available. It needs a Meta business account and a public webhook; unofficial routes get numbers banned.' },
  { id: 'signal', label: 'Signal', why: 'Not available. Signal has no bot API; a later version may talk to a local signal-cli.' },
] as const;

function Logo({ platform }: { platform: ChannelPlatform }) {
  return <span className={`chn-logo chn-logo--${platform}`} aria-hidden>{LETTER[platform]}</span>;
}

/** A pretend screenshot: a few chat bubbles or settings rows, drawn in text so it never goes stale. */
function Shot({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <figure className="chn-shot" aria-label={caption}>
      <figcaption className="chn-shot__cap">{caption}</figcaption>
      {children}
    </figure>
  );
}
const Me = ({ children }: { children: ReactNode }) => <div className="chn-bubble chn-bubble--me">{children}</div>;
const Bot = ({ children }: { children: ReactNode }) => <div className="chn-bubble chn-bubble--bot">{children}</div>;
const Toggle = ({ children }: { children: ReactNode }) => <div className="chn-toggle"><span>{children}</span><span className="chn-toggle__pill" aria-label="on" /></div>;

const STATE_LABEL: Record<string, string> = { connected: 'Connected', connecting: 'Connecting', backoff: 'Reconnecting', failed: 'Failed', stopped: 'Stopped', disabled: 'Off' };
const STATE_PILL: Record<string, string> = { connected: 'running', connecting: 'starting', backoff: 'backoff', failed: 'failed', stopped: 'stopped', disabled: 'off' };

// ---- connectors -------------------------------------------------------------------------------------------------

function ConnectorCard({ c, manage }: { c: ChannelConnector; manage: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const run = async (what: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(what);
    try {
      await fn();
      toast.ok(ok);
      invalidateQueries(KEY);
    } catch (e) {
      toast.error(said(e, 'That did not work'));
    } finally {
      setBusy(null);
    }
  };
  const s = c.status;
  return (
    <article className="chn-conn" data-testid={`channel-connector-${c.platform}`} data-state={s.state}>
      <div className="chn-conn__head">
        <Logo platform={c.platform} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="chn-conn__name">{c.name}</div>
          <div className="chn-conn__sub">{LABEL[c.platform]}{c.bot ? ` · ${c.bot.username ? `@${c.bot.username.replace(/^@/, '')}` : c.bot.display_name}` : ''}</div>
        </div>
        <StatusPill status={STATE_PILL[s.state] ?? s.state} label={STATE_LABEL[s.state] ?? s.state} data-testid="channel-state" />
      </div>
      <dl className="chn-conn__facts">
        <dt>Linked</dt><dd>{c.identities} {c.identities === 1 ? 'account' : 'accounts'}</dd>
        <dt>Last message</dt><dd>{s.last_message_at ? formatRelativeTime(s.last_message_at * 1000) : 'none yet'}</dd>
        <dt>Traffic</dt><dd>{s.messages_in} in · {s.messages_out} out{s.restarts ? ` · ${s.restarts} reconnects` : ''}</dd>
        <dt>Who may use it</dt><dd>{c.owner_only ? 'Owner only' : 'Any linked user'}{c.allow.user_ids.length ? ` · ${c.allow.user_ids.length} allowed ids` : ''}</dd>
        {c.platform === 'discord' && c.invite_url && <><dt>Invite</dt><dd><a href={c.invite_url} target="_blank" rel="noreferrer noopener">Add the bot to a server</a></dd></>}
        {c.bot?.link && c.platform !== 'discord' && <><dt>Open</dt><dd><a href={c.bot.link} target="_blank" rel="noreferrer noopener">{c.bot.link}</a></dd></>}
      </dl>
      {s.last_error && s.state !== 'connected' && <div className="chn-conn__error" data-testid="channel-error">{s.last_error}</div>}
      {manage && (
        <div className="chn-actions">
          <Button size="sm" icon={<Send size={14} />} loading={busy === 'test'} data-testid="channel-test" onClick={() => run('test', async () => {
            const r = await api.channels.test(c.id);
            if (r.problems.length) throw new Error(r.problems.join('; '));
          }, 'Test message sent')}>Test message</Button>
          <Button size="sm" icon={<RotateCw size={14} />} loading={busy === 'restart'} onClick={() => run('restart', () => api.channels.restart(c.id), 'Restarted')}>Restart</Button>
          <Button size="sm" onClick={() => run('toggle', () => api.channels.update(c.id, { enabled: !c.enabled }), c.enabled ? 'Turned off' : 'Turned on')}>{c.enabled ? 'Turn off' : 'Turn on'}</Button>
          <Button size="sm" icon={<Settings2 size={14} />} onClick={() => setEditing(!editing)}>Options</Button>
          <Button size="sm" variant="danger" icon={<Trash2 size={14} />} onClick={async () => {
            if (await confirm({ title: `Remove ${c.name}?`, description: `Its links are removed too; the bot itself stays on ${LABEL[c.platform]}.`, confirmLabel: 'Remove', danger: true })) void run('delete', () => api.channels.remove(c.id), 'Removed');
          }}>Remove</Button>
        </div>
      )}
      {manage && editing && <ConnectorOptions c={c} onDone={() => setEditing(false)} />}
    </article>
  );
}

const ids = (text: string): string[] => text.split(/[\s,]+/).map((v) => v.trim()).filter(Boolean);

function ConnectorOptions({ c, onDone }: { c: ChannelConnector; onDone: () => void }) {
  const toast = useToast();
  const [ownerOnly, setOwnerOnly] = useState(c.owner_only);
  const [users, setUsers] = useState(c.allow.user_ids.join(', '));
  const [chats, setChats] = useState(c.allow.chat_ids.join(', '));
  const [guilds, setGuilds] = useState(c.allow.guild_ids.join(', '));
  const [mention, setMention] = useState(c.options.require_mention !== false);
  const [threads, setThreads] = useState(c.options.threads !== false);
  const [dms, setDms] = useState(c.options.dms !== false);
  const [mode, setMode] = useState<'polling' | 'webhook'>(c.options.mode ?? 'polling');
  const [token, setToken] = useState('');
  const save = async () => {
    try {
      await api.channels.update(c.id, {
        owner_only: ownerOnly,
        allow: { user_ids: ids(users), chat_ids: ids(chats), guild_ids: ids(guilds) },
        options: { ...c.options, require_mention: mention, threads, dms, ...(c.platform === 'telegram' ? { mode } : {}) },
        ...(token.trim() ? { token: token.trim() } : {}),
      });
      toast.ok('Saved');
      invalidateQueries(KEY);
      onDone();
    } catch (e) {
      toast.error(said(e, 'Could not save'));
    }
  };
  return (
    <div className="chn-form" data-testid="channel-options">
      <Switch checked={ownerOnly} onChange={setOwnerOnly} label="Owner only" description="Only chat accounts linked by an owner may use this bot. Recommended." />
      <Switch checked={dms} onChange={setDms} label="Answer direct messages" />
      <Field label="Allowed user ids" hint={`${LABEL[c.platform]} user ids allowed to use the bot at all (comma separated). Empty: any linked account.`}><Input value={users} onChange={(e) => setUsers(e.target.value)} spellCheck={false} /></Field>
      <Field label={c.platform === 'matrix' ? 'Allowed rooms' : 'Allowed group chats / channels'} hint="Ids of group chats or channels where the bot answers. Empty: direct messages only."><Input value={chats} onChange={(e) => setChats(e.target.value)} spellCheck={false} /></Field>
      {c.platform === 'discord' && <Field label="Allowed servers (guild ids)" hint="Every channel of these servers. Usually leave empty and list single channels instead."><Input value={guilds} onChange={(e) => setGuilds(e.target.value)} spellCheck={false} /></Field>}
      <Switch checked={mention} onChange={setMention} label="In groups, answer only when addressed" description="A mention, a reply to the bot or a command. Off: every message in an allowed group goes to your agents." />
      {c.platform === 'discord' && <Switch checked={threads} onChange={setThreads} label="A thread per session" description="New sessions started in a channel continue in their own thread." />}
      {c.platform === 'telegram' && (
        <Field label="How Telegram delivers messages" hint="Long polling needs nothing exposed. Webhook mode needs Public base URL below and exposes one route.">
          <Segmented value={mode} onChange={setMode} options={[{ value: 'polling', label: 'Long polling' }, { value: 'webhook', label: 'Webhook' }]} aria-label="Delivery" />
        </Field>
      )}
      <Field label="Replace the token" hint="Leave empty to keep the current one. It is checked with the platform first."><Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} /></Field>
      <div className="chn-actions"><Button variant="primary" onClick={() => void save()}>Save options</Button><Button onClick={onDone}>Cancel</Button></div>
    </div>
  );
}

// ---- guided setup -----------------------------------------------------------------------------------------------

function Guide({ platform, verified }: { platform: ChannelPlatform; verified: ChannelVerifyResult | null }) {
  if (platform === 'telegram') {
    return (
      <ol className="chn-steps" data-testid="guide-telegram">
        <li>On your phone or at <a href="https://web.telegram.org" target="_blank" rel="noreferrer noopener">web.telegram.org</a>, open a chat with <b>@BotFather</b> (the official one has a blue tick).
          <Shot caption="Telegram: chat with @BotFather">
            <Me>/newbot</Me>
            <Bot>Alright, a new bot. How are we going to call it?</Bot>
            <Me>Moon-Pie</Me>
            <Bot>Good. Now let's choose a username for your bot. It must end in `bot`.</Bot>
            <Me>my_moonpie_bot</Me>
            <Bot>Done! … Use this token to access the HTTP API: <code>123456789:AAH…</code> Keep your token secure.</Bot>
          </Shot>
        </li>
        <li>Copy the token BotFather gives you and paste it below, then press <b>Check token</b>. The server asks Telegram (<code>getMe</code>) and shows the bot's name.</li>
        <li>Save. The server starts long polling: it asks Telegram for new messages, so nothing on this server is opened to the internet.</li>
        <li>Make a link code (card below), open your bot ({verified?.bot?.link ? <a href={verified.bot.link} target="_blank" rel="noreferrer noopener">{verified.bot.link}</a> : 't.me/<your bot>'}), press <b>Start</b> and send <code>/link ABCDE-F2GH7</code> with your code.</li>
      </ol>
    );
  }
  if (platform === 'discord') {
    return (
      <ol className="chn-steps" data-testid="guide-discord">
        <li>Open the <a href="https://discord.com/developers/applications" target="_blank" rel="noreferrer noopener">Discord developer portal</a> → <b>New Application</b>, give it a name (Moon-Pie), accept the terms.</li>
        <li>In the left menu choose <b>Bot</b>. Under <b>Privileged Gateway Intents</b> turn on <b>Message Content Intent</b> and press <b>Save Changes</b>.
          <Shot caption="Developer portal → Bot">
            <Toggle>Presence Intent</Toggle>
            <Toggle>Server Members Intent</Toggle>
            <Toggle><b>Message Content Intent</b> ← this one</Toggle>
          </Shot>
        </li>
        <li>Still on <b>Bot</b>: <b>Reset Token</b> → copy it and paste it below, then <b>Check token</b>. Turn off <b>Public Bot</b> so only you can add it to servers.</li>
        <li>{verified?.invite_url ? <>Add the bot to your server with <a href={verified.invite_url} target="_blank" rel="noreferrer noopener">this invite link</a> (it has exactly the permissions the bot needs).</> : 'After the check you get an invite link with exactly the permissions the bot needs.'} For direct messages only, you can skip it: DM the bot from any server you share with it.</li>
        <li>Decide where it answers: direct messages (default), and optionally one channel (right-click the channel → <b>Copy Channel ID</b>; turn on Developer Mode in User Settings → Advanced to see that menu). Then send <code>/link ABCDE-F2GH7</code> to the bot in a DM.</li>
      </ol>
    );
  }
  if (platform === 'slack') {
    return (
      <ol className="chn-steps" data-testid="guide-slack">
        <li>At <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer noopener">api.slack.com/apps</a> → <b>Create New App</b> → From scratch.</li>
        <li><b>Socket Mode</b> → enable it and create an app-level token with <code>connections:write</code>: that is the <code>xapp-</code> token.</li>
        <li><b>OAuth &amp; Permissions</b> → bot scopes <code>chat:write</code>, <code>im:history</code>, <code>app_mentions:read</code>, <code>files:read</code>, <code>files:write</code>, <code>channels:history</code> → <b>Install to Workspace</b> → copy the <code>xoxb-</code> bot token.</li>
        <li><b>Event Subscriptions</b> → on, bot events <code>message.im</code> and <code>app_mention</code>. <b>Interactivity</b> → on. Optional: a slash command <code>/moonpie</code>. <b>App Home</b> → allow messages.</li>
        <li>Paste both tokens below, check, save, and DM the app <code>/link ABCDE-F2GH7</code> (or <code>!link ABCDE-F2GH7</code>).</li>
      </ol>
    );
  }
  return (
    <ol className="chn-steps" data-testid="guide-matrix">
      <li>Create an account for the bot on your homeserver (for example in Element), and note its user id (<code>@moonpie:example.org</code>).</li>
      <li>Get its access token: Element → Settings → Help &amp; About → Access Token (log the bot in on its own device and keep that session).</li>
      <li>Fill in the homeserver address and the token below, check, save.</li>
      <li>Invite the bot to a direct message (unencrypted) and send <code>!link ABCDE-F2GH7</code>. Matrix has no buttons: approve with <code>/approve</code> or <code>!approve</code>.</li>
    </ol>
  );
}

function AddConnector({ onDone }: { onDone: () => void }) {
  const toast = useToast();
  const [platform, setPlatform] = useState<ChannelPlatform | null>(null);
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [appToken, setAppToken] = useState('');
  const [homeserver, setHomeserver] = useState('');
  const [channel, setChannel] = useState('');
  const [ownerOnly, setOwnerOnly] = useState(true);
  const [verified, setVerified] = useState<ChannelVerifyResult | null>(null);
  const [busy, setBusy] = useState(false);
  const options = () => (platform === 'matrix' ? { api_base: homeserver.trim() } : {});
  useEffect(() => setVerified(null), [token, appToken, homeserver, platform]);
  if (!platform) {
    return (
      <div className="chn-picker" data-testid="channel-picker">
        {(['telegram', 'discord', 'slack', 'matrix'] as const).map((p) => (
          <button key={p} type="button" className="chn-pick" data-testid={`channel-pick-${p}`} onClick={() => { setPlatform(p); setName(`My ${LABEL[p]}`); }}>
            <Logo platform={p} />
            <span><b>{LABEL[p]}</b><p>{{ telegram: 'Easiest: a bot from @BotFather, long polling.', discord: 'A bot application; DMs and the channels you allow.', slack: 'A Slack app in Socket Mode.', matrix: 'Any Matrix homeserver, with a bot account.' }[p]}</p></span>
          </button>
        ))}
        {NOT_BUILT.map((n) => (
          <div key={n.id} className="chn-pick chn-pick--off" aria-disabled="true" data-testid={`channel-notbuilt-${n.id}`} title={n.why}>
            <span className="chn-logo chn-logo--off" aria-hidden><Ban size={15} /></span>
            <span><b>{n.label}</b> <Badge tone="neutral">Not built</Badge><p>{n.why}</p></span>
          </div>
        ))}
      </div>
    );
  }
  const check = async () => {
    setBusy(true);
    try {
      const r = await api.channels.verify({ platform, token: token.trim(), ...(appToken.trim() ? { app_token: appToken.trim() } : {}), options: options() });
      setVerified(r);
      if (!r.ok) toast.error(r.error ?? 'The token was refused');
    } catch (e) {
      toast.error(said(e, 'Could not check the token'));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    setBusy(true);
    try {
      await api.channels.create({
        platform, name: name.trim() || LABEL[platform], token: token.trim(), owner_only: ownerOnly, options: options(),
        ...(appToken.trim() ? { app_token: appToken.trim() } : {}),
        allow: { user_ids: [], chat_ids: ids(channel), guild_ids: [] },
      });
      toast.ok(`${LABEL[platform]} connected`, 'Now make a link code and send it to the bot.');
      invalidateQueries(KEY);
      onDone();
    } catch (e) {
      toast.error(said(e, 'Could not save'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="chn-form" data-testid="channel-wizard">
      <div className="chn-conn__head"><Logo platform={platform} /><b>Connect {LABEL[platform]}</b><span style={{ flex: 1 }} /><Button size="sm" variant="ghost" onClick={() => setPlatform(null)}>Back</Button></div>
      <Guide platform={platform} verified={verified} />
      <Field label="Name" htmlFor="chn-name"><Input id="chn-name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
      {platform === 'matrix' && <Field label="Homeserver" htmlFor="chn-hs" hint="https://matrix.org or your own server"><Input id="chn-hs" value={homeserver} onChange={(e) => setHomeserver(e.target.value)} placeholder="https://matrix.example.org" spellCheck={false} /></Field>}
      <Field label={platform === 'slack' ? 'Bot token (xoxb-…)' : platform === 'matrix' ? 'Access token' : 'Bot token'} htmlFor="chn-token" hint="Stored sealed with the server's master key; never shown again.">
        <Input id="chn-token" data-testid="channel-token" type="password" autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} />
      </Field>
      {platform === 'slack' && <Field label="App-level token (xapp-…)" htmlFor="chn-app"><Input id="chn-app" type="password" autoComplete="off" value={appToken} onChange={(e) => setAppToken(e.target.value)} /></Field>}
      {platform === 'discord' && <Field label="Channel id (optional)" htmlFor="chn-ch" hint="Empty: direct messages only. A channel id lets the bot answer there too (threads per session)."><Input id="chn-ch" value={channel} onChange={(e) => setChannel(e.target.value)} spellCheck={false} /></Field>}
      <Switch checked={ownerOnly} onChange={setOwnerOnly} label="Owner only" description="Only chat accounts linked by an owner may use this bot. Recommended." />
      <div className="chn-actions">
        <Button icon={<KeyRound size={14} />} loading={busy} disabled={!token.trim()} data-testid="channel-verify" onClick={() => void check()}>Check token</Button>
        <Button variant="primary" loading={busy} disabled={!verified?.ok} data-testid="channel-save" onClick={() => void save()}>Save and connect</Button>
      </div>
      {verified?.ok && verified.bot && (
        <Callout tone="ok" title={`Token works: ${verified.bot.display_name}`}>
          <span data-testid="channel-bot-name">{verified.bot.username ? `@${verified.bot.username.replace(/^@/, '')}` : verified.bot.display_name}</span>
          {verified.warnings.map((w) => <p key={w} style={{ margin: '6px 0 0' }}>{w}</p>)}
        </Callout>
      )}
      {verified && !verified.ok && <Callout tone="danger" title="The platform refused the token">{verified.error}</Callout>}
    </div>
  );
}

// ---- linking ----------------------------------------------------------------------------------------------------

function LinkCard({ data }: { data: ChannelsOverview }) {
  const toast = useToast();
  const [code, setCode] = useState<{ code: string; expires_at: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!code) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [code]);
  const left = code ? Math.max(0, Math.round(code.expires_at - now / 1000)) : 0;
  const make = async () => {
    try {
      const c = await api.channels.linkCode({});
      setCode(c);
      setNow(Date.now());
    } catch (e) {
      toast.error(said(e, 'Could not make a code'));
    }
  };
  return (
    <SetCard icon={<Link2 size={18} />} title="Link your chat account" description="A one-time code proves the chat account is yours. Usernames alone are never trusted.">
      {data.connectors.length === 0 ? <p className="set-note">Add a connector first.</p> : (
        <div className="chn-form">
          <Button variant="primary" icon={<KeyRound size={14} />} data-testid="channel-link-code" onClick={() => void make()}>Make a link code</Button>
          {code && left > 0 && (
            <div data-testid="channel-code-box">
              <div className="chn-code" data-testid="channel-code">{code.code}</div>
              <p className="set-note">Send <code>/link {code.code}</code> to the bot in a direct message within {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}. It works once.</p>
              <ul className="set-note" style={{ margin: 0, paddingLeft: 18 }}>
                {data.connectors.filter((c) => c.bot?.link).map((c) => <li key={c.id}>{LABEL[c.platform]}: <a href={c.bot?.link ?? '#'} target="_blank" rel="noreferrer noopener">open the bot</a></li>)}
              </ul>
            </div>
          )}
          {code && left === 0 && <p className="set-note">That code has expired. Make a new one.</p>}
        </div>
      )}
    </SetCard>
  );
}

function IdentitiesCard({ data }: { data: ChannelsOverview }) {
  const toast = useToast();
  const confirm = useConfirm();
  const connector = (id: string) => data.connectors.find((c) => c.id === id);
  const change = async (i: ChannelIdentity, body: Parameters<typeof api.channels.updateIdentity>[1]) => {
    try {
      await api.channels.updateIdentity(i.id, body);
      invalidateQueries(KEY);
    } catch (e) {
      toast.error(said(e, 'Could not change it'));
    }
  };
  return (
    <SetCard icon={<Users size={18} />} title="Linked chat accounts" description="Each acts as a Moon-Pie user (or key) with the caps shown. Messages from anyone else get a polite refusal and nothing more.">
      {data.identities.length === 0 ? <p className="set-note" data-testid="channel-no-identities">Nobody is linked yet.</p> : (
        <div className="chn-ids-wrap">
          <table className="chn-ids" data-testid="channel-identities">
            <thead><tr><th>Chat account</th><th>Acts as</th><th>May use</th><th>Highest mode</th><th>Last seen</th><th>Notify</th><th /></tr></thead>
            <tbody>
              {data.identities.map((i) => (
                <tr key={i.id}>
                  <td>{connector(i.connector_id) && <Logo platform={i.platform} />} {i.platform_name || i.platform_user_id}<div className="chn-conn__sub">{i.platform_user_id}</div></td>
                  <td>{i.acts_as.kind === 'user' ? `user ${i.acts_as.name}` : `key ${i.acts_as.name}`}</td>
                  <td>
                    <div className="chn-chips">
                      {(data.can_manage ? CHANNEL_SCOPES : i.scopes).map((s) => {
                        const on = i.scopes.includes(s);
                        return data.can_manage
                          ? <button key={s} type="button" className="chn-pick" style={{ padding: '2px 8px' }} aria-pressed={on} onClick={() => void change(i, { scopes: on ? i.scopes.filter((x) => x !== s) : [...i.scopes, s] })}><Badge tone={on ? 'accent' : 'neutral'} outline={!on}>{s}</Badge></button>
                          : <Badge key={s} tone="accent">{s}</Badge>;
                      })}
                    </div>
                  </td>
                  <td>
                    <Segmented size="sm" value={i.max_mode} aria-label="Highest permission mode" onChange={(m) => void change(i, { max_mode: m })}
                      options={[{ value: 'ask', label: 'ask' }, { value: 'auto', label: 'auto' }, ...(data.allow_bypass ? [{ value: 'bypass' as const, label: 'bypass' }] : [])]} />
                  </td>
                  <td>{i.last_seen_at ? formatRelativeTime(i.last_seen_at * 1000) : 'never'}</td>
                  <td><Switch checked={i.notify} aria-label="Notifications" onChange={(v) => void change(i, { notify: v })} /></td>
                  <td><Button size="sm" variant="danger" icon={<Unlink size={14} />} onClick={async () => {
                    if (await confirm({ title: 'Unlink this chat account?', description: 'It can no longer use the bot until it is linked again.', confirmLabel: 'Unlink', danger: true })) void api.channels.unlink(i.id).then(() => invalidateQueries(KEY)).catch((e: unknown) => toast.error(said(e, 'Could not unlink')));
                  }}>Unlink</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </SetCard>
  );
}

function CommandsCard({ data }: { data: ChannelsOverview }) {
  return (
    <SetCard icon={<Terminal size={18} />} title="What you can say" description="Write normally and the router picks the session (or starts one). These commands work the same on every platform.">
      <div className="chn-cmds" data-testid="channel-commands">
        {data.commands.map((c) => <Fragment key={c.name}><code>/{c.name}{c.args ? ` ${c.args}` : ''}</code><span>{c.description}</span></Fragment>)}
      </div>
    </SetCard>
  );
}

export default function ChannelsSection() {
  const { has } = useAuth();
  const q = useQuery(KEY, (signal) => api.channels.overview({ signal }), { refreshMs: 5000 });
  const [adding, setAdding] = useState(false);
  const data = q.data;
  if (q.error && !data) return <Callout tone="danger" title="Channels did not load">{said(q.error, 'Unknown error')}</Callout>;
  if (!data) return <Skeleton height={240} radius={12} />;
  const manage = data.can_manage;
  return (
    <div className="set-stack" data-testid="channels-section">
      <Callout tone="warn" icon={<ShieldAlert size={17} aria-hidden />} title="Anyone who gets into a linked chat account can run your agents">
        Turn on two-step verification on those accounts (Telegram: Settings → Privacy → Two-Step Verification; Discord: User Settings → My Account → Enable Authenticator), keep connectors on <b>Owner only</b>, and keep identities at <b>auto</b> or lower. Chat messages are treated like any prompt: the agent's permission rules and the sandbox still apply.
      </Callout>
      <SetCard
        icon={<MessageCircle size={18} />} title="Connectors"
        description="Bots this server runs. Connections are outbound (long polling, gateway, Socket Mode, sync): nothing new is opened to the internet."
        actions={manage && !adding ? <Button size="sm" variant="primary" icon={<Plus size={14} />} data-testid="channel-add" onClick={() => setAdding(true)}>Add a connector</Button> : undefined}
      >
        {adding && <AddConnector onDone={() => setAdding(false)} />}
        {data.connectors.length === 0 && !adding && <p className="set-note" data-testid="channel-empty">No connector yet.{manage ? ' Add one: Telegram is the quickest (about two minutes).' : ' The owner adds them.'}</p>}
        {data.connectors.length > 0 && <div className="chn-grid">{data.connectors.map((c) => <ConnectorCard key={c.id} c={c} manage={manage} />)}</div>}
        {!data.media_available && <p className="set-note">Picture, sound and voice shortcuts (/image, /say, voice notes) need the generators; they are not installed here.</p>}
      </SetCard>
      <LinkCard data={data} />
      <IdentitiesCard data={data} />
      <CommandsCard data={data} />
      {manage && has('admin') && (
        <ConfigGate>
          <SetCard icon={<BellRing size={18} />} title="Settings" description="Defaults for new links, the router, how progress is shown, and media. Changes apply at once.">
            <SchemaFields path={['channels']} omit={['defaults']} />
            <h4 className="set-note" style={{ margin: '8px 0 0' }}>Defaults for new links</h4>
            <SchemaFields path={['channels', 'defaults']} omit={['scopes']} />
            <p className="set-note">New links get the scopes {data.defaults.scopes.join(', ')}; change them per link in the table above (or with <code>channels.defaults.scopes</code> in config.json).</p>
          </SetCard>
        </ConfigGate>
      )}
    </div>
  );
}
