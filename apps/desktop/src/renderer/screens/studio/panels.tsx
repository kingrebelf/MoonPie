/** Voice (speech from text, `/v1/audio/speech`; see ./voice.tsx) and Avatar (state and power) panels of the Studio. */
import { useEffect, useState } from 'react';
import { Power } from 'lucide-react';
import { Badge, Button, Callout, Skeleton } from '@moonpie/ui';
import { AVATAR_TIERS, type AvatarState } from '@moonpie/shared';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';

export { VoicePanel } from './voice';

export function AvatarPanel() {
  const toast = useApp((s) => s.toast);
  const [state, setState] = useState<AvatarState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = (action: 'state' | 'on' | 'off') =>
    call('studio.avatar', { action }).then(
      (s) => (setState(s), setError(null)),
      (e: unknown) => setError(errorMessage(e)),
    );
  useEffect(() => {
    void load('state');
    const t = setInterval(() => void load('state'), 5000);
    return () => clearInterval(t);
  }, []);
  const power = state?.power.state ?? 'off';
  const on = power === 'on' || power === 'starting';
  return (
    <div className="sd-form" data-testid="studio-avatar">
      <h3 className="sd-tier">{AVATAR_TIERS.live.title}</h3>
      <p className="sd-hint">{AVATAR_TIERS.live.summary}</p>
      {error && (
        <Callout tone="warn" title="The avatar could not be read">
          {error}
        </Callout>
      )}
      {!state && !error ? (
        <Skeleton height={120} radius={12} />
      ) : state ? (
        <>
          <div className="sd-avatar">
            <Badge tone={power === 'on' ? 'ok' : power === 'starting' ? 'warn' : 'neutral'} dot pulse={power === 'starting'}>
              {power}
            </Badge>
            <span className="muted small">{state.power.message}</span>
          </div>
          <dl className="kv">
            <dt>Looks</dt>
            <dd>{state.looks.length ? state.looks.map((l) => l.name ?? l.id).join(', ') : 'None yet'}</dd>
            <dt>Language model</dt>
            <dd>{state.llm.label || state.llm.name || 'None'}</dd>
            {state.power.idle_off_in !== null && (
              <>
                <dt>Switches off in</dt>
                <dd className="mp-num">{Math.round(state.power.idle_off_in)} s</dd>
              </>
            )}
          </dl>
          <Button
            variant={on ? 'default' : 'gold'}
            icon={<Power size={16} />}
            loading={busy}
            onClick={() => {
              setBusy(true);
              load(on ? 'off' : 'on')
                .catch((e: unknown) => toast('danger', 'Could not switch the avatar', errorMessage(e)))
                .finally(() => setBusy(false));
            }}
          >
            {on ? 'Switch off' : 'Switch on'}
          </Button>
          <p className="sd-hint">Talking to the avatar happens in the web app's Avatar page; this panel shows its state and switches it on or off.</p>
        </>
      ) : null}
    </div>
  );
}
