import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { Link } from 'react-router';
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react';
import { AlertTriangle, Check, CircleCheck, Copy, ListChecks, Lock, RotateCcw, Save, Undo2, X } from 'lucide-react';
import { Button, Callout, Card, Dialog, EmptyState, ErrorCrumbs, IconTile, RiskConfirmDialog, Skeleton, COPY_FAILED_HINT, useCopy, useToast, type AccentTone, type RiskConfirmItem } from '@moonpie/ui';
import { RESTART_COMMANDS } from '@moonpie/shared';
import { RESTART_REQUIRED_SETTINGS, riskyChanges } from '@moonpie/shared/help';
import { tunnelLockoutItem } from './tunnel-lockout';
import { SETTINGS_SECTIONS } from '../../app/nav';
import { useAuth } from '../../app/auth';
import { useSettingsDraft, sectionOf } from './draft';
import { labelOf, showValue, type Change } from './schema';

/** The accent of the settings section on screen: the icon tiles of its cards take it, so one section reads as one colour. */
export const SectionToneContext = createContext<AccentTone>('violet');

/** Titled settings card with an icon tile. `accent` overrides the section's tone for one card. */
export function SetCard({ icon, title, description, actions, children, className, tone, accent, id }: { icon?: ReactNode; title: ReactNode; description?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string; tone?: 'warn' | 'danger'; accent?: AccentTone; id?: string }) {
  const sectionTone = useContext(SectionToneContext);
  return (
    <Card className={clsx('set-card', tone && `set-card--${tone}`, className)} id={id}>
      <header className="set-card__head">
        {icon && <IconTile icon={icon} tone={tone ?? accent ?? sectionTone} size="lg" className="set-card__tile" />}
        <div className="set-card__titles">
          <h3 className="set-card__title">{title}</h3>
          {description && <p className="set-card__desc">{description}</p>}
        </div>
        {actions && <div className="set-card__actions">{actions}</div>}
      </header>
      {children != null && <div className="set-card__body">{children}</div>}
    </Card>
  );
}

/** One fact or control: label and help on the left, the value on the right. */
export function SetRow({ label, help, children, stack }: { label: ReactNode; help?: ReactNode; children: ReactNode; stack?: boolean }) {
  return (
    <div className={clsx('set-row', stack && 'set-row--stack')}>
      <div className="set-row__text">
        <div className="set-row__label">{label}</div>
        {help && <div className="set-row__help">{help}</div>}
      </div>
      <div className="set-row__control">{children}</div>
    </div>
  );
}

/** "Save the changes above first": a test or check that runs on the saved settings while the page has unsaved edits. */
export function SaveFirstNote({ what = 'the test' }: { what?: string }) {
  return <div data-testid="save-first-note"><Callout tone="info">Save the changes above first: {what} uses the saved settings.</Callout></div>;
}

export function CopyChip({ text, label, mono = true }: { text: string; label?: string; mono?: boolean }) {
  const { copied: ok, failed, copy } = useCopy(1400);
  return (
    <button
      type="button"
      className={clsx('set-copychip', mono && 'mp-mono')}
      title={failed ? COPY_FAILED_HINT : `Copy ${label ?? text}`}
      aria-label={`Copy ${label ?? text}`}
      onClick={() => void copy(text)}
    >
      <span className="mp-truncate">{text}</span>
      {ok ? <Check size={12} strokeWidth={3} aria-hidden /> : <Copy size={12} aria-hidden />}
    </button>
  );
}

/** The reason a write control is off for this role, or `false` when the role may use it. */
export function useAdminOnly(): string | false {
  const { has, role } = useAuth();
  return has('admin') ? false : `Only the owner can change this. You are signed in as ${role ?? 'nobody'}.`;
}

/** A line at the top of a section an operator can read but not change. */
export function ReadOnlyNote() {
  const reason = useAdminOnly();
  if (!reason) return null;
  return (
    <Callout tone="info" icon={<Lock size={17} aria-hidden />} title="You can look, not change" className="set-readonly">
      <span data-testid="read-only-note">Your role sees the live state here. Changing it needs the owner.</span>
    </Callout>
  );
}

