/**
 * The Share dialog (docs/SHARE-SLICES.md): make a link to one result or one collection, with an expiry, an optional
 * passcode and "allow download"; see the links it already has, how often each was opened, and switch one off.
 * The whole link is shown once, right after it is made: the server keeps only its hash.
 */
import { useState } from 'react';
import { Link } from 'react-router';
import { Check, Copy, ExternalLink, Link2, Lock, Power, RefreshCw, Share2 } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, Dialog, Field, Input, Segmented, Skeleton, Switch, formatRelativeTime, useCopy, useToast } from '@moonpie/ui';
import { invalidateQueries, useQuery } from '../../../api';
import type { Share, ShareCreated } from '../../../api';
import { errorText } from '../../studio/util';
import { expiryChoices, expiryText, openedText, shareAddress, shareStateWords, sharesApi } from './api';
import './share-slices.css';

export interface ShareTarget {
  type: 'job' | 'collection';
  id: string;
  title: string;
}

/** The link, shown once, with Copy and Open. */
export function LinkOnce({ created }: { created: ShareCreated }) {
  const copy = useCopy();
  const address = shareAddress(created);
  return (
    <div className="shr-once" data-testid="share-link">
      <Field label="Link" hint="This is the only time the whole link is shown: copy it now. You can always make a new one.">
        <Input readOnly value={address} onFocus={(e) => e.currentTarget.select()} aria-label="Share link" suffix={<Link2 size={14} aria-hidden />} />
      </Field>
      <div className="shr-row">
        <Button variant="primary" icon={copy.copied ? <Check size={15} /> : <Copy size={15} />} onClick={() => void copy.copy(address)}>{copy.copied ? 'Copied' : 'Copy link'}</Button>
        <a className="mp-btn mp-btn--outline" href={address} target="_blank" rel="noreferrer"><ExternalLink size={15} aria-hidden /> Open it</a>
      </div>
      {copy.failed && <small className="mp-dim">Could not copy: select the link and press Ctrl+C.</small>}
    </div>
  );
}

/** One existing link: state, views, expiry, and the switch that ends it. */
export function ShareRow({ share, onChanged, onRotated, showTitle }: { share: Share; onChanged(): void; onRotated?(created: ShareCreated): void; showTitle?: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const words = shareStateWords(share.state);
  const live = share.state === 'active' || share.state === 'paused';
  const act = (run: () => Promise<unknown>, failed: string) => {
    setBusy(true);
    run().then(onChanged, (e: unknown) => toast.toast({ tone: 'danger', title: failed, description: errorText(e) })).finally(() => setBusy(false));
  };
  return (
    <li className="shr-item" data-testid={`share-${share.id}`}>
      <div className="shr-item__main">
        <div className="shr-item__title">
          {showTitle && <strong className="mp-truncate">{share.title}</strong>}
          <code className="shr-hint" title="The last characters of the link">…{share.hint}</code>
          <Badge size="sm" tone={words.tone} dot>{words.label}</Badge>
          {share.has_passcode && <Badge size="sm" tone="neutral" icon={<Lock size={11} />}>Passcode</Badge>}
          {share.allow_download && <Badge size="sm" tone="neutral">Download</Badge>}
          {share.owner_label && <Badge size="sm" tone="accent">{share.owner_label}</Badge>}
        </div>
        <small className="mp-dim">{openedText(share, (ms) => formatRelativeTime(ms))} · {share.state === 'revoked' ? 'Switched off for good' : expiryText(share)}</small>
      </div>
      {live && (
        <div className="shr-item__acts">
          {onRotated && <Button size="sm" variant="ghost" icon={<RefreshCw size={14} />} disabled={busy} title="A new link; the old one stops working" onClick={() => { setBusy(true); sharesApi.rotate(share.id).then((c) => { onRotated(c); onChanged(); }, (e: unknown) => toast.toast({ tone: 'danger', title: 'Could not make a new link', description: errorText(e) })).finally(() => setBusy(false)); }}>New link</Button>}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(() => sharesApi.update(share.id, { enabled: share.state === 'paused' }), 'Could not change the link')}>{share.state === 'paused' ? 'Resume' : 'Pause'}</Button>
          <Button size="sm" variant="danger" icon={<Power size={14} />} disabled={busy} data-testid="share-off" onClick={() => act(() => sharesApi.revoke(share.id), 'Could not switch the link off')}>Switch off</Button>
        </div>
      )}
      {!live && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(() => sharesApi.remove(share.id), 'Could not remove the link')}>Remove</Button>}
    </li>
  );
}

