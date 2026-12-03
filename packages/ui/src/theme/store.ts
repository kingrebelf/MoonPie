/**
 * The framework-free theme runtime: stamp a choice on an element (`applyTheme`), and a small store that keeps the
 * choice, follows the OS, persists through a pluggable storage adapter and syncs with an optional remote.
 *
 * What `applyTheme` writes on the root element:
 *   data-theme="dark|light"        resolved mode (the attribute the stylesheets have always used)
 *   data-mode="dark|light|system"  the chosen mode
 *   data-palette="<id>|custom"     palette; built-ins are styled by palettes.css, custom ones by inline variables
 *   data-mp-bg="full|subtle|off"   starfield and aurora
 *   data-mp-circuit="on|off"        circuit traces behind the pages
 *   data-mp-motion="reduce"        only when motion is set to reduced
 *   data-mp-density="comfortable|compact", data-mp-radius="soft|round|sharp"
 *   style="--mp-font-scale: 1.1"   interface font size
 */
import {
  DEFAULT_THEME, activeCustom, normalizeChoice, paletteSwatches, paletteVariants, parseChoice,
  type ThemeChoice, type ThemeMode,
} from './choice';
import { EXTRA_TOKEN_NAMES, type PaletteTokens, type ResolvedMode } from './generate';
import { TOKEN_NAMES } from './moonpie';
import { isBuiltInPalette } from './palettes';

export const THEME_STORAGE_KEY = 'moonpie.ui.theme';
/** The key the two-theme system used before palettes existed; read once to migrate. */
export const LEGACY_THEME_KEY = 'moonpie.theme';

const ALL_TOKENS: readonly string[] = [...TOKEN_NAMES, ...EXTRA_TOKEN_NAMES];

/** `{ '--mp-bg': '#…', … }`: spread it into a `style` prop to scope a palette to one element. */
export function tokensToStyle(tokens: PaletteTokens): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ALL_TOKENS) {
    const v = (tokens as Record<string, string | undefined>)[name];
    if (v !== undefined) out[`--mp-${name}`] = v;
  }
  return out;
}

/** The declarations of a token set as CSS text (one per line, two-space indent). */
export function tokensToCss(tokens: PaletteTokens): string {
  return Object.entries(tokensToStyle(tokens))
    .map(([k, v]) => `  ${k}: ${v};`)
    .join('\n');
}

export interface SystemPrefs {
  /** The OS asks for a dark interface. */
  dark: boolean;
  /** The OS asks for reduced motion. */
  reducedMotion: boolean;
}

function readSystem(): SystemPrefs {
  const mm = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia.bind(window) : null;
  return {
    dark: mm ? !mm('(prefers-color-scheme: light)').matches : true,
    reducedMotion: mm ? mm('(prefers-reduced-motion: reduce)').matches : false,
  };
}

export function resolveMode(mode: ThemeMode, system: Pick<SystemPrefs, 'dark'> = readSystem()): ResolvedMode {
  return mode === 'system' ? (system.dark ? 'dark' : 'light') : mode;
}

/** True when animation should be cut back for this choice on this machine. */
export function resolveReducedMotion(choice: Pick<ThemeChoice, 'motion'>, system: Pick<SystemPrefs, 'reducedMotion'> = readSystem()): boolean {
  return choice.motion === 'reduced' || (choice.motion === 'system' && system.reducedMotion);
}

/**
 * Stamp a theme on an element. On the document element the built-in palettes come from the stylesheet; on any
 * other element (a scoped preview) and for custom palettes the tokens are written as inline custom properties.
 */
