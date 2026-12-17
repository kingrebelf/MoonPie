import { useEffect, useState } from 'react';
import { Plus, Radio, Trash2 } from 'lucide-react';
import { ConfirmDialog } from '../components/overlays';
import { personaById } from './personas';
import type { CallStore, CallSummary } from './calls';
import './live.css';

export interface LiveHistoryProps {
  store: CallStore;
  active: string | null;
  open: (id: string | null) => void;
  query?: string;
}

/** Keep call records out of chat export/sync, but list them in the same sidebar. */
export function LiveHistory({ store, active, open, query = '' }: LiveHistoryProps) {
  const [deleting, setDeleting] = useState<CallSummary | null>(null);
  const [calls, setCalls] = useState<CallSummary[]>([]);
  const [all, setAll] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    let request = 0;
    const refresh = () => {
      const n = ++request;
      void store.list().then((next) => {
        if (request === n) { setCalls(next); setError(false); }
      }, () => { if (request === n) setError(true); });
    };
    refresh();
    window.addEventListener('moonpie-live-saved', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      ++request;
      window.removeEventListener('moonpie-live-saved', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [store]);
  const q = query.trim().toLowerCase();
  const matches = calls.filter((c) => !q || (c.title + ' ' + c.persona).toLowerCase().includes(q));
  if (q && !matches.length) return null;
  const remove = async (c: CallSummary) => {
    setDeleting(null);
    try {
      await store.remove(c.id);
      setCalls((prev) => prev.filter((item) => item.id !== c.id));
    } catch { setError(true); }
  };
  return (
    <section className="live-calls" aria-label="Live history" data-testid="live-calls">
      <div className="live-calls__head"><Radio size={14} /> Live
        <button type="button" onClick={() => open(null)} aria-label="New Live chat"><Plus size={13} /> New</button>
      </div>
      {error && <span className="live-muted">Couldn’t update Live history.</span>}
      <ul className="live-calls__list">
        {(all || q ? matches : matches.slice(0, 3)).map((c) => (
          <li key={c.id} className={active === c.id ? 'live-call live-call--on' : 'live-call'}>
            <button type="button" className="live-call__open" aria-current={active === c.id ? 'page' : undefined} onClick={() => open(c.id)} title={c.title}>
              <span className="live-call__title">{c.title}</span>
              <span className="live-call__meta">{c.persona === 'meeting' ? 'Meeting' : personaById(c.persona).name} · {new Date(c.updatedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
            </button>
            {active !== c.id && (
              <button type="button" className="live-call__remove" aria-label={`Delete ${c.title}`} onClick={() => setDeleting(c)}><Trash2 size={13} /></button>
            )}
          </li>
        ))}
      </ul>
      {!q && matches.length > 3 && <button type="button" className="live-calls__more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${matches.length} Live chats`}</button>}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} onConfirm={() => { if (deleting) void remove(deleting); }}
        title="Delete this Live chat?" danger confirmLabel="Delete"
        description={`“${deleting?.title ?? ''}” will be removed from Live history. The agent session will be kept.`} />
    </section>
  );
}
