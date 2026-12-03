import { buildGguf, type GgufWriteValue } from '../../src/models/gguf.js';

/** The 506-character style template an abliterated GGUF shipped: ChatML without tools. */
export const TOOLLESS_TEMPLATE = `{%- for message in messages %}
{%- if message.role == "system" %}
<|im_start|>system
{{ message.content }}<|im_end|>
{%- elif message.role == "user" %}
<|im_start|>user
{{ message.content }}<|im_end|>
{%- elif message.role == "assistant" %}
<|im_start|>assistant
{{ message.content }}<|im_end|>
{%- endif %}
{%- endfor %}
{%- if add_generation_prompt %}
<|im_start|>assistant
{%- endif %}`;

export const TOOLS_TEMPLATE = `{%- if tools %}{{- '<|im_start|>system\\n# Tools\\n' }}{%- for tool in tools %}{{- tool | tojson }}{%- endfor %}{%- endif %}{%- for message in messages %}{{- '<|im_start|>' + message.role + '\\n' + message.content + '<|im_end|>\\n' }}{%- endfor %}`;

/** A small Llama-style GGUF: 4 blocks, 8 heads, 2 KV heads of 16, a 64-token vocabulary, a template. */
export function tinyGguf(options: { template?: string | null; name?: string; arch?: string; extra?: Record<string, GgufWriteValue | string | number | boolean>; padTo?: number; vocab?: number } = {}): Buffer {
  const arch = options.arch ?? 'llama';
  const vocab = options.vocab ?? 64;
  const meta: Record<string, GgufWriteValue | string | number | boolean> = {
    'general.architecture': arch,
    'general.type': 'model',
    'general.name': options.name ?? 'Tiny Test',
    'general.file_type': { type: 'u32', value: 15 },
    [`${arch}.block_count`]: { type: 'u32', value: 4 },
    [`${arch}.context_length`]: { type: 'u32', value: 8192 },
    [`${arch}.embedding_length`]: { type: 'u32', value: 128 },
    [`${arch}.attention.head_count`]: { type: 'u32', value: 8 },
    [`${arch}.attention.head_count_kv`]: { type: 'u32', value: 2 },
    'tokenizer.ggml.model': 'gpt2',
    'tokenizer.ggml.tokens': { type: 'array', itemType: 'string', value: Array.from({ length: vocab }, (_, i) => `t${i}`) },
    ...options.extra,
  };
  if (options.template !== null) meta['tokenizer.chat_template'] = options.template ?? TOOLS_TEMPLATE;
  return buildGguf(meta, { tensors: [{ name: 'token_embd.weight', dims: [128, vocab], type: 0, bytes: 128 * vocab * 4 }, { name: 'blk.0.attn_q.weight', dims: [128, 128], type: 1, bytes: 128 * 128 * 2 }], padTo: options.padTo });
}