export function applyTheme(root: HTMLElement, theme: ThemeChoice, system: SystemPrefs = readSystem()): void {
  const resolved = resolveMode(theme.mode, system);
  const custom = activeCustom(theme);
  const isDoc = typeof document !== 'undefined' && root === document.documentElement;
  // Built-in palettes on the document come from palettes.css; only scoped roots and custom palettes need the
  // generated values (the generator is not run for the common case).
  const inline = custom !== null || !isDoc;
  const tokens = inline ? paletteVariants(theme)[resolved] : null;
  const d = root.dataset;
  d.theme = resolved;
  d.mode = theme.mode;
  d.palette = custom ? 'custom' : isBuiltInPalette(theme.palette) ? theme.palette : DEFAULT_THEME.palette;
  d.mpBg = theme.background;
  d.mpCircuit = theme.circuit ?? 'on';
  d.mpDensity = theme.density;
  d.mpRadius = theme.radius;
  if (theme.motion === 'reduced') d.mpMotion = 'reduce';
  else delete d.mpMotion;
  for (const name of ALL_TOKENS) {
    const v = tokens ? (tokens as Record<string, string | undefined>)[name] : undefined;
    if (v !== undefined) root.style.setProperty(`--mp-${name}`, v);
    else root.style.removeProperty(`--mp-${name}`);
  }
  if (theme.fontScale !== 100) root.style.setProperty('--mp-font-scale', String(theme.fontScale / 100));
  else root.style.removeProperty('--mp-font-scale');
  if (isDoc) {
    const bg = paletteSwatches(theme)[resolved][0];
    root.style.backgroundColor = bg;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg);
  }
}

/* ---------------- transitions ---------------- */

interface ViewTransitionDocument {
  startViewTransition?: (cb: () => void) => { finished: Promise<unknown> };
}

/**
 * Run `apply` with a cross-fade of the whole page: the View Transitions API when the browser has it, otherwise a
 * short CSS transition on colours (class `mp-theme-fade`). With `reduced` the change is immediate.
 */
export function withThemeTransition(apply: () => void, reduced = false): void {
  if (typeof document === 'undefined' || reduced || document.hidden) return apply();
  const root = document.documentElement;
  const doc = document as unknown as ViewTransitionDocument;
  if (typeof doc.startViewTransition === 'function') {
    root.classList.add('mp-theme-vt');
    try {
      const done = (): void => root.classList.remove('mp-theme-vt');
      doc.startViewTransition(apply).finished.then(done, done);
      return;
    } catch {
      root.classList.remove('mp-theme-vt');
    }
  }
  root.classList.add('mp-theme-fade');
  apply();
  window.setTimeout(() => root.classList.remove('mp-theme-fade'), 320);
}

/* ---------------- storage adapters ---------------- */

/** Where the choice is kept on this machine. Synchronous, so the first paint can use it. */
export interface ThemeStorage {
  /** The stored JSON text, or null. */
  read(): string | null;
  write(json: string): void;
  /** Optional: call `cb` when another window changed the stored value. Returns unsubscribe. */
  subscribe?(cb: () => void): () => void;
}

/** Where the choice follows the person (their account, a settings file). All errors are swallowed by the store. */
export interface ThemeRemote {
  /** The saved choice (any JSON value; it is validated), or null when nothing is saved. */
  load(): Promise<unknown>;
  save(theme: ThemeChoice): Promise<void>;
}

/** localStorage adapter (the web default). Safe when storage is blocked. */
export function localStorageAdapter(key: string = THEME_STORAGE_KEY): ThemeStorage {
  return {
    read() {
      try {
        const v = localStorage.getItem(key);
        if (v) return v;
        const legacy = key === THEME_STORAGE_KEY ? localStorage.getItem(LEGACY_THEME_KEY) : null;
        return legacy === 'light' || legacy === 'dark' ? JSON.stringify({ mode: legacy }) : null;
      } catch {
        return null;
      }
    },
    write(json) {
      try {
        localStorage.setItem(key, json);
      } catch {
        /* storage full or blocked: the choice still applies for this page */
      }
    },
    subscribe(cb) {
      if (typeof window === 'undefined') return () => {};
      const on = (e: StorageEvent): void => {
        if (e.key === key) cb();
      };
      window.addEventListener('storage', on);
      return () => window.removeEventListener('storage', on);
    },
  };
}

/** In-memory adapter: tests, server rendering, or a host that persists through `remote` only. */
export function memoryStorage(initial: string | null = null): ThemeStorage {
  let value = initial;
  return { read: () => value, write: (json) => void (value = json) };
}

/* ---------------- the store ---------------- */

export interface ThemeStoreOptions {
  storage?: ThemeStorage;
  remote?: ThemeRemote | null;
  /** Element to stamp; defaults to `<html>`. Pass null to keep the store headless. */
  root?: HTMLElement | null;
  /** Not persisted: laid over the stored choice for this page only (e.g. `?theme=light` on a screenshot run). */
  overlay?: Partial<Pick<ThemeChoice, 'mode' | 'palette'>>;
  /** Milliseconds to wait before saving to the remote (default 800). */
  debounceMs?: number;
  now?: () => number;
}

