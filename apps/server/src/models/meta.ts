import { familyOfName, fitModelOf as sharedFitModelOf, judgeFit, type FitModel, type FitResult, type GgufMeta, type HardwareProfile, type HubFlags, type KvCacheType } from '@moonpie/shared';
import type { GgufSummary } from './gguf.js';

/** The API view of a header summary (no template text). */
export function metaOf(summary: GgufSummary, complete = true): GgufMeta {
  return {
    architecture: summary.architecture,
    type: summary.type,
    name: summary.name,
    size_label: summary.size_label,
    file_type: summary.file_type_name ?? (summary.file_type === null ? null : String(summary.file_type)),
    block_count: summary.block_count,
    context_length: summary.context_length,
    embedding_length: summary.embedding_length,
    head_count: summary.head_count,
    head_count_kv: summary.head_count_kv,
    kv_layers: summary.kv_layers,
    key_length: summary.key_length,
    value_length: summary.value_length,
    sliding_window: summary.sliding_window,
    swa_layers: summary.swa_layers,
    ssm_inner_size: summary.ssm_inner_size,
    ssm_state_size: summary.ssm_state_size,
    ssm_conv_kernel: summary.ssm_conv_kernel,
    ssm_group_count: summary.ssm_group_count,
    token_embd_bytes: summary.token_embd_bytes,
    expert_count: summary.expert_count,
    expert_used_count: summary.expert_used_count,
    full_attention_interval: summary.full_attention_interval,
    nextn_predict_layers: summary.nextn_predict_layers,
    vocab_size: summary.vocab_size,
    chat_template_chars: summary.chat_template?.length ?? null,
    template_has_tools: summary.template_has_tools,
    complete,
  };
}

/** The estimator's input from what is known about a file (a header summary has every field `GgufMeta` has). */
export function fitModelOf(fileBytes: number, summary: Partial<GgufSummary> | null, options: { extraBytes?: number; quant?: string | null } = {}): FitModel {
  return sharedFitModelOf(fileBytes, summary as Partial<GgufMeta> | null, options);
}

/** Estimate and judge against the hardware, at the given (or default) context and slots. */
export function fitFor(model: FitModel, hardware: HardwareProfile, options: { ctx_per_slot?: number; parallel?: number; ctx_total?: number | null; kv_type?: KvCacheType; label?: string } = {}): FitResult {
  return judgeFit(model, hardware, options);
}

const has = (tags: readonly string[], ...words: string[]): boolean => tags.some((tag) => words.some((word) => tag.toLowerCase() === word || tag.toLowerCase().includes(word)));

/** Feature flags from hub tags, the repo name and the template. */
export function flagsOf(id: string, tags: readonly string[], pipeline: string | null, templateHasTools: boolean | null, extra: { mmproj?: boolean; moe?: boolean } = {}): HubFlags {
  const name = id.toLowerCase();
  return {
    vision: extra.mmproj === true || pipeline === 'image-text-to-text' || has(tags, 'vision', 'multimodal', 'image-text-to-text') || /\b(vl|vision)\b/.test(name.replace(/[-_]/g, ' ')),
    tools: templateHasTools === true || has(tags, 'tool-use', 'function-calling', 'tools'),
    uncensored: has(tags, 'uncensored', 'abliterated', 'obliterated') || /abliterat|uncensor|obliterat|heretic/.test(name),
    coding: has(tags, 'code', 'coder', 'coding') || /cod(er|ing)|devstral|starcoder/.test(name),
    reasoning: has(tags, 'reasoning', 'thinking', 'r1') || /thinking|reason|-r1\b|qwq/.test(name),
    moe: extra.moe === true || has(tags, 'moe', 'mixture-of-experts') || /-a\d+(\.\d+)?b\b|moe|mixtral/.test(name),
  };
}

/** A family name for the avatar. */
export function familyOf(id: string, architecture: string | null = null): string {
  return familyOfName(id, architecture);
}
