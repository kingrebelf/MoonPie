import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { riskyChanges } from '@moonpie/shared/help';
import { ApiError, api, invalidateQueries, setQueryData, useQuery, type Config } from '../../api';
import type { SettingsSectionId } from '../../app/nav';
import { useLeaveGuard } from '../../app/useLeaveGuard';
import { turnsTunnelOff } from './tunnel-lockout';
import { changesBetween, clone, getAt, patchBetween, pathKey, same, schemaAt, serverIssues, setAt, validate, type Change, type Path, type Problem, type SchemaNode } from './schema';

export type SectionId = SettingsSectionId;

/** Which settings section edits each part of the config (for the "unsaved" dots and the save summary). */
const OWNERS: [prefix: string, section: SectionId][] = [
  ['models', 'models'], ['settings.llm', 'models'], ['settings.models', 'models'],
  ['pool.hardware', 'hardware'], ['pool', 'pool'],
  ['preload', 'memory'],
  ['thermal', 'thermal'],
  ['generators', 'generators'],
  ['agents', 'agents'],
  ['channels', 'channels'],
  ['settings.queue', 'requests'], ['settings.batches', 'requests'], ['settings.web_tools', 'requests'], ['settings.decisions', 'requests'],
  ['settings.auth', 'security'], ['settings.limits', 'security'], ['settings.cors', 'security'],
  ['settings.tunnel', 'tunnel'], ['settings.network', 'network'],
  ['settings.mail', 'mail'],
  ['listeners', 'listeners'], ['hosts', 'listeners'], ['web', 'listeners'],
  ['settings.server', 'services'],
  ['settings.updates', 'about'],
  ['settings.logging', 'logging'], ['settings.incognito', 'logging'], ['monitor', 'logging'],
  ['backups', 'backup'],
  ['watchdog', 'notifications'],
];
export const sectionOf = (path: string): SectionId | null => OWNERS.find(([prefix]) => path === prefix || path.startsWith(`${prefix}.`))?.[1] ?? null;

/**
 * Paths edited here that were also changed on the server since the edit started (another admin, another route).
 * Pure, for tests: `base` is the config the edits were made on, `server` the newer one.
 */
export function conflictingPaths(base: unknown, draft: unknown, server: unknown): string[] {
  const theirs = changesBetween(base, server).map((c) => c.path);
  if (theirs.length === 0) return [];
  const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
  return changesBetween(base, draft).map((c) => c.path).filter((mine) => theirs.some((t) => overlaps(mine, t)));
}

/** Carry the edits made on `base` over to the newer `server` copy (an edit wins over the server at its own path). */
export function rebaseDraft(base: Config, draft: Config, server: Config): Config {
  const next = clone(server);
  for (const change of changesBetween(base, draft)) {
    if (change.to === undefined) deleteAt(next, change.keys);
    else setAt(next, change.keys, clone(change.to));
  }
  return next;
}

function deleteAt(obj: unknown, keys: Path): void {
  let cur = obj as Record<string, unknown> | undefined;
  for (const key of keys.slice(0, -1)) {
    const nextCur = cur?.[String(key)];
    if (typeof nextCur !== 'object' || nextCur === null) return;
    cur = nextCur as Record<string, unknown>;
  }
  if (cur) delete cur[String(keys[keys.length - 1])];
}

/** `draft` with the value at `keys` put back to the one in `server` (removed when `server` has none). Pure, for tests. */
export function revertAt(draft: Config, server: Config, keys: Path): Config {
  const next = clone(draft);
  const saved = getAt(server, keys);
  if (saved === undefined) deleteAt(next, keys);
  else setAt(next, keys, clone(saved));
  return next;
}

/** A save the server refused because the settings changed under it (409), until the admin reviews or overwrites. */
export interface ConflictInfo {
  /** Paths edited here that the server copy changed too; the edits here are kept on top of the new copy. */
  paths: string[];
}

export interface SavedInfo {
  changes: Change[];
  /** Sections the server says still need a restart, of those this save touched. */
  restart: string[];
  at: number;
}

