# Hooks: your commands around what the agent does

A hook is a shell command you set up once. Moon-Pie runs it at a fixed moment of an agent's work:

| Moment | Setting | What it is good for |
| --- | --- | --- |
| Session start | `session_start` | Show the agent something up front, such as `git status`. The output goes into the agent's instructions. Runs once when a session starts or is reopened. |
| Before a tool | `pre_tool` | Stop things you never want. Exit code **2** stops the tool call, and what the hook printed tells the agent why. |
| After a tool | `post_tool` | Tidy up after an edit, for example run a formatter or a linter on the file that changed. |
| When the agent finishes | `run_end` | Run the tests. If they fail, the agent sees the output and keeps working (at most 3 times per message). |

Hooks work in the desktop app (any folder, SSH host or server project) and in server projects run from the web app.

The Hooks screen's other tab, **Incoming webhooks**, is the opposite direction: secret URLs that a website or another
system calls to start an agent run or a job on your server. See [WEBHOOKS.md](WEBHOOKS.md).

## Where you set them up

- **Desktop app:** the **Hooks** screen (the webhook icon in the side bar). Pick **Everywhere (global)** or a workspace
  at the top, add hooks with the four moment cards or from the examples, then press **Save hooks**. Global hooks run
  first, then the workspace's own. Select several hooks to turn them on, off or delete them in one go. The app keeps
  them in `hooks.json` in its harness data folder.
- **Web app, server projects:** open a project, then **⋯ → Hooks**. Anyone who can see the project can see which
  hooks it has; only the project's owner or an admin can see their commands and change them. The server keeps them in
  `<MOONPIE_HOME>/agents/project-hooks/<project id>.json`.
- **API:** `GET /api/projects/{id}/hooks` and `PUT /api/projects/{id}/hooks` with `{"hooks": [...]}` (scope
  `projects`; a `PUT` needs the right to manage the project). An empty list removes them.
- **Harness (embedding):** pass `hooks: HookSpec[]` in the `AgentConfig` (see `packages/harness/README.md`).

Hooks are never read from inside a workspace. A cloned repository or the agent itself cannot add or change one.

## One hook

| Field | Meaning |
| --- | --- |
| `name` | A short label, shown in the transcript. Optional. |
| `event` | `session_start`, `pre_tool`, `post_tool` or `run_end`. |
| `matcher` | Before/after a tool only: which tools. Tool names or patterns separated by `\|`, for example `edit\|write\|multi_edit`, `bash` or `mcp__*`. Empty or `*` means every tool. |
| `command` | The shell command (at most 4000 characters). |
| `timeoutSec` | Time limit in seconds, 1 to 600. Default 60. The command is stopped after that. |
| `feedback` | When the output goes back to the agent: `on_failure` (default for after-a-tool and finish hooks), `always` (default for session start), `never`. A before-a-tool block always tells the agent why. |
| `enabled` | `false` keeps the hook but does not run it. |

```json
{ "hooks": [
  { "name": "Prettier", "event": "post_tool", "matcher": "edit|write|multi_edit",
    "command": "npx --no-install prettier --write \"$MOONPIE_TOOL_PATH\"" },
  { "name": "Tests", "event": "run_end", "command": "npm test --silent", "timeoutSec": 300 }
] }
```

## What a hook gets

The command runs with the session's shell, in the workspace folder, on the same machine as the agent's own commands
(this computer, the SSH host, or the server project's sandbox). Details come in environment variables:

| Variable | Value |
| --- | --- |
| `MOONPIE_HOOK_EVENT` | The moment: `pre_tool`, `post_tool`, `session_start`, `run_end` |
| `MOONPIE_WORKSPACE` | The workspace folder |
| `MOONPIE_SESSION_ID`, `MOONPIE_AGENT_ID` | Which session and agent |
| `MOONPIE_TOOL_NAME`, `MOONPIE_TOOL_CALL_ID` | Tool hooks: the tool and the call |
| `MOONPIE_TOOL_ARGS` | Tool hooks: the arguments as JSON (cut at 16,000 characters) |
| `MOONPIE_TOOL_PATH` | Tool hooks: the file the tool works on, as a full path, when it has one |
| `MOONPIE_TOOL_COMMAND` | Tool hooks for `bash`: the command |
| `MOONPIE_TOOL_OK`, `MOONPIE_TOOL_OUTPUT` | After a tool: `1` or `0`, and the tool's result (cut) |
| `MOONPIE_RUN_STATUS`, `MOONPIE_FINAL_TEXT` | When the agent finishes: the status and its last answer (cut) |

Quote the variables (`"$MOONPIE_TOOL_PATH"`). In PowerShell write `$env:MOONPIE_TOOL_PATH`.

A before-a-tool hook blocks by exiting with code **2** (its error output, or else its normal output, is the
reason), or by printing `{"decision": "block", "reason": "..."}`. Any other exit code does not block.

Output is cut at 8,000 characters.

## Safety: hooks run only where the agent may run commands

- A hook runs through the same environment as the agent's `bash` tool. If command tools are switched off for the
  session (or the server cannot run commands at all), hooks are skipped.
- Every hook command is checked like an agent command first. A **deny** rule, the server admin's deny rules
  (`agents.sessions.deny_rules`) and the protected-paths list stop it, in every permission mode. The transcript says
  "Hook ... skipped" with the reason.
- You wrote the hook, so it counts as approved: it does not ask in "Ask" mode.
- Server projects: a hook runs its command without a prompt, so a credential whose mode is capped below `auto`
  (`agents.sessions.max_mode` / `key_max_mode`) runs no hooks at all. A session of a key the project is shared
  with runs the owner's hooks only while it is in `auto` or `bypass` mode; in `plan` and `ask` they are skipped.
  Such a key sees which hooks exist (`GET /api/projects/{id}/hooks`), but not their commands.
- On the server, hooks run inside the project's sandbox with the project's network setting, like any agent command.
- Sub-agents run the before/after-a-tool hooks too; session-start and finish hooks run for the main agent only.
  Swarm workers are agents of their own and run them as well.

## In the transcript

Blocks, failures, time-outs, skipped hooks and session-start or finish hooks show as a small notice with the
webhook icon. A hook around a tool that worked stays quiet, so a formatter after every edit does not flood the
conversation. Every run is also an event, `hook_finished` (see `packages/harness/README.md`).
