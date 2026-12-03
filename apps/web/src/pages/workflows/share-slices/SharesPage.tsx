/** Share Slices in the Workflows hub: what sharing is, whether it is on, and every link you have made. */
import { useState } from 'react';
import { Link } from 'react-router';
import { Eye, Library, Link2, ShieldCheck, Share2 } from 'lucide-react';
import { Button, Callout, Dialog, EmptyState, Skeleton, StatTile, Switch } from '@moonpie/ui';
import { useQuery } from '../../../api';
import type { ShareCreated } from '../../../api';
import { useAuth } from '../../../app/auth';
import { Page } from '../../../components/Page';
import { LinkOnce, ShareRow } from './ShareDialog';
import { sharesApi } from './api';
import './share-slices.css';

export default function SharesPage() {
  const { role } = useAuth();
  const [everyone, setEveryone] = useState(false);
  const [created, setCreated] = useState<ShareCreated | null>(null);
  const info = useQuery(['shares-info'], (signal) => sharesApi.info(signal));
  const list = useQuery(['shares-all', everyone], (signal) => sharesApi.list({ all: everyone }, signal), { refreshMs: 15_000 });
  const shares = list.data?.shares ?? [];
  const live = shares.filter((s) => s.state === 'active' || s.state === 'paused');
  const ended = shares.filter((s) => !live.includes(s));
  const refresh = () => void list.refetch();

  return (
    <Page
      title="Share Slices"
      icon={<Share2 size={20} />}
      description="Send a friend a link, not a file: a tidy read-only page for a picture, a song, a video, a 3D model or a whole collection."
      actions={<Link className="mp-btn mp-btn--primary" to="/library"><Library size={15} aria-hidden /> Pick something to share</Link>}
    >
      {info.data && !info.data.enabled && (
        <Callout tone="warn" title="Sharing is switched off on this server" action={info.data.can_enable ? <Link className="mp-btn mp-btn--sm" to="/settings/security">Open Settings</Link> : undefined}>
          {info.data.can_enable
            ? 'It is off until you turn on "Share links" under Settings → Security. Links then work wherever this web page is reachable; nothing else is opened.'
            : 'Ask the owner of this server to turn on share links. Links you made earlier come back when it is on again.'}
        </Callout>
      )}
      <div className="shr-how">
        <div><Library size={18} aria-hidden /><p><strong>1. Press Share</strong> on any result or collection in the Library.</p></div>
        <div><Link2 size={18} aria-hidden /><p><strong>2. Choose</strong> when it ends, a passcode if you like, and whether the file may be downloaded.</p></div>
        <div><Eye size={18} aria-hidden /><p><strong>3. Send the link.</strong> See here how often it was opened, and switch it off with one click.</p></div>
        <div><ShieldCheck size={18} aria-hidden /><p><strong>Read-only.</strong> A visitor sees only what the link names. Nothing can be made, changed or listed.</p></div>
      </div>
      <div className="shr-stats">
        <StatTile label="Links on" value={String(live.filter((s) => s.state === 'active').length)} />
        <StatTile label="Opened" value={String(shares.reduce((sum, s) => sum + s.views, 0))} sub="times, all links" />
        <StatTile label="Ended" value={String(ended.length)} />
      </div>
      {role === 'owner' && <Switch checked={everyone} onChange={setEveryone} label="Show everyone's links" description="As the owner you can see and switch off any link made on this server." />}
      {list.loading && !list.data ? <Skeleton height={200} radius={14} /> : shares.length === 0 ? (
        <EmptyState icon={<Share2 size={22} />} title="No links yet" description="Open the Library, pick a result or a collection and press Share." action={<Link className="mp-btn mp-btn--primary" to="/library">Open the Library</Link>} />
      ) : (
        <>
          {live.length > 0 && <section><h3 className="shr-h">Your links</h3><ul className="shr-list">{live.map((s) => <ShareRow key={s.id} share={s} showTitle onChanged={refresh} onRotated={setCreated} />)}</ul></section>}
          {ended.length > 0 && <section><h3 className="shr-h">Ended</h3><ul className="shr-list">{ended.map((s) => <ShareRow key={s.id} share={s} showTitle onChanged={refresh} />)}</ul></section>}
        </>
      )}
      <Dialog open={created !== null} onClose={() => setCreated(null)} width={520} title="New link" description="The old link has stopped working." footer={<Button onClick={() => setCreated(null)}>Done</Button>}>
        {created && <LinkOnce created={created} />}
      </Dialog>
    </Page>
  );
}