interface DraftValue {
  /** False for roles without `admin`: there is no config to edit, and nothing here makes a request. */
  enabled: boolean;
  loading: boolean;
  error: Error | null;
  retry: () => void;
  schema: SchemaNode | undefined;
  /** Top-level sections that only apply after a restart (`restart_required_sections` of the schema answer). */
  restartSections: readonly string[];
  /** Sections changed since the server started that still wait for a restart. */
  restartRequired: readonly string[];
  server: Config | undefined;
  draft: Config | undefined;
  get: (path: Path) => unknown;
  set: (path: Path, value: unknown) => void;
  changes: Change[];
  dirty: boolean;
  dirtySections: ReadonlySet<SectionId>;
  problems: Problem[];
  problemAt: (path: Path) => string | undefined;
  /** A section's own check (the JSON editor: "not valid JSON"). `null` clears it. */
  setLocalProblem: (key: string, message: string | null) => void;
  saving: boolean;
  saveError: string | null;
  save: () => Promise<boolean>;
  discard: () => void;
  /** Put back a draft that was discarded (the "Undo" of Discard). */
  restore: (draft: Config) => void;
  /** Undo one change: the setting at `keys` goes back to its saved value (or away, when it was not saved before). */
  revert: (keys: Path) => void;
  saved: SavedInfo | null;
  dismissSaved: () => void;
  /** Set when the last save was refused because the settings changed on the server meanwhile. */
  conflict: ConflictInfo | null;
  /** Keep the edits on top of the server's new copy and look at them before saving again. */
  reviewConflict: () => void;
  /** Save the edits on top of the server's new copy now (an edit wins where both changed the same setting). */
  overwrite: () => Promise<boolean>;
  /** Read the config again (after a route outside `/api/settings` changed it, such as the model registry). */
  reload: () => void;
}

const Ctx = createContext<DraftValue | null>(null);

/**
 * What a schema-drawn field needs from whatever holds its value: the settings draft (a PATCH: only changed leaves
 * are sent, keys cannot be removed) or a local object in a dialog (a PUT: the whole object is sent).
 */
export interface FormApi {
  schema: SchemaNode | undefined;
  /** The saved value the form started from; `undefined` when there is none (a new object). */
  server: unknown;
  get: (path: Path) => unknown;
  set: (path: Path, value: unknown) => void;
  problemAt: (path: Path) => string | undefined;
  /** How many problems sit below `path` (a closed card says so and opens). */
  problemsUnder?: (path: Path) => number;
  /** The config path of the form's own root, when the form edits a part of the config (for the help texts). */
  root?: Path;
  setLocalProblem: (key: string, message: string | null) => void;
  /** `patch`: a saved key cannot be removed, so an emptied field keeps its key. `replace`: emptying a field drops the key. */
  mode: 'patch' | 'replace';
}
export const FormCtx = createContext<FormApi | null>(null);
export function useFormApi(): FormApi {
  const v = useContext(FormCtx);
  if (!v) throw new Error('schema fields must be inside the settings page or a LocalForm');
  return v;
}

