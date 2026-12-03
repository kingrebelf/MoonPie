/**
 * Quantisation names in GGUF file names, and grouping of a repository's files into variants.
 *
 * File names on Hugging Face follow llama.cpp's conventions loosely: `Model-Q4_K_M.gguf`, `Model.Q8_0.gguf`,
 * `model-UD-Q4_K_XL.gguf` (Unsloth dynamic quants), `Q4_K_M/Model-Q4_K_M-00001-of-00003.gguf` (a split file in a
 * folder), `mmproj-F16.gguf` (a vision projector), `mtp-Model-Q4_0.gguf` (a multi-token-prediction draft head).
 * Nothing here trusts a name further than for a label: sizes and architecture come from the hub's listing and the
 * GGUF header.
 */

export type QuantTier = 'full' | 'near_lossless' | 'very_good' | 'balanced' | 'lossy' | 'very_lossy' | 'experimental';

export interface QuantInfo {
  /** Canonical label as written in the name, upper case: `Q4_K_M`, `UD-Q4_K_XL`, `IQ3_S`, `BF16`. */
  label: string;
  /** The base llama.cpp type without dynamic/size suffix decorations: `Q4_K`, `IQ3_S`, `BF16`. */
  base: string;
  /** Unsloth "dynamic" (UD-) quant: some layers kept at higher precision. */
  dynamic: boolean;
  /** Typical bits per weight of the whole file for this quant (llama.cpp's published figures, rounded). */
  bits: number;
  tier: QuantTier;
  /** Short and factual. */
  note: string;
  /** Sort key: higher = more bits. */
  rank: number;
}

/** Typical whole-file bits per weight (llama.cpp `quantize --help` and its PPL tables), by label without `UD-`. */
const BITS: Record<string, number> = {
  F32: 32, F16: 16, BF16: 16,
  Q8_0: 8.5, Q8_K: 8.5, Q8_K_XL: 9.2, Q8_K_L: 8.6, Q8_K_M: 8.55,
  Q6_K: 6.56, Q6_K_L: 7.0, Q6_K_M: 6.75, Q6_K_XL: 7.4, Q6_K_S: 6.5,
  Q5_K_XL: 6.1, Q5_K_L: 5.95, Q5_K_M: 5.69, Q5_K_S: 5.54, Q5_K: 5.69, Q5_0: 5.5, Q5_1: 6.0,
  Q4_K_XL: 5.1, Q4_K_L: 5.0, Q4_K_M: 4.89, Q4_K_S: 4.58, Q4_K: 4.89, Q4_0: 4.5, Q4_1: 5.0, IQ4_NL: 4.5, IQ4_XS: 4.25, MXFP4: 4.25, NVFP4: 4.5,
  Q3_K_XL: 3.9, Q3_K_L: 4.27, Q3_K_M: 3.91, Q3_K_S: 3.5, Q3_K: 3.91, IQ3_M: 3.66, IQ3_S: 3.44, IQ3_XS: 3.3, IQ3_XXS: 3.06,
  Q2_K_XL: 2.95, Q2_K_L: 3.1, Q2_K: 2.96, Q2_K_S: 2.6, IQ2_M: 2.7, IQ2_S: 2.5, IQ2_XS: 2.31, IQ2_XXS: 2.06,
  IQ1_M: 1.75, IQ1_S: 1.56, TQ1_0: 1.69, TQ2_0: 2.06, Q1_0: 1.2, Q2_0: 2.3,
};

const TIER_NOTE: Record<QuantTier, string> = {
  full: 'Full precision: the reference, and the largest file',
  near_lossless: 'Near-lossless: hard to tell from full precision',
  very_good: 'Very good: little measurable loss',
  balanced: 'Good balance of size and quality',
  lossy: 'Noticeable quality loss; fine for chat, weaker at code and facts',
  very_lossy: 'Large quality loss; only when nothing bigger fits',
  experimental: 'Severe quality loss; for experiments',
};

function tierOf(label: string, bits: number): QuantTier {
  if (/^(F32|F16|BF16)$/.test(label)) return 'full';
  if (bits >= 6.4) return 'near_lossless';
  if (bits >= 5.4) return 'very_good';
  if (bits >= 4.2) return 'balanced';
  if (bits >= 3.0) return 'lossy';
  if (bits >= 2.0) return 'very_lossy';
  return 'experimental';
}

/** The quantisation token in a name (no directory, no extension). Longest alternatives first. */
const QUANT_RE = /(?:^|[-_.\s])((?:UD[-_])?(?:IQ[1-4]_(?:XXS|XS|NL|S|M)|Q[1-8]_K(?:_(?:XXL|XL|S|M|L))?|Q[1-8]_[01]|BF16|F16|F32|MXFP4|NVFP4|TQ[12]_0))(?=$|[-_.\s])/i;

