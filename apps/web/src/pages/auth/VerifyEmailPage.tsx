import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { ArrowRight, Check, MailWarning } from 'lucide-react';
import { LogoLoader, NightSky, Wordmark } from '@moonpie/ui';
import { ApiError, api } from '../../api';
import { useAuth } from '../../app/auth';
import { ThemeCorner } from './AuthBits';
import { tokenFromSearch } from './recover-logic';
import './auth.css';
import { useDocumentTitle } from '../../components/Page';

/**
 * The link in a verification email (`/verify-email?token=…`). The gate has signed the user in first (and comes back
 * here); the token is then checked against this account.
 */
export default function VerifyEmailPage() {
  useDocumentTitle('Verify your email');
  const loc = useLocation();
  const { update } = useAuth();
  const token = tokenFromSearch(loc.search);
  const [state, setState] = useState<{ kind: 'busy' } | { kind: 'ok'; email: string | null } | { kind: 'error'; message: string }>(
    token ? { kind: 'busy' } : { kind: 'error', message: 'This link is not complete. Open it again from the email, or enter the code under Settings, Your account.' },
  );
  const sent = useRef(false);
  useEffect(() => {
    if (!token || sent.current) return;
    sent.current = true;
    api.auth.email.verify({ token }).then(
      (session) => {
        setState({ kind: 'ok', email: session.user.email });
        update(session);
      },
      (e: unknown) => setState({ kind: 'error', message: e instanceof ApiError && !e.isNetwork ? e.message.replace(/^./, (c) => c.toUpperCase()) : 'The server did not answer. Try the link again.' }),
    );
  }, [token, update]);

  return (
    <div className="auth-page auth-solo" data-testid="verify-email" data-state={state.kind}>
      <NightSky density={12} />
      <ThemeCorner />
      <main className="auth-cardwrap">
        <div className="auth-solo__brand"><Wordmark size={36} /></div>
        <div className="auth-card">
          <span className="auth-card__sheen" aria-hidden />
          <div className="auth-form">
            {state.kind === 'busy' && <LogoLoader size={64} label="Checking the link…" />}
            {state.kind !== 'busy' && (
              <header className="auth-card__head">
                <span className="auth-card__badge auth-card__badge--shield">{state.kind === 'ok' ? <Check size={24} /> : <MailWarning size={24} />}</span>
                <div>
                  <h1 className="auth-card__title mp-display">{state.kind === 'ok' ? 'Recovery email confirmed' : 'The link did not work'}</h1>
                  <p className="auth-card__sub">{state.kind === 'ok' ? <>Codes for a forgotten password now go to <b>{state.email}</b>.</> : state.message}</p>
                </div>
              </header>
            )}
            {state.kind !== 'busy' && <Link className="mp-btn mp-btn--primary" to={state.kind === 'ok' ? '/' : '/settings/account'} data-testid="verify-continue">Continue <ArrowRight size={16} /></Link>}
          </div>
        </div>
      </main>
    </div>
  );
}
