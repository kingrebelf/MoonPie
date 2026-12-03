import { createContext, useCallback, useContext, useMemo, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { MotionConfig } from 'motion/react';
import { Check, Monitor, Moon, Palette, SlidersHorizontal, Sun } from 'lucide-react';
import { IconButton } from '../components/core';
import { Menu, type MenuEntry } from '../components/overlays';
import { DEFAULT_THEME, listPalettes, type ThemeChoice, type ThemeMode } from './choice';
import type { ResolvedMode } from './generate';
import type { PaletteInfo } from './palettes';
import { getThemeStore, type SetThemeOptions, type ThemeStore } from './store';

/** The resolved mode: what the old two-theme API called the theme. */
export type Theme = ResolvedMode;
export type ThemePatch = Partial<Omit<ThemeChoice, 'v' | 'updated_at'>>;

const StoreContext = createContext<ThemeStore | null>(null);

/** The store of the nearest `ThemeProvider`, or the page's own store when there is none. */
export function useThemeStore(): ThemeStore {
  return useContext(StoreContext) ?? getThemeStore();
}

const serverChoice = (): ThemeChoice => DEFAULT_THEME;
const serverMode = (): ResolvedMode => 'dark';
const serverReduced = (): boolean => false;

export interface UseTheme {
  /** `dark` or `light`: what is on screen (the chosen mode with `system` resolved). */
  theme: ResolvedMode;
  /** The chosen mode, which may be `system`. */
  mode: ThemeMode;
  /** The active palette id (`custom:<id>` for a custom theme). */
  palette: string;
  /** The whole saved choice. */
  choice: ThemeChoice;
  /** Built-in palettes followed by this person's custom themes. */
  palettes: PaletteInfo[];
  /** True when animation should be cut back (the setting, or the OS while the setting follows it). */
  reducedMotion: boolean;
  /** The value for `<MotionConfig reducedMotion>`. */
  motionConfig: 'user' | 'always' | 'never';
  /** Change anything: a mode (`'light'`) or a patch (`{ palette: 'aurora' }`). Cross-fades by default. */
  setTheme: (patch: ThemeMode | ThemePatch, options?: SetThemeOptions) => void;
  setMode: (mode: ThemeMode) => void;
  setPalette: (palette: string) => void;
  /** Flip between dark and light (leaves `system`). */
  toggle: () => void;
  store: ThemeStore;
}

/** The theme of this page, live. Works with or without a `ThemeProvider`. */
export function useTheme(): UseTheme {
  const store = useThemeStore();
  const choice = useSyncExternalStore(store.subscribe, store.get, serverChoice);
  const theme = useSyncExternalStore(store.subscribe, store.resolvedMode, serverMode);
  const reducedMotion = useSyncExternalStore(store.subscribe, store.reducedMotion, serverReduced);
  const setTheme = useCallback(
    (patch: ThemeMode | ThemePatch, options?: SetThemeOptions) => store.set(typeof patch === 'string' ? { mode: patch } : patch, { transition: true, ...options }),
    [store],
  );
  const setMode = useCallback((mode: ThemeMode) => setTheme({ mode }), [setTheme]);
  const setPalette = useCallback((palette: string) => setTheme({ palette }), [setTheme]);
  const toggle = useCallback(() => setTheme({ mode: store.resolvedMode() === 'dark' ? 'light' : 'dark' }), [setTheme, store]);
  const palettes = useMemo(() => listPalettes(choice.custom), [choice.custom]);
  return {
    theme,
    mode: choice.mode,
    palette: choice.palette,
    choice,
    palettes,
    reducedMotion,
    motionConfig: choice.motion === 'reduced' ? 'always' : choice.motion === 'full' ? 'never' : 'user',
    setTheme,
    setMode,
    setPalette,
    toggle,
    store,
  };
}

function MotionBridge({ children }: { children: ReactNode }) {
  const { motionConfig } = useTheme();
  return <MotionConfig reducedMotion={motionConfig}>{children}</MotionConfig>;
}

export interface ThemeProviderProps {
  /** A store made with `createThemeStore`; defaults to the page's own (localStorage) store. */
  store?: ThemeStore;
  children: ReactNode;
}

/**
 * Makes a theme store available to `useTheme`, `ThemeQuickSwitch` and `AppearancePanel`, and wires the motion
 * setting into `motion/react` (`MotionConfig`), so springs and layout animations stop when motion is reduced.
 */
export function ThemeProvider({ store, children }: ThemeProviderProps) {
  const value = store ?? getThemeStore();
  return (
    <StoreContext.Provider value={value}>
      <MotionBridge>{children}</MotionBridge>
    </StoreContext.Provider>
  );
}

/** Five dots of a palette: page, card, accent, second accent, ink. Decorative. */
export function PaletteSwatch({ colors, size = 14, className }: { colors: readonly string[]; size?: number; className?: string }) {
  const [page, , accent, second] = colors;
  const style: CSSProperties = {
    width: size + 8,
    height: size,
    flex: 'none',
    borderRadius: 99,
    background: `linear-gradient(90deg, ${accent} 0 50%, ${second} 50% 100%)`,
    boxShadow: `0 0 0 2px ${page}, 0 0 0 3px var(--mp-line-3)`,
    margin: '0 3px',
  };
  return <span className={className} style={style} aria-hidden />;
}

export interface ThemeQuickSwitchProps {
  /** Adds an "Appearance settings" entry at the end of the menu. */
  onOpenSettings?: () => void;
  align?: 'start' | 'end';
}

/** Top-bar palette menu: every palette with its swatch, the three modes, and a link to the full settings. */
export function ThemeQuickSwitch({ onOpenSettings, align = 'end' }: ThemeQuickSwitchProps) {
  const { palettes, palette, mode, theme, setPalette, setMode } = useTheme();
  const tick = <Check size={14} aria-label="Selected" />;
  const items: MenuEntry[] = [
    { heading: 'Palette' },
    ...palettes.map((p) => ({ id: `p-${p.id}`, label: p.name, icon: <PaletteSwatch colors={p.swatches[theme]} />, hint: p.id === palette ? tick : undefined, onSelect: () => setPalette(p.id) })),
    { separator: true },
    { heading: 'Mode' },
    { id: 'm-system', label: 'Match the system', icon: <Monitor size={15} />, hint: mode === 'system' ? tick : undefined, onSelect: () => setMode('system') },
    { id: 'm-light', label: 'Light', icon: <Sun size={15} />, hint: mode === 'light' ? tick : undefined, onSelect: () => setMode('light') },
    { id: 'm-dark', label: 'Dark', icon: <Moon size={15} />, hint: mode === 'dark' ? tick : undefined, onSelect: () => setMode('dark') },
  ];
  if (onOpenSettings) items.push({ separator: true }, { id: 'more', label: 'Appearance settings', icon: <SlidersHorizontal size={15} />, onSelect: onOpenSettings });
  return (
    <Menu
      label="Theme"
      align={align}
      items={items}
      trigger={
        <IconButton label="Change the palette">
          <Palette size={18} />
        </IconButton>
      }
    />
  );
}
