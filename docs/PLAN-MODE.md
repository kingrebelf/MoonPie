# Plan mode

Plan mode lets an agent look before it touches anything. In plan mode the agent may only read: it opens files,
searches, lists folders and runs read-only commands such as `ls`, `cat`, `grep` and `git status`. Anything that
could change something is refused. When it knows what to do, it shows you a plan. Nothing changes until you
approve that plan.

It works the same in the web app (agent sessions), the desktop app and the `moonpie-agent` command line.

## How a plan-mode session goes

1. Start a session in **Plan first** mode (the clipboard icon in the mode picker), or switch a running session to
   it from the session menu (web) or the mode button (desktop).
2. Give the agent the task. It reads the code, runs read-only commands and may ask you questions.
3. It finishes with a **plan card**: the plan in Markdown, with what it will change, which commands it will run and
   how it will check the result.
4. You choose:
   - **Approve and run**: the session switches to **Auto** (edits inside the project and safe commands run without
     asking) and the agent carries out the plan.
   - **Approve, ask before changes**: the session switches to **Ask**; every edit and command still waits for you.
   - **Edit plan**: change the plan text first, then approve. The agent follows your version.
   - **Ask for changes**: write what should be different. The agent stays in plan mode and shows a new plan.
   - **Not now**: close the card. The agent stays in plan mode and waits for your next message.

After approval the session is in an ordinary mode; switch it back to plan mode any time.

## What is allowed in plan mode

| Allowed (as in Ask mode) | Refused |
| --- | --- |
| Reading files, `glob`, `grep`, `ls` | `write`, `edit`, `multi_edit` |
| Read-only shell commands (`ls`, `cat`, `git status`, `git log`) | Any other command (builds, tests, installs, `rm`, redirects to files) |
| Web search and fetch (they still ask, as in Ask mode) | Computer control (mouse and keyboard) |
| `todo_write`, `ask_user`, `skill`, sub-agents (which are read-only too) | Memory writes, MCP tools that may change data |

Refusals hold even when an allow rule would let the call through. Deny rules and protected paths still apply as in
every mode.

## Limits and safety

- An approved plan never switches higher than the credential may use. On the server, a key capped at `ask`
  (`agents.sessions.max_mode` / `key_max_mode`) gets `ask` even if `Approve and run` was chosen, and the web app
  only offers the buttons you are allowed. A key capped at `plan` stays in plan mode: the agent then gives the plan
  as its final answer.
- Fleets and scheduled runs have nobody to approve a plan, so in plan mode the agent writes the plan as its final
  answer and stops. That makes "plan only" runs possible.
- Mode order for caps: `plan` < `ask` < `auto` < `bypass`.

## For API clients

The plan reaches clients as an ordinary pending question:

- the harness event `ask_user` with `kind: "plan"` (the plan is in `question`), and on the server a
  `pending_questions` entry with `"kind": "plan"`;
- answer it through `POST /api/sessions/{id}/questions/{reqId}` (or the WebSocket `question` frame) with one of:

| `answer` | Meaning |
| --- | --- |
| `approve:auto` | Run the plan in `auto` |
| `approve:ask` | Run the plan in `ask` |
| `approve:auto` + newline + text | Run your edited plan (the text after the first line) |
| `revise` + newline + text | Stay in plan mode; the text says what should change |
| `""` with `"cancelled": true` | Close the plan without deciding |

Plain option labels ("Approve and run (auto)", "Approve and run (ask before changes)", "Keep planning") work too,
and any other text is passed to the agent as change requests. `formatPlanAnswer` and `parsePlanAnswer` in
`@moonpie/shared` build and read these strings.

Example:

```sh
curl -s "$MOONPIE_URL/api/projects/$PROJECT/sessions" -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"permission_mode":"plan"}'
# ... send a message, wait for state "awaiting_input" with a pending question of kind "plan" ...
curl -s "$MOONPIE_URL/api/sessions/$SID/questions/$REQ" -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"answer":"approve:auto"}'
```

When the agent switches mode it emits `permission_mode_changed`, and the session's `permission_mode` follows.

## In the harness

- `permissionMode: 'plan'` on `Agent`, `PermissionEngine` or `--permission-mode plan` on the CLI (`/mode plan` in
  the interactive CLI). The CLI shows the plan with the three options as a numbered question.
- The `exit_plan` tool is offered only to the top-level agent and only while the mode is `plan`.
- `AgentConfig.plan`: `maxMode` caps the mode an approved plan switches to; `approval: false` (unattended runs)
  makes `exit_plan` tell the model to give the plan as its final answer.
- Code: `packages/harness/src/plan/`, the plan check in `packages/harness/src/permissions/engine.ts`.
