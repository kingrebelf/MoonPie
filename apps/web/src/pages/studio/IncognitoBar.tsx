import { useEffect, useState } from 'react';
import { EyeOff } from 'lucide-react';
import { ConfirmDialog, Switch, useToast } from '@moonpie/ui';
import { ApiError, expiresIn, incognitoInfo, incognitoOf } from '../../api';
import { leaveStudioIncognito, startStudioIncognito } from './incognito';
import { dropIncognitoTakes } from './voice/store';
import type { Job } from './util';

/** Minutes, as the hint says them. */
const minutes = (s: number): string => (s >= 5400 ? `${Math.round(s / 3600)} h` : `${Math.max(1, Math.round(s / 60))} min`);

/**
 * The Incognito switch of a studio tab and, while it is on, the dark banner that says what that means. Turning it on
 * first asks the server whether it offers incognito (an older server would ignore the header and keep everything);
 * turning it off asks before the session's results are deleted.
 */
export function IncognitoBar({ tab, session, jobs, noun }: { tab: string; session: string | null; jobs: readonly Job[]; noun: string }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [ttl, setTtl] = useState<number | null>(null);
  const [, tick] = useState(0);

  // The "deleted in N min" hint counts down.
  useEffect(() => {
    if (!session) return;
    const t = window.setInterval(() => tick((n) => n + 1), 30_000);
    return () => window.clearInterval(t);
  }, [session]);

  const turnOn = async () => {
    setBusy(true);
    try {
      const info = await incognitoInfo();
      if (!info.enabled) {
        toast.toast({ tone: 'warn', title: 'Incognito is turned off on this server', description: 'The owner can turn it on under Settings, Logging.' });
        return;
      }
      setTtl(info.media_ttl_s);
      startStudioIncognito(tab);
    } catch (e) {
      const old = e instanceof ApiError && (e.status === 404 || e.status === 405);
      const off = e instanceof ApiError && e.code === 'incognito_disabled';
      toast.toast({
        tone: 'danger',
        title: off ? 'Incognito is turned off on this server' : old ? 'This server has no incognito mode' : 'Incognito could not be turned on',
        description: off ? 'The owner can turn it on under Settings, Logging.' : old ? 'It is older than this page. Update the server to use incognito.' : e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusy(false);
    }
  };

  const made = jobs.length;
  const leave = async () => {
    if (session) dropIncognitoTakes(session);
    await leaveStudioIncognito(tab);
    setAsking(false);
    toast.toast({ title: 'Left incognito', description: made > 0 ? `The ${made === 1 ? noun : `${made} results`} of the incognito session ${made === 1 ? 'was' : 'were'} deleted from the server.` : 'Nothing was kept.' });
  };
  const onChange = (on: boolean) => {
    if (on) void turnOn();
    else if (made > 0) setAsking(true);
    else void leave();
  };

  // The soonest any result goes on its own (`expires_at`), else the server's time to live.
  const soonest = jobs.map((j) => incognitoOf(j).expiresAt).filter((t): t is number => t !== null).sort((a, b) => a - b)[0];
  const when = expiresIn(soonest) ?? (ttl ? `in ${minutes(ttl)}` : null);

  if (!session) {
    return (
      <div className="st-incognito st-incognito--off" data-testid="studio-incognito">
        <Switch checked={false} disabled={busy} onChange={onChange} aria-label="Incognito" label={<span className="st-incognito__label"><EyeOff size={14} aria-hidden /> Incognito</span>} description="Results stay out of your library and are deleted when you leave incognito." />
      </div>
    );
  }
  return (
    <>
      <div className="mp-incognito-bar st-incognito st-incognito--on" role="note" data-testid="studio-incognito">
        <EyeOff size={18} aria-hidden />
        <span className="mp-incognito-bar__text">
          <strong>Incognito.</strong> Only this session's results are shown here. They are not in your library, nothing is kept in this browser, and they are deleted when you leave incognito{when ? ` or ${when}` : ''}, whichever comes first. Closing the tab ends it too.
        </span>
        <Switch checked onChange={onChange} aria-label="Incognito" className="st-incognito__switch" />
      </div>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={leave}
        danger
        confirmLabel="Leave and delete"
        title="Leave incognito?"
        description={`The ${made === 1 ? noun : `${made} results`} made in this incognito session ${made === 1 ? 'is' : 'are'} deleted from the server. Download what you want to keep first.`}
      />
    </>
  );
}
