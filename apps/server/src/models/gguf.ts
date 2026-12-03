import { closeSync, openSync, readSync, statSync } from 'node:fs';

/**
 * A minimal reader for the GGUF header (format version 2 and 3, little-endian): the magic, the key/value metadata
 * and, optionally, the tensor descriptions. It never reads tensor data, so it works on the first few megabytes of a
 * file, local or remote (an HTTP Range request). The layout follows llama.cpp's `gguf-py` reader:
 *
 *   "GGUF" u32 version, u64 tensor_count, u64 kv_count,
 *   kv_count x (string key, u32 value_type, value),
 *   tensor_count x (string name, u32 n_dims, u64 dims[n_dims], u32 ggml_type, u64 offset)
 *
 * A string is u64 length + UTF-8 bytes; an array is u32 item type + u64 count + items.
 *
 * Long arrays (the tokenizer's 150k-250k tokens and merges) are skipped, not kept: only their length and item type
 * are recorded. When the buffer ends before the header does, `GgufNeedMore` says how many bytes would be needed at
 * least, so a caller can read further and try again.
 */

export const GGUF_MAGIC = 0x46554747; // "GGUF" read as little-endian u32

export class GgufNeedMore extends Error {
  constructor(readonly needed: number) {
    super(`the GGUF header continues beyond the ${needed} bytes read so far`);
    this.name = 'GgufNeedMore';
  }
}

export class GgufError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GgufError';
  }
}

const enum T {
  U8 = 0, I8 = 1, U16 = 2, I16 = 3, U32 = 4, I32 = 5, F32 = 6, BOOL = 7, STRING = 8, ARRAY = 9, U64 = 10, I64 = 11, F64 = 12,
}
const FIXED_SIZE: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

/** A skipped long array: its length and item type only. */
export interface GgufArrayRef {
  kind: 'array';
  itemType: number;
  length: number;
}
export type GgufValue = number | bigint | boolean | string | GgufValue[] | GgufArrayRef;

export interface GgufTensorInfo {
  name: string;
  dims: number[];
  type: number;
  offset: number;
}

export interface GgufHeader {
  version: number;
  tensorCount: number;
  kv: Map<string, GgufValue>;
  /** Present only when tensors were asked for. */
  tensors?: GgufTensorInfo[];
  /** Bytes of the buffer the header (as far as it was read) takes. */
  headerBytes: number;
  /** False when a `partial` parse ran out of bytes: `kv` holds the keys before that point only. */
  complete: boolean;
}

/** Arrays at most this long are kept; longer ones are skipped and recorded as `GgufArrayRef`. */
const KEEP_ARRAY_MAX = 512;
/** Strings longer than this are refused (a chat template is a few kB; anything near this is a broken file). */
const STRING_MAX = 16 * 1024 * 1024;
const COUNT_MAX = 50_000_000;

