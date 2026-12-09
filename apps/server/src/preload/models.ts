import { existsSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { activeDraft, type Config, type PreloadConfig } from '@moonpie/shared';

/** A model as the preloader sees it: which files it loads, and whether it can load a pinned copy. */
export interface PreloadModelDef {
  id: string;
  label: string;
  kind: string;
  isLlm: boolean;
  isDefault: boolean;
  /** A generator with a home GPU (stays resident) ranks before on-demand ones. */
  home: boolean;
  files: string[];
  /** llama-server models load `-m`, `--mmproj` and the draft from the path Moon-Pie gives them: they can use a RAM copy. */
  pinSupported: boolean;
}

/** Extensions of files a worker loads as weights. Code, configs and tokenizers are left out (small, and not worth it). */
export const WEIGHT_EXTENSIONS = ['.safetensors', '.gguf', '.bin', '.pt', '.pth', '.ckpt', '.onnx', '.model', '.pkl', '.npz', '.engine', '.ninfer'];

export function isWeightFile(path: string): boolean {
  const lower = path.toLowerCase();
  return WEIGHT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Files of a list of paths: files as given, directories walked (depth 6) for weight files. */
export function expandPaths(paths: string[], limit = 2000): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || out.length >= limit) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if ((entry.isFile() || entry.isSymbolicLink()) && isWeightFile(entry.name)) out.push(full);
      if (out.length >= limit) return;
    }
  };
  for (const path of paths) {
    if (!isAbsolute(path)) continue;
    try {
      const stats = statSync(path);
      if (stats.isDirectory()) walk(path, 0);
      else out.push(path);
    } catch {
      out.push(path); // Missing: reported as such.
    }
  }
  return [...new Set(out)];
}

interface ManifestLike {
  title?: string;
  kind?: string;
  model_paths?: (string | { path: string; required?: boolean })[];
}

/**
 * The files of a generator worker: the weight files its manifest lists (already expanded with the path roots).
 * Directories in the manifest are not walked by default (the video manifest names source directories it only reads
 * to build its fp8 cache); `preload.models.<id>.paths` lists exactly what to take instead.
 */
export function manifestWeightFiles(manifest: ManifestLike): string[] {
  const files: string[] = [];
  for (const item of manifest.model_paths ?? []) {
    const path = typeof item === 'string' ? item : item?.path;
    if (typeof path !== 'string' || path.includes('${')) continue;
    if (isWeightFile(path) && existsSync(path)) files.push(path);
  }
  return [...new Set(files)];
}

export interface GeneratorInfo {
  id: string;
  kind: string;
  title?: string;
  home: boolean;
  manifest: ManifestLike;
}

/** Every model the preloader can act on: enabled llama-server LLMs, then the pool's generator models. */
export function preloadModels(config: Config, cfg: PreloadConfig, generators: GeneratorInfo[]): PreloadModelDef[] {
  const defs: PreloadModelDef[] = [];
  const enabled = config.models.llm.filter((model) => model.enabled);
  const defaultId = config.models.default_llm ?? enabled[0]?.id ?? null;
  for (const model of enabled) {
    if (model.type !== 'llama-server') continue;
    const own = cfg.models[model.id]?.paths;
    const files = own ? expandPaths(own) : [model.gguf, model.mmproj, activeDraft(model.draft)?.model].filter((path): path is string => typeof path === 'string' && path.length > 0);
    defs.push({ id: model.id, label: model.label || model.id, kind: 'llm', isLlm: true, isDefault: model.id === defaultId, home: model.home.length > 0, files, pinSupported: !own || files.every((file) => [model.gguf, model.mmproj, model.draft?.model].includes(file)) });
  }
  for (const generator of generators) {
    if (defs.some((def) => def.id === generator.id)) continue;
    const own = cfg.models[generator.id]?.paths;
    const files = own ? expandPaths(own) : manifestWeightFiles(generator.manifest);
    defs.push({ id: generator.id, label: generator.title || generator.id, kind: generator.kind, isLlm: false, isDefault: false, home: generator.home, files, pinSupported: false });
  }
  return defs;
}

/**
 * Every file a model reads from disk, for keeping its own pages when others are released: the preload file list,
 * and for an LLM its `gguf` with the other shards of a split GGUF (`-00001-of-00009.gguf`), `mmproj`, the draft model,
 * and files named by `--ple`/`--shard` (comma separated) in `extra_args`.
 */
export function modelFilesOnDisk(config: Config, id: string, files: string[]): string[] {
  const out = new Set(files);
  const model = config.models.llm.find((entry) => entry.id === id);
  if (model && model.type === 'llama-server') {
    for (const path of [model.gguf, model.mmproj, model.draft?.model]) if (path) out.add(path);
    const split = model.gguf ? /^(.*)-(\d{5})-of-(\d{5})\.gguf$/.exec(model.gguf) : null;
    if (split) {
      const count = Number(split[3]);
      for (let i = 1; i <= count; i++) out.add(`${split[1]}-${String(i).padStart(5, '0')}-of-${split[3]}.gguf`);
    }
    const args = model.extra_args ?? [];
    args.forEach((arg, index) => {
      const eq = /^--(?:ple|shard)=(.+)$/.exec(arg);
      const value = eq ? eq[1] : (arg === '--ple' || arg === '--shard') ? args[index + 1] : undefined;
      for (const path of value?.split(',') ?? []) if (path) out.add(path);
    });
  }
  return [...out];
}
