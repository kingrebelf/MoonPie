import { templateHasTools } from './gguf.js';
import type { HubClient } from './hub.js';

/**
 * A known-good ChatML template with tool calling (the Qwen2.5 / Hermes `<tool_call>` format, which llama.cpp's
 * `--jinja` tool-call parser recognises). Used when a GGUF ships a template without tools and no better one is known.
 */
export const CHATML_TOOLS_TEMPLATE = `{%- if tools %}
    {{- '<|im_start|>system\\n' }}
    {%- if messages[0]['role'] == 'system' %}
        {{- messages[0]['content'] }}
    {%- else %}
        {{- 'You are a helpful assistant.' }}
    {%- endif %}
    {{- "\\n\\n# Tools\\n\\nYou may call one or more functions to assist with the user query.\\n\\nYou are provided with function signatures within <tools></tools> XML tags:\\n<tools>" }}
    {%- for tool in tools %}
        {{- "\\n" }}
        {{- tool | tojson }}
    {%- endfor %}
    {{- "\\n</tools>\\n\\nFor each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:\\n<tool_call>\\n{\\"name\\": <function-name>, \\"arguments\\": <args-json-object>}\\n</tool_call><|im_end|>\\n" }}
{%- else %}
    {%- if messages[0]['role'] == 'system' %}
        {{- '<|im_start|>system\\n' + messages[0]['content'] + '<|im_end|>\\n' }}
    {%- endif %}
{%- endif %}
{%- for message in messages %}
    {%- if (message.role == "user") or (message.role == "system" and not loop.first) or (message.role == "assistant" and not message.tool_calls) %}
        {{- '<|im_start|>' + message.role + '\\n' + message.content + '<|im_end|>' + '\\n' }}
    {%- elif message.role == "assistant" %}
        {{- '<|im_start|>' + message.role }}
        {%- if message.content %}
            {{- '\\n' + message.content }}
        {%- endif %}
        {%- for tool_call in message.tool_calls %}
            {%- if tool_call.function is defined %}
                {%- set tool_call = tool_call.function %}
            {%- endif %}
            {{- '\\n<tool_call>\\n{"name": "' }}
            {{- tool_call.name }}
            {{- '", "arguments": ' }}
            {{- tool_call.arguments | tojson }}
            {{- '}\\n</tool_call>' }}
        {%- endfor %}
        {{- '<|im_end|>\\n' }}
    {%- elif message.role == "tool" %}
        {%- if (loop.index0 == 0) or (messages[loop.index0 - 1].role != "tool") %}
            {{- '<|im_start|>user' }}
        {%- endif %}
        {{- '\\n<tool_response>\\n' }}
        {{- message.content }}
        {{- '\\n</tool_response>' }}
        {%- if loop.last or (messages[loop.index0 + 1].role != "tool") %}
            {{- '<|im_end|>\\n' }}
        {%- endif %}
    {%- endif %}
{%- endfor %}
{%- if add_generation_prompt %}
    {{- '<|im_start|>assistant\\n' }}
{%- endif %}
`;

/** The template of a repository on the hub that can render tools, or null: GGUF metadata, `chat_template.jinja`, `tokenizer_config.json`. */
export async function toolTemplateFrom(hub: HubClient, repo: string): Promise<string | null> {
  const { value } = await hub.repo(repo);
  const revision = value.sha ?? 'main';
  const fromGguf = value.gguf?.chat_template;
  if (typeof fromGguf === 'string' && templateHasTools(fromGguf)) return fromGguf;
  const jinja = await hub.rawFile(repo, revision, 'chat_template.jinja').catch(() => null);
  if (jinja && templateHasTools(jinja)) return jinja;
  const config = await hub.rawFile(repo, revision, 'tokenizer_config.json').catch(() => null);
  if (config) {
    try {
      const parsed = JSON.parse(config) as { chat_template?: unknown };
      const template = parsed.chat_template;
      if (typeof template === 'string' && templateHasTools(template)) return template;
      if (Array.isArray(template)) {
        const named = template as { name?: string; template?: string }[];
        const pick = named.find((t) => t.name === 'tool_use') ?? named.find((t) => t.name === 'default');
        if (pick?.template && templateHasTools(pick.template)) return pick.template;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** Does a model's `extra_args` already name a template file? */
export function templateFileOf(extraArgs: readonly string[]): string | null {
  const at = extraArgs.indexOf('--chat-template-file');
  return at >= 0 ? (extraArgs[at + 1] ?? null) : null;
}

/** `extra_args` with the template file set (replacing any earlier one). */
export function withTemplateFile(extraArgs: readonly string[], file: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    if (extraArgs[i] === '--chat-template-file' || extraArgs[i] === '--chat-template') {
      i += 1;
      continue;
    }
    out.push(extraArgs[i] as string);
  }
  return [...out, '--chat-template-file', file];
}
