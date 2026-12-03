import { useCallback, useState, type ReactNode } from 'react';
import { useBlocker, type Location } from 'react-router';
import { Button, Dialog, useUnsavedGuard } from '@moonpie/ui';

/** The first part of a path: `/settings/pool` → `settings`. */
const area = (pathname: string): string => pathname.split('/').filter(Boolean)[0] ?? '';

/** Leaving means going to another top-level area (`/settings/a` → `/settings/b` keeps the draft; `/queue` does not). */
export const leavesArea = (current: Pick<Location, 'pathname'>, next: Pick<Location, 'pathname'>): boolean => area(current.pathname) !== area(next.pathname);

/** Whether an in-app navigation from `current` to `next` should stop and ask. */
export function shouldBlock(dirty: boolean, current: Pick<Location, 'pathname'>, next: Pick<Location, 'pathname'>, leaves: (current: Pick<Location, 'pathname'>, next: Pick<Location, 'pathname'>) => boolean = leavesArea): boolean {
  return dirty && leaves(current, next);
}

export interface LeaveGuardOptions {
  /** Which navigations leave the work behind (default: going to another top-level area). */
  leaves?: (current: Pick<Location, 'pathname'>, next: Pick<Location, 'pathname'>) => boolean;
  /** Offer "Save and leave": resolves true when saved (then the navigation goes on). */
  onSave?: () => Promise<boolean>;
  /** What is unsaved, for the question ("3 unsaved settings"). */
  what?: string;
}

/**
 * While `dirty`: closing or reloading the tab asks (the browser's own prompt), and an in-app link that leaves the
 * work behind asks "Leave without saving?" with Stay / Discard and leave (and Save and leave with `onSave`).
 * Render the returned element. Needs the data router of `App.tsx` (useBlocker).
 */
export function useLeaveGuard(dirty: boolean, opts: LeaveGuardOptions = {}): ReactNode {
  useUnsavedGuard(dirty);
  const { leaves = leavesArea, onSave, what } = opts;
  const blocker = useBlocker(useCallback(({ currentLocation, nextLocation }) => shouldBlock(dirty, currentLocation, nextLocation, leaves), [dirty, leaves]));
  const [saving, setSaving] = useState(false);
  const blocked = blocker.state === 'blocked';
  const stay = () => { if (blocker.state === 'blocked') blocker.reset(); };
  const leave = () => { if (blocker.state === 'blocked') blocker.proceed(); };
  const saveAndLeave = async () => {
    if (!onSave) return;
    setSaving(true);
    try {
      if (await onSave()) leave();
      else stay(); // the save error is shown where the work is
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      open={blocked}
      onClose={stay}
      title="Leave without saving?"
      description={`What you changed here is not saved yet${what ? ` (${what})` : ''}.`}
      width={460}
      footer={
        <>
          <Button variant="ghost" onClick={stay} data-autofocus data-testid="leave-stay">Stay</Button>
          <Button variant="danger" onClick={leave} disabled={saving} data-testid="leave-discard">Discard and leave</Button>
          {onSave && <Button variant="primary" loading={saving} onClick={() => void saveAndLeave()} data-testid="leave-save">Save and leave</Button>}
        </>
      }
    />
  );
}
