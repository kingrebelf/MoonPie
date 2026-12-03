# Sub-agent profiles

An agent can hand a task to a **sub-agent** with the `agent` tool, or to several at once with the `batch` tool. A
sub-agent starts with a fresh context, does the task and reports back.

Without a profile, a sub-agent is a copy of its parent: same model, same tools, same permission mode. A **profile**
makes it a named specialist instead. Each profile has:

| Field | What it does |
| --- | --- |
| `name` | What the model passes as `profile`. Lower case letters, digits, `-` and `_` (at most 40). |
| `description` | One line. The model reads it in the `agent` tool's description to pick the right profile. |
| `model` | Model for this profile's sub-agents, for example a small fast one. Empty: the session's model. |
| `tools` | Allow-list of tool names. `prefix*` matches a prefix, e.g. `mcp__github__*`. Empty: all of the session's tools. |
| `permission_mode` | `inherit` (as the session), `read-only`, `ask` or `auto`. |
| `system_prompt` | Instructions added to the sub-agent's system prompt: its role, focus and how to report. |
| `max_turns` | Turn limit of one run. Empty: half the session's limit, at least 10. |

## Built-in profiles

| Profile | Tools | Permissions | For |
| --- | --- | --- | --- |
| `reviewer` | `read`, `ls`, `glob`, `grep`, `bash`, `bash_output`, `todo_write`, `skill` | read-only | Reading code and reporting bugs with file and line. Cannot change anything. |
| `researcher` | `web_search`, `web_fetch`, `read`, `ls`, `glob`, `grep`, `todo_write`, `memory` | read-only | Searching the web and reporting with sources. Cannot change files. |
| `coder` | all of the session's | as the session | Focused code changes, then building and testing them. |

A profile of your own with the same name replaces a built-in. The built-ins can also be switched off as a group.

## Safety: a profile only narrows

- **Tools.** The allow-list is applied to the tools the parent has. A profile that names a tool the session does not
  have (switched off, not installed, not allowed for the key) does not get it.
- **Permission mode.** A sub-agent's mode is never looser than its parent's. An `auto` profile under an `ask` session
  still asks; an `ask` profile under an `auto` or `bypass` session asks too. Rules, deny lists and "always allow"
  answers are shared with the session.
- **Read-only.** A `read-only` profile is not offered `write`, `edit`, `multi_edit` or `computer`, and the harness
  refuses anything that would change something: writes (also through tools like `memory`), and shell commands the
  command classifier does not consider read-only (`cat`, `ls`, `git diff` pass; `touch`, `rm`, redirects do not). This
  holds in Bypass mode too.
- **Nesting.** A sub-agent of a profiled sub-agent keeps every restriction of the chain above it.
- **Model.** A profile's model goes through the same server, key and limits as the session's own model. A model the
  key may not use fails like any other model call, and the sub-agent reports the error.

## Using profiles

You do not have to name tools: ask in plain words, for example "have the reviewer check my last change" or "ask the
researcher what changed in the latest release". The model calls:

```json
{ "name": "agent", "arguments": { "prompt": "Review src/auth for bugs and report file:line.", "profile": "reviewer" } }
```

`batch` takes a `profile` per task:

```json
{ "name": "batch", "arguments": { "tasks": [
  { "prompt": "Review the API changes", "profile": "reviewer" },
  { "prompt": "Find the rate limits of the upstream API", "profile": "researcher" }
] } }
```

An unknown profile name returns an error that lists the available profiles; no sub-agent is started.

Each sub-agent's `subagent_started` event carries `profile` (and `model` when the profile has its own), so the
desktop app and the web app show a small profile badge on the sub-agent's card.

## Desktop app

**Settings > Sub-agent profiles** shows the built-ins and your own profiles as cards, with their model, tools,
permissions and turn limit.

- **New profile** opens the editor: name, model (from the active server), description, permissions, tools (pick from
  the list, or keep "All of the session's tools"; MCP tools by name), instructions and turn limit.
- **Customise** on a built-in makes your own copy with the same name, which replaces it.
- **Copy**, **Edit** and **Delete** on your own profiles. Deleting one that replaced a built-in brings the built-in
  back.
- The switch on **Built-in profiles** turns the three built-ins off.

Profiles are saved in `settings.json` (`agentProfiles`) and apply to local, SSH and server-project sessions from
their next run.

## Server sessions

Server-side sessions read profiles from the server configuration:

```json
{
  "agents": {
    "sessions": {
      "builtin_profiles": true,
      "profiles": [
        {
          "name": "tester",
          "description": "Writes and runs tests for the code it is given.",
          "model": "qwen3-coder-30b",
          "tools": ["read", "ls", "glob", "grep", "write", "edit", "bash"],
          "permission_mode": "ask",
          "system_prompt": "You write tests. Cover edge cases, run them, and report what failed.",
          "max_turns": 30
        }
      ]
    }
  }
}
```

Changes apply to each session's next run (a loaded session keeps the profiles it started with until it is unloaded).
An invalid `agents` section keeps the defaults and logs an error, like every other key there.

`GET /api/agents/info` lists the profiles a session offers as `agent_profiles` (name, description, model, permission
mode, tools, turn limit). Instructions (`system_prompt`) stay on the server.

## Harness API

```ts
new Agent({
  ...,
  agentProfiles: [{ name: 'tester', description: 'Writes tests.', tools: ['read', 'write', 'bash'], permission_mode: 'ask' }],
  builtinAgentProfiles: true,          // default
  contextWindowFor: (model) => 8192,   // context window of a profile's own model (default: the parent's)
});
agent.getAgentProfiles();              // built-ins merged with yours
```

Schemas and helpers (`AgentProfileSchema`, `AgentProfileListSchema`, `BUILTIN_AGENT_PROFILES`, `mergeAgentProfiles`,
`profilePermissionMode`, `profileAllowsTool`) are exported by `@moonpie/shared`.
