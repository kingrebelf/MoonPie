/**
 * After the server is updated, a tab that was open before still runs the old build, whose page chunks have hashed
 * names the new build no longer has. The first click into a page it has not opened yet then fails with "Failed to
 * fetch dynamically imported module". That is not a bug in the page: the cure is to load the new build. These helpers
 * recognise the failure and reload once (never in a loop: a second failure within a minute is shown, not retried).
 */

const KEY = 'moonpie.stale-build-reload';
const LOOP_GUARD_MS = 60_000;

/** True for the errors a missing or unreachable code chunk produces, in Chrome, Firefox and Safari. */
export function isStaleBuildError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : typeof error === 'string' ? error : '';
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|ChunkLoadError|Loading (CSS )?chunk \S+ failed/i.test(message);
}

interface Storage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function session(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Reload to pick up the new build, unless this tab already did so in the last minute (then the chunk is really gone,
 * or the server is down, and a reload loop would help nobody). Returns whether a reload was started.
 */
export function reloadForNewBuild(now = Date.now(), storage: Storage | null = session(), reload: () => void = () => location.reload()): boolean {
  // Without storage there is no loop guard: the page shows its "Load the new version" button instead.
  if (!storage) return false;
  try {
    const last = Number(storage.getItem(KEY) ?? 0) || 0;
    if (last > 0 && now - last < LOOP_GUARD_MS) return false;
    storage.setItem(KEY, String(now));
  } catch {
    return false;
  }
  reload();
  return true;
}

/** Vite reports a failed chunk preload as a `vite:preloadError` event; reload instead of letting the import throw. */
export function watchForNewBuild(target: Pick<Window, 'addEventListener'> = window): void {
  target.addEventListener('vite:preloadError', (event) => {
    if (reloadForNewBuild()) event.preventDefault();
  });
}