/** Loading / error wrapper for sections that edit the config. */
export function ConfigGate({ children }: { children: ReactNode }) {
  const d = useSettingsDraft();
  if (d.error && !d.draft) return <EmptyState illustration={<ErrorCrumbs />} title="The settings did not load" description={d.error.message} action={<Button onClick={d.retry}>Try again</Button>} />;
  if (!d.draft || !d.schema) return <SectionSkeleton />;
  return <>{children}</>;
}

export function SectionSkeleton() {
  return (
    <div className="set-stack">
      <Skeleton height={150} radius={20} />
      <Skeleton height={220} radius={20} />
      <Skeleton height={180} radius={20} />
    </div>
  );
}

const SECTION_LABEL: Record<string, string> = Object.fromEntries(SETTINGS_SECTIONS.map((s) => [s.id, s.label]));

/** `settings.queue.heartbeat_s` → "Queue › Heartbeat". */
function pathLabel(path: string): string {
  const parts = path.split('.');
  if (parts[0] === 'settings') parts.shift();
  return parts.map((p) => (/^\d+$/.test(p) ? `#${Number(p) + 1}` : labelOf(p))).join(' › ');
}

/**
 * How to restart the server, on the machine it runs on: the command for the usual user unit and for a system unit,
 * each with a copy button (the same commands as docs/OPERATIONS.md, from `RESTART_COMMANDS`).
 */
export function RestartCommands() {
  return (
    <span className="set-restart-cmds" data-testid="restart-commands">
      <span className="set-restart-cmds__row"><span className="mp-muted">On the server:</span> <CopyChip text={RESTART_COMMANDS.user} label="the restart command" /></span>
      <span className="set-restart-cmds__row"><span className="mp-muted">Installed as a system unit:</span> <CopyChip text={RESTART_COMMANDS.system} label="the restart command for a system unit" /></span>
      <span className="mp-muted">Started by hand? Stop it (Ctrl+C) and start it again. A restart ends running chats and jobs: see “What a restart does to work in progress” in docs/OPERATIONS.md.</span>
    </span>
  );
}

/** Sections the server says still wait for a restart. `action`: the owner's "Restart now…" (UI-F02). */
export function RestartNotice({ sections, action }: { sections: readonly string[]; action?: ReactNode }) {
  if (sections.length === 0) return null;
  return (
    <Callout tone="warn" icon={<RotateCcw size={17} aria-hidden />} title="The server needs a restart" action={action}>
      <span data-testid="restart-notice">
        Changes to <b>{sections.join(', ')}</b> are saved in config.json, but the running server still uses the old values. Restart Moon-Pie on the machine it runs on to apply them.
        Everything else is already live.
      </span>
      <RestartCommands />
    </Callout>
  );
}

/** What the last save changed, field by field. */
export function SavedNotice() {
  const { saved, dismissSaved } = useSettingsDraft();
  if (!saved) return null;
  return (
    <Callout
      tone="ok" icon={<CircleCheck size={17} aria-hidden />} className="set-saved"
      title={`Saved ${saved.changes.length} ${saved.changes.length === 1 ? 'change' : 'changes'}${saved.restart.length ? '' : '. It is live now'}`}
      action={<button type="button" className="set-saved__close" aria-label="Dismiss" onClick={dismissSaved}><X size={15} /></button>}
    >
      <ul className="set-saved__list" data-testid="saved-changes">
        {saved.changes.slice(0, 12).map((c) => (
          <li key={c.path} data-path={c.path}>
            <span className="set-saved__path">{pathLabel(c.path)}</span>
            <span className="set-saved__vals mp-mono"><s>{showValue(c.from)}</s> <span aria-hidden>→</span> <b>{showValue(c.to)}</b></span>
          </li>
        ))}
        {saved.changes.length > 12 && <li className="mp-muted">and {saved.changes.length - 12} more</li>}
      </ul>
      {saved.restart.length > 0 && <p className="set-saved__restart" data-testid="saved-restart"><RotateCcw size={13} aria-hidden /> {saved.restart.join(', ')} will apply after the server restarts (how: “The server needs a restart” above).</p>}
    </Callout>
  );
}

