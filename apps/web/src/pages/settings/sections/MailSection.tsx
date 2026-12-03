import { createElement, useEffect, useState } from 'react';
import { BookOpen, Building2, ExternalLink, KeyRound, LifeBuoy, Link2, Mail, MailCheck, MailWarning, Send, Server, Trash2, Zap, type LucideIcon } from 'lucide-react';
import { Badge, Button, Callout, Field, Input, Skeleton, StatusPill, formatRelativeTime, useToast } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, setQueryData, useQuery, type MailStatus } from '../../../api';
import { useAuth } from '../../../app/auth';
import { useSettingsDraft } from '../draft';
import { MAIL_GUIDES, MAIL_PRESETS, presetChanges, presetOf, type MailPresetId, type MailSettings } from '../mail-presets';
import { SchemaFields } from '../SchemaForm';
import { ConfigGate, SaveFirstNote, SetCard } from '../shared';
import { SettingLabel } from '../../../components/SettingHelp';

/** A glyph per provider, on the quick-setup buttons and the guide's tabs. */
const PROVIDER_ICON: Record<MailPresetId, LucideIcon> = { gmail: Mail, microsoft365: Building2, generic: Server };

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);

function StatusCard({ status }: { status: MailStatus | undefined }) {
  if (!status) return <SetCard icon={<Mail size={18} />} title="Outgoing mail"><Skeleton height={60} radius={12} /></SetCard>;
  return (
    <SetCard
      icon={status.configured ? <MailCheck size={18} /> : <MailWarning size={18} />} title="Outgoing mail" tone={status.configured ? undefined : 'warn'}
      description="Moon-Pie sends very little mail: the code that confirms a recovery email, the code that resets a forgotten password, a note after a reset, and test messages."
    >
      <div className="mp-row" style={{ gap: 10, flexWrap: 'wrap' }} data-testid="mail-status" data-configured={status.configured ? 'yes' : 'no'}>
        <StatusPill status={status.configured ? 'enabled' : 'off'} label={status.configured ? 'Ready to send' : 'Not set up'} />
        {status.last && (
          <Badge tone={status.last.ok ? 'ok' : 'danger'}>Last attempt {formatRelativeTime(status.last.time * 1000)}: {status.last.ok ? 'sent' : 'failed'}</Badge>
        )}
      </div>
      {status.problems.length > 0 && (
        <Callout tone="warn" title="What is missing">
          <ul style={{ margin: 0, paddingLeft: 18 }} data-testid="mail-problems">{status.problems.map((p) => <li key={p}>{p.replace(/^./, (c) => c.toUpperCase())}</li>)}</ul>
        </Callout>
      )}
      {status.last && !status.last.ok && status.last.error && <Callout tone="danger" title="The last message could not be sent">{status.last.error}</Callout>}
      {status.owners_without_email.length > 0 && (
        <Callout tone="warn" title="An owner has no recovery email" >
          <span data-testid="mail-owners-without-email">
            {status.owners_without_email.join(', ')} {status.owners_without_email.length === 1 ? 'has' : 'have'} no verified recovery email: a forgotten password can then only be reset on the server (<code>moonpie-server reset-password</code>). Once mail works, add one under Your account.
          </span>
        </Callout>
      )}
    </SetCard>
  );
}

function PresetCard() {
  const { get, set } = useSettingsDraft();
  const current = (get(['settings', 'mail']) ?? {}) as Partial<MailSettings>;
  const [account, setAccount] = useState('');
  const active = presetOf(current);
  const apply = (id: (typeof MAIL_PRESETS)[number]['id']) => {
    for (const [key, value] of Object.entries(presetChanges(id, current, account))) set(['settings', 'mail', key], value);
  };
  return (
    <SetCard icon={<Zap size={18} />} title="Quick setup" description="Fill in the server for a common provider, then check the fields below and save. The password goes in the card after.">
      <Field label="Your mailbox address (for Gmail and Microsoft 365)" htmlFor="mail-account" hint="Used as the user name and the sender. Gmail and Microsoft 365 only send from the account's own address.">
        <Input id="mail-account" data-testid="mail-preset-account" type="email" spellCheck={false} placeholder="moonpie@example.com" value={account} onChange={(e) => setAccount(e.target.value)} />
      </Field>
      <div className="mp-row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {MAIL_PRESETS.map((p) => (
          <Button key={p.id} size="sm" variant={active === p.id ? 'primary' : 'default'} icon={createElement(PROVIDER_ICON[p.id], { size: 14 })} data-testid={`mail-preset-${p.id}`} title={p.hint} onClick={() => apply(p.id)}>{p.label}</Button>
        ))}
      </div>
      <p className="set-note">{MAIL_PRESETS.find((p) => p.id === active)?.hint ?? 'Pick one, or fill in the fields yourself.'}</p>
    </SetCard>
  );
}