class Cursor {
  pos = 0;
  constructor(private readonly buf: Buffer) {}
  need(n: number): void {
    if (this.pos + n > this.buf.length) throw new GgufNeedMore(this.pos + n);
  }
  u8(): number {
    this.need(1);
    return this.buf.readUInt8(this.pos++);
  }
  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  u64(): bigint {
    this.need(8);
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }
  count(what: string): number {
    const v = this.u64();
    if (v > BigInt(COUNT_MAX)) throw new GgufError(`${what} of ${v} is not plausible`);
    return Number(v);
  }
  string(): string {
    const length = this.count('string length');
    if (length > STRING_MAX) throw new GgufError(`a string of ${length} bytes is not plausible`);
    this.need(length);
    const s = this.buf.toString('utf8', this.pos, this.pos + length);
    this.pos += length;
    return s;
  }
  skipString(): void {
    const length = this.count('string length');
    this.need(length);
    this.pos += length;
  }
  scalar(type: number): number | bigint | boolean | string {
    switch (type) {
      case T.U8: return this.u8();
      case T.I8: this.need(1); return this.buf.readInt8(this.pos++);
      case T.U16: { this.need(2); const v = this.buf.readUInt16LE(this.pos); this.pos += 2; return v; }
      case T.I16: { this.need(2); const v = this.buf.readInt16LE(this.pos); this.pos += 2; return v; }
      case T.U32: return this.u32();
      case T.I32: { this.need(4); const v = this.buf.readInt32LE(this.pos); this.pos += 4; return v; }
      case T.F32: { this.need(4); const v = this.buf.readFloatLE(this.pos); this.pos += 4; return v; }
      case T.BOOL: return this.u8() !== 0;
      case T.STRING: return this.string();
      case T.U64: { const v = this.u64(); return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v; }
      case T.I64: { this.need(8); const v = this.buf.readBigInt64LE(this.pos); this.pos += 8; return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v; }
      case T.F64: { this.need(8); const v = this.buf.readDoubleLE(this.pos); this.pos += 8; return v; }
      default: throw new GgufError(`unknown GGUF value type ${type}`);
    }
  }
  value(type: number, depth = 0): GgufValue {
    if (type !== T.ARRAY) return this.scalar(type);
    if (depth > 3) throw new GgufError('GGUF arrays nested too deep');
    const itemType = this.u32();
    const length = this.count('array length');
    if (length > KEEP_ARRAY_MAX) {
      if (itemType === T.STRING) for (let i = 0; i < length; i += 1) this.skipString();
      else if (itemType === T.ARRAY) for (let i = 0; i < length; i += 1) this.value(T.ARRAY, depth + 1);
      else {
        const size = FIXED_SIZE[itemType];
        if (size === undefined) throw new GgufError(`unknown GGUF array item type ${itemType}`);
        this.need(size * length);
        this.pos += size * length;
      }
      return { kind: 'array', itemType, length };
    }
    const out: GgufValue[] = [];
    for (let i = 0; i < length; i += 1) out.push(this.value(itemType, depth + 1));
    return out;
  }
}

/** Parse a GGUF header from the start of a file. Throws `GgufNeedMore` when `buf` ends too early, `GgufError` when it is not GGUF. */
export function parseGgufHeader(buf: Buffer, options: { tensors?: boolean; partial?: boolean } = {}): GgufHeader {
  const c = new Cursor(buf);
  if (buf.length >= 4 && buf.readUInt32LE(0) !== GGUF_MAGIC) throw new GgufError('not a GGUF file (the first four bytes are not "GGUF")');
  if (c.u32() !== GGUF_MAGIC) throw new GgufError('not a GGUF file');
  const version = c.u32();
  if (version < 2 || version > 3) throw new GgufError(`GGUF version ${version} is not supported (2 and 3 are)`);
  const tensorCount = c.count('tensor count');
  const kvCount = c.count('metadata count');
  const kv = new Map<string, GgufValue>();
  for (let i = 0; i < kvCount; i += 1) {
    const start = c.pos;
    let key: string | null = null;
    let arrayRef: GgufArrayRef | null = null;
    try {
      key = c.string();
      const type = c.u32();
      if (type === T.ARRAY && options.partial && buf.length - c.pos >= 12) {
        // Remember the array's length before reading it: a cut inside the tokenizer's token list still tells the vocabulary size.
        arrayRef = { kind: 'array', itemType: buf.readUInt32LE(c.pos), length: Number(buf.readBigUInt64LE(c.pos + 4)) };
      }
      kv.set(key, c.value(type));
    } catch (error) {
      // `partial`: keep what was read (the architecture keys come before the tokenizer's long arrays).
      if (options.partial && error instanceof GgufNeedMore) {
        if (key !== null && arrayRef) kv.set(key, arrayRef);
        return { version, tensorCount, kv, headerBytes: start, complete: false };
      }
      throw error;
    }
  }
  const header: GgufHeader = { version, tensorCount, kv, headerBytes: c.pos, complete: true };
  if (options.tensors) {
    const tensors: GgufTensorInfo[] = [];
    for (let i = 0; i < tensorCount; i += 1) {
      const name = c.string();
      const nDims = c.u32();
      if (nDims > 8) throw new GgufError(`tensor ${name} has ${nDims} dimensions`);
      const dims: number[] = [];
      for (let d = 0; d < nDims; d += 1) dims.push(Number(c.u64()));
      const type = c.u32();
      const offset = Number(c.u64());
      tensors.push({ name, dims, type, offset });
    }
    header.tensors = tensors;
    header.headerBytes = c.pos;
  }
  return header;
}

