# Frontier CLIs: Claude Code, Codex and Antigravity inside Moon-Pie

Use your own Claude, ChatGPT and Google subscriptions from Moon-Pie. The official command-line programs run on the
server: Claude Code (`claude`), Codex (`codex`) and the Antigravity CLI (`agy`). Each one works in its own harness
with its own tools, sandbox and saved sessions. Moon-Pie streams what it does, passes its approval questions to you,
and lets it hand work to your local agents and take work from them.

Web UI: **CLIs** in the sidebar. Settings: [CONFIGURATION.md](CONFIGURATION.md#frontier). Shapes:
`packages/shared/src/frontier.ts`. Server module: `apps/server/src/frontier/`. Drivers:
`packages/harness/src/frontier/`.

## Why CLIs and not APIs

Sign-in goes through each CLI, so the work draws on your subscription, not on a paid API key. Moon-Pie only uses
the ways of embedding each CLI that its maker offers, as of December 2026:

| CLI | How Moon-Pie drives it | Terms |
| --- | --- | --- |
| Claude Code | `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio` (the interface of the Agent SDK) | Anthropic says `claude -p` and the Agent SDK on a Pro/Max plan draw on the plan's limits. |
| Codex | `codex app-server` (JSON-RPC over stdio) | OpenAI's interface for embedding Codex. ChatGPT sign-in is supported. |
| Antigravity | `agy acp` (Agent Client Protocol), or the `antigravity-acp` program | Google allows single-user interactive use on a personal plan. Background or worker use there risks suspension. |

So **Gemini on a personal Google sign-in only answers when you are driving it**: in chat, Live, a meeting or its
terminal. As a sub-agent of another agent, or in a scheduled, fleet or webhook run, it refuses. To allow those, the
owner signs Antigravity in with an AI Studio key (or Gemini Enterprise) and sets `frontier.gemini.unattended` to
`allow`. Gemini CLI itself stopped serving consumer plans in June 2026, which is why Moon-Pie uses Antigravity.

## Setting up

1. Install the CLIs on the server, as the user Moon-Pie runs as:
   - Claude Code: `curl -fsSL https://claude.ai/install.sh | bash` (the native installer), or
     `npm install -g @anthropic-ai/claude-code`.
   - Codex: `npm install -g @openai/codex`.
   - Antigravity: the `agy` CLI, from [antigravity.google/docs/cli/install](https://antigravity.google/docs/cli/install).

   Moon-Pie finds them on `PATH` and in `~/.local/bin`, `~/.npm-global/bin` and similar folders. A full path goes in
   `frontier.<cli>.binary`.
2. Open **CLIs** and press **Sign in** on each card. A terminal opens below the cards with the CLI's own sign-in:
   `claude auth login --claudeai`, `codex login --device-auth` or `agy login --no-browser`. Each prints a link: open it
   on any device, sign in with your subscription, and paste the code it shows back into the terminal (Codex instead
   shows a code to type on its page). Until a CLI is signed in, the page shows these steps, and a chat or agent run with
   it stops at once and says to sign in.
3. Pick **Claude Code**, **Codex** or **Antigravity** as the model anywhere a model is chosen. The chat model picker
   lists each CLI under its own heading: its plain entry (the CLI's default model), then its own models. Claude Code
   offers Fable 5.2, Opus 5.5, Sonnet 5.5 and Haiku 5.5 (its aliases `fable`, `opus`, `sonnet`, `haiku`, which follow
   the newest of each line; all run with a 1M-token window on a Claude plan, per Claude Code's model docs in Dec 2026); Codex offers what its model list shows
   your account, with each model's context window (read from its own cache once it has run); Antigravity offers what `agy models` lists once signed in.
   `frontier.<cli>.models` adds names of your own.

**Every Moon-Pie account signs in for itself.** Each account gets its own home folder for the CLIs under
`<data>/frontier/accounts/<account>/home`. Their sign-ins, settings and saved sessions live there
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `HOME` point at it), so one person's Claude plan is never used for another
person's chat. API-key variables of the service (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and others) are not passed on,
so a CLI uses its subscription sign-in.

By default only admins may use the CLIs (`frontier.allow: admins`), because they run commands on the server as the
Moon-Pie service user. Each command still goes through the CLI's own approvals and sandbox. `everyone` lets every
account with the `llm` scope use them, each on its own sign-in.

## Where they show up

- **Chat** (web and desktop): the CLIs are models in `/v1/models` (`claude-code`, `codex`, `antigravity`, plus
  `<id>:<model>` entries from `frontier.<cli>.models`, such as `claude-code:opus`). A conversation keeps one CLI
  session. Clients can send `X-MoonPie-Conversation: <id>`; otherwise the opening messages identify it. The answer
  streams as text. The CLI's thinking, its tool calls (`▸ Run: npm test`) and its approval questions stream as
  reasoning. Pictures it makes come back as links.
- **Agents**: an agent session whose model is a CLI hands each message to that CLI, which works in its own harness.
- **Live and meetings**: pick a CLI as the voice or worker model, or as a meeting member. It is slower to answer than a
  local model, so a CLI usually works better as the Live worker than as the voice.
- **Image Studio**: **ChatGPT Image** (through Codex) and **Nano Banana** (through Antigravity) appear as models when
  those CLIs are installed and signed in. They can start from reference pictures. Results show under the form, where
  you can download them or use them as references. They do not run on the GPUs and do not become studio jobs. API:
  `POST /v1/frontier/images`.
- **Any OpenAI client** with a Moon-Pie key works the same way. Requests count as "a person driving" unless they send
  `X-MoonPie-Attended: false`.

## Approvals

When a CLI asks before it acts, such as running a command, editing a file or fetching a URL, the question waits in
Moon-Pie. In the web UI a tray appears in the corner of every page, and **CLIs → Waiting for you** lists them. The
desktop app shows the same tray. You can answer **Allow**, **Always allow** (the CLI's own rule for the rest of its
session), or **Deny** with an optional note that goes back to the CLI. An unanswered question is declined after
`frontier.approval_timeout_minutes`.

What a chat's CLI may do without asking is set by `frontier.<cli>.chat_approvals`:

| Value | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| `ask` (default) | `--permission-mode default` | `untrusted` + `workspace-write` | asks per its own rules |
| `edits` | `acceptEdits` | `on-request` + `workspace-write` | allows edits |
| `plan` | `plan` | `on-request` + `read-only` | read-only |
| `bypass` | `bypassPermissions` | `never` + `danger-full-access` | allows everything |

API: `GET /v1/frontier/approvals?since=<version>&wait=25` (long-poll), `POST /v1/frontier/approvals/{id}` with
`{ "decision": "allow_once" | "allow_always" | "deny", "feedback"? }`.

## Terminals: taking over by hand

Each CLI card has **Open terminal**, which shows the CLI's own screen in a fresh folder. Each session has **Open in
terminal**, which resumes that exact session in the real CLI (`claude --resume`, `codex resume`, `agy --resume`). Use
it to look around, fix something or change a setting by hand. While a session is open in a terminal, Moon-Pie leaves
it alone. Close the terminal and the next message carries on from what you did. The terminal is a real pseudo-terminal
on the server (a small Python bridge, `python3` needed). Its WebSocket is `/api/frontier/terminals/{id}/ws`. Turn
terminals off with `frontier.terminal: false`.

## Sub-agents, both ways

- **Local agents call the CLIs.** Server agent sessions have `ask_frontier_agent`: "ask Claude to review this" hands
  Claude Code a task, waits for its answer and can continue the same session. The CLI's approvals come to you as
  above. Gemini refuses this on a personal plan.
- **The CLIs call local agents.** With `frontier.attach_mcp` on (the default), each CLI gets Moon-Pie's MCP server
  ([MCP.md](MCP.md)) through a key Moon-Pie makes for the account, named "Frontier CLIs" (no admin scope). Tools:
  `run_local_agent` starts a full local agent in a project, by default "Frontier hand-offs", and returns its answer;
  `chat` asks a local model; `generate_*` uses the studios; `ask_frontier_agent` asks another CLI. Each CLI is told
  about these tools when it starts, so "have a local agent do the tests" or "ask Codex" just works.
- API: `POST /v1/frontier/run` `{ agent: "claude" | "codex" | "gemini" | "<model id>", task, session?, mode? }`.

## On your own PC (desktop app)

The desktop app also runs the CLIs **installed on your own PC**, signed in as you normally are there. Each one shows
in the model picker as **Claude Code (this PC)**, **Codex (this PC)** or **Antigravity (this PC)**, with the ids
`pc:claude-code`, `pc:codex` and `pc:antigravity`, plus `pc:claude-code:<model>` for a model of its own. This way
everyone who uses the app can bring their own subscription, and the server does not need the CLIs at all.

- Pick one as the model of an ordinary session on a local folder. The CLI works in that folder.
- Its approvals come to the app's own approvals inbox, like any agent's.
- When the app has a server, the CLI also gets the server's MCP tools (run_local_agent, chat, the studios) through the
  app's own key.
- Not available for orchestrator sessions, swarms or remote folders. Antigravity does not run in scheduled tasks.
- File undo comes from the CLI itself. Moon-Pie's "Revert this turn" does not cover these sessions.

## Sessions and processes

Every chat, agent, Live call, sub-agent task and picture request has a CLI session, listed on the CLIs page. Its
process closes after `frontier.idle_minutes` without use. The conversation carries on next time from the CLI's own
saved session. One account runs at most `frontier.max_processes` CLI processes. Moon-Pie keeps its list of
sessions for 14 days after last use. The CLI keeps its own transcripts in the account's CLI home.

## Limits

- What a CLI can do depends on its plan's limits. When a limit is reached, the CLI's own message comes back as the
  answer.
- Claude Code has no picture generator, so it is not offered in Image Studio.
- Moon-Pie does not read or copy any CLI's credentials. It only checks that Claude Code's credentials file exists,
  asks `codex login status`, or asks `agy login --status`.