/** What the conflict banner says: which of the edits here the server copy changed too. */
export function conflictText(paths: readonly string[]): string {
  if (paths.length === 0) return 'Someone saved the settings since this page loaded them. Your edits are kept on top of the new values; none of them touch what changed.';
  const named = paths.slice(0, 3).map(pathLabel).join(', ');
  const more = paths.length > 3 ? ` and ${paths.length - 3} more` : '';
  return `Someone saved the settings since this page loaded them, and also changed ${named}${more}. Overwrite keeps your value there.`;
}

/** A problem's field, as a link to it when it lives in a settings section (it may be in another one). */
function ProblemLink({ path }: { path: string }) {
  const clean = path.replace(/#json$/, '');
  const section = sectionOf(clean);
  if (!section) return <>{pathLabel(clean)}</>;
  return <Link className="set-link" data-testid="settings-problem-link" to={`/settings/${section}?setting=${encodeURIComponent(clean)}`}>{pathLabel(clean)}</Link>;
}

/** Where a change is edited: its section, opened at the setting (`?setting=`), or null when no section owns it. */
export function changeLink(path: string): string | null {
  const section = sectionOf(path);
  return section ? `/settings/${section}?setting=${encodeURIComponent(path)}` : null;
}

/**
 * "Review changes" (UI-F03): every unsaved change before it is saved, old → new, each with Revert and a link to its
 * field. Pure view over the draft's `Change[]` (the same list the SavedNotice shows after a save).
 */
export function ChangeReviewList({ changes, onRevert, onOpen, restartPaths = [] }: { changes: readonly Change[]; onRevert: (c: Change) => void; onOpen?: () => void; restartPaths?: readonly string[] }) {
  return (
    <ul className="set-review" data-testid="settings-review-list">
      {changes.map((c) => {
        const link = changeLink(c.path);
        const restart = restartPaths.some((r) => c.path === r || c.path.startsWith(`${r}.`));
        return (
          <li key={c.path} className="set-review__row" data-path={c.path}>
            <div className="set-review__main">
              {link ? <Link className="set-link set-review__path" to={link} onClick={onOpen}>{pathLabel(c.path)}</Link> : <span className="set-review__path">{pathLabel(c.path)}</span>}
              <span className="set-review__where mp-mono mp-dim">{c.path}</span>
              <span className="set-saved__vals mp-mono"><s>{showValue(c.from)}</s> <span aria-hidden>→</span> <b>{showValue(c.to)}</b></span>
              {restart && <span className="set-review__restart"><RotateCcw size={11} aria-hidden /> Applies after a restart</span>}
            </div>
            <Button size="sm" variant="ghost" icon={<Undo2 size={13} />} onClick={() => onRevert(c)} aria-label={`Revert ${pathLabel(c.path)}`} data-testid="settings-review-revert">Revert</Button>
          </li>
        );
      })}
    </ul>
  );
}

function ReviewDialog({ open, onClose, onSave }: { open: boolean; onClose: () => void; onSave: () => void }) {
  const d = useSettingsDraft();
  // What applies only after a restart: the restart-only sections and the settings read once at start.
  const restartPaths = [...d.restartSections, ...Object.keys(RESTART_REQUIRED_SETTINGS)];
  const n = d.changes.length;
  // Nothing left to review (every change reverted): close by itself.
  useEffect(() => {
    if (open && n === 0) onClose();
  }, [open, n, onClose]);
  return (
    <Dialog
      open={open && n > 0} onClose={onClose} width={620}
      title={n === 1 ? 'Review 1 unsaved change' : `Review ${n} unsaved changes`}
      description="What Save will send, setting by setting: the saved value, then yours. Revert puts one back; the name opens its field."
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button variant="primary" icon={<Save size={15} />} disabled={d.problems.length > 0 || d.saving} loading={d.saving} onClick={onSave} data-testid="settings-review-save">Save {n === 1 ? 'it' : `all ${n}`}</Button>
        </>
      )}
    >
      <ChangeReviewList changes={d.changes} restartPaths={restartPaths} onRevert={(c) => d.revert(c.keys)} onOpen={onClose} />
    </Dialog>
  );
}

