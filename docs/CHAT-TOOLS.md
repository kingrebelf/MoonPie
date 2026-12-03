# Tools in the web chat

The chat page of the web app can let the model search the web, read pages and make media (images, songs, 3D and so
on). The server does not run tools for `POST /v1/chat/completions`; the browser does. It offers the tools to the
model, runs what the model asks for through the server's own routes (`/v1/tools/web-search`, `/v1/tools/web-fetch`
and the generator routes), hands the results back and asks the model again. The code is in
`apps/web/src/pages/chat/lib/` (`tools.ts`, `tool-repair.ts`, `engine.ts`).

## Tool steps per answer

One answer may call tools up to **8 times** by default. After the last step the model is asked once more with tools
switched off, so there is always a written answer.

You can change the number in the chat page under **Sampling → Tools → Tool steps per answer** (1 to 24). The
setting is kept in this browser with the other sampling settings. More steps let the model dig deeper (search, read
three pages, search again); fewer steps answer sooner.

## Broken tool calls are fixed

Local models often get tool calls slightly wrong. The chat now uses the same repair code as the agent harness
(`@moonpie/harness/json-repair` and `@moonpie/harness/toolcall-text`), so these are fixed before the tool runs:

| What the model did | What happens |
|---|---|
| Arguments that are almost JSON: single quotes, trailing commas, unquoted keys, a code fence, words around the JSON, JSON inside a string | Repaired and run. The tool card shows a small **Fixed** badge |
| A near-miss key or value: `Query` for `query`, `"3"` for a number, `"yes"` for true, `Line Art` for `line_art` | Mapped to the right key or value and run (**Fixed**) |
| A near-miss tool name: `functions.web_search`, `Web-Search` | Matched to the real tool and run (**Fixed name**) |
| The call written as text, `<tool_call>{"name": …, "arguments": …}</tool_call>` or `<function=web_search><parameter=query>…</parameter></function>`, instead of a real tool call | Picked up and run; the markup is kept out of the answer (**From text**). Only when the model made no real call in that step |
| An inline `<think>…</think>` block in the answer while tools are on | Moved into the thinking block |

Calls are always sent back to the server as valid JSON, so a chat template that parses the history never sees the
broken original.

## When a call cannot be fixed

The call is not run. The model gets a tool result that says exactly what to correct, for example:

```
Invalid arguments for tool "web_fetch": the JSON was cut off before it ended (a closing quote or bracket is
missing). Send the complete arguments. Call web_fetch again with the arguments as one JSON object, for example
{"url":"…"}. Expected: {"url": string}.
```

The same happens for a missing required field, a value of the wrong type, arguments that are not an object, and a
tool that does not exist (the model is given the list of real tool names). The tool card shows a short line saying
the model was asked to fix its call.

A step in which **every** call was broken does not count against the tool steps: the model gets up to **2** such free
retries per answer, so one bad call does not use up a short limit.

## Testing

`apps/web/test/chat/tool-repair.test.ts` and `apps/web/test/chat/engine-toolrepair.test.ts` cover the repair, the
messages, the free retries and the setting with a fake model; no server or model is needed.