function GuideCard() {
  const { get, set } = useSettingsDraft();
  const current = (get(['settings', 'mail']) ?? {}) as Partial<MailSettings>;
  const active = presetOf(current);
  const [picked, setPicked] = useState<MailPresetId | null>(null);
  useEffect(() => setPicked(null), [active]);
  const id = picked ?? active ?? 'gmail';
  const guide = MAIL_GUIDES.find((g) => g.id === id) ?? MAIL_GUIDES[0]!;
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const baseUrl = (current.base_url ?? '').trim().replace(/\/+$/, '');
  return (
    <SetCard icon={<BookOpen size={18} />} title="Step-by-step guide" description="What to do on the provider's side, in order, and what the usual errors mean.">
      <div className="mp-row" style={{ gap: 8, flexWrap: 'wrap' }} role="tablist" aria-label="Mail provider">
        {MAIL_PRESETS.map((p) => (
          <Button key={p.id} size="sm" role="tab" aria-selected={id === p.id} variant={id === p.id ? 'primary' : 'ghost'} icon={createElement(PROVIDER_ICON[p.id], { size: 14 })} data-testid={`mail-guide-${p.id}`} onClick={() => setPicked(p.id)}>{p.label}</Button>
        ))}
      </div>
      <p className="set-note">{guide.intro}</p>
      <ol className="set-steps set-steps--rail" data-testid="mail-guide-steps">
        {guide.steps.map((s) => (
          <li key={s.text}>
            {s.text}
            {s.link && (
              <>
                {' '}
                <a href={s.link.href} target="_blank" rel="noopener noreferrer" className="set-link">
                  {s.link.label} <ExternalLink size={12} />
                </a>
              </>
            )}
            {s.baseUrl && origin && (
              <div style={{ marginTop: 6 }}>
                {baseUrl === origin ? (
                  <Badge tone="ok">Base URL is this site: {origin}</Badge>
                ) : (
                  <Button size="sm" icon={<Link2 size={14} />} data-testid="mail-guide-base-url" onClick={() => set(['settings', 'mail', 'base_url'], origin)}>
                    Use this site's address ({origin})
                  </Button>
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
      <Callout tone="info" icon={<LifeBuoy size={17} aria-hidden />} title="If it does not work">
        <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {guide.trouble.map((t) => <li key={t.problem}><strong>{t.problem}</strong> {t.fix}</li>)}
        </ul>
      </Callout>
    </SetCard>
  );
}

function PasswordCard({ status }: { status: MailStatus | undefined }) {
  const toast = useToast();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const done = (next: MailStatus, text: string) => {
    setQueryData('mail-status', next);
    toast.ok(text);
  };
  return (
    <SetCard icon={<KeyRound size={18} />} title="SMTP password" description="Stored sealed with the server's master key in secrets/smtp-password. It is never shown again, here or in the API. For Gmail and Microsoft 365 use an app password, not the account password.">
      <div className="mp-row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <Badge tone={status?.password_set ? 'ok' : 'neutral'} data-testid="mail-password-state">{status?.password_set ? 'A password is stored' : 'No password stored'}</Badge>
        <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener noreferrer" className="set-link">
          Gmail app passwords <ExternalLink size={12} />
        </a>
      </div>
      <form
        className="mp-row" style={{ gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}
        onSubmit={async (e) => {
          e.preventDefault();
          if (!password || busy) return;
          setBusy(true);
          setError(null);
          try {
            done(await api.mail.setPassword(password), 'SMTP password stored');
            setPassword('');
          } catch (err) {
            setError(said(err, 'The password was not stored.'));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label={<SettingLabel path="ui.mail.password" label="SMTP password">{status?.password_set ? 'Replace it' : 'Password'}</SettingLabel>} htmlFor="mail-pass" error={error ?? undefined}>
          <Input id="mail-pass" data-testid="mail-password" type="password" autoComplete="new-password" value={password} onChange={(e) => { setPassword(e.target.value); setError(null); }} />
        </Field>
        <Button type="submit" variant="primary" data-testid="mail-password-save" disabled={!password} loading={busy}>Store</Button>
        {status?.password_set && (
          <Button
            variant="ghost" icon={<Trash2 size={15} />} data-testid="mail-password-remove"
            onClick={async () => {
              try {
                done(await api.mail.removePassword(), 'SMTP password removed');
              } catch (err) {
                toast.error('It was not removed', said(err, 'Try again.'));
              }
            }}
          >
            Remove
          </Button>
        )}
      </form>
    </SetCard>
  );
}

function TestCard({ status }: { status: MailStatus | undefined }) {
  const toast = useToast();
  const { user } = useAuth();
  const { dirtySections } = useSettingsDraft();
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const unsaved = dirtySections.has('mail');
  const target = to.trim() || user?.email || '';
  return (
    <SetCard icon={<Send size={18} />} title="Send a test email" description="Sends one short message with the saved settings, so you know codes will arrive.">
      <Field label="Send it to" htmlFor="mail-test-to" hint={user?.email ? `Empty: your recovery email, ${user.email}.` : 'Your own address.'}>
        <Input id="mail-test-to" data-testid="mail-test-to" type="email" spellCheck={false} placeholder={user?.email ?? 'you@example.com'} value={to} onChange={(e) => setTo(e.target.value)} />
      </Field>
      {unsaved && <SaveFirstNote />}
      <div>
        <Button
          variant="primary" icon={<Send size={15} />} data-testid="mail-test-send" disabled={!target || unsaved || !status?.configured} loading={busy}
          onClick={async () => {
            setBusy(true);
            setResult(null);
            try {
              const sent = await api.mail.test(to.trim() || undefined);
              setResult({ ok: true, text: `Sent to ${sent.sent_to}. Check the inbox (and the spam folder).` });
              toast.ok('Test email sent', sent.sent_to);
            } catch (e) {
              setResult({ ok: false, text: said(e, 'The test email was not sent.') });
            } finally {
              setBusy(false);
              invalidateQueries('mail-status');
            }
          }}
        >
          Send test email
        </Button>
      </div>
      {result && <Callout tone={result.ok ? 'ok' : 'danger'}><span data-testid="mail-test-result" data-ok={result.ok ? 'yes' : 'no'}>{result.text}</span></Callout>}
    </SetCard>
  );
}

function Inner() {
  const { saved } = useSettingsDraft();
  // Read again after every save of the settings: the status follows `settings.mail`.
  const q = useQuery('mail-status', (signal) => api.mail.status({ signal }));
  const savedAt = saved?.at;
  useEffect(() => {
    if (savedAt) invalidateQueries('mail-status');
  }, [savedAt]);
  return (
    <div className="set-stack">
      <StatusCard status={q.data} />
      {q.error && <Callout tone="danger">{q.error.message}</Callout>}
      <PresetCard />
      <GuideCard />
      <SetCard icon={<Mail size={18} />} title="SMTP server" description="Where mail is handed over. STARTTLS (port 587) and TLS (port 465) both encrypt; none is for a relay on this machine only.">
        <SchemaFields path={['settings', 'mail']} />
      </SetCard>
      <div className="grid grid--2">
        <PasswordCard status={q.data} />
        <TestCard status={q.data} />
      </div>
    </div>
  );
}

export default function MailSection() {
  return <ConfigGate><Inner /></ConfigGate>;
}
