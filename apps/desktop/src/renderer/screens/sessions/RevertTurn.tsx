/**
 * "Revert this turn": undo for the agent's file edits (docs/AGENT-UNDO.md). Shown under a turn's "Files" row and
 * on its file tool cards. A dialog lists what will happen to each file; a revert that would overwrite a file
 * changed since is refused and the dialog says which ones, with the choice to revert the rest anyway.
 */
import { useEffect, useReducer, useState, type ReactElement } from 'react';
import { AlertTriangle, CircleCheck, FileCheck, FilePlus, FileText, FileX, History, RotateCcw, Undo2 } from 'lucide-react';
import { Badge, Button, Dialog } from '@moonpie/ui';
import { describeRevert, type AgentCheckpointList, type AgentCheckpointTurn, type AgentRevertReport } from '@moonpie/shared';
import { conflictWords } from '../../../shared/checkpoints';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { useFileLinks } from './FileLinks';
import './undo.css';

/* ------------------------------------------------- per-session checkpoint list */

const lists = new Map<string, AgentCheckpointList>();
const inflight = new Map<string, Promise<void>>();
const asked = new Set<string>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function refresh(sessionId: string): Promise<void> {
  const running = inflight.get(sessionId);
  if (running) return running;
  const p = call('sessions.checkpoints', { sessionId })
    .then((list) => {
      lists.set(sessionId, list);
      notify();
    })
    .catch(() => undefined)
    .finally(() => inflight.delete(sessionId));
  inflight.set(sessionId, p);
  return p;
}

/** What is known about one turn (undefined while it is being looked up). */
function useTurn(sessionId: string | null, turnId: string): { turn: AgentCheckpointTurn | null | undefined; enabled: boolean } {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    listeners.add(force);
    return () => void listeners.delete(force);
  }, []);
  const list = sessionId ? lists.get(sessionId) : undefined;
  const turn = list?.turns.find((t) => t.id === turnId);
  useEffect(() => {
    if (!sessionId || turn) return;
    const key = `${sessionId}:${turnId}`;
    if (asked.has(key)) return;
    asked.add(key);
    void refresh(sessionId);
  }, [sessionId, turnId, turn]);
  if (!list) return { turn: undefined, enabled: true };
  return { turn: turn ?? (inflight.has(sessionId!) ? undefined : null), enabled: list.enabled };
}

/* ------------------------------------------------------------------ the button */

export function RevertTurnButton({ turnId, busy, variant = 'row' }: { turnId: string; busy: boolean; variant?: 'row' | 'card' }) {
  const ctx = useFileLinks();
  const sessionId = ctx?.sessionId ?? null;
  const { turn, enabled } = useTurn(sessionId, turnId);
  const [open, setOpen] = useState(false);
  if (!sessionId || !enabled || turn === null) return null;
  if (turn?.reverted) {
    return (
      <span className={`undo undo--${variant}`} data-testid="turn-reverted">
        <Badge tone="neutral" size="sm">
          <History size={12} /> Reverted
        </Badge>
      </span>
    );
  }
  const unavailable = turn?.pruned ? 'The copies of this turn were dropped to save space.' : busy ? 'Wait for the agent to finish (or stop it) first.' : null;
  return (
    <span className={`undo undo--${variant}`}>
      <button
        type="button"
        className="undo__btn"
        onClick={() => setOpen(true)}
        disabled={!!unavailable || turn === undefined}
        title={unavailable ?? 'Put back the files this turn changed and delete the ones it created'}
        data-testid="revert-turn"
      >
        <Undo2 size={13} /> Revert this turn
      </button>
      {open && turn && <RevertDialog sessionId={sessionId} turn={turn} onClose={() => setOpen(false)} />}
    </span>
  );
}

/* ------------------------------------------------------------------ the dialog */

