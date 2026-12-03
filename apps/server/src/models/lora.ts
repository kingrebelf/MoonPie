import type { GgufHeader, GgufTensorInfo, GgufValue } from './gguf.js';
import { readGgufFile } from './gguf.js';
import { splitPart } from './quant.js';

/**
 * LoRA adapter GGUFs (docs/LORA.md): what `convert_lora_to_gguf.py` writes, and whether one fits a base model. llama.cpp
 * refuses a mismatched adapter only when the replica starts (and then the whole base model fails to load), so the
 * library checks before an adapter is registered: the same architecture, and every adapter tensor pair matching the
 * shape of the base tensor it changes (`blk.N.attn_q.weight.lora_a` is [n_in, r], `.lora_b` is [r, n_out] in ggml order,
 * the base `blk.N.attn_q.weight` is [n_in, n_out]).
 */

export interface AdapterFacts {
  architecture: string | null;
  alpha: number | null;
  /** The rank (r) of the first pair. */
  rank: number | null;
  /** Base tensors the adapter changes. */
  targets: number;
  /** Highest block index the adapter touches, plus one. */
  blocks: number;
  /** Input size of the first attention / FFN input projection (the base's hidden size). */
  hidden: number | null;
}

export interface BaseFacts {
  architecture: string | null;
  hidden: number | null;
  blocks: number | null;
  /** Shapes of the base's tensors by name (all split parts). */
  shapes: Map<string, number[]>;
}

const str = (value: GgufValue | undefined): string | null => (typeof value === 'string' ? value : null);
const num = (value: GgufValue | undefined): number | null => (typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null);

/** Is this header an adapter (`general.type` adapter, `adapter.type` lora)? */
export function isLoraGguf(header: GgufHeader): boolean {
  return str(header.kv.get('general.type')) === 'adapter' && str(header.kv.get('adapter.type')) === 'lora';
}

function pairs(tensors: readonly GgufTensorInfo[]): Map<string, { a?: number[]; b?: number[] }> {
  const out = new Map<string, { a?: number[]; b?: number[] }>();
  for (const tensor of tensors) {
    const match = /^(.*)\.lora_([ab])$/.exec(tensor.name);
    if (!match) continue;
    const entry = out.get(match[1] as string) ?? {};
    if (match[2] === 'a') entry.a = tensor.dims;
    else entry.b = tensor.dims;
    out.set(match[1] as string, entry);
  }
  return out;
}

export function adapterFacts(header: GgufHeader): AdapterFacts {
  const found = pairs(header.tensors ?? []);
  let rank: number | null = null;
  let hidden: number | null = null;
  let blocks = 0;
  for (const [name, pair] of found) {
    if (rank === null && pair.a) rank = pair.a[1] ?? null;
    if (hidden === null && pair.a && /\.(attn_q|attn_k|attn_v|attn_qkv|ffn_up|ffn_gate)\.weight$/.test(name)) hidden = pair.a[0] ?? null;
    const block = /^blk\.(\d+)\./.exec(name);
    if (block) blocks = Math.max(blocks, Number(block[1]) + 1);
  }
  return { architecture: str(header.kv.get('general.architecture')), alpha: num(header.kv.get('adapter.lora.alpha')), rank, targets: found.size, blocks, hidden };
}

export function baseFacts(headers: readonly GgufHeader[]): BaseFacts {
  const first = headers[0];
  const architecture = first ? str(first.kv.get('general.architecture')) : null;
  const shapes = new Map<string, number[]>();
  for (const header of headers) for (const tensor of header.tensors ?? []) shapes.set(tensor.name, tensor.dims);
  return {
    architecture,
    hidden: first && architecture ? num(first.kv.get(`${architecture}.embedding_length`)) : null,
    blocks: first && architecture ? num(first.kv.get(`${architecture}.block_count`)) : null,
    shapes,
  };
}

/**
 * Why this adapter cannot run on this base (empty when it can). Messages say what each side is, so an admin sees at a
 * glance that, say, a Qwen3 0.6B adapter was offered to a 27B model.
 */
export function adapterMismatch(adapterHeader: GgufHeader, base: BaseFacts, names: { adapter: string; base: string }): string[] {
  if (!isLoraGguf(adapterHeader)) return [`${names.adapter} is not a LoRA adapter GGUF (general.type ${str(adapterHeader.kv.get('general.type')) ?? 'missing'}); convert the adapter with convert_lora_to_gguf.py or a Training studio export (LoRA as GGUF adapter)`];
  const adapter = adapterFacts(adapterHeader);
  const describe = (arch: string | null, hidden: number | null, blocks: number | null): string => [arch ?? 'unknown architecture', hidden ? `hidden size ${hidden}` : null, blocks ? `${blocks} layers` : null].filter(Boolean).join(', ');
  const what = `the adapter was made for ${describe(adapter.architecture, adapter.hidden, adapter.blocks || null)}; ${names.base} is ${describe(base.architecture, base.hidden, base.blocks)}`;
  if (adapter.targets === 0) return [`${names.adapter} holds no LoRA tensors`];
  if (adapter.architecture && base.architecture && adapter.architecture !== base.architecture) return [`Architectures differ: ${what}.`];
  if (adapter.hidden !== null && base.hidden !== null && adapter.hidden !== base.hidden) return [`Hidden sizes differ: ${what}.`];
  if (base.blocks !== null && adapter.blocks > base.blocks) return [`Layer counts differ: ${what}.`];
  const problems: string[] = [];
  if (base.shapes.size > 0) {
    for (const [name, pair] of pairs(adapterHeader.tensors ?? [])) {
      const shape = base.shapes.get(name);
      if (!shape) {
        problems.push(`${name} is not a tensor of ${names.base}`);
      } else if (!pair.a || !pair.b || pair.a[0] !== shape[0] || pair.b[1] !== shape[1] || pair.a[1] !== pair.b[0]) {
        problems.push(`${name}: adapter [${pair.a?.join('x') ?? '?'}] x [${pair.b?.join('x') ?? '?'}] does not fit [${shape.join('x')}]`);
      }
      if (problems.length >= 3) break;
    }
  }
  return problems.length ? [`The adapter does not fit ${names.base} (${what}): ${problems.join('; ')}.`] : [];
}

/** The base model's headers with tensor lists: every part of a split GGUF. */
export async function readBaseHeaders(file: string): Promise<GgufHeader[]> {
  const part = splitPart(file);
  const files = part && part.index === 1 ? Array.from({ length: part.count }, (_, i) => file.replace(/-\d{5}-of-(\d{5})\.gguf$/i, `-${String(i + 1).padStart(5, '0')}-of-$1.gguf`)) : [file];
  const headers: GgufHeader[] = [];
  for (const one of files) headers.push(await readGgufFile(one, { tensors: true, max: 256 * 1024 * 1024 }));
  return headers;
}