/** Whether `buf` starts with the GGUF magic. */
export function isGgufMagic(buf: Buffer): boolean {
  return buf.length >= 4 && buf.readUInt32LE(0) === GGUF_MAGIC;
}

/**
 * Read a header by fetching growing prefixes: `read(n)` returns the first `n` bytes (or fewer at the end of the
 * file). Starts at `initial` and doubles up to `max`.
 */
export async function readGgufHeaderWith(read: (bytes: number) => Promise<Buffer>, options: { initial?: number; max?: number; tensors?: boolean } = {}): Promise<GgufHeader> {
  let size = options.initial ?? 1024 * 1024;
  const max = options.max ?? 64 * 1024 * 1024;
  for (;;) {
    const buf = await read(size);
    try {
      return parseGgufHeader(buf, { tensors: options.tensors });
    } catch (error) {
      if (!(error instanceof GgufNeedMore)) throw error;
      if (buf.length < size) throw new GgufError('the file ends inside its GGUF header');
      if (size >= max) throw new GgufError(`the GGUF header is larger than ${max} bytes`);
      size = Math.min(max, Math.max(size * 2, error.needed + 64 * 1024));
    }
  }
}

/** Read the header of a local file. */
export async function readGgufFile(file: string, options: { max?: number; tensors?: boolean } = {}): Promise<GgufHeader> {
  const fd = openSync(file, 'r');
  try {
    const total = statSync(file).size;
    return await readGgufHeaderWith(async (bytes) => {
      const length = Math.min(bytes, total);
      const buf = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const n = readSync(fd, buf, read, length - read, read);
        if (n === 0) break;
        read += n;
      }
      return buf.subarray(0, read);
    }, { initial: 1024 * 1024, max: options.max, tensors: options.tensors });
  } finally {
    closeSync(fd);
  }
}