export function ShareDialog({ target, open, onClose }: { target: ShareTarget; open: boolean; onClose(): void }) {
  const toast = useToast();
  const info = useQuery(['shares-info'], (signal) => sharesApi.info(signal), { enabled: open });
  const existing = useQuery(['shares', target.type, target.id], (signal) => sharesApi.list({ target_type: target.type, target_id: target.id }, signal), { enabled: open });
  const [expiry, setExpiry] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  const [passcode, setPasscode] = useState('');
  const [download, setDownload] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<ShareCreated | null>(null);

  const choices = info.data ? expiryChoices(info.data) : [];
  const chosen = expiry ?? String(info.data?.default_expiry_days ?? 7);
  const never = chosen === 'never';
  const passcodeBad = passcode.length > 0 && passcode.length < 4;
  const refresh = () => {
    void existing.refetch();
    invalidateQueries((key) => key.includes('shares-all'));
  };
  const create = () => {
    setBusy(true);
    sharesApi
      .create({ target_type: target.type, target_id: target.id, expires_in_days: never ? null : Number(chosen), ...(passcode ? { passcode } : {}), allow_download: download })
      .then(
        (made) => {
          setCreated(made);
          setPasscode('');
          refresh();
        },
        (e: unknown) => toast.toast({ tone: 'danger', title: 'Could not make the link', description: errorText(e) }),
      )
      .finally(() => setBusy(false));
  };
  const links = existing.data?.shares ?? [];
  const note = links[0]?.licence_note ?? created?.share.licence_note ?? null;

  return (
    <Dialog open={open} onClose={onClose} width={560} title={`Share · ${target.title}`} description={target.type === 'collection' ? 'A link to a small page with everything in this collection. What you add to it later is shared too.' : 'A link to a small, read-only page with this result. No account needed to open it.'}>
      {info.loading && !info.data ? <Skeleton height={160} radius={12} /> : info.data && !info.data.enabled ? (
        <Callout tone="warn" title="Sharing is switched off on this server" action={info.data.can_enable ? <Link className="mp-btn mp-btn--sm" to="/settings/security">Open Settings</Link> : undefined}>
          {info.data.can_enable ? 'Turn on "Share links" under Settings → Security. Links then work wherever this web page is reachable, a public address included.' : 'Ask the owner of this server to turn on share links.'}
        </Callout>
      ) : info.data ? (
        <div className="shr-form">
          {created ? <LinkOnce created={created} /> : (
            <>
              <Field label="Expires">
                <Segmented aria-label="Expires" value={chosen} onChange={(v) => { setExpiry(v); setSure(false); }} options={choices.map((c) => ({ value: c.value, label: c.label }))} />
              </Field>
              {never && <Checkbox checked={sure} onChange={setSure} label="I understand: this link stays open until I switch it off" />}
              <Field label="Passcode" optional hint="Visitors must type it before they see anything. Send it separately from the link." error={passcodeBad ? 'At least 4 characters' : undefined}>
                <Input type="text" autoComplete="off" value={passcode} maxLength={64} onChange={(e) => setPasscode(e.target.value)} placeholder="None" aria-label="Passcode" />
              </Field>
              {info.data.allow_downloads && <Switch checked={download} onChange={setDownload} label="Allow download" description="Show a button that saves the original file." />}
              {note && <p className="shr-note">{note}</p>}
              {!info.data.base_url && <small className="mp-dim">This server has no public address set (Settings → Network), so the link uses the address you are on now.</small>}
              <div className="shr-row">
                <Button variant="primary" icon={<Link2 size={15} />} loading={busy} disabled={passcodeBad || (never && !sure)} data-testid="share-create" onClick={create}>Create link</Button>
              </div>
            </>
          )}
          {created && <Button variant="ghost" size="sm" onClick={() => setCreated(null)}>Make another link</Button>}
          {links.length > 0 && (
            <section aria-label="Links to this">
              <h4 className="shr-h">Links to this</h4>
              <ul className="shr-list">{links.map((share) => <ShareRow key={share.id} share={share} onChanged={refresh} onRotated={setCreated} />)}</ul>
            </section>
          )}
        </div>
      ) : (
        <Callout tone="danger" title="Could not load sharing">{info.error?.message ?? 'Try again.'}</Callout>
      )}
    </Dialog>
  );
}

/** A Share button that opens the dialog for `target`. */
export function ShareButton({ target, size, variant = 'outline' }: { target: ShareTarget; size?: 'sm' | 'md'; variant?: 'outline' | 'ghost' | 'default' }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size={size} variant={variant} icon={<Share2 size={15} />} data-testid="share-open" onClick={() => setOpen(true)}>Share</Button>
      {open && <ShareDialog target={target} open={open} onClose={() => setOpen(false)} />}
    </>
  );
}