export function SettingsDraftProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const q = useQuery('settings', (signal) => api.settings.get({ signal }), { enabled });
  const sq = useQuery('settings-schema', (signal) => api.settings.schema({ signal }), { enabled });
  // A role without `admin` never sees a config, not even one cached from an earlier owner session in this tab.
  const server = enabled ? q.data?.config : undefined;
  const schema = enabled ? (sq.data?.schema as SchemaNode | undefined) : undefined;
  const [draft, setDraft] = useState<Config | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedInfo | null>(null);
  const [local, setLocal] = useState<Record<string, string>>({});
  /** What the server said about fields when it refused the last save (400). Cleared field by field as they are edited. */
  const [refused, setRefused] = useState<Problem[]>([]);
  const baseRef = useRef<Config | undefined>(undefined);
  /** A save was refused with 409: the settings changed on the server since this page read them. */
  const [stale, setStale] = useState(false);
  /** Edited paths the server's newer copy changed too (from the last rebase). */
  const [overlap, setOverlap] = useState<string[]>([]);
  const draftRef = useRef<Config | undefined>(undefined);
  draftRef.current = draft;

  // Adopt the server's config on first load and after each save. When it changes under unsaved edits (another
  // admin, another route wrote the config), carry the edits over to the new copy instead of dropping or resending
  // stale values, and note where both changed the same setting.
  useEffect(() => {
    if (!server) return;
    const base = baseRef.current;
    const d = draftRef.current;
    if (d === undefined || base === undefined || same(d, base)) {
      setDraft(clone(server));
      setOverlap([]);
    } else {
      setOverlap(conflictingPaths(base, d, server));
      setDraft(rebaseDraft(base, d, server));
    }
    baseRef.current = clone(server);
  }, [server]);

  // Another admin may have saved while this page sat open: read the settings again when the tab comes back.
  const refetchSettings = q.refetch;
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    let last = 0;
    const onFocus = () => {
      if (document.hidden || Date.now() - last < 5000) return;
      last = Date.now();
      void refetchSettings();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [enabled, refetchSettings]);

  const set = useCallback((path: Path, value: unknown) => {
    setSaveError(null);
    const edited = pathKey(path);
    setRefused((cur) => (cur.some((p) => p.path === edited || p.path.startsWith(`${edited}.`) || edited.startsWith(`${p.path}.`)) ? cur.filter((p) => !(p.path === edited || p.path.startsWith(`${edited}.`) || edited.startsWith(`${p.path}.`))) : cur));
    setDraft((d) => {
      if (!d) return d;
      const next = clone(d);
      setAt(next, path, value);
      return next;
    });
  }, []);
  const get = useCallback((path: Path) => getAt(draft, path), [draft]);

  const changes = useMemo(() => (server && draft ? changesBetween(server, draft) : []), [server, draft]);
  const dirtySections = useMemo(() => new Set(changes.map((c) => sectionOf(c.path)).filter((s): s is SectionId => s !== null)), [changes]);
  const problems = useMemo(() => {
    const out: Problem[] = [...Object.entries(local).map(([path, message]) => ({ path, message })), ...refused];
    if (!schema || !draft || !server) return out;
    // Only what the user changed is checked here; the server checks everything and has the last word.
    for (const change of changes) {
      validate(schemaAt(schema, change.keys), getAt(draft, change.keys), change.keys, out);
    }
    return out;
  }, [schema, draft, server, changes, local, refused]);
  const problemAt = useCallback((path: Path) => problems.find((p) => p.path === pathKey(path))?.message, [problems]);
  const problemsUnder = useCallback((path: Path) => problems.filter((p) => p.path.startsWith(`${pathKey(path)}.`)).length, [problems]);
  const setLocalProblem = useCallback((key: string, message: string | null) => {
    setLocal((cur) => {
      if (message === null) {
        if (!(key in cur)) return cur;
        const { [key]: _gone, ...rest } = cur;
        return rest;
      }
      return cur[key] === message ? cur : { ...cur, [key]: message };
    });
  }, []);

  const discard = useCallback(() => {
    setSaveError(null);
    setLocal({});
    setRefused([]);
    setStale(false);
    setOverlap([]);
    if (baseRef.current) setDraft(clone(baseRef.current));
  }, []);

  const restore = useCallback((d: Config) => {
    setSaveError(null);
    setDraft(clone(d));
  }, []);

  const revert = useCallback((keys: Path) => {
    setSaveError(null);
    setDraft((d) => (d && server ? revertAt(d, server, keys) : d));
  }, [server]);

  const save = useCallback(async (): Promise<boolean> => {
    if (!server || !draft) return false;
    setSaving(true);
    setSaveError(null);
    setRefused([]);
    try {
      const { patch } = patchBetween(server, draft);
      const before = changesBetween(server, draft);
      const res = await api.settings.patch(patch as Record<string, unknown>, { revision: q.data?.revision });
      const touched = new Set(before.map((c) => String(c.keys[0])));
      // What the server kept, which can differ from what was sent (defaults filled in, values normalised).
      const kept = changesBetween(server, res.config).filter((c) => before.some((b) => c.path === b.path || c.path.startsWith(`${b.path}.`) || b.path.startsWith(`${c.path}.`)));
      // The answer becomes the new base. Anything edited while the request was on its way is an edit on top of what
      // was sent: the effect above carries it over to the server's copy instead of dropping it.
      baseRef.current = clone(draft);
      setQueryData('settings', res);
      setStale(false);
      setOverlap([]);
      setSaved({ changes: kept.length ? kept : before, restart: res.restart_required.filter((s) => touched.has(s)), at: Date.now() });
      invalidateQueries((key) => key === 'pool' || key === 'models-registry' || key === 'llm-status' || key === 'tunnel' || key === 'system' || key === 'system-downloads');
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // Someone saved since this page read the settings: read them again (the effect above carries the edits over
        // and notes where both changed the same thing), then let the admin review or overwrite.
        setStale(true);
        await q.refetch();
        return false;
      }
      if (e instanceof ApiError && e.status === 400) {
        // The server names each field it refuses: put its words on those fields, and keep what it could not place.
        const { problems: named, rest } = serverIssues(e.message);
        const placed = named.filter((p) => schemaAt(schema, p.path.split('.')) !== undefined);
        const loose = [...named.filter((p) => !placed.includes(p)).map((p) => `${p.path}: ${p.message}`), ...(rest ? [rest] : [])];
        setRefused(placed);
        setSaveError(placed.length === 0 ? e.message : `The server refused ${placed.length === 1 ? 'one value' : `${placed.length} values`}; ${placed.length === 1 ? 'it is' : 'they are'} marked. Nothing was saved.${loose.length ? ` Also: ${loose.join('; ')}` : ''}`);
        return false;
      }
      setSaveError(e instanceof ApiError && e.isNetwork ? 'The server did not answer. Nothing was saved.' : e instanceof Error ? e.message : 'The settings were not saved.');
      return false;
    } finally {
      setSaving(false);
    }
  }, [server, draft, schema, q]);

  // The draft the effect rebased lands one render later than the refetch: save from the latest state.
  const saveRef = useRef(save);
  saveRef.current = save;
  const overwrite = useCallback(() => saveRef.current(), []);
  const reviewConflict = useCallback(() => setStale(false), []);
  const conflict = useMemo<ConflictInfo | null>(() => (stale ? { paths: overlap } : null), [stale, overlap]);

  const value = useMemo<DraftValue>(() => ({
    enabled,
    loading: q.loading || sq.loading,
    error: q.error ?? sq.error,
    retry: () => { void q.refetch(); void sq.refetch(); },
    schema,
    restartSections: sq.data?.restart_required_sections ?? [],
    restartRequired: q.data?.restart_required ?? [],
    server, draft, get, set, changes, dirty: changes.length > 0, dirtySections, problems, problemAt, setLocalProblem,
    saving, saveError, save, discard, restore, revert, saved, dismissSaved: () => setSaved(null), reload: () => void q.refetch(),
    conflict, reviewConflict, overwrite,
  }), [enabled, q, sq, schema, server, draft, get, set, changes, dirtySections, problems, problemAt, setLocalProblem, saving, saveError, save, discard, restore, revert, saved, conflict, reviewConflict, overwrite]);

  const form = useMemo<FormApi>(() => ({ schema, server, get, set, problemAt, problemsUnder, setLocalProblem, mode: 'patch' }), [schema, server, get, set, problemAt, problemsUnder, setLocalProblem]);

  // Leaving the page (another area of the app, a reload, closing the tab) with unsaved edits asks first. "Save and
  // leave" is offered only for a save that needs no further question (no problems, nothing dangerous turned on).
  const dirty = enabled && changes.length > 0;
  const quickSave = !!server && !!draft && problems.length === 0 && riskyChanges(server, draft).length === 0 && !turnsTunnelOff(server, draft);
  const leaveGuard = useLeaveGuard(dirty, { onSave: quickSave ? save : undefined, what: changes.length === 1 ? '1 setting' : `${changes.length} settings` });

  return <Ctx.Provider value={value}><FormCtx.Provider value={form}>{children}{leaveGuard}</FormCtx.Provider></Ctx.Provider>;
}

export function useSettingsDraft(): DraftValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSettingsDraft must be used inside SettingsDraftProvider');
  return v;
}
