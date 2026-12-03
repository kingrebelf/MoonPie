/**
 * "Translate…" in the web Studio (docs/TRANSLATE.md): the shared dialog of `@moonpie/ui/translate` on the server's
 * routes. Any part of the Studio (a gallery card's menu, the job drawer, a voice take) asks for it with
 * `askTranslate`; `StudioTranslate`, mounted once by the Studio view, shows it.
 */
import { useMemo, useSyncExternalStore } from 'react';
import { TranslateDialog, TranslationLines, type TranslateHost } from '@moonpie/ui/translate';
import { languageName, type TranslatedLine } from '@moonpie/shared';
import { useToast } from '@moonpie/ui';
import { Languages } from 'lucide-react';
import { api } from '../../api';
import { errorText } from './util';
import type { Job } from './util';

export interface TranslateTarget {
  id: string;
  name?: string | null;
  kind: string;
}

let current: TranslateTarget | null = null;
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const fn of listeners) fn();
};

/** Open the Translate dialog on a finished clip or song. */
export function askTranslate(job: TranslateTarget): void {
  current = { id: job.id, name: job.name ?? null, kind: job.kind };
  emit();
}

function close(): void {
  current = null;
  emit();
}

/** A finished speech clip, or a finished song that has words. */
export function canTranslate(job: Pick<Job, 'kind' | 'state' | 'params'>): boolean {
  if (job.state !== 'succeeded') return false;
  if (job.kind === 'voice') return true;
  return job.kind === 'music' && job.params['instrumental'] !== true;
}

const host: TranslateHost = {
  options: (id) => api.studio.translateOptions(id),
  preview: (id, body) => api.studio.translatePreview(id, body),
  translate: (id, body) => api.studio.translate(id, body),
};

/** The dialog, once per Studio view. `onMade` gets the new jobs (the view adds them to its list). */
export function StudioTranslate({ onMade }: { onMade?: (ids: string[]) => void }) {
  const job = useSyncExternalStore((fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, () => current, () => current);
  const toast = useToast();
  const made = useMemo(() => (jobs: { id: string; name?: string | null }[]) => {
    toast.toast({ tone: 'ok', title: 'Translation started', description: jobs[0]?.name ? `“${jobs[0].name}” appears next to the original when it is ready.` : 'It appears next to the original when it is ready.' });
    onMade?.(jobs.map((j) => j.id));
  }, [toast, onMade]);
  return <TranslateDialog job={job} host={host} onClose={close} onMade={made} errorText={errorText} />;
}

/** In a translated item's details: from which item, how, and (songs) each sung line with its literal meaning. */
export function TranslationSection({ job, onOpen }: { job: Job; onOpen?: ((id: string) => void) | undefined }) {
  const t = job.params['translation'] as { from?: string; language?: string; engine?: string; go_between?: boolean; note?: string | null; model?: string | null; lines?: TranslatedLine[] } | undefined;
  if (!t || typeof t.from !== 'string') return null;
  const from = t.from;
  return (
    <section className="st-dr__sec" data-testid="drawer-translation">
      <h5 className="mp-eyebrow st-dr__eb"><Languages size={12} aria-hidden />Translation</h5>
      <p className="st-hint">
        {languageName(t.language ?? '')} version of{' '}
        {onOpen ? <button type="button" className="st-linkbtn" style={{ padding: 0 }} onClick={() => onOpen(from)}>the original</button> : <code>{from}</code>}
        {t.model ? `, translated by ${t.model}` : ''}.{t.go_between && t.note ? ` ${t.note}` : ''}
      </p>
      {t.lines?.length ? <TranslationLines lines={t.lines} /> : null}
    </section>
  );
}
