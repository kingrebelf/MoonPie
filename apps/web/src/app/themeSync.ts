/**
 * Keeps the theme in the signed-in person's account, so it follows them to other browsers. The theme lives under
 * the key `theme` of the opaque per-account preferences object (`GET`/`PUT /api/auth/preferences`); other keys are
 * left alone. The store (packages/ui) owns the rules: local storage first, debounced writes, newest `updated_at`
 * wins, and every failure here (404 on an older server, 401, offline) is swallowed by it.
 */
import { useEffect } from 'react';
import { useThemeStore, type ThemeRemote } from '@moonpie/ui';
import { api } from '../api';

export const themeRemote: ThemeRemote = {
  async load() {
    return (await api.auth.preferences.get()).theme ?? null;
  },
  async save(theme) {
    // PUT replaces the whole object and it is shared with other features: read, merge, write.
    const preferences = await api.auth.preferences.get();
    await api.auth.preferences.set({ ...preferences, theme });
  },
};

const OWNER_KEY = 'moonpie.ui.theme.account';

/**
 * Mount while someone is signed in: connects the account, and checks it again when the tab comes back. If the last
 * person signed in on this browser was someone else, their local choice must not leak into this account: the
 * account's saved choice then wins whatever its age.
 */
export function useThemeAccountSync(userId: string | null | undefined): void {
  const store = useThemeStore();
  useEffect(() => {
    if (!userId) return;
    let previous: string | null = null;
    try {
      previous = localStorage.getItem(OWNER_KEY);
      localStorage.setItem(OWNER_KEY, userId);
    } catch {
      /* storage blocked: newest wins */
    }
    void store.setRemote(themeRemote, { prefer: previous && previous !== userId ? 'remote' : 'newest' });
    const onVisible = (): void => {
      if (!document.hidden) void store.sync();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      void store.setRemote(null);
    };
  }, [store, userId]);
}
