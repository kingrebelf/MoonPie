/**
 * What the Foley and Lyric Video workflow pages share: the page frame with its steps and explainer, the user's
 * scopes handed to media-host.ts, and the list of finished jobs to pick from.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Play } from 'lucide-react';
import { Button, Callout, EmptyState, Skeleton } from '@moonpie/ui';
import type { JobKind, JobView, Scope } from '@moonpie/shared';
import { api, useQuery } from '../../api';
import { useAuth } from '../../app/auth';
import { roleHas } from '../../app/nav';
import { Page } from '../../components/Page';
import { errorText } from '../studio/util';
import { ExplainerDialog } from './WorkflowsPage';
import { setWorkflowHost } from './media-host';
import type { WorkflowEntry } from './registry';

/** Tell media-host.ts which scopes the signed-in user has (the workflow pages are part of the app, so: enabled). */
export function useWorkflowScopes(): (scope: Scope) => boolean {
  const { role, scopes } = useAuth();
  const has = useMemo(() => (scope: Scope) => roleHas(role, scope, scopes), [role, scopes]);
  setWorkflowHost({ enabled: true, has });
  return has;
}

/**
 * The library's jobs of `kind`, newest first. While one of them is still being made the list is read again every few
 * seconds, so a video started from the page shows its progress and then its picture.
 */
export function useFinished(kind: JobKind): { jobs: JobView[]; loading: boolean; error: unknown; refetch: () => void } {
  const [busy, setBusy] = useState(false);
  const q = useQuery(['workflow-pick', kind], (signal) => api.jobs.list({ kind, limit: 60 }, { signal }), busy ? { refreshMs: 2500 } : {});
  const jobs = useMemo(() => (q.data?.jobs ?? []).filter((job) => job.incognito !== true), [q.data]);
  const active = jobs.some((job) => !['succeeded', 'failed', 'cancelled'].includes(job.state));
  useEffect(() => setBusy(active), [active]);
  return { jobs, loading: q.data === undefined && !q.error, error: q.error, refetch: () => void q.refetch() };
}

export function WorkflowFrame({ entry, steps, tone, children }: { entry: WorkflowEntry; steps: ReactNode[]; tone: string; children: ReactNode }) {
  const [watch, setWatch] = useState(false);
  return (
    <Page
      title={entry.title} icon={entry.icon} description={entry.description ?? entry.tagline} width="wide"
      actions={entry.explainer ? <Button variant="outline" icon={<Play size={15} />} onClick={() => setWatch(true)} data-testid="workflow-how">How it works</Button> : undefined}
    >
      <div className="fo-page" style={{ ['--wfp-tone' as string]: tone }}>
        <ol className="fo-steps">{steps.map((step, index) => <li key={index}><b>{index + 1}</b><span>{step}</span></li>)}</ol>
        {children}
      </div>
      {watch && <ExplainerDialog entry={entry} open={watch} onClose={() => setWatch(false)} />}
    </Page>
  );
}

/** The usual three states of a pick list. */
export function PickState({ loading, error, empty, emptyTitle, emptyWords, studio, studioLabel, children }: { loading: boolean; error: unknown; empty: boolean; emptyTitle: string; emptyWords: string; studio: string; studioLabel: string; children: ReactNode }) {
  if (error) return <Callout tone="danger" title="Could not load your library">{errorText(error)}</Callout>;
  if (loading) return <div className="fo-picks">{Array.from({ length: 4 }, (_unused, i) => <Skeleton key={i} height={190} radius={14} />)}</div>;
  if (empty) return <EmptyState title={emptyTitle} description={emptyWords} action={<Link className="mp-btn mp-btn--primary" to={studio}>{studioLabel}</Link>} />;
  return <>{children}</>;
}
