/**
 * "Revert this turn": undo for the agent's file edits (docs/AGENT-UNDO.md). Under each agent turn that changed
 * files and on its file cards. A dialog shows what happens to each file; a file changed since is never overwritten:
 * the server refuses and the dialog lists them, with the choice to revert the rest anyway.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { CircleCheck, FileCheck, FilePlus, FileX, History, RotateCcw, TriangleAlert, Undo2 } from 'lucide-react';
import { Badge, Button, Dialog, useToast } from '@moonpie/ui';
import { describeRevert, type AgentCheckpointList, type AgentCheckpointTurn, type AgentRevertReport } from '@moonpie/shared';
import { checkpoints } from '../../api/endpoints/checkpoints';
import { checkpointsAfterError, reasonWords } from './lib/checkpoints';
import './undo.css';

interface RevertCtx {
  sessionId: string;
  /** The viewer may drive this session (its owner or an admin). */
  canControl: boolean;
  busy: boolean;
  list: AgentCheckpointList | null;
  reload(): Promise<void>;
}

const Ctx = createContext<RevertCtx | null>(null);

/** Holds the session's checkpoint list for the buttons below it; reloads when a run ends. */
export function RevertProvider({ sessionId, canControl, busy, children }: { sessionId: string; canControl: boolean; busy: boolean; children: ReactNode }) {
  const [list, setList] = useState<AgentCheckpointList | null>(null);
  const reload = useCallback(async () => {
    if (!sessionId) return;
    try {
      setList(await checkpoints.list(sessionId));
    } catch (e) {
      // Older servers have no undo (404): the buttons stay hidden. Any other failure keeps the list shown so far.
      setList((cur) => checkpointsAfterError(e, cur, { enabled: false, turns: [] }));
    }
  }, [sessionId]);
  useEffect(() => {
    if (!busy && canControl) void reload();
  }, [busy, canControl, reload]);
  const value = useMemo(() => ({ sessionId, canControl, busy, list, reload }), [sessionId, canControl, busy, list, reload]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function RevertTurnButton({ turnId, variant = 'turn' }: { turnId: string; variant?: 'turn' | 'card' }) {
  const ctx = useContext(Ctx);
  const [open, setOpen] = useState(false);
  if (!ctx || !ctx.canControl || !ctx.list?.enabled) return null;
  const turn = ctx.list.turns.find((t) => t.id === turnId);
  if (!turn) return null;
  if (turn.reverted) {
    return (
      <span className={`ag-undo ag-undo--${variant}`} data-testid="agents-turn-reverted">
        <Badge tone="neutral" size="sm"><History size={12} aria-hidden /> Reverted</Badge>
      </span>
    );
  }
  const why = turn.pruned ? 'The copies of this turn were dropped to save space.' : ctx.busy ? 'Wait for the agent to finish (or stop it) first.' : null;
  return (
    <span className={`ag-undo ag-undo--${variant}`}>
      <button type="button" className="ag-undo__btn" disabled={!!why} title={why ?? 'Put back the files this turn changed and delete the ones it created'} onClick={() => setOpen(true)} data-testid="agents-revert-turn">
        <Undo2 size={13} aria-hidden /> Revert this turn
      </button>
      {open && <RevertDialog ctx={ctx} turn={turn} onClose={() => setOpen(false)} />}
    </span>
  );
}

function RevertDialog({ ctx, turn, onClose }: { ctx: RevertCtx; turn: AgentCheckpointTurn; onClose: () => void }) {
  const toast = useToast();
  const [working, setWorking] = useState(false);
  const [report, setReport] = useState<AgentRevertReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (skip: boolean) => {
    setWorking(true);
    setError(null);
    try {
      const r = await checkpoints.revert(ctx.sessionId, { turn_id: turn.id, ...(skip ? { skip_conflicts: true } : {}) });
      setReport(r);
      if (!r.refused) {
        await ctx.reload();
        toast.toast({ tone: r.ok ? 'ok' : 'warn', title: 'Turn reverted', description: describeRevert(r) });
        if (r.ok) onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorking(false);
    }
  };
  const footer = report?.refused ? (
    <>
      <Button onClick={onClose}>Keep everything</Button>
      <Button variant="danger" icon={<RotateCcw size={14} />} loading={working} onClick={() => void run(true)} data-testid="agents-revert-rest">Revert the rest anyway</Button>
    </>
  ) : report ? (
    <Button variant="primary" onClick={onClose}>Close</Button>
  ) : (
    <>
      <Button onClick={onClose}>Cancel</Button>
      <Button variant="danger" icon={<Undo2 size={14} />} loading={working} onClick={() => void run(false)} data-testid="agents-revert-confirm">
        Revert {turn.files.length === 1 ? 'file' : `${turn.files.length} files`}
      </Button>
    </>
  );
  return (
    <Dialog open onClose={onClose} width={560} title={<span className="ag-undo__title"><Undo2 size={18} aria-hidden /> Revert this turn?</span>} description={turn.prompt ? <>Your message: “{turn.prompt}”</> : undefined} footer={footer}>
      {!report ? (
        <>
          <p className="ag-undo__hint">Files the agent changed go back to how they were before this turn; files it created are deleted. A file changed since (by you, a command or a later turn) is never overwritten. Changes made by shell commands are not covered.</p>
          <FileList rows={turn.files.map((f) => ({ path: f.path, state: !f.revertible ? 'skip' : f.created ? 'delete' : 'restore', text: !f.revertible ? (f.skipped ? `kept: ${reasonWords(f.skipped)}` : 'kept') : f.created ? 'delete' : 'restore' }))} />
        </>
      ) : (
        <>
          <p className={`ag-undo__summary${report.refused ? ' is-warn' : ''}`}>{report.refused ? <TriangleAlert size={16} aria-hidden /> : <CircleCheck size={16} aria-hidden />} {describeRevert(report)}</p>
          {report.refused && <p className="ag-undo__hint">You can revert the other files and leave these as they are, or keep everything.</p>}
          <FileList
            rows={[
              ...report.restored.map((path) => ({ path, state: 'restore', text: 'restored' })),
              ...report.deleted.map((path) => ({ path, state: 'delete', text: 'deleted' })),
              ...report.conflicts.map((c) => ({ path: c.path, state: 'conflict', text: reasonWords(c.reason) })),
              ...report.skipped.map((s) => ({ path: s.path, state: 'skip', text: reasonWords(s.reason) })),
              ...report.failed.map((f) => ({ path: f.path, state: 'conflict', text: f.detail })),
            ]}
          />
        </>
      )}
      {error && <p className="ag-undo__error" role="alert"><TriangleAlert size={14} aria-hidden /> {error}</p>}
    </Dialog>
  );
}

const ICONS: Record<string, ReactElement> = {
  restore: <FileCheck size={15} aria-hidden />,
  delete: <FileX size={15} aria-hidden />,
  conflict: <TriangleAlert size={15} aria-hidden />,
  skip: <FilePlus size={15} aria-hidden />,
};

function FileList({ rows }: { rows: { path: string; state: string; text: string }[] }) {
  return (
    <ul className="ag-undo__files" data-testid="agents-revert-files">
      {rows.map((r) => (
        <li key={`${r.state}:${r.path}`} data-state={r.state}>
          {ICONS[r.state]}
          <span className="mp-mono ag-undo__path">{r.path}</span>
          <span className="ag-undo__what">{r.text}</span>
        </li>
      ))}
    </ul>
  );
}
