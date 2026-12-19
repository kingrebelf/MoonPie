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

Moon-Pie checks how full the selected model's window is before answering a new message. When it reaches
**80%**, the chat first asks the model to summarise earlier messages. It sends the summary with the new
question and keeps the full transcript on screen. The check uses the server's last measured count plus
an estimate for new content. For a 1,048,576-token model the threshold is **838,861 tokens**. The reply
still has to fit in the remaining space.

- To summarise early, choose **Chat actions → Compact now** or click the context meter and select
  **Compact now**. The latest exchange stays in full. You need an earlier exchange to summarise.
  This sends one summary request. It leaves the draft alone and does not start a new answer.
- Open a summary divider to read the summary. **Undo compaction** in Chat actions or the context panel
  restores the previous context. You can undo several summaries in reverse order.
- **Sampling → Auto-compact at 80%** switches automatic summaries on or off in this browser. An older
  Off preference stays off. Old positive thresholds now follow the selected window. When the window
  is unknown, only manual compaction is available. Manual compaction also works with automatic off.
- The next summary includes any previous summary. The context meter counts only the active summary and
  later messages. Original messages remain in [chat history](CHAT-HISTORY.md).
- Stopping a manual summary or getting an incomplete result leaves the chat unchanged. If an automatic
  summary fails, Moon-Pie tries the answer with the existing context.

Agent sessions have separate compaction settings.