/** The bar that slides up while there are unsaved changes. */
export function SaveBar() {
  const d = useSettingsDraft();
  const reduce = useReducedMotionConfig();
  const problem = d.problems[0];
  const where = [...new Set(d.changes.map((c) => sectionOf(c.path)).filter((s): s is NonNullable<typeof s> => s !== null))].map((s) => SECTION_LABEL[s] ?? s);
  const show = d.dirty || d.problems.length > 0;
  // Dangerous settings this save would turn on (the help registry's `danger` entries): asked about first.
  const [asking, setAsking] = useState<RiskConfirmItem[] | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const toast = useToast();
  // Discard drops every section's edits at once: do it, and offer them back for a while.
  const discard = () => {
    const before = d.draft;
    const n = d.changes.length;
    d.discard();
    if (before && n > 0) {
      toast.toast({ title: n === 1 ? '1 change discarded' : `${n} changes discarded`, action: { label: 'Undo', onClick: () => d.restore(before) }, duration: 10_000 });
    }
  };
  const save = async (run: () => Promise<boolean> = d.save) => {
    const risky = d.server && d.draft ? riskyChanges(d.server, d.draft) : [];
    const items: RiskConfirmItem[] = risky.map((c) => ({ id: c.path.join('.'), label: `${pathLabel(c.path.join('.'))}: ${showValue(c.to)}`, help: c.help }));
    // Turning the tunnel off at start-up while this page comes through it: the next restart locks the admin out.
    const lockout = await tunnelLockoutItem(d.server, d.draft);
    if (lockout) items.push(lockout);
    if (items.length === 0) return void run();
    setAsking(items);
  };
  return (
    <AnimatePresence>
      {show && (
        <motion.div
          className="set-savebar"
          role="region"
          aria-label="Unsaved changes"
          data-testid="settings-savebar"
          initial={reduce ? { opacity: 0 } : { y: 90, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={reduce ? { opacity: 0 } : { y: 90, opacity: 0 }}
          transition={{ type: 'spring', stiffness: 420, damping: 34 }}
        >
          <span className="set-savebar__pulse" aria-hidden />
          {d.conflict ? (
            <>
              <div className="set-savebar__text" aria-live="polite" data-testid="settings-conflict">
                <strong>Settings changed on the server</strong>
                <span className="set-savebar__bad"><AlertTriangle size={12} aria-hidden /> {conflictText(d.conflict.paths)}</span>
              </div>
              <Button variant="ghost" onClick={d.reviewConflict} disabled={d.saving} data-testid="settings-conflict-review">Review</Button>
              <Button variant="primary" icon={<Save size={15} />} loading={d.saving} disabled={!!problem || !d.dirty} data-testid="settings-conflict-overwrite" onClick={() => void save(d.overwrite)}>Overwrite</Button>
            </>
          ) : (
            <>
              <div className="set-savebar__text" aria-live="polite">
                <strong>{d.changes.length === 1 ? '1 unsaved change' : `${d.changes.length} unsaved changes`}</strong>
                <span className={clsx(problem || d.saveError ? 'set-savebar__bad' : 'mp-muted')} data-testid={d.saveError ? 'settings-save-error' : problem ? 'settings-problem' : undefined}>
                  {d.saveError ? <><AlertTriangle size={12} aria-hidden /> {d.saveError}</> : problem ? <><AlertTriangle size={12} aria-hidden /> <ProblemLink path={problem.path} /> {problem.message}</> : where.length ? `In ${where.join(', ')}` : ''}
                </span>
              </div>
              <Button variant="ghost" icon={<ListChecks size={15} />} onClick={() => setReviewing(true)} disabled={!d.dirty} data-testid="settings-review" title="See every change before saving, and revert any of them">Review</Button>
              <Button variant="ghost" icon={<Undo2 size={15} />} onClick={discard} disabled={d.saving} data-testid="settings-discard">Discard</Button>
              <Button variant="primary" icon={<Save size={15} />} loading={d.saving} disabled={!!problem || !d.dirty} data-testid="settings-save" onClick={() => void save()}>Save</Button>
            </>
          )}
        </motion.div>
      )}
      <ReviewDialog key="review" open={reviewing} onClose={() => setReviewing(false)} onSave={() => { setReviewing(false); void save(); }} />
      <RiskConfirmDialog key="risk" open={asking !== null} items={asking ?? []} busy={d.saving} onClose={() => setAsking(null)} onConfirm={() => void d.save().finally(() => setAsking(null))} />
    </AnimatePresence>
  );
}
