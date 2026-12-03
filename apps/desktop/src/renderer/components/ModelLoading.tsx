import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Hourglass, X } from 'lucide-react';
import { IconButton } from '@moonpie/ui';
import { ProgressRing } from '@moonpie/ui/charts';
import type { ModelLoadingWait } from '../../shared/types';
import { call, onAppEvent } from '../lib/ipc';
import './model-loading.css';

/** What the pill says for these waits (pure; the web UI's ModelLoading has the same words). */
export function loadingText(waits: readonly ModelLoadingWait[], now = Date.now()): { title: string; detail: string; ratio: number | null } {
  const w = waits.reduce<ModelLoadingWait | null>((a, b) => (!a || (b.etaS ?? 0) > (a.etaS ?? 0) ? b : a), null);
  if (!w) return { title: '', detail: '', ratio: null };
  const left = w.etaS === null ? null : Math.max(1, Math.round(w.etaS - (now - w.estimatedAt) / 1000));
  const elapsed = Math.max(0, Math.round((now - w.startedAt) / 1000));
  const what = w.model ? `Loading ${w.model}` : 'Loading the model';
  const total = left !== null ? elapsed + left : null;
  return {
    title: left !== null ? `${what}, ~${left} s` : `${what}…`,
    detail: `Waiting ${elapsed} s. It starts by itself as soon as the model is ready${waits.length > 1 ? ` (${waits.length} requests waiting)` : ''}.`,
    ratio: total ? Math.min(0.97, elapsed / total) : null,
  };
}

/**
 * "Loading <model>, ~N s" while a Studio request waits for a cold model: main retries `503 model_loading` by itself
 * (main/media.ts genFetch) and reports the waits here. "Stop waiting" gives up on all of them.
 */
export function ModelLoadingPill() {
  const [waits, setWaits] = useState<ModelLoadingWait[]>([]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => onAppEvent((e) => { if (e.type === 'model.loading') setWaits(e.waits); }), []);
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
          <ProgressRing value={text.ratio ?? undefined} size={34} thickness={3} color="var(--mp-gold, var(--mp-accent))" ariaLabel="Model loading progress">
            <Hourglass size={15} className="mp-loadpill__glass" aria-hidden />
          </ProgressRing>
          <div className="mp-loadpill__text">
            <strong>{text.title}</strong>
            <span>{text.detail}</span>
          </div>
          <IconButton size="sm" variant="ghost" label="Stop waiting" onClick={() => void call('studio.stopWaiting', undefined).catch(() => undefined)}><X size={15} /></IconButton>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