export interface SetThemeOptions {
  /** Cross-fade the page (ignored when motion is reduced). */
  transition?: boolean;
}

export interface ThemeStore {
  /** The current choice. The same object until something changes. */
  get(): ThemeChoice;
  /** Merge a change, apply it, save it. A change made by a person stamps `updated_at`. */
  set(patch: Partial<Omit<ThemeChoice, 'v' | 'updated_at'>>, options?: SetThemeOptions): void;
  subscribe(listener: () => void): () => void;
  /** `dark` or `light` after resolving `system`. */
  resolvedMode(): ResolvedMode;
  reducedMotion(): boolean;
  /**
   * Connect or disconnect the remote. Connecting pulls it and keeps whichever side is newer; with
   * `{ prefer: 'remote' }` a saved remote choice wins whatever its age (use it when the local choice was made by a
   * different person, e.g. another account signed in on this browser before).
   */
  setRemote(remote: ThemeRemote | null, options?: { prefer?: 'newest' | 'remote' }): Promise<void>;
  /** Pull the remote now (newest wins); pushes the local choice when it is the newer one. */
  sync(): Promise<void>;
  /** Save any pending change to the remote now. */
  flush(): Promise<void>;
  /** Re-apply to the root (after something else touched its attributes). */
  apply(): void;
  destroy(): void;
}

export function createThemeStore(options: ThemeStoreOptions = {}): ThemeStore {
  const storage = options.storage ?? memoryStorage();
  const root = options.root === undefined ? (typeof document !== 'undefined' ? document.documentElement : null) : options.root;
  const now = options.now ?? Date.now;
  const debounceMs = options.debounceMs ?? 800;
  let remote = options.remote ?? null;
  let overlay = options.overlay ?? null;
  let stored = parseChoice(storage.read()) ?? normalizeChoice(null);
  let state = withOverlay(stored);
  let system = readSystem();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  let epoch = 0;
  const listeners = new Set<() => void>();
  const cleanups: (() => void)[] = [];

  function withOverlay(c: ThemeChoice): ThemeChoice {
    return overlay ? normalizeChoice({ ...c, ...overlay }) : c;
  }
  function paint(): void {
    if (root) applyTheme(root, state, system);
  }
  function emit(): void {
    for (const l of [...listeners]) l();
  }
  function persistLocal(): void {
    // The boot script reads this before first paint: it gets the page colour of both modes and, for a custom
    // palette, the generated variables, so it never needs the generator.
    const sw = paletteSwatches(stored);
    const v = activeCustom(stored) ? paletteVariants(stored) : null;
    storage.write(JSON.stringify({ ...stored, boot: { bg: [sw.dark[0], sw.light[0]], vars: v ? [tokensToStyle(v.dark), tokensToStyle(v.light)] : undefined } }));
  }
  function commit(next: ThemeChoice, opts?: SetThemeOptions): void {
    stored = next;
    state = withOverlay(next);
    if (opts?.transition && root && root === (typeof document !== 'undefined' ? document.documentElement : null)) withThemeTransition(paint, resolveReducedMotion(state, system));
    else paint();
    emit();
  }
  async function push(): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!remote || !dirty) return;
    dirty = false;
    const sent = stored;
    try {
      await remote.save(sent);
    } catch {
      // Offline, signed out, or the route is missing: keep the local choice and try again on the next change.
      if (stored === sent) dirty = true;
    }
  }
  function schedule(): void {
    if (!remote) return;
    dirty = true;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void push(), debounceMs);
  }
  async function pull(prefer: 'newest' | 'remote' = 'newest'): Promise<void> {
    const r = remote;
    if (!r) return;
    const mine = ++epoch;
    let value: unknown;
    try {
      value = await r.load();
    } catch {
      return;
    }
    if (mine !== epoch || remote !== r) return;
    const theirs = value && typeof value === 'object' ? normalizeChoice(value) : null;
    if (theirs && (theirs.updated_at > stored.updated_at || (prefer === 'remote' && theirs.updated_at > 0))) {
      commit(theirs, { transition: true });
      persistLocal();
    } else if (prefer !== 'remote' && stored.updated_at > (theirs?.updated_at ?? 0)) {
      // (With `prefer: 'remote'` the local choice may be someone else's: it is not pushed until this person changes it.)
      dirty = true;
      await push();
    }
  }

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    for (const query of ['(prefers-color-scheme: light)', '(prefers-reduced-motion: reduce)']) {
      const mq = window.matchMedia(query);
      const on = (): void => {
        system = readSystem();
        paint();
        emit();
      };
      mq.addEventListener?.('change', on);
      cleanups.push(() => mq.removeEventListener?.('change', on));
    }
  }
  const unsubStorage = storage.subscribe?.(() => {
    const next = parseChoice(storage.read());
    if (next && JSON.stringify(next) !== JSON.stringify(stored)) commit(next);
  });
  if (unsubStorage) cleanups.push(unsubStorage);
  paint();

  return {
    get: () => state,
    set(patch, opts) {
      // A person changing the mode or palette ends a page-only overlay for that field.
      if (overlay && (patch.mode !== undefined || patch.palette !== undefined)) {
        overlay = { ...overlay };
        if (patch.mode !== undefined) delete overlay.mode;
        if (patch.palette !== undefined) delete overlay.palette;
      }
      const next = normalizeChoice({ ...stored, ...patch, updated_at: Math.max(now(), stored.updated_at + 1) });
      commit(next, opts);
      persistLocal();
      schedule();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    resolvedMode: () => resolveMode(state.mode, system),
    reducedMotion: () => resolveReducedMotion(state, system),
    async setRemote(next, options) {
      if (remote && next !== remote) await push();
      remote = next;
      epoch++;
      if (next) await pull(options?.prefer);
    },
    sync: () => pull(),
    flush: push,
    apply: paint,
    destroy() {
      if (timer) clearTimeout(timer);
      for (const c of cleanups.splice(0)) c();
      listeners.clear();
    },
  };
}