/** Parse the quantisation of a file name (`Qwen3.8-27B-UD-Q4_K_XL-00001-of-00002.gguf` -> `UD-Q4_K_XL`). Null when none is recognisable. */
export function parseQuant(fileName: string): QuantInfo | null {
  const name = (fileName.split('/').pop() ?? fileName).replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, '');
  const match = QUANT_RE.exec(name);
  if (!match?.[1]) return null;
  const raw = match[1].toUpperCase().replace(/^UD_/, 'UD-');
  const dynamic = raw.startsWith('UD-');
  const label = raw;
  const plain = dynamic ? raw.slice(3) : raw;
  const bits = BITS[plain] ?? BITS[plain.replace(/_(XXL|XL|L|M|S)$/, '')] ?? 4.5;
  const base = plain.replace(/^(Q\d_K)_(XXL|XL|L|M|S)$/, '$1');
  const tier = tierOf(plain, bits);
  return { label, base, dynamic, bits, tier, note: TIER_NOTE[tier], rank: bits + (dynamic ? 0.05 : 0) };
}

/** `-00001-of-00003` at the end of a name (before `.gguf`). */
export function splitPart(fileName: string): { index: number; count: number } | null {
  const match = /-(\d{5})-of-(\d{5})\.gguf$/i.exec(fileName);
  return match ? { index: Number(match[1]), count: Number(match[2]) } : null;
}

export type GgufRole = 'model' | 'mmproj' | 'draft' | 'imatrix';

/**
 * Words that mark a speculative-decoding drafter in a file name, with an optional version number (`DFlash2`, `eagle3`):
 * `mtp-Qwen3.8-27B-Q4_0.gguf`, `Qwen3.8-27B-DFlash2-Q8_0.gguf`, `dspark-Inkling-2-Mini-Q8_0.gguf`, `nextn`, `draft`.
 */
const DRAFT_WORD = /(^|[-_.])(mtp|nextn|dflash|dspark|eagle|drafter|draft)\d*([-_.]|$)/;
/** Folders that hold a model's drafter: `MTP/` in a Hugging Face repository, `drafter/` beside `model/` on disk. */
export const DRAFT_DIRS = ['drafter', 'draft', 'drafts', 'mtp'] as const;
/** Folders that hold a model's vision projector, beside or below the model's folder. */
export const MMPROJ_DIRS = ['vision', 'vision-audio', 'mmproj'] as const;

const baseName = (path: string): string => (path.split(/[\\/]/).pop() ?? path).toLowerCase();

/** The folder a path sits in (its last directory name), lower case; '' for a bare name. */
function parentDir(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts.length > 1 ? (parts[parts.length - 2] ?? '').toLowerCase() : '';
}

/** What a GGUF file in a repository is for, by its name (and, for a drafter, the folder it sits in). */
export function roleOf(path: string): GgufRole {
  const name = baseName(path);
  if (name.includes('imatrix')) return 'imatrix';
  if (/(^|[-_.])mmproj([-_.]|$)/.test(name) || name.startsWith('mmproj')) return 'mmproj';
  if (DRAFT_WORD.test(name) || (DRAFT_DIRS as readonly string[]).includes(parentDir(path))) return 'draft';
  return 'model';
}

/** The `--spec-type` a drafter file is made for. */
export type DraftSpecType = 'draft-mtp' | 'draft-dflash' | 'draft-dspark' | 'draft-eagle3' | 'draft-simple';

/**
 * The spec type of a drafter, by its name: MTP / NextN heads → `draft-mtp`, DFlash → `draft-dflash`, DSpark →
 * `draft-dspark`, EAGLE → `draft-eagle3`, anything else (a small model of the same family) → `draft-simple`.
 */
export function draftSpecTypeOf(path: string): DraftSpecType {
  const name = baseName(path);
  if (/(^|[-_.])(mtp|nextn)\d*([-_.]|$)/.test(name) || parentDir(path) === 'mtp') return 'draft-mtp';
  if (/(^|[-_.])dflash\d*([-_.]|$)/.test(name)) return 'draft-dflash';
  if (/(^|[-_.])dspark\d*([-_.]|$)/.test(name)) return 'draft-dspark';
  if (/(^|[-_.])eagle\d*([-_.]|$)/.test(name)) return 'draft-eagle3';
  return 'draft-simple';
}

/**
 * Which kind of drafter wins when a model has several. MTP comes first: it is the kind measured on this server
 * (docs/benchmarks/context-memory.md, 50-60 % acceptance) and is trained as part of the model itself. The others
 * follow in a fixed order so the choice is deterministic; the repository page lets the owner pick another.
 */
export const DRAFT_PREFERENCE: readonly DraftSpecType[] = ['draft-mtp', 'draft-dflash', 'draft-dspark', 'draft-eagle3', 'draft-simple'];

/** A drafter's quant, ranked: Q8_0 (the usual drafter quant) first, then 4 to 6 bit, then 16 bit, then the rest. */
function draftQuantRank(path: string): number {
  const label = parseQuant(baseName(path))?.label ?? '';
  if (/^Q8/.test(label)) return 0;
  if (/^(UD-)?I?Q[4-6]/.test(label)) return 1;
  if (/^B?F16$/.test(label)) return 2;
  return 3;
}

