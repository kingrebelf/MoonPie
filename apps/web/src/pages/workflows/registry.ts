/**
 * Workflows: features that join the studios together or run on their own (recipes, a film from a premise, sound for
 * a video, a nightly briefing ...). They share one place in the nav so the sidebar stays short.
 *
 * Each workflow lives in its own folder, `pages/workflows/<slug>/`, and registers itself with a `workflow.ts` file
 * there that default-exports a `WorkflowEntry`. The hub finds them with `import.meta.glob`: adding a workflow never
 * touches a shared file. The explainer video (an animated short: what the workflow is for and an example) sits in
 * `apps/web/public/explainers/<slug>.mp4` with its poster `<slug>.jpg`.
 */
import type { ComponentType, ReactNode } from 'react';
import type { Scope } from '../../api';

export type WorkflowGroup = 'Make' | 'Automate' | 'Explore' | 'Share';

export interface WorkflowEntry {
  /** URL part: `/workflows/<slug>`. Lower-case letters, digits and dashes. */
  slug: string;
  title: string;
  /** One sentence: what it does for the user. */
  tagline: string;
  /** A few more sentences for the card's "About" and the page header. */
  description?: string;
  icon: ReactNode;
  /** Accent of the card. */
  tone?: 'violet' | 'mint' | 'gold' | 'rose' | 'ice' | 'orchid';
  group: WorkflowGroup;
  /** The server scope its routes need; the card is hidden from roles without it. Null: any signed-in user. */
  scope: Scope | null;
  /** Search words for the command palette. */
  keywords?: string;
  /** `/explainers/<slug>.mp4` when there is an explainer video. */
  explainer?: string;
  /** Its poster frame. */
  poster?: string;
  /** Shown as a small badge ("New", "Beta"). */
  badge?: string;
  /** The workflow's page, loaded on first visit. */
  load: () => Promise<{ default: ComponentType }>;
  /** Order inside its group (lower first). */
  order?: number;
}

const modules = import.meta.glob<{ default: WorkflowEntry }>('./*/workflow.ts', { eager: true });

export const GROUP_ORDER: readonly WorkflowGroup[] = ['Make', 'Automate', 'Explore', 'Share'];

/** Every registered workflow, by group order, then `order`, then title. */
export const WORKFLOWS: readonly WorkflowEntry[] = Object.values(modules)
  .map((m) => m.default)
  .filter((w): w is WorkflowEntry => !!w && typeof w.slug === 'string')
  .sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || (a.order ?? 50) - (b.order ?? 50) || a.title.localeCompare(b.title));

export function workflowBySlug(slug: string | undefined): WorkflowEntry | undefined {
  return WORKFLOWS.find((w) => w.slug === slug);
}
