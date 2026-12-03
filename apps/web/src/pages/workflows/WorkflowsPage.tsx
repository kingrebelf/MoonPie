/**
 * The Workflows hub (`/workflows`): one card per workflow, grouped, with its explainer video; and the host of each
 * workflow's own page (`/workflows/:slug`), loaded on first visit. See `registry.ts`.
 */
import { Suspense, lazy, useMemo, useState, type ComponentType, type LazyExoticComponent } from 'react';
import { Link, useParams } from 'react-router';
import { ArrowLeft, Play, Workflow } from 'lucide-react';
import { Badge, Button, Dialog, EmptyState, Skeleton } from '@moonpie/ui';
import { useAuth } from '../../app/auth';
import { roleHas } from '../../app/nav';
import { Page } from '../../components/Page';
import { GROUP_ORDER, WORKFLOWS, workflowBySlug, type WorkflowEntry } from './registry';
import './workflows.css';

const GROUP_WORDS: Record<string, string> = {
  Make: 'Make something bigger from the studios you already have.',
  Automate: 'Let the machine work while you are away.',
  Explore: 'Find, compare and look inside.',
  Share: 'Show your work to other people.',
};

/** The explainer video in a dialog: what the workflow is for, with an example. */
export function ExplainerDialog({ entry, open, onClose }: { entry: WorkflowEntry; open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onClose={onClose} width={900} title={entry.title} description={entry.tagline}>
      {entry.explainer ? (
        <video className="wf-explainer" src={entry.explainer} poster={entry.poster} controls autoPlay playsInline preload="metadata" data-testid="workflow-explainer" />
      ) : (
        <p>No explainer video yet.</p>
      )}
    </Dialog>
  );
}

function WorkflowCard({ entry }: { entry: WorkflowEntry }) {
  const [watch, setWatch] = useState(false);
  return (
    <article className={`wf-card wf-card--${entry.tone ?? 'violet'}`} data-testid={`workflow-${entry.slug}`}>
      <button type="button" className="wf-card__media" onClick={() => setWatch(true)} disabled={!entry.explainer} aria-label={`Watch how ${entry.title} works`}>
        {entry.poster ? <img src={entry.poster} alt="" loading="lazy" /> : <span className="wf-card__icon" aria-hidden>{entry.icon}</span>}
        {entry.explainer && <span className="wf-card__play" aria-hidden><Play size={18} /></span>}
      </button>
      <div className="wf-card__body">
        <div className="wf-card__title">
          <span className="wf-card__glyph" aria-hidden>{entry.icon}</span>
          <h3>{entry.title}</h3>
          {entry.badge && <Badge size="sm" tone="accent">{entry.badge}</Badge>}
        </div>
        <p>{entry.tagline}</p>
        <div className="wf-card__actions">
          <Link className="mp-btn mp-btn--primary mp-btn--sm" to={`/workflows/${entry.slug}`}>Open</Link>
          {entry.explainer && <Button size="sm" variant="ghost" icon={<Play size={14} />} onClick={() => setWatch(true)}>How it works</Button>}
        </div>
      </div>
      {watch && <ExplainerDialog entry={entry} open={watch} onClose={() => setWatch(false)} />}
    </article>
  );
}

function Hub() {
  const { role, scopes } = useAuth();
  const visible = WORKFLOWS.filter((w) => roleHas(role, w.scope, scopes));
  return (
    <Page title="Workflows" icon={<Workflow size={20} />} description="Bigger jobs built from the studios: each one has a short video that shows what it is for." width="wide">
      {visible.length === 0 ? (
        <EmptyState title="No workflows yet" description="Workflows you can use appear here." />
      ) : (
        GROUP_ORDER.map((group) => {
          const items = visible.filter((w) => w.group === group);
          if (!items.length) return null;
          return (
            <section key={group} className="wf-group" aria-labelledby={`wf-${group}`}>
              <header className="wf-group__head">
                <h2 id={`wf-${group}`}>{group}</h2>
                <p>{GROUP_WORDS[group]}</p>
              </header>
              <div className="wf-grid">{items.map((w) => <WorkflowCard key={w.slug} entry={w} />)}</div>
            </section>
          );
        })
      )}
    </Page>
  );
}

const loaded = new Map<string, LazyExoticComponent<ComponentType>>();
function pageOf(entry: WorkflowEntry): LazyExoticComponent<ComponentType> {
  let page = loaded.get(entry.slug);
  if (!page) loaded.set(entry.slug, (page = lazy(entry.load)));
  return page;
}

function One({ entry }: { entry: WorkflowEntry }) {
  const Inner = useMemo(() => pageOf(entry), [entry]);
  return (
    <div className="wf-host">
      <Link className="wf-host__back" to="/workflows"><ArrowLeft size={14} /> Workflows</Link>
      <Suspense fallback={<Skeleton height={320} radius={18} />}>
        <Inner />
      </Suspense>
    </div>
  );
}

export default function WorkflowsPage() {
  const { slug } = useParams();
  const { role, scopes } = useAuth();
  if (!slug) return <Hub />;
  const entry = workflowBySlug(slug);
  if (!entry || !roleHas(role, entry.scope, scopes)) {
    return (
      <Page title="Workflows" icon={<Workflow size={20} />}>
        <EmptyState title="No such workflow" description="It may have been renamed, or your account cannot use it." action={<Link className="mp-btn mp-btn--primary" to="/workflows">All workflows</Link>} />
      </Page>
    );
  }
  return <One entry={entry} />;
}
