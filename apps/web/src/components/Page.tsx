import { useEffect, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import clsx from 'clsx';
import { explainerFor } from '../explainers/registry';
import { workflowBySlug } from '../pages/workflows/registry';
import { ExplainerButton } from './ExplainerVideo';
import { PageTransition } from '@moonpie/ui';

export interface PageProps {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  eyebrow?: ReactNode;
  actions?: ReactNode;
  /** Tabs or filters under the header. */
  toolbar?: ReactNode;
  /** `wide` uses the full width (monitor, boards); `default` caps at 1280px; `narrow` at 880px. */
  width?: 'default' | 'wide' | 'narrow';
  /** Fill the viewport height and let the page manage its own scrolling (chat, session view). */
  fill?: boolean;
  className?: string;
  /** The browser tab's title when `title` is not plain text (a name still loading, a node). */
  docTitle?: string | undefined;
  children: ReactNode;
}

export const APP_TITLE = 'Moon-Pie';

/** The browser tab's title for a page: its own name first, the app's after; just the app's without a name. */
export function documentTitle(name: string | null | undefined): string {
  return name ? `${name} · ${APP_TITLE}` : APP_TITLE;
}

/** Which name a `Page` gives the tab: `docTitle`, else a plain-text `title`. */
export function pageDocTitle(title: ReactNode, docTitle?: string): string | null {
  return docTitle ?? (typeof title === 'string' ? title : null);
}

/** "<page> · Moon-Pie" as the document title while mounted, back to "Moon-Pie" after (WCAG 2.4.2, UI-36). */
export function useDocumentTitle(title: string | null | undefined): void {
  useEffect(() => {
    if (!title) return undefined;
    document.title = documentTitle(title);
    return () => {
      document.title = APP_TITLE;
    };
  }, [title]);
}

/** Standard page chrome: animated entrance, header with title/actions, optional toolbar. */
export function Page({ title, description, icon, eyebrow, actions, toolbar, width = 'default', fill, className, docTitle, children }: PageProps) {
  useDocumentTitle(pageDocTitle(title, docTitle));
  // The page's explainer video, when there is one for this address (explainers/registry.ts).
  // On a workflow's own page (`/workflows/<slug>`): that workflow's explainer (pages/workflows/registry.ts).
  const pathname = useLocation().pathname;
  const workflow = /^\/workflows\/[^/]+/.test(pathname) ? workflowBySlug(pathname.split('/')[2]) : undefined;
  const explainer = workflow?.explainer
    ? { title: workflow.title, tagline: workflow.tagline, video: workflow.explainer, poster: workflow.poster }
    : explainerFor(pathname);
  const how = explainer ? <ExplainerButton title={explainer.title} tagline={explainer.tagline} video={explainer.video} poster={explainer.poster} /> : null;
  return (
    <PageTransition className={clsx('page', `page--${width}`, fill && 'page--fill', className)}>
      <header className="page__head">
        <div className="page__titles">
          {eyebrow && <div className="mp-eyebrow">{eyebrow}</div>}
          <h1 className="page__title">
            {icon && <span className="page__icon">{icon}</span>}
            <span>{title}</span>
          </h1>
          {description && <p className="page__desc">{description}</p>}
        </div>
        {(actions || how) && <div className="page__actions">{how}{actions}</div>}
      </header>
      {toolbar && <div className="page__toolbar">{toolbar}</div>}
      <div className="page__body">{children}</div>
    </PageTransition>
  );
}

/** Section heading inside a page. */
export function Section({ title, description, actions, children, className }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={clsx('section', className)}>
      {(title || actions) && (
        <div className="section__head">
          <div className="mp-grow">
            {title && <h2 className="section__title">{title}</h2>}
            {description && <p className="section__desc">{description}</p>}
          </div>
          {actions && <div className="mp-row mp-row--wrap">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}
