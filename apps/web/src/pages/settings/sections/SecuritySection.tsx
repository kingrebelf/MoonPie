import { Gauge, Globe2, KeyRound, Lock, Share2, Users } from 'lucide-react';
import { Link } from 'react-router';
import { Badge, Callout } from '@moonpie/ui';
import { useSettingsDraft } from '../draft';
import { SchemaFields } from '../SchemaForm';
import { ConfigGate, SetCard } from '../shared';

function Policy() {
  const { get } = useSettingsDraft();
  const origins = get(['settings', 'cors', 'origins']);
  const open = Array.isArray(origins) && origins.includes('*');
  return (
    <>
      <SetCard icon={<Lock size={18} />} title="Sign-in" description="How long a session lasts and what happens after wrong passwords. A locked account opens again by itself; a restart also clears it.">
        <SchemaFields path={['settings', 'auth']} help={{ session_ttl_s: 'How long a sign-in stays valid.', lockout_s: 'How long a locked account stays locked.' }} />
      </SetCard>
      <SetCard icon={<Gauge size={18} />} title="Rate and size limits" description={<>Checked before a key is even looked up. Each API key also carries its own limits: see <Link className="set-link" to="/keys">API keys</Link>. A request over a limit gets 429 with Retry-After.</>}>
        <SchemaFields path={['settings', 'limits']} />
      </SetCard>
      <SetCard icon={<Globe2 size={18} />} title="CORS" description="Web pages on other origins that may call this API from a browser. Scripts, curl and SDKs are not affected.">
        <SchemaFields path={['settings', 'cors']} />
        {open
          ? <Callout tone="warn" title="Any website may call this API with a key it holds">With <code>*</code>, a script on any website can call this API, but only with an API key that page itself holds (one pasted into it or embedded in its code), and it can read the answers. Browsers never attach your keys or the sign-in cookie to another site's requests, and this server never allows credentials cross-origin, so visiting a page does not hand it your access. What it does open: a key published in a public page can be copied and used, and routes that need no key (health, sign-in) answer any page a visitor opens, from inside your network.</Callout>
          : Array.isArray(origins) && origins.length === 0 && <p className="set-note"><Badge size="sm" tone="ok" icon={<Lock size={11} />}>Same origin only</Badge> No other website can call this server from a browser. This is the safe default.</p>}
      </SetCard>
      <SetCard icon={<Share2 size={18} />} title="Share links" description={<>Share Slices: secret links (<code>/s/…</code>) that let people without an account open one result or one collection, read-only. Off by default. With it on, links work wherever this web page is reachable, a public address included. Your links are under <Link className="set-link" to="/workflows/share-slices">Workflows → Share Slices</Link>.</>}>
        <SchemaFields path={['settings', 'shares']} />
      </SetCard>
    </>
  );
}

export default function SecuritySection() {
  return (
    <div className="set-stack">
      <SetCard icon={<Users size={18} />} title="Users and roles" description="Adding people, their roles, who goes first on the GPUs, their limits and which studios they may use now live on their own page." actions={<Link className="mp-btn mp-btn--sm" data-testid="security-users-link" to="/settings/users">Open Users</Link>} />
      <SetCard icon={<KeyRound size={18} />} title="Your own sign-in" description="Your password and two-factor sign-in are under Your account." actions={<Link className="mp-btn mp-btn--sm" to="/settings/account">Open your account</Link>} />
      <ConfigGate><Policy /></ConfigGate>
    </div>
  );
}
