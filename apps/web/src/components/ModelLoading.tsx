/**
 * "Loading <model>, ~N s": shown while a request waits for a cold model (the transport retries `503 model_loading`
 * by itself, see api/loading.ts). A ring fills as the server's estimate runs down; "Stop waiting" gives up.
 */
import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Hourglass, X } from 'lucide-react';
import { IconButton } from '@moonpie/ui';
import { cancelLoadingWaits, secondsLeft, useLoadingWaits, type LoadingWait } from '../api/loading';
import './model-loading.css';

/** What the pill says for these waits (pure; exported for tests). */
export function loadingText(waits: readonly LoadingWait[], now = Date.now()): { title: string; detail: string; ratio: number | null } {
  const w = waits.reduce<LoadingWait | null>((a, b) => (!a || (b.etaS ?? 0) > (a.etaS ?? 0) ? b : a), null);
  if (!w) return { title: '', detail: '', ratio: null };
  const left = secondsLeft(w, now);
  const elapsed = Math.max(0, Math.round((now - w.startedAt) / 1000));
  const what = w.model ? `Loading ${w.model}` : 'Loading the model';
  const total = left !== null ? elapsed + left : null;
  return {
    title: left !== null ? `${what}, ~${left} s` : `${what}…`,
    detail: `Waiting ${elapsed} s. It starts by itself as soon as the model is ready${waits.length > 1 ? ` (${waits.length} requests waiting)` : ''}.`,
    ratio: total ? Math.min(0.97, elapsed / total) : null,
  };
}

/** A small progress ring (drawn here: the chart package is not part of the shell's bundle). */
function Ring({ ratio }: { ratio: number | null }) {
  const c = 2 * Math.PI * 15;
  return (
    <span className={`mp-loadpill__ring${ratio === null ? ' is-indeterminate' : ''}`} role="progressbar" aria-label="Model loading progress" aria-valuemin={0} aria-valuemax={100} {...(ratio !== null ? { 'aria-valuenow': Math.round(ratio * 100) } : {})}>
      <svg viewBox="0 0 34 34" width={34} height={34} aria-hidden>
        <circle cx={17} cy={17} r={15} className="mp-loadpill__track" />
        <circle cx={17} cy={17} r={15} className="mp-loadpill__arc" strokeDasharray={c} strokeDashoffset={c * (1 - (ratio ?? 0.28))} />
      </svg>
      <Hourglass size={15} className="mp-loadpill__glass" aria-hidden />
    </span>
  );
}

export function ModelLoadingPill() {
  const waits = useLoadingWaits();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (waits.length === 0) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [waits.length]);
  const text = loadingText(waits, now);
  return (
    <AnimatePresence>
      {waits.length > 0 && (
        <motion.div
          className="mp-loadpill"
          role="status"
          aria-live="polite"
          data-testid="model-loading"
          initial={{ opacity: 0, y: 24, scale: 0.92 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 24, scale: 0.92 }}
          transition={{ type: 'spring', stiffness: 380, damping: 30 }}
        >
          <Ring ratio={text.ratio} />
          <div className="mp-loadpill__text">
            <strong>{text.title}</strong>
            <span>{text.detail}</span>
          </div>
          <IconButton size="sm" variant="ghost" label="Stop waiting" onClick={cancelLoadingWaits}><X size={15} /></IconButton>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
