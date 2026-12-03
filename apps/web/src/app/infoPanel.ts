/**
 * The session info panel (chat and agent sessions): whether it is shown and which sections are folded, remembered
 * per surface in this browser at once (localStorage, by @moonpie/ui) and, for a signed-in user, in the account's
 * preferences (`info_panel` of `/api/auth/preferences`) so it follows the person to other browsers. Signed in with a
 * key, it stays in this browser.
 */
import { useEffect, useMemo, useState } from 'react';
import { useInfoPanelState, type InfoPanelPrefsMap, type InfoPanelRemote, type InfoPanelState } from '@moonpie/ui/context-meter';
import { api } from '../api';
import { useOptionalAuth } from './auth';

export const INFO_PANEL_PREFERENCE = 'info_panel';

const remoteStore: InfoPanelRemote = {
  load: async () => (await api.auth.preferences.get())[INFO_PANEL_PREFERENCE] ?? null,
  save: async (all: InfoPanelPrefsMap) => {
    const preferences = await api.auth.preferences.get();
    await api.auth.preferences.set({ ...preferences, [INFO_PANEL_PREFERENCE]: all });
  },
};

/** True below `px` wide: the panel becomes a drawer there. */
export function useNarrowPanel(px = 1100): boolean {
  const query = `(max-width: ${px}px)`;
  const [narrow, setNarrow] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const mq = matchMedia(query);
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return narrow;
}

export interface InfoPanelControl extends InfoPanelState {
  narrow: boolean;
  /** Shown as a column (wide) or as a drawer (narrow). */
  shown: boolean;
  /** Open the panel on one section (the context meter opens it on Context). */
  show(section?: string): void;
  close(): void;
}

/**
 * One surface's panel. On wide screens the remembered choice applies (default open); on narrow ones the panel is a
 * drawer that starts closed every time and is not remembered.
 */
export function useInfoPanel(surface: 'chat' | 'agents', narrowPx = 1100): InfoPanelControl {
  const auth = useOptionalAuth();
  const userId = auth?.user?.id ?? null;
  const remote = useMemo(() => (userId ? { id: `user:${userId}`, store: remoteStore } : null), [userId]);
  const state = useInfoPanelState(surface, true, remote);
  const narrow = useNarrowPanel(narrowPx);
  const [drawer, setDrawer] = useState(false);
  return useMemo(() => ({
    ...state,
    narrow,
    shown: narrow ? drawer : state.open,
    show: (section?: string) => {
      if (narrow) {
        setDrawer(true);
        if (section && !state.isOpen(section)) state.toggleSection(section);
      } else if (section) state.reveal(section);
      else state.setOpen(true);
    },
    close: () => (narrow ? setDrawer(false) : state.setOpen(false)),
    toggle: () => (narrow ? setDrawer((d) => !d) : state.toggle()),
  }), [state, narrow, drawer]);
}
