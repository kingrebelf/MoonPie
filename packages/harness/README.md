# @moonpie/harness

A self-contained agent engine for OpenAI-compatible chat-completions endpoints
with tool calling. It runs the loop (stream the model, run the tools it asks
for, feed the results back), and brings its own tools, permission system,
memory, skills, MCP client, session storage and a pool for running many agents
at once.

It is a plain Node library: no Electron, browser or UI code. Everything it does
is reported through one typed, JSON-serialisable event stream, and everything
can be cancelled with an `AbortSignal`. It is built for local models served by
llama.cpp (`llama-server`), which are less reliable at tool calling than
frontier models, so it validates and repairs tool calls and tells the model
exactly what to fix.

- Node 22.5 or newer, ESM only, TypeScript declarations included
- Runtime dependencies: `ssh2`, `zod`, `eventsource-parser`,
  `@modelcontextprotocol/sdk`, `fast-glob`, `picomatch`, `diff`
- ripgrep is used for `grep` when `rg` is on the PATH; otherwise a JavaScript
  fallback is used

```
npm run build       # tsc -> dist/
npm run typecheck
npm test            # vitest
```

## Contents

1. [Quick start](#quick-start)
2. [Agent](#agent)
3. [Events](#events)
4. [Hooks](#hooks) and [Permissions](#permissions)
5. [Environments](#environments)
6. [Remote workspace protocol](#remote-workspace-protocol)
7. [Tools](#tools)
8. [Memory and project instructions](#memory-and-project-instructions)
9. [Skills](#skills)
10. [MCP](#mcp)
11. [Sessions](#sessions)
12. [AgentPool: many agents at once](#agentpool-many-agents-at-once)
13. [LLM client](#llm-client)
14. [CLI](#cli)
15. [Embedding guide](#embedding-guide)
16. [Limitations](#limitations)

## Quick start

```ts
import { Agent, LocalEnvironment } from '@moonpie/harness';

const agent = new Agent({
  llm: { baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen', apiKey: process.env.MOONPIE_API_KEY },
  env: new LocalEnvironment({ cwd: '/path/to/project' }),
  permissionMode: 'auto',
  contextWindow: 32768,
  dataDir: '/home/me/.moonpie', // global memory, skills, saved permissions
  onPermissionRequest: async (req) => {
    // Show req.summary / req.reason in your UI and return the user's answer.
    return { decision: 'allow_once' };
  },
});

agent.on((event) => {
  if (event.type === 'text_delta') process.stdout.write(event.text);
});

const result = await agent.run('Add a --verbose flag to the CLI and run the tests.');
console.log(result.status, result.usage);
```

## Agent

`new Agent(config)` creates one agent with its own transcript.

| Config field | Meaning |
| --- | --- |
| `llm` | An `LlmClient`, or its config (`baseUrl`, `model`, `apiKey`, sampling fields). Share one client between agents to share its concurrency limit. |
| `env` | The `Environment` tools run in. |
| `workspaceRoot` | Directory the agent may work in freely. Default `env.cwd`. |
| `dataDir` | Harness data directory on this machine: `memory/`, `skills/`, `permissions.json`. |
| `permissionMode` | `plan`, `ask` (default), `auto` or `bypass`. |
| `plan` | Plan mode options: `maxMode` (highest mode an approved plan may switch to) and `approval: false` for unattended runs. See [docs/PLAN-MODE.md](../../docs/PLAN-MODE.md). |
| `permissions` | A shared `PermissionEngine`, or options for one (`rules`, `protectedPaths`, ...). |
| `tools`, `extraTools`, `disabledTools` | Tool registry (the agent works on its own copy), extra tools, names to disable. |
| `systemPrompt`, `appendSystemPrompt` | Replace the identity paragraph / append text. |
| `maxTurns` | Assistant turns per `run`. 0 or unset: no limit (default). |
| `contextWindow` | Model context size in tokens. Default 32768. Set this correctly. |
| `compaction` | `{ enabled, threshold (0.75), keepRecentFraction (0.3), keepRecentMessages (8), maxOldToolResultChars (1500) }`. |
| `maxToolOutputChars` | Cap on any tool result. Default: about a fifth of the window, at most 24,000 characters. |
| `memory`, `skills`, `skillDirs` | A store/registry, `false` to disable, or extra host skill directories. |
| `mcp` | An `McpManager`; its tools are attached to the agent. |
| `computer`, `computerOptions` | A `ComputerController`; enables the `computer` tool. |
| `webSearch`, `serverBaseUrl`, `serverApiKey`, `webFetch` | Search provider (or the Moon-Pie server to call), and `web_fetch` policy. |
| `session`, `autoTitle` | Persist to a `SessionHandle`; ask the model for a title after the first run. |
| `initialMessages`, `initialTodos` | Start from an existing transcript (resume). |
| `onEvent`, `onPermissionRequest`, `onAskUser` | Event listener and interaction callbacks. |
| `interactionTimeoutMs` | How long an approval or question answered by id may wait. Then the approval is denied and the question cancelled, and the run carries on. Default: no limit. `DEFAULT_INTERACTION_TIMEOUT_MS` is 1 hour, like the server. |
| `subagents` | `{ maxDepth (2), maxTurns, concurrency (4) }`. |
| `loopDetection` | `{ nudgeAfter (2), abortAfter (6) }` for identical repeated calls. |
| `toolConcurrency` | Read-only calls run at once. Default 8. |
| `auxiliaryRequestBody` | Extra request fields for summary/title calls (for example to switch off thinking). |

Methods:

- `run(input, { signal })` runs until the model stops calling tools, `maxTurns`
  is reached, a fatal error occurs or the run is aborted. `input` is a string or
  `{ text, images: [{ mimeType, data } | { path }] }`. It resolves with
  `{ status: 'completed' | 'max_turns' | 'aborted' | 'error', finalText, turns, usage, error? }`
  and does not throw for model or tool failures.
- `steer(text)` queues a user message. During a run it is delivered before the
  next model request; if it arrives while the final answer is streaming, the
  run continues with it.
- `abort(reason)` stops the run. Mid-stream, the partial text is kept as an
  assistant message marked `interrupted` and half-streamed tool calls are
  discarded. Mid-tool, the running command is killed and every tool call still
  receives a result, so the transcript always satisfies the chat API's
  call/result pairing.
- `resolvePermission(requestId, response)` and `resolveAskUser(requestId, response)`
  answer pending requests when you did not pass callbacks.
- `setPermissionMode(mode)`, `compact()`, `getMessages()`, `getTodos()`,
  `getUsage()` (this agent), `getTotalUsage()` (including sub-agents),
  `estimateContextTokens()`, `idle()` (wait for session writes and title
  generation), `dispose()`.
- `agent.tools` is the agent's registry; `agent.permissions` its engine (after
  `await agent.ready()`).

### What the loop does

1. Assembles the system prompt: identity, working rules, tool guidance for the
   tools that are enabled, environment facts (cwd, OS, shell, home, date,
   model), permission mode, project instructions, the memory index and the
   list of skills.
2. Streams the assistant message. Text and thinking are emitted as deltas.
3. Collects tool calls. Each one is resolved against the registry (wrong case
   and `-`/`_` differences are tolerated), its arguments are repaired and
   validated, and it passes the permission gate.
4. Runs the calls. Consecutive read-only calls run in parallel; anything else
   runs alone, in order. Results are appended in call order.
5. Repeats until there are no tool calls.

Defences against weak tool calling:

- Arguments are parsed leniently: code fences, single quotes, unquoted keys,
  trailing commas, Python literals, raw newlines, raw backslashes, comments,
  double-encoded JSON and input cut off mid-value are all repaired.
- Near-miss values are coerced to the schema (numeric strings, `"true"`,
  JSON-encoded arrays, wrong-case enum values, `null` for optional fields) and
  common wrong key names are mapped (`file_path` to `path`, `cmd` to `command`).
- A call that still fails validation is not executed. The model gets a precise
  message naming each bad field and the expected argument shape.
- Tool calls written as text (`<tool_call>{...}</tool_call>` and the
  `<function=name><parameter=...>` form) are executed, and the markup is hidden
  from the visible text stream. Inline `<think>` blocks are routed to thinking.
- Arguments cut off by the output limit (`finish_reason: "length"`) are not
  executed; the model is told to send a smaller call.
- An unknown tool name gets the list of available tools and the closest match.
- Identical calls repeated turn after turn get a corrective note; a failing or
  denied call repeated `abortAfter` times ends the run with code `tool_loop`.
- Empty responses are nudged twice, then the run fails with `empty_response`.
- The transcript only ever stores normalised JSON arguments, so a server that
  parses the history never sees the malformed original.

The two parsers behind this have no Node dependencies and are exported on their
own subpaths, so a browser bundle can use them without pulling in the rest of
the harness:

```ts
import { parseLenientJson, parseToolArguments } from '@moonpie/harness/json-repair';
import { extractTextToolCalls, StreamTagFilter } from '@moonpie/harness/toolcall-text';
```

The web chat uses them for its own tool loop (see
[docs/CHAT-TOOLS.md](../../docs/CHAT-TOOLS.md)). Keep these two files free of
Node built-ins and of other harness imports; `test/browser-subpaths.test.ts`
checks it.

### Context management

The agent tracks context size from the server's reported usage plus an estimate
for messages added since. When the next request would exceed
`threshold * contextWindow`:

1. Tool results older than the last `keepRecentMessages` messages are shortened
   to `maxOldToolResultChars` (head and tail kept) and their images dropped. A
   single recent result is also capped at about a quarter of the window.
2. If that is not enough, everything except the most recent messages is
   replaced by a summary written by the model, followed by the current task
   list. The cut never separates a tool call from its results. If the model
   cannot produce a summary, a mechanical one (user requests, tool calls, last
   assistant text, any earlier summary) is used instead.

A `context_overflow` error from the server triggers the same procedure with a
smaller budget and one retry. `context_compacted` is emitted either way
(`removedMessages` is 0 when only results were shortened).

## Events

`HarnessEvent` is a discriminated union on `type`. Every event also carries:

| Field | Meaning |
| --- | --- |
| `id` | Unique event id |
| `seq` | Per-agent sequence number, starting at 1, without gaps |
| `ts` | Milliseconds since epoch |
| `agentId` | Agent that produced the event |
| `parentAgentId` | Set on events from sub-agents |
| `rootAgentId` | Top-level agent of the tree |
| `sessionId` | Set when a session is attached |

Events are plain JSON: forward them over IPC or a WebSocket unchanged. Events
from sub-agents bubble up to the listeners of their ancestors.

| `type` | Payload |
| --- | --- |
| `status_changed` | `status`, `previous`, `detail?`. Status is `idle`, `thinking`, `streaming`, `running_tools`, `waiting_permission`, `waiting_user`, `compacting`, `done`, `error` or `aborted`. |
| `user_message` | `messageId`, `text`, `imageCount`, `steered` |
| `turn_started` | `turn` |
| `text_delta` | `messageId`, `text` |
| `thinking_delta` | `messageId`, `text` |
| `message_done` | `messageId`, `message` (the assistant message), `finishReason`, `interrupted` |
| `tool_call_started` | `toolCallId`, `name`, `args`, `summary`, `risk` |
| `tool_call_progress` | `toolCallId`, `stream` (`stdout`, `stderr`, `info`), `chunk` |
| `tool_call_finished` | `toolCallId`, `name`, `ok`, `output`, `imageCount`, `durationMs`, `outcome` (`ok`, `error`, `denied`, `invalid_args`, `unknown_tool`, `aborted`), `meta?` (for example `diff` for edits, `exitCode` for bash) |
| `permission_requested` | `requestId`, `toolCallId`, `tool`, `risk`, `summary`, `reason`, `dangerous`, `suggestedRule`, `args` |
| `permission_resolved` | `requestId`, `toolCallId`, `decision`, `scope?`, `rule?`, `feedback?`, `timedOut?` |
| `permission_reviewed` | `toolCallId`, `tool`, `summary`, `decision` (`allow`, `ask`), `reason`, `model`, `category?` (Auto mode's reviewer; see "Auto mode policy") |
| `ask_user` | `requestId`, `toolCallId`, `question`, `options`, `allowMultiple` |
| `ask_user_resolved` | `requestId`, `toolCallId`, `answer`, `cancelled`, `timedOut?` |
| `todo_updated` | `todos` |
| `usage` | `last`, `total`, `totalWithSubagents` (each `{ promptTokens, completionTokens, cachedTokens, totalTokens, requests }`), `contextTokens`, `contextWindow` |
| `queue_position` | `position`, `source` (`server` or `client`) |
| `llm_retry` | `attempt`, `delayMs`, `reason` |
| `context_compacted` | `reason` (`threshold`, `overflow`, `manual`), `beforeTokens`, `afterTokens`, `removedMessages`, `summary` |
| `subagent_started` | `subagentId`, `toolCallId`, `description`, `prompt`, `depth` |
| `subagent_finished` | `subagentId`, `toolCallId`, `ok`, `status`, `report`, `usage`, `durationMs` |
| `mcp_status` | `server`, `state` (`disabled`, `connecting`, `connected`, `reconnecting`, `failed`, `closed`), `toolCount`, `error?` |
| `permission_mode_changed` | `mode` |
| `session_title` | `title` |
| `hook_finished` | `hookEvent` (`pre_tool`, `post_tool`, `session_start`, `run_end`), `name`, `command`, `tool?`, `toolCallId?`, `exitCode`, `timedOut`, `blocked`, `skipped?` (the reason it did not run), `durationMs`, `output` |
| `error` | `message`, `code`, `fatal` |

`toolCallId` is the same id in `tool_call_started`, `tool_call_progress`,
`tool_call_finished`, permission events and the transcript's tool message.

## Hooks

`AgentConfig.hooks` takes user-configured commands that run around the agent's work (`HookSpec` from
`@moonpie/shared`, re-exported here): `session_start` (output added to the system prompt, once per agent),
`pre_tool` (exit code 2 or `{"decision":"block"}` stops the call), `post_tool` (notes appended to the tool result)
and `run_end` (a failure sends the model back to work, at most `maxHookContinuations` times, default 3). Each runs
through `env.exec` in the workspace root with `MOONPIE_*` environment variables, only while the `bash` tool is enabled
and never when the permission engine would deny the command. `HookRunner` can be used on its own. Hosts must load
hooks from their own settings, never from the workspace. The user guide is [docs/HOOKS.md](../../docs/HOOKS.md).

## Permissions

`PermissionEngine.check(query)` returns `allow`, `ask` or `deny` with a reason.
It is synchronous and has no side effects, so it can also be used to preview a
decision. Sub-agents share their parent's engine.

### Modes

| Mode | Behaviour |
| --- | --- |
| `plan` | Read-only. Reads, searches, read-only commands and network lookups behave as in `ask`; writes, other commands, computer control, memory writes and MCP tools that may change data are denied, even when an allow rule matches. The top-level agent gets the `exit_plan` tool; when the user approves the plan the mode switches to `auto` or `ask`. See [docs/PLAN-MODE.md](../../docs/PLAN-MODE.md). |
| `ask` | Reads inside the workspace are free. Every write, command, network or computer action needs approval. Read-only shell commands confined to the workspace (`ls`, `git status`, `grep`) are treated as reads; set `askModeAllowsReadOnlyCommands: false` to ask for those too. |
| `auto` | Also approves edits inside the workspace and commands the classifier rates `safe` or `workspace`. Asks for anything destructive, privileged, network-facing, outside the workspace, unknown, or on the danger list. `web_search` and `notify_me` are allowed; `web_fetch` asks (set `autoApproveWebFetch` / `autoApproveNotify` to change). `schedule_task` always asks (no "always allow" is suggested). |
| `bypass` | Never asks. Deny rules and, if enabled, the protected-path list still apply. |

Harness-internal tools (`todo_write`, `skill`, `agent`, `batch`, `ask_user`,
`memory`, `bash_output`, `kill_bash`) never ask unless a rule says so.

### Decision order

1. **Hard-deny list**, only when the host sets `protectedPaths`. It applies in
   every mode including `bypass`: writes to credentials (`~/.ssh`, `~/.aws`,
   `.env`, key files), dotfiles in the home directory, system directories, git
   hooks and the harness's own permission files; commands that write to those;
   and catastrophic commands (`rm -rf /`, `mkfs`, `dd` to a disk, fork bombs).
   `protectedPaths: ['migrations/**']` adds your own globs.
2. **Deny rules.**
3. **Bypass mode** allows everything that got this far.
4. **Ask rules.**
5. **Allow rules** (configured, persisted and session).
6. **Mode defaults** as in the table above.

So deny beats ask beats allow.

### Auto mode policy and reviewer

`autoPolicy` changes Auto mode's answer kind by kind (`'allow'` or `'ask'`); kinds left out keep the table above.
The kinds (`AUTO_CATEGORIES`) are the file tools' `read_outside`, `edit_workspace` and `write_outside`; the shell
classifier's tags `delete`, `delete_recursive`, `workspace_commands`, `run_outside`, `install`, `network`,
`remote_read` / `remote_exec` (`ssh host <command>`, read-only or not), `git_sync`, `git_push`, `git_branches`,
`containers`, `processes` and `unknown`; and `web_fetch`, `web_search`, `notify`, `mcp_write` and `computer`.

A command runs under the policy only when every finding in it is covered: `rm -rf dist && npm install` needs both
`delete_recursive` and `install`. Deletes are tagged only when every target is known and inside the workspace (never
the workspace root); force pushes, `sudo`, data sent to the network and the rest of the danger list stay untagged and
always ask; catastrophic commands and protected paths are still refused. Steps 1 to 5 above come first, so deny and
ask rules win over the policy.

`AgentConfig.permissionReviewer` adds a model that decides the calls that would still ask in Auto mode (verdicts with
`reviewable: true`, so never an ask rule, a protected path, `schedule_task` or a global-memory write). It sees the last
user request, the tool, its arguments and the engine's reason, and answers `allow` (the call runs) or `ask` (the usual
prompt follows, with the reviewer's reason added). Any failure, timeout or unclear answer is `ask`. Danger-list calls
are reviewed only with `includeDangerous: true`. Options: `strictness` (`cautious`, `balanced`, `relaxed`),
`instructions` (the user's own guidance), `timeoutMs` (45 s) and `llm` (another model; default the agent's own).

### Rules

Rules use `tool(pattern)`; a bare tool name matches every call of that tool.

| Example | Matches |
| --- | --- |
| `bash(npm test:*)` | Commands equal to or starting with `npm test` (word boundary) |
| `bash(npm run *)` | Wildcard match on the whole command |
| `edit(src/**)` | Paths under `src/` in the workspace |
| `write(/var/log/myapp/**)`, `read(~/notes/**)` | Absolute and home-relative globs |
| `web_fetch(domain:docs.example.com)` | That host and its subdomains |
| `computer(screenshot)` | One action of the `computer` tool |
| `mcp__github__*` | Every tool of one MCP server |

For shell commands the engine parses the command line. An **allow** rule covers
a compound command only if every part is either matched by a rule or is
read-only, and no redirect or substitution reaches outside the workspace:
`bash(npm test:*)` allows `npm test | tail -20` and `cd pkg && npm test`, but
not `npm test && rm -rf /`, `npm test > /etc/passwd` or
`npm test $(curl evil)`. Environment overrides such as `PATH=` or
`NODE_OPTIONS=` stop an allow rule from matching. **Deny** and **ask** rules
match if any part of the command matches, including parts inside `$(...)`,
subshells and `bash -c`.

### The shell classifier

`classifyCommand(command, pathContext)` rates a command line:

| Level | Meaning | Examples |
| --- | --- | --- |
| `safe` | Read-only inspection inside the workspace | `ls`, `cat a.txt`, `git diff`, `grep -rn x src \| head` |
| `workspace` | Builds, tests and file changes confined to the workspace | `npm test`, `python3 x.py`, `mkdir -p out`, `echo hi > out.txt`, `git commit` |
| `ask` | Unknown, network, installs, outside the workspace, plain deletes | `curl URL`, `npm install`, `git push`, `rm file`, `cat /etc/hosts`, unknown programs |
| `danger` | The danger list | `rm -rf`, `git push --force`, `git reset --hard`, `sudo`, `dd`, `shutdown`, `curl \| sh`, `chmod -R 777`, uploads with `curl -d @file` or `scp`, writes to dotfiles, reading `~/.ssh/id_rsa` |
| `catastrophic` | Would wreck the machine | `rm -rf /`, `rm -rf ~`, `mkfs`, `dd of=/dev/sda`, fork bomb |

It understands quoting, `;` `&&` `||` `|`, subshells, `$(...)`, backticks,
process substitution, redirections, env prefixes, heredocs, control-flow
keywords, wrappers (`sudo`, `env`, `timeout`, `xargs`, `nohup`, `find -exec`),
`bash -c "..."` (classified recursively) and `cd` (later relative paths are
judged against the new directory). Substitutions in an unquoted heredoc body
and inside `$((...))` are analysed like any other `$(...)`; `${!name}` and
`${name@P}` (which run code hidden in a variable) count as unparseable.
Options that make a "read-only" tool run a program or touch other files are
not `safe`: `sed` `e`/`w`/`r` and `-f`, `awk -f` and any awk option outside a
short allow-list, `tar --to-command`/`--checkpoint-action`/`-I`/`-F` (also in
list mode), `git grep -O`, `--ext-diff`, `--textconv`, `git -C`/`--git-dir`/
`--work-tree` other than the workspace root, `sort --compress-program`,
`less +cmd`, `man -P`, `env -S`, and prefixes such as `GIT_*=`, `LESS*=`,
`PS4=`, `TAR_OPTIONS=`, `MANPAGER=`. Writes such as `sort -oFILE`, `uniq IN
OUT`, `tree -o`, `xxd IN OUT` and `yq -i` are judged as writes. With
`protectedPaths` on, a file operand only known at run time (`cat $f`) asks.
`envReadsAsk` (on in the desktop app) makes `env`, `printenv`, `set`,
`export -p`, `declare -p` and `ps e` ask, since they print the environment into
the conversation. Anything it cannot parse is rated `ask`.
`classifyPowerShell` is a simpler, more conservative counterpart used when the
environment's shell is PowerShell.

This classifier is a convenience for reducing prompts, not a sandbox. A
determined command can do harm in ways it does not model. Use `ask` mode, or
run agents inside a container or VM, when the stakes are high.

### Approval flow

When the verdict is `ask`, the agent emits `permission_requested` and waits.
Answer with the `onPermissionRequest(request, { signal })` callback, or later
with `agent.resolvePermission(requestId, response)`:

```ts
type PermissionResponse = {
  decision: 'allow_once' | 'allow_always' | 'deny';
  scope?: 'session' | 'persistent'; // for allow_always; default session
  rule?: string;                    // override the suggested rule
  feedback?: string;                // for deny: returned to the model
};
```

`allow_always` adds `rule ?? request.suggestedRule`. Session rules live in the
engine; persistent rules are also written to the `PermissionStore`
(`FilePermissionStore` writes `<dataDir>/permissions.json`). No rule is
suggested for dangerous requests or compound commands. If neither a callback
nor a host answer arrives, the run waits until it is aborted, unless the agent
has an `interactionTimeoutMs`. Then, when the time is up, the approval is
denied with `timedOut: true` (also on the `permission_resolved` event, with
feedback such as "No answer within 1 hour."), and the model is told that nobody
answered and to finish without it. A question is cancelled the same way
(`ask_user_resolved` carries `timedOut: true`). Callbacks are not timed: a host
that passes `onPermissionRequest` decides how long to wait. The Moon-Pie
desktop app sets 1 hour (`DEFAULT_INTERACTION_TIMEOUT_MS`) for local scheduled
runs, so a schedule in ask mode cannot hang.

## Environments

Tools never touch the machine directly; they go through an `Environment`:

```ts
interface Environment {
  id: string; kind: 'local' | 'ssh' | 'remote'; cwd: string; path: PlatformPath;
  platform(): Promise<{ os, shell, home, arch?, hostname?, user? }>;
  resolve(path): string;
  exec(command, { cwd, env, timeoutMs, signal, onOutput, maxOutputChars }): Promise<{ exitCode, stdout, stderr, timedOut, aborted }>;
  spawnBackground(command, { cwd, env }): Promise<{ id, pid? }>;
  readBackground(id, { fromOffset }): Promise<{ status, exitCode, output, nextOffset, ... }>;
  killBackground(id): Promise<boolean>;
  listBackground(): Promise<BackgroundInfo[]>;
  readFile, writeFile, stat, readdir, mkdir, remove, realpath;
  glob(pattern, { cwd, limit, signal }); grep({ pattern, path, glob, ignoreCase, context, limit, signal });
  dispose(): Promise<void>;
}
```

### LocalEnvironment

`new LocalEnvironment({ cwd, shell?, env?, ripgrepPath? })`. Uses bash (or sh)
on Linux and macOS and PowerShell on Windows. Each command runs in its own
process group; timeouts and aborts kill the whole tree (`kill(-pgid)` on POSIX,
`taskkill /T /F` on Windows). A command that leaves a background child holding
its output pipes does not hang the call.

### SshEnvironment

```ts
const env = await SshEnvironment.connect({
  host: 'build.example.com', port: 22, username: 'dev',
  privateKeyPath: '~/.ssh/id_ed25519',  // or privateKey, password, agent: true
  jumpHost: { host: 'bastion.example.com', username: 'dev', agent: true },
  cwd: '/srv/app',
  knownHostsPath: '/home/me/.moonpie/known_hosts',
  onHostKey: async (info) => askUser(`Trust ${info.host} ${info.fingerprint}?`),
  onStateChange: (state) => console.log(state),
});
```

- Commands run through the remote shell (bash if present, else sh); files go
  over SFTP. Timeouts and aborts kill the remote process group.
- Host keys are checked against `~/.ssh/known_hosts` (plain, hashed, bracketed
  and wildcard entries) and `knownHostsPath`. An unknown key calls `onHostKey`
  with status `unknown`; returning true trusts it and appends it to
  `knownHostsPath`. A key that differs from the one on record is reported with
  status `changed`; trusting it lasts for that environment only and is never
  written. Without a callback, unknown and changed keys are rejected.
- Keepalives detect dead connections. After a drop the next operation
  reconnects (default 3 attempts with backoff). State changes are reported
  through `onStateChange`.
- At most `maxChannels` (default 6) commands share the connection at once.

### RemoteEnvironment

A client for the workspace protocol below.

```ts
const env = await RemoteEnvironment.connect({ baseUrl: 'https://server/api/workspaces/abc', token });
```

## Remote workspace protocol

Defined in `src/env/remote-protocol.ts` (version 1). A client sends one
request; the host answers with zero or more `output` frames (exec only) and
exactly one terminal frame.

```ts
type WorkspaceRequest =
  | { op: 'info' }
  | { op: 'exec'; command; cwd?; env?; timeoutMs?; maxOutputChars? }
  | { op: 'bg_spawn'; command; cwd?; env? } | { op: 'bg_read'; id; fromOffset? }
  | { op: 'bg_kill'; id } | { op: 'bg_list' }
  | { op: 'read_file'; path } | { op: 'write_file'; path; dataBase64 }
  | { op: 'stat'; path } | { op: 'readdir'; path }
  | { op: 'mkdir'; path; recursive? } | { op: 'remove'; path; recursive? }
  | { op: 'realpath'; path }
  | { op: 'glob'; pattern; cwd?; limit? }
  | { op: 'grep'; pattern; path?; glob?; ignoreCase?; context?; limit? };

type WorkspaceFrame =
  | { t: 'output'; stream: 'stdout' | 'stderr'; data: string }
  | { t: 'result'; value: unknown }
  | { t: 'error'; code: string; message: string };
```

**HTTP transport.** `POST <mount>/rpc` with the request as a JSON body and
`Authorization: Bearer <token>` if the host requires one. The response is
`200 application/x-ndjson`, one frame per line. Closing the connection cancels
a running exec. Transport failures use status codes 400, 401, 405 and 413.

**WebSocket transport.** Each message is JSON. Client to host:
`{ id, ...request }` or `{ id, op: 'cancel' }`. Host to client:
`{ id, ...frame }`. Many requests can be in flight on one socket. `bg_read` and
`bg_kill` have an `id` of their own (the background process); on a socket it is
sent as `target`, because `id` is the envelope's:
`{ id: 'rq_1', op: 'bg_read', target: 'bg_7' }`.

### Mounting the host

```ts
import http from 'node:http';
import { createWorkspaceHost } from '@moonpie/harness';

const host = createWorkspaceHost('/srv/workspaces/abc', {
  token: process.env.WORKSPACE_TOKEN,       // or (token) => boolean
  allowExec: true,
  wrapCommand: (cmd, cwd) => cmd,           // e.g. wrap in a container
});

http.createServer((req, res) => {
  if (req.url === '/api/workspaces/abc/rpc') return void host.httpHandler(req, res);
  res.writeHead(404).end();
}).listen(8080);

// With any WebSocket library:
wss.on('connection', (ws) => {
  const session = host.socketSession((msg) => ws.send(msg));
  ws.on('message', (data) => session.onMessage(String(data)));
  ws.on('close', () => session.close());
});

// Or call it directly, transport-free:
await host.handle({ op: 'read_file', path: 'README.md' });
```

File operations are confined to the root: `..` traversal, absolute paths
elsewhere, and symlinks that lead outside (at any depth, including dangling
links and files that do not exist yet) are rejected with code `EOUTSIDE`. A
symlink that points outside can still be removed, since that acts on the link.
The workspace root itself cannot be removed.

**Commands are not sandboxed.** Path confinement applies to file operations
only; a shell command can reach anything the server process user can. Run the
host as a restricted user or use `wrapCommand` to put commands in a container,
or set `allowExec: false`.
The desktop app's container workspaces do exactly this, in process: see
`apps/desktop/src/main/container-env.ts` and [DESKTOP.md](../../docs/DESKTOP.md#container-workspaces).

## Tools

Each tool has a zod schema (exported as JSON schema with `toolParameters`), a
`risk` (`read`, `write`, `exec`, `network`, `computer`) and a `summarize`
function used for permission prompts and logs.

| Tool | Risk | What it does |
| --- | --- | --- |
| `bash` | exec | Run a command (`timeout_ms`, default 120 s, max 600 s; values under 1000 are read as seconds) or start it with `run_in_background` |
| `bash_output` | read | New output of a background process, optionally waiting |
| `kill_bash` | exec | Stop a background process |
| `read` | read | Numbered lines with `offset`/`limit`; images are returned as image parts; binaries are refused |
| `write` | write | Create or overwrite a file |
| `edit` | write | Exact string replacement, must be unique unless `replace_all` |
| `multi_edit` | write | Several edits to one file, all or nothing |
| `glob` | read | Find files by pattern, newest first |
| `grep` | read | Regex search with `glob`, `ignore_case`, `context`, `output_mode` |
| `ls` | read | List a directory |
| `web_fetch` | network | GET a public page as Markdown, text or raw |
| `web_search` | network | Search through a pluggable provider |
| `todo_write` | read | Replace the task list (emits `todo_updated`) |
| `memory` | read/write | `list`, `search`, `read`, `write`, `update`, `delete` memories |
| `skill` | read | Load a skill's instructions |
| `agent` | read | Run one sub-agent and return its report |
| `batch` | read | Run several sub-agents in parallel and return all reports |
| `ask_user` | read | Ask the user a question with optional choices |
| `notify_me` | network | Message the owner on their linked chat apps through `config.notifier` (at most 10 per session, sub-agents included) |
| `schedule_task` | exec | Draft a scheduled task through `config.scheduler`; always asks unless bypass or an explicit allow rule |
| `computer` | read/computer | Screenshot, click, type, scroll, drag, key, wait, cursor position |
| `mcp__<server>__<tool>` | read/exec | Tools from MCP servers |

Tools that cannot work in the current configuration are not shown to the model:
`computer` without a controller, `web_search` without a provider, `memory` or
`skill` when disabled, `agent`/`batch` at the depth limit, `ask_user` in
sub-agents, `notify_me` without `config.notifier`, `schedule_task` without
`config.scheduler` or in sub-agents, and both in incognito sessions.

`agent` and `batch` take an optional `profile`: a named sub-agent with its own
model, tool allow-list, permission cap, instructions and turn limit
(`AgentConfig.agentProfiles`, built-ins `reviewer`, `researcher`, `coder`).
The tool description lists the profiles. A profile only narrows: tools the
parent lacks stay off, the mode is never above the parent's, and a `read-only`
profile is refused every write and non-read-only command, even in bypass mode.
See [docs/AGENT-PROFILES.md](../../docs/AGENT-PROFILES.md).

Notes:

- `edit` explains failures: how many places matched and on which lines; that
  the text exists but indentation differs (with the exact text to use); that
  line-number prefixes from `read` were pasted in. LF input edits CRLF files
  and a BOM is preserved. Edit results carry a unified diff in `meta.diff`.
- `web_fetch` blocks loopback, private, link-local, CGNAT, multicast and
  documentation ranges for IPv4 and IPv6 (including IPv4-mapped, NAT64 and
  6to4 forms), `localhost`-style names, non-http schemes and URLs with
  credentials. It resolves the host, checks every address, connects to exactly
  the address it checked, and re-checks every redirect hop. `webFetch` options:
  `allowPrivateNetwork`, `allowedHosts`, `blockedHosts`, `allowedPorts`,
  `maxBytes` (5 MB), `timeoutMs` (30 s), `maxRedirects` (5). It runs on the
  harness host, not in the environment.
- `notify_me` uses `config.notifier` (`{ notify({ title?, text, level }, { signal }) }`, resolving to the number of
  chats reached). `createServerNotifier({ serverBaseUrl, apiKey })` posts to a Moon-Pie server's
  `/api/channels/notify` (scope `agents`).
- `schedule_task` takes flat timing fields (`when`: `once` + `at`, `interval` + `every`/`unit`, `daily` + `times`
  [+ `days`], `weekly` + `days`/`times`, `monthly` + `day_of_month`/`times`, `cron`), checks them with the shared
  schedule engine before asking, and hands the host a `ScheduleDraft` (a real trigger, `where`, `notify`,
  `permission_mode` of at most `auto`) through `config.scheduler` (`{ places(), create(draft) }`). The host stores it
  with its own checks and caps the mode at the session's.
- `web_search` uses `config.webSearch` (`{ search(query, { maxResults, signal }) }`).
  If only `serverBaseUrl` is set it posts `{ query, max_results }` to
  `${serverBaseUrl}/v1/tools/web-search` and expects
  `{ results: [{ title, url, snippet }] }`.
- Every tool result is capped with head and tail kept and a note saying how
  much was omitted.

### Computer use

The harness ships no native code. Implement `ComputerController` in the host:

```ts
interface ComputerController {
  screenshot(opts: { maxWidth: number; maxHeight: number }): Promise<{ data, mimeType, width, height, screenWidth?, screenHeight? }>;
  screenSize?(): Promise<{ width: number; height: number }>;
  click(x, y, button: 'left' | 'right' | 'middle', count: 1 | 2): Promise<void>;
  move(x, y); drag(fromX, fromY, toX, toY); scroll(x, y, dx, dy);
  type(text); key(combo); cursorPosition(): Promise<{ x, y }>;
}
```

The model works in screenshot pixels. The tool asks for a screenshot no larger
than `computerOptions.maxScreenshotWidth` x `maxScreenshotHeight` (default
1280 x 800), remembers the ratio between the image and the real screen, and
converts coordinates in both directions. `fitWithin`, `toScreen` and `toImage`
are exported if the host wants the same arithmetic. By default each input
action returns a fresh screenshot.

### Media tools

`src/tools/media/`: tools that call a Moon-Pie server's generators and save the results in the workspace
(`media/<kind>/<name>.<ext>`): `list_media_capabilities`, `generate_image`, `edit_image`, `remove_background`,
`upscale_image`, `image_to_3d`, `generate_sound`, `generate_music`, `generate_speech`, `generate_video`, `list_voices`, `voice_swap`. They are
not built in: a host adds them when it is connected to a server.

```ts
import { Agent, HttpMediaProvider, loadMediaTools } from '@moonpie/harness';

const provider = new HttpMediaProvider({ baseUrl: 'http://127.0.0.1:7700', apiKey: process.env.MOONPIE_API_KEY });
const { tools, capabilities } = await loadMediaTools(provider);   // [] when nothing is installed or allowed
new Agent({ ...config, extraTools: tools });
```

- `MediaProvider` is the seam: `capabilities`, `create`, `job`, `follow` (optional; else polling), `cancel`,
  `file`, `export3d`, `speech`. `HttpMediaProvider` speaks the HTTP API (`/v1/capabilities`, the create routes,
  `/v1/jobs/{id}/events` with a polling fallback); the server has an in-process one for its own sessions.
- The tool list and their schemas (enums, ranges, engines, voices) come from `GET /v1/capabilities`, so the model
  only sees what the server has installed and the key may use; descriptions say when a model is cold.
- Risk `write` with the output directory as the permission path (rules like `generate_video(*)` match by key);
  `summarize` gives "Generate a 5 s 480p video: '…' (~8 min on 2 GPUs, model loads first)".
- Progress: `ctx.progressData` → `tool_call_progress` with `data` (`MediaProgressData`). Abort cancels the jobs.
- Result: paths, sizes, job ids; image parts for the first pictures; `meta.media` (`MediaResultMeta`) for UIs.
- Voices (`src/tools/media/voices.ts`): with the optional `voices()` (`GET /v1/audio/voices`) there is
  `list_voices`, and `generate_speech` accepts a voice of the user's library by id or by name. With the optional
  `musicVoice()` (`POST /v1/music/voice`) and a server whose music schema offers `singer_voice` (the voice-swap model
  is installed), `generate_music` gets `singer_voice` / `voice_similarity` / `voice_pitch` / `voice_quality` (it makes
  the song, then sings each take in the cloned voice and saves both) and there is `voice_swap` for a finished song.
- The built-in skill `skills/media-studio/SKILL.md` teaches setting choice and chaining.
- Tests: `test/media.test.ts` (exposure, schema derivation, following + cancel, permission gating, chaining, the
  HTTP provider's SSE and polling) and `test/media-voices.test.ts` (voices by name, speech in a library voice,
  songs sung in a cloned voice, `voice_swap`).

### Custom tools

```ts
import { defineTool } from '@moonpie/harness';
import { z } from 'zod';

const deploy = defineTool({
  name: 'deploy',
  description: 'Deploy the current branch to an environment.',
  schema: z.object({ target: z.enum(['staging', 'production']) }),
  risk: 'exec',
  summarize: (a) => `Deploy to ${a.target}`,
  permission: (a) => ({ key: a.target }),       // enables rules like deploy(staging)
  async execute(args, ctx) {
    ctx.progress('info', 'starting');
    return { content: `Deployed to ${args.target}.` };
  },
});

new Agent({ ...config, extraTools: [deploy], disabledTools: ['web_fetch'] });
agent.tools.disable('bash'); // at any time
```

## Memory and project instructions

Memory is plain files in two scopes:

```
<dataDir>/memory/                 global, on the harness host
  MEMORY.md                       index, one line per memory
  user-preferences.md
<workspace>/.moonpie/memory/      project, inside the environment
  MEMORY.md
  build-commands.md
```

Each memory is Markdown with frontmatter:

```
---
name: Build commands
description: How to build and test this repo
type: project
---

Run `npm run build`, then `npm test`.
```

`type` is one of `user`, `feedback`, `project`, `reference`. `MEMORY.md` is
generated from the files (`- [name](file.md) (type) — description`) and both
indexes are injected into the system prompt at the start of each run. The
`memory` tool reads and changes memories; `MemoryStore` offers the same
operations to the host. Project memory lives in the environment, so over SSH it
is on the remote machine.

Every write also records `updated: <ISO time>` in the frontmatter.

- `store.search(query, { scope?, limit? })` (and the tool's `search` action):
  keyword search over names, descriptions, types and bodies, best match first,
  with a snippet per hit (`memory/search.ts`).
- `store.indexForPrompt(hint)`: an index over `maxIndexChars` (6000) is ranked
  instead of cut at the end: memories sharing words with `hint` (the agent
  passes the session's first user message), then `feedback`/`user`, then the
  most recent. A note tells the agent how many were left out.
- `syncMemories(local, remote, base)` (`memory/sync.ts`): two-way sync of two
  memory sets with a base of content hashes from the last sync; one-sided
  changes and deletions are copied, a conflict keeps both versions (newest
  under the name). The desktop app uses it to sync global memory with a
  server ([docs/MEMORY-SYNC.md](../../docs/MEMORY-SYNC.md)).

Project instructions are read from `MOONPIE.md`, falling back to `AGENTS.md`
and then `CLAUDE.md`, in each directory from `cwd` up to the workspace root.
All of them are included, outermost first.

## Skills

A skill is a folder containing `SKILL.md` (frontmatter `name` and
`description`, body = instructions); other files in the folder are resources.

```
<package>/skills/                 built in: code-review, git-commit, debug-systematically, media-studio
<skillDirs...>/                   provided by the host
<dataDir>/skills/                 global
<workspace>/.moonpie/skills/      project
```

Later locations override earlier ones by name. Names and descriptions are
listed in the system prompt; the `skill` tool returns the body and the list of
resource files. `SkillRegistry` exposes `discover()`, `list()`, `load(name)`
and `readResource(name, path)`.

## MCP

```ts
import { McpManager } from '@moonpie/harness';

const mcp = new McpManager([
  { name: 'files', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/data'], env: {} },
  { name: 'tracker', transport: 'http', url: 'https://mcp.example.com/mcp', headers: { authorization: 'Bearer ...' }, enabled: true },
], { callTimeoutMs: 60_000, reconnectAttempts: 3 });

await mcp.start();                     // never throws; see mcp.status()
new Agent({ ...config, mcp });
```

Tools are named `mcp__<server>__<tool>`. A tool with `readOnlyHint` has risk
`read`; all others have risk `exec` and ask in `ask` and `auto` mode unless a
rule allows them. Calls have a timeout and honour abort. If a server process
dies, the state goes to `reconnecting` and the server is restarted with
backoff; a call made in the meantime triggers the reconnect itself. After
`reconnectAttempts` failures the state is `failed` and the tools are removed.
`setEnabled`, `addServer`, `removeServer` and `reconnect` work at run time.
State changes reach the host through `onStatus` and as `mcp_status` events.
A stdio server gets this process's environment plus its `env`; with
`inheritEnv: false` it gets only `env` (and the few variables the MCP SDK
always adds, such as `PATH` and `HOME`), for hosts that start servers through a
sandbox and must not pass their own secrets.

## Sessions

```ts
import { SessionStore } from '@moonpie/harness';

const store = new SessionStore('/home/me/.moonpie/sessions');
const session = await store.create({ cwd: env.cwd, envId: env.id, model: 'qwen' });
const agent = new Agent({ ...config, session });

// Later:
const { handle, session: saved } = await store.resume(id);
const resumed = new Agent({ ...config, session: handle, initialMessages: saved.messages, initialTodos: saved.todos });

await store.list();                       // SessionMeta[], newest first
await store.fork(id, { upToMessage: 6 }); // new session from a prefix
await store.rename(id, 'Better title');
await store.delete(id);
```

Each session is one JSONL file. Records are only ever appended: `meta`,
`message`, `todos`, `meta_update` and `compaction` (which carries the
transcript that replaces everything before it). A line cut short by a crash is
skipped on load, and a transcript that ended between a tool call and its
result is repaired with a placeholder result so it can be sent to the model
again. Metadata: `id`, `title`, `cwd`, `envId`, `model`, `createdAt`,
`updatedAt`, `usage`, `messageCount`, `parentId`. The title starts as the first
prompt and is replaced by a model-written one after the first completed run.
Pass `{ fsync: true }` to the store to flush every append to disk.

### Checkpoints: undo for file edits

An agent whose session has a file keeps a copy of each file before `write`, `edit` or `multi_edit` first changes
it in a run, in `<session>.checkpoints/` next to the JSONL (copies are stored once per content). One run is one
turn. The tools put the turn id in their result as `meta.checkpoint`.

```ts
const report = await agent.revertCheckpoint({ turnId: 'cp_...' });   // or { all: true }
// report: { ok, refused, turnIds, restored, deleted, conflicts, skipped, failed }
await agent.revertCheckpoint({ turnId }, { skipConflicts: true });   // revert what is safe, leave the rest
await agent.checkpoints?.list();                                      // CheckpointTurnInfo[], oldest first
```

A file whose content is not what the agent left (edited by the user, a shell command or a later turn) is never
overwritten: without `skipConflicts` the revert changes nothing and lists the conflicts. Files the agent created
are deleted. Limits (`new CheckpointStore(dir, limits)`, passed as `AgentConfig.checkpoints`): 8 MB per file,
256 MB and 100 turns per session; the oldest turns are dropped first. Off for incognito agents, sessions without a
file, or with `checkpoints: false`; sub-agents record into their parent's turn. The next run tells the model which
files went back. `SessionStore.delete` removes the copies. Shell commands are not tracked. See
[docs/AGENT-UNDO.md](../../docs/AGENT-UNDO.md).

## AgentPool: many agents at once

```ts
import { AgentPool } from '@moonpie/harness';

const pool = new AgentPool({
  concurrency: 4,                                   // agents running at once
  agentConfig: { llm, env, permissionMode: 'auto' }, // or (task) => config
  onEvent: (event) => ws.send(JSON.stringify(event)),
});

const results = await pool.runBatch(
  [{ id: 'a', prompt: 'Fix the lint errors in pkg/a' }, { id: 'b', prompt: 'Write tests for pkg/b', config: { env: otherEnv } }],
  { concurrency: 2 },
); // results are in task order: { id, state: 'done' | 'failed' | 'cancelled', text, result?, error?, usage, durationMs }

const handle = pool.submit({ prompt: '...', label: 'Docs', group: 'user-42', priority: 1 });
handle.cancel();           // or pool.cancel(id) / pool.cancelAll()
pool.setConcurrency(8);
pool.snapshot();           // PoolAgentSnapshot[]
pool.stats();              // counts and aggregate usage
pool.steer(id, 'text');    // message for a running agent
pool.setPermissionMode(id, 'auto');   // change a running agent's permission mode (false when it has no agent)
pool.setPriority(id, 2);   // move a queued task up (higher first); false when it is unknown or finished
pool.resolvePermission(taskId, requestId, { decision: 'allow_once' });
await pool.onIdle();
```

Scheduling is round-robin across `group` values and FIFO within a group,
with higher `priority` first, so one large batch cannot starve another user.
`runBatch`'s `concurrency` caps that batch below the global limit. A failing
agent does not affect the others.

States: `queued`, `running`, `waiting-permission`, `done`, `failed`,
`cancelled`.

`PoolEvent` (JSON, with `id`, `seq`, `ts`, `poolId`):

| `type` | Payload |
| --- | --- |
| `pool_agent_added` | `agent` snapshot |
| `pool_agent_updated` | `agent` snapshot, `previousState` |
| `pool_agent_finished` | `agent` snapshot, `result` |
| `pool_agent_removed` | `taskId` |
| `pool_agent_event` | `taskId`, `event` (a raw `HarnessEvent`, including sub-agents') |
| `pool_stats` | `stats`: `total`, `queued`, `running`, `waitingPermission`, `done`, `failed`, `cancelled`, `concurrency`, `usage` |
| `pool_idle` | `stats` |

A `PoolAgentSnapshot` holds everything one card on a fleet board needs: `id`,
`label`, `group`, `priority`, `state`, `queuePosition`, `agentId`,
`agentStatus`, `activity` (for example `Run: npm test`, `Thinking`,
`Needs approval: ...`, `Waiting for the model (queue position 2)`), `turns`,
`toolCalls`, `toolErrors`, `activeSubagents`, `lastText`, `todos`, `usage`,
`contextTokens`, `contextWindow`, `llmQueuePosition`, `pendingPermissions`,
`pendingQuestion`, `enqueuedAt`, `startedAt`, `finishedAt`, `error`,
`resultPreview`, `meta`. State changes are emitted immediately; other changes
are throttled per agent (`snapshotIntervalMs`, default 150 ms). Set
`forwardDeltas: false` to drop text/thinking/progress deltas from
`pool_agent_event`, or `forwardAgentEvents: false` to drop raw events entirely.

## Swarm and orchestrator sessions

`src/swarm/` builds on `AgentPool` (docs/SWARM.md has the whole picture):

```ts
import { Swarm, OrchestratorSession } from '@moonpie/harness';

// One-shot: plan, run the parts in parallel, integrate.
const swarm = new Swarm({ agentConfig: { llm, env, permissionMode: 'auto' }, mode: 'auto', maxParallel: 8,
  isolation: 'locks' /* or 'worktrees' */, budget: { maxAgents: 16, maxTokens: 4e6, maxWallMs: 3.6e6 }, onEvent });
const result = await swarm.run('Add input validation to the four handlers in src/api and test each');
// { status: 'completed' | 'single' | 'failed' | 'cancelled' | 'budget', finalText, plan, workers, usage, durationMs }

// Conversational: a coordinator with worker sessions.
const orch = await OrchestratorSession.create({ orchestratorConfig: { llm: bigModel, env }, workerConfig: { llm: smallModel, env },
  maxParallel: 4, store, sessionId, onEvent });
await orch.run('Build the CLI and its tests');
orch.messageWorker('api', 'Use /v2 paths');   // a direct message; the coordinator is told
```

- `planTask` / `validatePlan` / `layers`: the planner call (JSON, validated: unique ids, known dependencies, no
  cycle, no overlapping write scopes for parts that run at once; problems are sent back for repair) and the DAG.
- `WorkerHub`: long-lived workers on an `AgentPool` (`PoolTask.agent` reuses an agent for a follow-up run),
  `message` (answers a question, steers, or starts the next run), `wait` (returns each finished run once),
  `summaryOf` (what a coordinator sees), shared notes, and the message log.
- `WriteLocks` + `guardWriteTools`: per-file locks for `write`, `edit`, `multi_edit`, with a wait and a message the
  model can act on; `Worktrees` + `CwdEnvironment`: a git worktree per worker in any environment, merged back as a
  patch.
- `fetchCapacity` / `serverParallel`: a Moon-Pie server's `GET /api/llm/capacity`. Workers send
  `X-MoonPie-Swarm` / `X-MoonPie-Swarm-Size` so the server pre-warms replicas.
- Events (part of `HarnessEvent`): `swarm_started`, `swarm_decision`, `swarm_capacity`, `swarm_lock`,
  `swarm_merge`, `swarm_finished`, `worker_updated`, `worker_event` (a worker's own event, wrapped),
  `worker_context`, `orchestrator_message` (`from`, `to`, `kind`, `text`, `tokens`), `notes_updated`.
- `Agent.recordExchange(user, answer)` adds a turn answered outside the loop, so the conversation continues from it.
- CLI: `moonpie-agent --swarm auto|always -p "task"` and `moonpie-agent --orchestrator -p "task"` with
  `--worker-model`, `--max-parallel`, `--isolation`, `--max-agents`, `--max-tokens-total`, `--max-minutes`.

## LLM client

`LlmClient` streams `POST {baseUrl}/chat/completions` with
`stream_options.include_usage`.

```ts
const llm = new LlmClient({
  baseUrl: 'http://127.0.0.1:8080/v1', apiKey, model: 'qwen',
  temperature: 0.7, topP: 0.8, maxTokens: 4096,
  extraBody: { top_k: 20 },             // merged into every request
  retry: { maxRetries: 4, baseDelayMs: 500, maxDelayMs: 30_000 },
  idleTimeoutMs: 300_000,               // no bytes for this long -> retry
  maxConcurrentRequests: 4,             // optional client-side limit
  supportsImages: true,
});
const res = await llm.stream({ messages, tools, signal, onEvent });
// { content, reasoning, toolCalls, toolCallsFromText, finishReason, usage, usageEstimated }
```

- Reads `content`, `reasoning_content`, `tool_calls` (any number, streamed in
  fragments) and usage including `prompt_tokens_details.cached_tokens`.
- Retries 408, 409, 425, 429, 500, 502, 503, 504, network errors and idle timeouts with
  exponential backoff and jitter, honouring `Retry-After`. It never retries
  once output has been shown; the error then carries `partial`.
- Queue position is surfaced as `queue_position` events from the
  `x-moonpie-queue-position` response header, SSE comments such as
  `: queue position=3`, and SSE events named `queue`. A client-side
  `maxConcurrentRequests` wait is reported with `source: 'client'`.
- Errors are `LlmError` with `code`: `http`, `network`, `timeout`,
  `context_overflow`, `stream`, `bad_response` or `aborted`.
- Images returned by tools are sent as a user message after the tool results,
  because most OpenAI-compatible servers require tool messages to be text.
  Reasoning is not sent back to the model.

## CLI

`bin/moonpie-agent` (after `npm run build`):

```
moonpie-agent -p "task" --base-url http://127.0.0.1:8080/v1 --model qwen \
  --cwd /path/to/project --permission-mode plan|ask|auto|bypass

moonpie-agent --batch tasks.jsonl --concurrency 4 --permission-mode auto ...
moonpie-agent --ssh user@host[:port] --ssh-key ~/.ssh/id_ed25519 -p "task" ...
moonpie-agent                      # interactive session on a terminal
```

`tasks.jsonl` has one task per line: `{"prompt": "...", "id"?, "cwd"?, "label"?, "group"?}`
or plain text. Batch results are printed as one JSON line per task, in order.

Other flags: `--api-key`, `--context-window`, `--max-turns`, `--temperature`,
`--max-tokens`, `--extra-body <json>`, `--allow <rule>`, `--deny <rule>`,
`--protected-paths`, `--disable-tool <name>`, `--system <text>`, `--ssh-jump`,
`--ssh-accept-new`, `--remote <url>`, `--remote-token`, `--data-dir`,
`--resume <id>`, `--list-sessions`, `--no-session`, `--mcp-config <file>`,
`--server-url`, `--json` (events as JSON lines), `--verbose`, `--quiet`.
Environment variables: `MOONPIE_BASE_URL`, `MOONPIE_API_KEY`, `MOONPIE_MODEL`,
`MOONPIE_DATA_DIR`, `MOONPIE_SERVER_URL`, `MOONPIE_SSH_PASSWORD`,
`MOONPIE_REMOTE_TOKEN`.

On a terminal, approvals are asked interactively (`y` once, `a` always, `n`
deny, `f` deny with feedback). Without a terminal, anything that needs approval
is denied and the model is told why. Ctrl+C interrupts the run; a second Ctrl+C
quits. Exit code is 0 on success, 1 on failure and 130 when interrupted.

## Embedding guide

**Electron main process.** Create one `LlmClient`, one environment per
workspace, and an `Agent` per conversation. Forward events to the renderer and
answer interactions by id:

```ts
const agent = new Agent({ llm, env, dataDir: app.getPath('userData'), session, permissionMode: 'ask' });
agent.on((event) => win.webContents.send('agent-event', event));
ipcMain.on('permission-answer', (_e, id, response) => agent.resolvePermission(id, response));
ipcMain.on('question-answer', (_e, id, response) => agent.resolveAskUser(id, response));
ipcMain.on('user-message', (_e, text) => (agent.isRunning() ? agent.steer(text) : void agent.run(text)));
ipcMain.on('stop', () => agent.abort());
```

**Server.** Mount `createWorkspaceHost(dir)` per workspace if desktop clients
should run tools there, or run agents on the server directly with a
`LocalEnvironment` inside the workspace. Use one `AgentPool` per endpoint and
forward `PoolEvent`s to the fleet board over a WebSocket. Give each user their
own `group`.

**Lifecycle.** `agent.dispose()` stops the agent and waits for session writes.
The agent does not own the environment, the LLM client or the MCP manager:
call `env.dispose()` (kills background processes, closes SSH) and
`mcp.close()` yourself.

## Limitations

- **Windows is untested.** `LocalEnvironment` has a PowerShell code path
  (process-tree kill through `taskkill`, exit-code propagation) and the
  permission engine has a PowerShell classifier, but nothing in this package
  has been run on Windows. SSH targets must have a POSIX shell.
- The shell classifier is heuristic, not a sandbox (see above). The workspace
  host confines file operations, not commands.
- Path checks and the action they guard are separate steps, so a process that
  swaps a directory for a symlink between the two could win that race.
- Token counts between server reports are estimated at 3.5 characters per
  token, and images at a flat 1,200 tokens.
- `web_fetch` has no JavaScript engine; pages that render client-side come
  back mostly empty. Its HTML-to-Markdown conversion is heuristic. The desktop
  app adds a `browser` tool backed by its own Chromium for such pages
  (apps/desktop/src/main/browser, docs/DESKTOP.md "Agent browser"); other hosts
  can pass a tool like it through `extraTools`.
- Session files store tool images inline as base64 and are never compacted on
  disk.
- On BSD/macOS SSH hosts `glob` cannot sort by modification time.
- A permission or question request with no callback and no host answer waits
  until the run is aborted, unless `interactionTimeoutMs` is set (the desktop
  app sets 1 hour for scheduled runs; interactive sessions still wait).
