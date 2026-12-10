# Long answers and long chats

Two settings keep long work in the web chat from stopping halfway: the default reply length on the server, and
automatic compaction in the chat page.

## Reply length

A request that sets no `max_tokens` (the web chat sends none unless you fill in **Sampling → Max tokens**) gets
`settings.llm.default_max_tokens`, **98,304 tokens (96k)** unless changed. Before this setting, NInfer stopped every
such answer at its own default of 8,192 tokens and the chat showed **hit the token limit**. Thinking counts toward
the limit. The answer also stops when the model's context is full, whatever the limit.

- Change it under **Settings → Models** ("Default reply length"). It takes effect at once, without restarting models.
  0 leaves it to the engine.
- A client that sends its own limit keeps it: `max_tokens` or `max_completion_tokens` on chat and completions,
  `max_output_tokens` on `/v1/responses`, `max_tokens` on `/v1/messages`.
- The code is `applyDefaultMaxTokens` in `apps/server/src/llm/dialects.ts`.

## Automatic compaction in the web chat

The web chat sends the whole conversation with every message. When a chat fills **128k tokens** of the model's
context (the server's count of the last answer, plus the new message), the chat page first asks the model to
summarise everything before the new message, then sends the summary (in the system message) and the new message
only. The answer streams right after; while the summary is written the answer card says "Summarising older messages
to make room…".

- The older messages stay on screen. A line above the new message says how many were summarised; click it to read
  the summary. Every later answer uses the summary too, and the next compaction folds the summary in.
- The point is **Sampling → Limits and prompt → Compact at** (Off, or 8k to 1M), kept in this browser. It is never
  more than three quarters of the model's context, so a 64k model compacts at 48k.
- The context meter marks the point and, after a compaction, counts only the summary and what follows it.
- With 96k replies and compaction at 128k, a 256k context has room for both.
- For the 1M-context Qwen 4 ([NINFER.md](NINFER.md#one-chat-of-a-million-tokens)), raise it or turn it Off, or the chat
  compacts at 128k and never uses the rest.
- If the summary fails, the answer goes ahead with the whole chat.
- The summary is stored with the chat (`summary` on the message it precedes), so it follows the chat to other
  browsers through [chat history](CHAT-HISTORY.md). The code is `compactIfFull` in `apps/web/src/pages/chat/lib/engine.ts`.

Agent sessions compact on their own, with their own settings; this page is about the chat page only.