/** The first four bytes of a file are the GGUF magic. */
export function fileHasGgufMagic(file: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(4);
    return readSync(fd, buf, 0, 4, 0) === 4 && isGgufMagic(buf);
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// ---- summary ----------------------------------------------------------------------------------------------------

/** What the library needs from a header: architecture, sizes for the fit estimator, the chat template. */
export interface GgufSummary {
  architecture: string | null;
  /** `general.type` (`model`, `mmproj`, ...). */
  type: string | null;
  name: string | null;
  size_label: string | null;
  /** `general.file_type` (llama.cpp's LLAMA_FTYPE), and its name when known. */
  file_type: number | null;
  file_type_name: string | null;
  block_count: number | null;
  context_length: number | null;
  embedding_length: number | null;
  head_count: number | null;
  /** KV heads per attention layer (the largest, when the file lists one per layer). */
  head_count_kv: number | null;
  /** Layers that keep a KV cache: all of `block_count`, fewer for hybrid (linear-attention) and per-layer lists with zeros. */
  kv_layers: number | null;
  key_length: number | null;
  value_length: number | null;
  /** Sliding-window attention: the window, and how many of the KV layers use it (they hold only `window` tokens). */
  sliding_window: number | null;
  swa_layers: number;
  expert_count: number | null;
  expert_used_count: number | null;
  /** Hybrid models: every n-th layer is full attention. */
  full_attention_interval: number | null;
  /** Multi-token-prediction layers shipped in the file (an MTP head usable as a draft). */
  nextn_predict_layers: number | null;
  vocab_size: number | null;
  /** Recurrent (SSM / gated delta net) layers of hybrid models: their per-sequence state is fixed-size, not per token. */
  ssm_inner_size: number | null;
  ssm_state_size: number | null;
  ssm_conv_kernel: number | null;
  ssm_group_count: number | null;
  /** The input embedding (`token_embd`) in bytes, when the tensor list was read: llama.cpp keeps it in host RAM. */
  token_embd_bytes: number | null;
  chat_template: string | null;
  /** The chat template mentions `tools` (it can render tool definitions and calls). Null when there is no template. */
  template_has_tools: boolean | null;
  tensor_count: number;
  /** Who made the model, as the converter recorded it, for its logo: `general.organization` ("Qwen", "Meta Llama"). */
  organization?: string | null;
  /** `general.basename` ("Qwen3.8", "DeepSeek-V4"). */
  basename?: string | null;
  /** Hugging Face repositories of `general.base_model.{i}.repo_url` (`owner/name`). */
  base_models?: string[];
}

/** `owner/name` of the `general.base_model.{i}.repo_url` keys that point at huggingface.co. */
function ggufBaseModels(kv: Map<string, GgufValue>): string[] {
  const out: string[] = [];
  const count = Math.min(8, num(kv.get('general.base_model.count')) ?? 0);
  for (let i = 0; i < count; i += 1) {
    const url = str(kv.get(`general.base_model.${i}.repo_url`));
    const m = url ? /^https:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)\/?$/.exec(url.trim()) : null;
    if (m?.[1] && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** llama.cpp `LLAMA_FTYPE` values (llama.h) to their usual names. */
const FILE_TYPES: Record<number, string> = {
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 7: 'Q8_0', 8: 'Q5_0', 9: 'Q5_1', 10: 'Q2_K', 11: 'Q3_K_S', 12: 'Q3_K_M', 13: 'Q3_K_L',
  14: 'Q4_K_S', 15: 'Q4_K_M', 16: 'Q5_K_S', 17: 'Q5_K_M', 18: 'Q6_K', 19: 'IQ2_XXS', 20: 'IQ2_XS', 21: 'Q2_K_S', 22: 'IQ3_XS',
  23: 'IQ3_XXS', 24: 'IQ1_S', 25: 'IQ4_NL', 26: 'IQ3_S', 27: 'IQ3_M', 28: 'IQ2_S', 29: 'IQ2_M', 30: 'IQ4_XS', 31: 'IQ1_M',
  32: 'BF16', 36: 'TQ1_0', 37: 'TQ2_0', 38: 'MXFP4',
};

const num = (v: GgufValue | undefined): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'bigint') return Number(v);
  return null;
};
const str = (v: GgufValue | undefined): string | null => (typeof v === 'string' ? v : null);

/** A per-layer list (some architectures store `head_count_kv` as one value per layer), as numbers. */
function perLayer(v: GgufValue | undefined): number[] | null {
  if (!Array.isArray(v)) return null;
  const out = v.map((item) => num(item as GgufValue));
  return out.every((item): item is number => item !== null) ? out : null;
}

/** Whether a chat template can render tools: it names `tools` (the variable every tool-aware template reads). */
export function templateHasTools(template: string): boolean {
  return /\btools\b/.test(template);
}

/** Block size and bytes per block of the ggml tensor types (gguf-py `GGML_QUANT_SIZES`). */
const TYPE_SIZE: Record<number, [number, number]> = {
  0: [1, 4], 1: [1, 2], 2: [32, 18], 3: [32, 20], 6: [32, 22], 7: [32, 24], 8: [32, 34], 9: [32, 40], 10: [256, 84], 11: [256, 110],
  12: [256, 144], 13: [256, 176], 14: [256, 210], 15: [256, 292], 16: [256, 66], 17: [256, 74], 18: [256, 98], 19: [256, 50],
  20: [32, 18], 21: [256, 110], 22: [256, 82], 23: [256, 136], 24: [1, 1], 25: [1, 2], 26: [1, 4], 27: [1, 8], 28: [1, 8],
  29: [256, 56], 30: [1, 2], 34: [256, 54], 35: [256, 66], 39: [32, 17], 40: [64, 36], 41: [128, 18], 42: [64, 18],
};

/** Bytes of one tensor, or null for an unknown type. */
export function tensorBytes(tensor: GgufTensorInfo): number | null {
  const size = TYPE_SIZE[tensor.type];
  if (!size) return null;
  const elements = tensor.dims.reduce((product, dim) => product * dim, 1);
  return Math.ceil(elements / size[0]) * size[1];
}

function tokenEmbdBytes(header: GgufHeader): number | null {
  const tensor = header.tensors?.find((t) => t.name === 'token_embd.weight');
  return tensor ? tensorBytes(tensor) : null;
}

export function summarizeGguf(header: GgufHeader): GgufSummary {
  const kv = header.kv;
  const arch = str(kv.get('general.architecture'));
  const a = (key: string): GgufValue | undefined => (arch ? kv.get(`${arch}.${key}`) : undefined);
  const blocks = num(a('block_count'));
  const headCount = num(a('attention.head_count')) ?? (perLayer(a('attention.head_count'))?.reduce((m, x) => Math.max(m, x), 0) || null);
  const kvList = perLayer(a('attention.head_count_kv'));
  const kvHeads = num(a('attention.head_count_kv')) ?? (kvList ? kvList.reduce((m, x) => Math.max(m, x), 0) || null : headCount);
  const interval = num(a('full_attention_interval'));
  let kvLayers: number | null = blocks;
  if (kvList) kvLayers = kvList.filter((x) => x > 0).length;
  else if (interval && interval > 1 && blocks) kvLayers = Math.floor(blocks / interval);
  const nextn = num(a('nextn_predict_layers'));
  // MTP layers are counted in block_count but keep no KV cache of their own in the main context.
  if (kvLayers !== null && nextn && !kvList && !(interval && interval > 1)) kvLayers = Math.max(1, kvLayers - nextn);
  const window = num(a('attention.sliding_window'));
  const pattern = a('attention.sliding_window_pattern');
  let swaLayers = 0;
  if (window && kvLayers) {
    const patternList = Array.isArray(pattern) ? pattern.map((x) => x === true || x === 1) : null;
    const every = num(pattern);
    if (patternList) swaLayers = patternList.filter(Boolean).length;
    else if (every && every > 1) swaLayers = kvLayers - Math.floor(kvLayers / every);
    else if (arch && /gemma2|gemma3|cohere2|gpt-oss|gptoss/.test(arch)) swaLayers = Math.floor(kvLayers / 2);
  }
  const template = str(kv.get('tokenizer.chat_template'));
  const tokens = kv.get('tokenizer.ggml.tokens');
  const vocab = tokens && typeof tokens === 'object' && !Array.isArray(tokens) && 'kind' in tokens ? tokens.length : Array.isArray(tokens) ? tokens.length : num(a('vocab_size'));
  const fileType = num(kv.get('general.file_type'));
  const embedding = num(a('embedding_length'));
  return {
    architecture: arch,
    type: str(kv.get('general.type')),
    name: str(kv.get('general.name')),
    organization: str(kv.get('general.organization')),
    basename: str(kv.get('general.basename')),
    base_models: ggufBaseModels(kv),
    size_label: str(kv.get('general.size_label')),
    file_type: fileType,
    file_type_name: fileType === null ? null : (FILE_TYPES[fileType] ?? null),
    block_count: blocks,
    context_length: num(a('context_length')),
    embedding_length: embedding,
    head_count: headCount,
    head_count_kv: kvHeads,
    kv_layers: kvLayers,
    key_length: num(a('attention.key_length')) ?? (embedding && headCount ? Math.floor(embedding / headCount) : null),
    value_length: num(a('attention.value_length')) ?? (embedding && headCount ? Math.floor(embedding / headCount) : null),
    sliding_window: window,
    swa_layers: swaLayers,
    expert_count: num(a('expert_count')),
    expert_used_count: num(a('expert_used_count')),
    full_attention_interval: interval,
    nextn_predict_layers: nextn,
    vocab_size: vocab,
    ssm_inner_size: num(a('ssm.inner_size')),
    ssm_state_size: num(a('ssm.state_size')),
    ssm_conv_kernel: num(a('ssm.conv_kernel')),
    ssm_group_count: num(a('ssm.group_count')),
    token_embd_bytes: tokenEmbdBytes(header),
    chat_template: template,
    template_has_tools: template === null ? null : templateHasTools(template),
    tensor_count: header.tensorCount,
  };
}

// ---- writer (fixtures and tests) --------------------------------------------------------------------------------

export type GgufWriteValue = { type: 'u32' | 'i32' | 'f32' | 'u64' | 'bool' | 'string' | 'u8'; value: number | boolean | string } | { type: 'array'; itemType: 'u32' | 'i32' | 'string' | 'f32'; value: (number | string)[] };

/**
 * Build a small but well-formed GGUF file: header, metadata, tensor descriptions and zeroed tensor data (alignment
 * 32). For test fixtures and the E2E harness; the result loads in this reader, not necessarily in llama.cpp.
 */
export function buildGguf(meta: Record<string, GgufWriteValue | string | number | boolean>, options: { tensors?: { name: string; dims: number[]; type?: number; bytes: number }[]; padTo?: number } = {}): Buffer {
  const parts: Buffer[] = [];
  const u32 = (v: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
  const i32 = (v: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
  const u64 = (v: number): Buffer => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
  const f32 = (v: number): Buffer => { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; };
  const s = (v: string): Buffer => { const body = Buffer.from(v, 'utf8'); return Buffer.concat([u64(body.length), body]); };
  const TYPE = { u8: 0, u32: 4, i32: 5, f32: 6, bool: 7, string: 8, array: 9, u64: 10 } as const;
  const scalar = (type: 'u32' | 'i32' | 'f32' | 'u64' | 'bool' | 'string' | 'u8', value: number | boolean | string): Buffer => {
    switch (type) {
      case 'u8': return Buffer.from([Number(value) & 0xff]);
      case 'u32': return u32(Number(value));
      case 'i32': return i32(Number(value));
      case 'f32': return f32(Number(value));
      case 'u64': return u64(Number(value));
      case 'bool': return Buffer.from([value ? 1 : 0]);
      case 'string': return s(String(value));
    }
  };
  const tensors = options.tensors ?? [{ name: 'token_embd.weight', dims: [8, 4], type: 0, bytes: 128 }];
  const entries = Object.entries(meta);
  parts.push(u32(GGUF_MAGIC), u32(3), u64(tensors.length), u64(entries.length));
  for (const [key, raw] of entries) {
    const v: GgufWriteValue = typeof raw === 'string' ? { type: 'string', value: raw } : typeof raw === 'boolean' ? { type: 'bool', value: raw } : typeof raw === 'number' ? { type: 'u32', value: raw } : raw;
    parts.push(s(key), u32(TYPE[v.type]));
    if (v.type === 'array') {
      parts.push(u32(TYPE[v.itemType]), u64(v.value.length));
      for (const item of v.value) parts.push(scalar(v.itemType, item));
    } else parts.push(scalar(v.type, v.value));
  }
  let offset = 0;
  for (const t of tensors) {
    parts.push(s(t.name), u32(t.dims.length), ...t.dims.map((d) => u64(d)), u32(t.type ?? 0), u64(offset));
    offset += Math.ceil(t.bytes / 32) * 32;
  }
  let head = Buffer.concat(parts);
  const pad = (32 - (head.length % 32)) % 32;
  head = Buffer.concat([head, Buffer.alloc(pad)]);
  const body = Buffer.alloc(offset);
  const out = Buffer.concat([head, body]);
  return options.padTo && options.padTo > out.length ? Buffer.concat([out, Buffer.alloc(options.padTo - out.length)]) : out;
}