function RevertDialog({ sessionId, turn, onClose }: { sessionId: string; turn: AgentCheckpointTurn; onClose: () => void }) {
  const toast = useApp((s) => s.toast);
  const [working, setWorking] = useState(false);
  const [report, setReport] = useState<AgentRevertReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (skipConflicts: boolean) => {
    setWorking(true);
    setError(null);
    try {
      const r = await call('sessions.revertCheckpoint', { sessionId, turnId: turn.id, ...(skipConflicts ? { skipConflicts: true } : {}) });
      setReport(r);
      if (!r.refused) {
        await refresh(sessionId);
        toast(r.ok ? 'ok' : 'warn', 'Turn reverted', describeRevert(r));
        if (r.ok) onClose();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setWorking(false);
    }
  };

  const footer = report?.refused ? (
    <>
      <Button onClick={onClose}>Keep everything</Button>
      <Button variant="danger" icon={<RotateCcw size={14} />} loading={working} onClick={() => void run(true)} data-testid="revert-rest">
        Revert the rest anyway
      </Button>
    </>
  ) : report ? (
    <Button variant="primary" onClick={onClose}>
      Close
    </Button>
  ) : (
    <>
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="danger" icon={<Undo2 size={14} />} loading={working} onClick={() => void run(false)} data-testid="revert-confirm">
        Revert {turn.files.length === 1 ? 'file' : `${turn.files.length} files`}
      </Button>
    </>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      width={560}
      title={
        <span className="row" style={{ gap: 8 }}>
          <Undo2 size={18} /> Revert this turn?
        </span>
      }
      description={turn.prompt ? <>Your message: “{turn.prompt}”</> : undefined}
      footer={footer}
    >
      {!report ? (
        <>
          <p className="undo__hint">
            Files the agent changed go back to how they were before this turn; files it created are deleted. A file changed since (by you, a command or a later turn) is never overwritten. Changes made by shell
            commands are not covered.
          </p>
          <ul className="undo__files" data-testid="revert-plan">
            {turn.files.map((f) => (
              <li key={f.path} data-state={f.revertible ? (f.created ? 'delete' : 'restore') : 'skip'}>
                {f.revertible ? f.created ? <FileX size={15} /> : <FileCheck size={15} /> : <AlertTriangle size={15} />}
                <span className="mono truncate">{f.path}</span>
                <span className="undo__what">{!f.revertible ? (f.skipped ? `kept: ${conflictWords(f.skipped)}` : 'kept') : f.created ? 'delete' : 'restore'}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <ReportView report={report} />
      )}
      {error && (
        <p className="undo__error" role="alert">
          <AlertTriangle size={14} /> {error}
        </p>
      )}
    </Dialog>
  );
}

function ReportView({ report }: { report: AgentRevertReport }) {
  const rows: { path: string; icon: ReactElement; text: string; state: string }[] = [
    ...report.restored.map((path) => ({ path, icon: <FileCheck size={15} />, text: 'restored', state: 'restore' })),
    ...report.deleted.map((path) => ({ path, icon: <FileX size={15} />, text: 'deleted', state: 'delete' })),
    ...report.conflicts.map((c) => ({ path: c.path, icon: <AlertTriangle size={15} />, text: conflictWords(c.reason), state: 'conflict' })),
    ...report.skipped.map((s) => ({ path: s.path, icon: <FilePlus size={15} />, text: conflictWords(s.reason), state: 'skip' })),
    ...report.failed.map((f) => ({ path: f.path, icon: <AlertTriangle size={15} />, text: f.detail, state: 'conflict' })),
  ];
  return (
    <div data-testid="revert-report">
      <p className={`undo__summary${report.refused ? ' undo__summary--warn' : ''}`}>
        {report.refused ? <AlertTriangle size={16} /> : <CircleCheck size={16} />}
        {describeRevert(report)}
      </p>
      {report.refused && <p className="undo__hint">You can revert the other files and leave these as they are, or keep everything.</p>}
      <ul className="undo__files">
        {rows.map((r) => (
          <li key={`${r.state}:${r.path}`} data-state={r.state}>
            {r.icon}
            <span className="mono truncate">{r.path}</span>
            <span className="undo__what">{r.text}</span>
          </li>
        ))}
        {rows.length === 0 && (
          <li data-state="skip">
            <FileText size={15} /> <span>Nothing needed changing.</span>
          </li>
        )}
      </ul>
    </div>
  );
}
