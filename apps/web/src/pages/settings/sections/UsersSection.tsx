import { useMemo } from 'react';
import { Link } from 'react-router';
import { Gauge, Users } from 'lucide-react';
import { UsersManager, type AccountsHost } from '@moonpie/ui/accounts';
import { api, invalidateQueries } from '../../../api';
import { useAuth } from '../../../app/auth';
import { SetCard } from '../shared';

/** The Users manager talking to this server with the session cookie. */
export function webAccountsHost(): AccountsHost {
  const changed = <T,>(promise: Promise<T>): Promise<T> => promise.then((value) => (invalidateQueries('auth-users'), value));
  return {
    list: () => api.auth.users.listWithUsage(),
    create: (body) => changed(api.auth.users.create(body)),
    update: (id, body) => changed(api.auth.users.update(id, body)),
    impact: (id) => api.auth.users.impact(id),
    remove: (id, options) => changed(api.auth.users.remove(id, options)),
    resetPassword: (id, body) => changed(api.auth.users.resetPassword(id, body)),
    models: async () => (await api.models.list()).map((model) => model.id),
  };
}

/** Settings → Users (docs/ACCOUNTS.md): accounts, roles, priority on the GPUs, limits, models and studios. */
export default function UsersSection() {
  const { user } = useAuth();
  const host = useMemo(() => webAccountsHost(), []);
  return (
    <div className="set-stack">
      <SetCard icon={<Users size={18} />} title="Users" description="Who can sign in, what they may use, and who goes first when the GPUs are busy. Every change is in the audit log.">
        <UsersManager
          host={host}
          viewer={{ userId: user?.id ?? null, ownerSession: user?.role === 'owner' }}
          footer={<p className="set-note">A user changes their own password and sees their limits under <Link className="set-link" to="/settings/account">Your account</Link>. Waiting work per user is on the <Link className="set-link" to="/queue">Job queue</Link>.</p>}
        />
      </SetCard>
      <SetCard icon={<Gauge size={18} />} title="How priority works" description="When more is asked of the GPUs than they can run at once.">
        <ul className="set-note" style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <li>Requests wait in three classes: interactive, then standard, then batch. A user&apos;s class is the highest their requests and keys get.</li>
          <li>Inside a class, the lower rank goes first: the owner is 0 (first call), new users 5. A flood from one user never pushes a lower-ranked one ahead of you.</li>
          <li>Users of the same rank take turns, so nobody with many requests starves someone with one.</li>
          <li>Waiting batch work moves up a class after a while, so it still runs; it stays behind higher ranks in its new class.</li>
          <li>The GPU pool uses the same order when it decides which model to load or unload: the owner&apos;s waiting work can take a GPU from another user&apos;s model of the same class once its running jobs finish.</li>
        </ul>
      </SetCard>
    </div>
  );
}