/* ---------------- the page's own store ---------------- */

let defaultStore: ThemeStore | null = null;

function queryOverlay(): ThemeStoreOptions['overlay'] {
  try {
    const q = new URLSearchParams(location.search);
    const mode = q.get('theme');
    const palette = q.get('palette');
    const out: NonNullable<ThemeStoreOptions['overlay']> = {};
    if (mode === 'light' || mode === 'dark' || mode === 'system') out.mode = mode;
    if (palette && isBuiltInPalette(palette)) out.palette = palette;
    return out.mode || out.palette ? out : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The store of this page: localStorage-backed in a browser, in-memory elsewhere. Created on first use. It honours
 * `?theme=dark|light|system` and `?palette=<built-in id>` for the current page without saving them.
 */
export function getThemeStore(): ThemeStore {
  if (!defaultStore) {
    const browser = typeof window !== 'undefined' && typeof document !== 'undefined';
    defaultStore = createThemeStore(browser ? { storage: localStorageAdapter(), overlay: queryOverlay() } : { root: null });
  }
  return defaultStore;
}

/** Replace the page's store (the desktop app installs one with its own storage before the first render). */
export function setThemeStore(store: ThemeStore): void {
  if (defaultStore && defaultStore !== store) defaultStore.destroy();
  defaultStore = store;
}

/** The current choice of this page. */
export function getTheme(): ThemeChoice {
  return getThemeStore().get();
}

/**
 * Change the theme of this page. Takes a patch (`{ palette: 'aurora' }`, `{ mode: 'system', density: 'compact' }`),
 * or, as before palettes existed, just a mode (`setTheme('light')`).
 */
export function setTheme(patch: ThemeMode | Partial<Omit<ThemeChoice, 'v' | 'updated_at'>>, options?: SetThemeOptions): void {
  getThemeStore().set(typeof patch === 'string' ? { mode: patch } : patch, options);
}

/** Listen for changes of this page's theme (choice, or the OS scheme while the mode is `system`). */
export function subscribe(listener: () => void): () => void {
  return getThemeStore().subscribe(listener);
}

/** `dark` or `light`: what is on screen right now. */
export function getResolvedMode(): ResolvedMode {
  return getThemeStore().resolvedMode();
}

/** Start the theme for this page (reads the saved choice, stamps `<html>`). Returns the resolved mode. */
export function initTheme(): ResolvedMode {
  return getThemeStore().resolvedMode();
}
