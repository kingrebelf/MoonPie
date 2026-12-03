/**
 * Explainer videos for the app's own pages (Monitor, Chat, each studio, Library, Settings ...): a short animated,
 * narrated video of what the page is for and how to use it, with an example. The page header shows a "How it works"
 * button when there is one for the page you are on (`components/Page.tsx`).
 *
 * Each video registers itself with a file in `entries/` that default-exports an `AppExplainer`, found here with
 * `import.meta.glob`, so adding one touches no shared file. The files: `apps/web/public/explainers/app-<slug>.mp4`
 * and `.jpg`; their sources in `docs/explainers/app-<slug>/` (see `scripts/explainer/README.md`). Workflows have
 * their own explainers in `pages/workflows/registry.ts`.
 */
export interface AppExplainer {
  slug: string;
  title: string;
  /** One sentence: what the page is for. */
  tagline: string;
  /** Path prefixes the explainer belongs to (`/studio/video`, `/monitor`). The longest match wins. */
  routes: string[];
  /** Only the routes themselves, not the pages under them (the Workflows hub, whose workflows have their own). */
  exact?: boolean;
  /** `/explainers/app-<slug>.mp4`. */
  video: string;
  /** `/explainers/app-<slug>.jpg`. */
  poster?: string;
}

const modules = import.meta.glob<{ default: AppExplainer }>('./entries/*.ts', { eager: true });

export const APP_EXPLAINERS: readonly AppExplainer[] = Object.values(modules)
  .map((m) => m.default)
  .filter((e): e is AppExplainer => !!e && typeof e.slug === 'string' && Array.isArray(e.routes));

/** The explainer of the page at `pathname`: the entry with the longest route that is the path or a parent of it. */
export function explainerFor(pathname: string, list: readonly AppExplainer[] = APP_EXPLAINERS): AppExplainer | undefined {
  let best: { entry: AppExplainer; length: number } | undefined;
  for (const entry of list) {
    for (const route of entry.routes) {
      const match = pathname === route || (!entry.exact && pathname.startsWith(route.endsWith('/') ? route : `${route}/`));
      if (match && (!best || route.length > best.length)) best = { entry, length: route.length };
    }
  }
  return best?.entry;
}