/** Characters at the start of a companion's name (with or without its `mtp-` / `mmproj-` style prefix) shared with the model's. */
export function draftNameScore(draftPath: string, modelPath: string): number {
  const stem = baseName(modelPath);
  const name = baseName(draftPath);
  const bare = name.replace(/^(mmproj|mtp|nextn|dflash|dspark|eagle|drafter|draft)\d*[-_.]/, '');
  const common = (a: string): number => {
    let i = 0;
    while (i < a.length && i < stem.length && a[i] === stem[i]) i += 1;
    return i;
  };
  return Math.max(common(name), common(bare));
}

/**
 * Drafters in the order they are preferred: by `DRAFT_PREFERENCE`, then the one whose name shares most with
 * `modelPath` (when given), then by quant (Q8_0 first), then by path.
 */
export function sortDrafts<T extends { path: string }>(drafts: readonly T[], modelPath?: string): T[] {
  const score = (path: string): number => (modelPath ? draftNameScore(path, modelPath) : 0);
  return [...drafts].sort((a, b) =>
    DRAFT_PREFERENCE.indexOf(draftSpecTypeOf(a.path)) - DRAFT_PREFERENCE.indexOf(draftSpecTypeOf(b.path))
    || score(b.path) - score(a.path)
    || draftQuantRank(a.path) - draftQuantRank(b.path)
    || a.path.localeCompare(b.path));
}

/** The drafter to use out of `drafts` (the first of `sortDrafts`). */
export function pickDraft<T extends { path: string }>(drafts: readonly T[], modelPath?: string): T | undefined {
  return sortDrafts(drafts, modelPath)[0];
}

export interface RepoFile {
  path: string;
  size: number | null;
}

export interface GroupedVariant {
  /** `Q4_K_M`, or the file name without extension when no quant label is recognisable. */
  id: string;
  quant: QuantInfo | null;
  files: RepoFile[];
  /** Sum of the files' sizes; null when any size is unknown. */
  size: number | null;
  split: boolean;
}

export interface GroupedRepo {
  variants: GroupedVariant[];
  mmproj: (RepoFile & { quant: QuantInfo | null })[];
  drafts: (RepoFile & { quant: QuantInfo | null })[];
}

/**
 * Group a repository's `.gguf` files: split parts of one variant become one entry with the total size; vision
 * projectors and draft / MTP heads are listed apart; imatrix files are dropped. Variants are sorted by bits, largest
 * first.
 */
export function groupRepoFiles(files: readonly RepoFile[]): GroupedRepo {
  const variants = new Map<string, GroupedVariant>();
  const mmproj: GroupedRepo['mmproj'] = [];
  const drafts: GroupedRepo['drafts'] = [];
  for (const file of files) {
    if (!file.path.toLowerCase().endsWith('.gguf')) continue;
    const role = roleOf(file.path);
    if (role === 'imatrix') continue;
    if (role === 'mmproj') {
      mmproj.push({ ...file, quant: parseQuant(file.path) });
      continue;
    }
    if (role === 'draft') {
      drafts.push({ ...file, quant: parseQuant(file.path) });
      continue;
    }
    const quant = parseQuant(file.path);
    const part = splitPart(file.path);
    // One variant per (folder, name without the split suffix): two files of the same quant in different folders stay apart.
    const stem = file.path.replace(/-\d{5}-of-\d{5}\.gguf$/i, '').replace(/\.gguf$/i, '');
    const key = stem;
    const id = quant?.label ?? (stem.split('/').pop() ?? stem);
    const existing = variants.get(key);
    if (existing) {
      existing.files.push(file);
      existing.split = existing.split || part !== null;
    } else variants.set(key, { id, quant, files: [file], size: null, split: part !== null });
  }
  const list = [...variants.values()];
  // Two variants with the same label (same quant in two folders): make the ids unique.
  const seen = new Map<string, number>();
  for (const variant of list) {
    variant.files.sort((a, b) => a.path.localeCompare(b.path));
    variant.size = variant.files.every((f) => f.size !== null) ? variant.files.reduce((sum, f) => sum + (f.size ?? 0), 0) : null;
    const count = (seen.get(variant.id) ?? 0) + 1;
    seen.set(variant.id, count);
    if (count > 1) variant.id = `${variant.id}~${count}`;
  }
  list.sort((a, b) => (b.quant?.rank ?? 0) - (a.quant?.rank ?? 0) || (b.size ?? 0) - (a.size ?? 0) || a.id.localeCompare(b.id));
  return { variants: list, mmproj, drafts: sortDrafts(drafts) };
}

/** Bits per weight of a file when the parameter count is known. */
export function bitsPerWeight(bytes: number, params: number | null): number | null {
  if (!params || params <= 0) return null;
  return Math.round(((bytes * 8) / params) * 100) / 100;
}

/** The tier of a quant judged by measured bits per weight (a dynamic `UD-Q3_K_XL` at 3.9 bits is a 3-bit quant). */
export function tierForBits(quant: QuantInfo, bits: number): QuantTier {
  return tierOf(quant.label.replace(/^UD-/, ''), bits);
}

export function noteForBits(quant: QuantInfo, bits: number): string {
  return TIER_NOTE[tierForBits(quant, bits)];
}
