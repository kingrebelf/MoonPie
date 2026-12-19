/**
 * The logo of a model's maker (Qwen, Meta, Google, OpenAI ...) on a rounded tile, for the model library of the web UI
 * and the desktop app. The app supplies the pictures through <ModelLogoProvider load={...}>: the web UI fetches
 * `/api/models/hub/avatars/{name}` from its own server, the desktop app asks its main process, which asks the server.
 * Neither ever contacts Hugging Face itself. With no picture (no provider, no maker, no logo, offline) the tile shows
 * the family's initials in its chart-series colour, as before.
 */
import { createContext, useContext, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import clsx from 'clsx';
import { KindIcon } from '../visual/kinds';
import { BrandMark, hasBrandMark } from '../brand/marks';

/** Chart series per model family: the fallback tile's colour follows every palette. */
export const FAMILY_SERIES: Readonly<Record<string, number>> = { qwen: 1, llama: 2, gemma: 3, mistral: 4, phi: 5, deepseek: 6, 'gpt-oss': 7, glm: 8, granite: 2, kimi: 6, minimax: 7, olmo: 5, hermes: 4, cohere: 3, smollm: 8, falcon: 1, nemotron: 2 };
const FAMILY_MARK: Readonly<Record<string, string>> = { qwen: 'Qw', llama: 'Ll', gemma: 'Ge', mistral: 'Mi', phi: 'Φ', deepseek: 'DS', 'gpt-oss': 'GO', glm: 'GL', granite: 'Gr', kimi: 'Ki', minimax: 'MM', olmo: 'Ol', hermes: 'He', cohere: 'Co', smollm: 'Sm', falcon: 'Fa', nemotron: 'Ne' };

/** The initials of the fallback tile: the family's mark, else the first two letters of the name. */
export function familyMark(family: string, name?: string): string {
  return FAMILY_MARK[family] ?? ((name ?? family).replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?');
}

/** Loads the logo of a hub user or organisation: a Blob, an object or data URL, or null when there is none. */
export type ModelLogoLoader = (name: string) => Promise<Blob | string | null>;

const LoaderContext = createContext<ModelLogoLoader | null>(null);

export function ModelLogoProvider({ load, children }: { load: ModelLogoLoader; children: ReactNode }) {
  return <LoaderContext.Provider value={load}>{children}</LoaderContext.Provider>;
}

/** One request per name and loader for the page's life: logos are small and few. A failure is retried after a minute. */
interface Entry {
  at: number;
  url: Promise<string | null>;
  /** The settled URL (null: none); undefined while loading. */
  done: string | null | undefined;
  failed: boolean;
}
const cache = new WeakMap<ModelLogoLoader, Map<string, Entry>>();
const RETRY_MS = 60_000;

function logoUrl(load: ModelLogoLoader, name: string): Entry {
  let byName = cache.get(load);
  if (!byName) {
    byName = new Map();
    cache.set(load, byName);
  }
  const key = name.toLowerCase();
  const hit = byName.get(key);
  if (hit && !(hit.failed && Date.now() - hit.at > RETRY_MS)) return hit;
  const entry: Entry = { at: Date.now(), done: undefined, failed: false, url: Promise.resolve(null) };
  entry.url = load(name).then(
    (value) => {
      const url = value === null ? null : typeof value === 'string' ? value : URL.createObjectURL(value);
      entry.done = url;
      return url;
    },
    () => {
      entry.done = null;
      entry.failed = true;
      return null;
    },
  );
  byName.set(key, entry);
  return entry;
}

/** The picture URL of a hub name's logo, or null while loading, without one, or with no provider. */
export function useModelLogo(name: string | null | undefined, loader?: ModelLogoLoader | null): string | null {
  const context = useContext(LoaderContext);
  const load = loader ?? context;
  const initial = load && name ? logoUrl(load, name).done ?? null : null;
  const [url, setUrl] = useState<string | null>(initial);
  useEffect(() => {
    if (!load || !name) {
      setUrl(null);
      return;
    }
    let alive = true;
    const entry = logoUrl(load, name);
    if (entry.done !== undefined) setUrl(entry.done);
    else {
      setUrl(null);
      void entry.url.then((value) => { if (alive) setUrl(value); });
    }
    return () => {
      alive = false;
    };
  }, [load, name]);
  return url;
}

export interface ModelLogoProps {
  /** Model family ("qwen", "llama" ...): the fallback's initials and colour. */
  family: string;
  /** The model's name, for initials when the family is unknown. */
  name?: string;
  /** Hub organisation of the original maker (`maker` from the server). */
  maker?: string | null;
  /** Hub user or organisation that uploaded the repository; shown small in the corner when it is not the maker. */
  uploader?: string | null;
  size?: number;
  className?: string;
  /** Loads the pictures; default: the nearest <ModelLogoProvider>. Keep it stable (a module-level function). */
  load?: ModelLogoLoader;
  /** Shown small in the corner instead of the uploader's logo (a generator's category icon), with or without a logo. */
  badge?: ReactNode;
  /** Shown instead of the initials when there is no logo (a generator's category icon). */
  fallback?: ReactNode;
  /** The tooltip; default: the maker (and the uploader). */
  title?: string;
}

/**
 * The maker's logo on a rounded tile, with the uploader's logo small in its corner (unsloth on a Qwen GGUF). With no
 * maker the uploader's logo fills the tile; with no logo at all, the family's initials do.
 */
export function ModelLogo({ family, name, maker, uploader, size = 40, className, load, badge, fallback, title: titleProp }: ModelLogoProps) {
  const sameAsUploader = !!maker && !!uploader && maker.toLowerCase() === uploader.toLowerCase();
  const main = maker || uploader || null;
  const corner = !badge && maker && uploader && !sameAsUploader && size >= 32 ? uploader : null;
  const mainUrl = useModelLogo(main, load);
  const cornerUrl = useModelLogo(corner, load);
  const [broken, setBroken] = useState<string | null>(null);
  const [cornerBroken, setCornerBroken] = useState<string | null>(null);
  const series = FAMILY_SERIES[family] ?? 8;
  const showMain = mainUrl && broken !== mainUrl;
  const brand = !showMain && hasBrandMark(family);
  const title = titleProp ?? (main ? (corner ? `${main}, uploaded by ${corner}` : main) : undefined);
  return (
    <span
      className={clsx('mp-model-logo', (showMain || brand) && 'mp-model-logo--image', !showMain && !brand && fallback && 'mp-model-logo--bare', className)}
      aria-hidden
      title={title}
      data-maker={main ?? undefined}
      style={{ '--mp-model-logo': `var(--mp-series-${series})`, width: size, height: size, fontSize: size * 0.36 } as CSSProperties}
    >
      {showMain
        ? <img className="mp-model-logo__img" src={mainUrl} alt="" draggable={false} onError={() => setBroken(mainUrl)} />
        : brand ? <BrandMark family={family} /> : fallback ?? <span className="mp-model-logo__mark">{familyMark(family, name)}</span>}
      {badge && (showMain || !fallback) && <span className="mp-model-logo__badge">{badge}</span>}
      {corner && cornerUrl && cornerBroken !== cornerUrl && (
        <img className="mp-model-logo__by" src={cornerUrl} alt="" draggable={false} onError={() => setCornerBroken(cornerUrl)} style={{ width: Math.round(size * 0.42), height: Math.round(size * 0.42) }} />
      )}
    </span>
  );
}

export interface GeneratorLogoProps {
  /** The generator's category (`image`, `3d`, `sound`, `music`, `video`, `voice`, `avatar`, `train` ...). */
  kind: string;
  /** Its makers' hub organisations, the logo's first (`makers` from the server, or `[generatorMaker(id)]`). */
  makers: readonly (string | null | undefined)[];
  /** The model's name, for the tooltip. */
  name?: string;
  size?: number;
  className?: string;
  load?: ModelLogoLoader;
  /** The category icon small in the corner (default). Off where the page is about one category (a Studio picker). */
  kindBadge?: boolean;
}

/**
 * A generator model (FLUX.2, TRELLIS.2, Kokoro ...): its maker's logo with the category icon small in the corner.
 * Without a maker or a logo, the category icon alone, as before.
 */
export function GeneratorLogo({ kind, makers, name, size = 34, className, load, kindBadge = true }: GeneratorLogoProps) {
  const list = makers.filter((m): m is string => !!m);
  const title = list.length ? `${name ? `${name}: ` : ''}${list.join(', ')}` : name;
  return (
    <ModelLogo
      family={kind}
      name={name}
      maker={list[0] ?? null}
      size={size}
      className={clsx('mp-generator-logo', className)}
      load={load}
      title={title}
      badge={kindBadge ? <KindIcon kind={kind} bare /> : undefined}
      fallback={<KindIcon kind={kind} size={size >= 34 ? 'md' : size >= 26 ? 'sm' : 'xs'} />}
    />
  );
}
