import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NinferSchema, type ManagedLlmModel, type NinferConfig } from '@moonpie/shared';
import { llamaFlagOf, maxRequestCtx, type LlamaCommand } from './command.js';

/**
 * ninfer-serve for one replica (docs/NINFER.md). Everything goes in a TOML file that only the server's user can read,
 * so the replica's API key is never on the command line (ninfer-serve takes the key from `--api-key` or the file, not
 * from the environment). TOML keys and flags were checked against ninfer-volta's `ninfer.example.toml` and
 * docs/startup-configuration.md (commit ccad49ba).
 *
 * Moon-Pie's `parallel` is NInfer's `max_concurrency` (chats decoded together in one batch) and `ctx_per_slot` its
 * `max_context` (the most one request may use). Unlike llama-server's split slots, the KV memory is one pool shared by
 * every chat: four chats of 262k each fit when they share a prefix or are not all long at once, and when the pool runs
 * short NInfer pauses a chat and resumes it later instead of failing it.
 */

/** Flags of ninfer-serve that only Moon-Pie sets: `extra_args` cannot change where it listens, its key or its config. */
export const RESERVED_NINFER_FLAGS = ['--host', '--port', '--api-key', '--config', '--device', '--model-id', '--cors'] as const;

/** `extra_args` without the reserved flags and their values. */
export function safeNinferExtraArgs(extra: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < extra.length; index += 1) {
    const arg = extra[index] as string;
    if (!(RESERVED_NINFER_FLAGS as readonly string[]).includes(llamaFlagOf(arg))) {
      out.push(arg);
      continue;
    }
    if (!arg.includes('=')) index += 1;
  }
  return out;
}

/** A TOML basic string. JSON's escapes (`\"`, `\\`, `\n`, `\uXXXX`, ...) are all valid in TOML basic strings. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

function mib(mb: number): string {
  return tomlString(`${mb}MiB`);
}

/** The NInfer settings of a model with the schema's defaults filled in (an entry may leave out `ninfer` entirely). */
export function ninferSettings(model: Pick<ManagedLlmModel, 'ninfer'>): NinferConfig {
  return NinferSchema.parse(model.ninfer ?? {});
}

/** The ninfer-serve config file for one replica, as TOML text. */
export function ninferToml(model: ManagedLlmModel, options: { port: number; apiKey: string }): string {
  const n = ninferSettings(model);
  const lines: string[] = ['# Written by Moon-Pie for one replica; rewritten at every start. Do not edit.', ''];
  lines.push('[model]', `path = ${tomlString(model.gguf)}`, `vision = ${n.vision}`, '');
  lines.push('[engine]');
  // CUDA_VISIBLE_DEVICES holds the one GPU the pool gave this replica, so inside the process it is device 0.
  lines.push('device = 0');
  lines.push(`max_context = ${maxRequestCtx(model)}`);
  lines.push(`max_concurrency = ${model.parallel}`);
  lines.push(`kv_dtype = ${tomlString(n.kv_dtype)}`);
  lines.push(`linear_state_dtype = ${tomlString(n.linear_state_dtype)}`);
  lines.push(`ple_placement = ${tomlString(n.ple_placement)}`);
  lines.push(`context_capacity = ${n.context_capacity_mb === undefined ? '"auto"' : mib(n.context_capacity_mb)}`);
  lines.push(`memory_headroom = ${mib(n.memory_headroom_mb)}`);
  if (n.prefill_chunk !== undefined) lines.push(`prefill_chunk = ${n.prefill_chunk}`);
  lines.push(`cuda_graph = ${n.cuda_graph}`);
  // Moon-Pie's queue only sends a request when a slot is free, so NInfer's own wait list stays short; the timeout covers
  // a request that arrives while a paused chat is being resumed.
  lines.push('pending_timeout = "600s"', '');
  lines.push('[context_cache]', 'prefix_reuse = true', `host_capacity = ${mib(n.host_cache_mb)}`, '');
  if (n.spec !== undefined || n.draft_tokens !== undefined || n.proposal_head !== undefined || n.lookup_ngram !== undefined) {
    lines.push('[speculative]');
    if (n.spec !== undefined) lines.push(`backend = ${tomlString(n.spec)}`);
    if (n.draft_tokens !== undefined && n.spec !== undefined && n.spec !== 'none') lines.push(`draft_tokens = ${n.draft_tokens}`);
    if (n.proposal_head !== undefined && n.spec !== undefined && n.spec !== 'none') lines.push(`proposal_head = ${tomlString(n.proposal_head)}`);
    if (n.lookup_ngram !== undefined) {
      lines.push(`lookup_ngram = ${n.lookup_ngram}`);
      if (n.lookup_draft_tokens !== undefined) lines.push(`lookup_draft_tokens = ${n.lookup_draft_tokens}`);
    }
    lines.push('');
  }
  if (n.preserve_thinking !== undefined) lines.push('[generation]', `preserve_thinking = ${n.preserve_thinking}`, '');
  lines.push('[server]');
  lines.push('host = "127.0.0.1"');
  lines.push(`port = ${options.port}`);
  lines.push(`model_id = ${tomlString(model.id)}`);
  lines.push(`api_key = ${tomlString(options.apiKey)}`);
  lines.push('cors = false', '');
  lines.push('[logging]', 'level = "info"', 'stats_interval = "30s"', '');
  return lines.join('\n');
}

/**
 * Write the replica's config file (mode 0600, in a 0700 folder under the data directory's `state/`) and return the
 * command that starts it.
 */
export function buildNinferCommand(
  model: ManagedLlmModel,
  options: { port: number; gpu: number; apiKey: string; defaultBinary: string; configDir: string; replicaId: string },
): LlamaCommand & { configFile: string } {
  mkdirSync(options.configDir, { recursive: true, mode: 0o700 });
  chmodSync(options.configDir, 0o700);
  const configFile = join(options.configDir, `${options.replicaId.replace(/[^A-Za-z0-9._-]/g, '-')}.toml`);
  writeFileSync(configFile, ninferToml(model, { port: options.port, apiKey: options.apiKey }), { mode: 0o600 });
  chmodSync(configFile, 0o600);
  return {
    cmd: model.binary ?? options.defaultBinary,
    args: ['--config', configFile, ...safeNinferExtraArgs(model.extra_args)],
    env: { CUDA_VISIBLE_DEVICES: String(options.gpu) },
    configFile,
  };
}
