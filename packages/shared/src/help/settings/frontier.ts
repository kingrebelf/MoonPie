import type { HelpLink, HelpTable } from '../types.js';

const GUIDE: HelpLink = { label: 'Frontier CLIs guide', doc: 'docs/FRONTIER-CLIS.md' };
const PAGE: HelpLink = { label: 'CLIs', page: '/clis' };

const PROVIDERS = [
  ['claude', 'Claude Code', 'opus, sonnet'],
  ['codex', 'Codex', 'gpt-5.5-codex'],
  ['gemini', 'Antigravity (Gemini)', 'gemini-4-neon'],
] as const;

function providerHelp(id: string, label: string, models: string): HelpTable {
  return {
    [`frontier.${id}`]: {
      summary: `${label}: how Moon-Pie runs it.`,
      details: `${label} runs as its own program on the server, signed in with each Moon-Pie account's own subscription (CLIs page, "Sign in"). Moon-Pie drives it through its machine interface and shows its text, thinking, tool calls and approvals.`,
      when: 'Change it to offer more of its models, or to let it do more without asking in chat.',
      risk: 'caution',
      risks: ['It runs commands on the server as the Moon-Pie service user, within its own sandbox and approval rules.'],
      examples: ['A chat asks it to clean up a folder; with approvals relaxed it deletes files without a card.'],
      recommended: 'On, with approvals set to ask.',
      related: [GUIDE, PAGE],
    },
    [`frontier.${id}.enabled`]: {
      summary: `Offer ${label} as a model.`,
      details: 'It shows in the model lists only once the program is found on the server.',
      when: 'Turn it off to hide it from everyone.',
      risk: 'safe',
      recommended: 'On.',
    },
    [`frontier.${id}.binary`]: {
      summary: 'The program to run.',
      details: 'A full path, or a program name looked up on PATH and in the usual install folders (~/.local/bin, ~/.npm-global/bin, /usr/local/bin). Empty: Moon-Pie finds it.',
      when: 'Set it when the program is installed somewhere unusual.',
      risk: 'caution',
      risks: ['Any program named here runs as the Moon-Pie service user whenever someone picks the model.'],
      examples: ['A path to a shell script that does something else entirely runs every time the model is picked.'],
      recommended: 'Empty.',
    },
    [`frontier.${id}.models`]: {
      summary: `${label}'s own model names to offer as extra entries.`,
      details: `Each name becomes a model in Moon-Pie written as the CLI's id, a colon and the name, for example ${models.split(',')[0]!.trim()}.`,
      when: 'Add the models you switch between often.',
      risk: 'safe',
      examples: [models],
      recommended: 'Empty, or the two or three models you use most.',
    },
    [`frontier.${id}.default_model`]: {
      summary: 'The model the plain entry uses.',
      details: 'Empty: whatever the CLI itself defaults to (its own settings, or the plan\'s default).',
      when: 'Set it to pin one model.',
      risk: 'safe',
      recommended: 'Empty.',
    },
    [`frontier.${id}.chat_approvals`]: {
      summary: 'What it may do without asking when it runs from chat, Live or a meeting.',
      details: '`ask`: every action its own rules would ask about comes to Moon-Pie as an approval card. `edits`: file edits in its own folder go ahead, commands still ask. `plan`: read-only. `bypass`: it asks nothing. Agent sessions use the session\'s own permission mode instead.',
      when: 'Use `edits` when the approvals get in the way of chats you trust; keep `ask` otherwise.',
      risk: 'danger',
      risks: ['`bypass` lets it run any command as the Moon-Pie service user without asking.'],
      examples: ['In a meeting someone says "tidy the server"; in bypass it removes files with no approval card.'],
      riskyWhen: { equals: ['bypass'] },
      recommended: 'ask.',
    },
    [`frontier.${id}.extra_args`]: {
      summary: 'Extra command-line arguments.',
      details: 'Added after Moon-Pie\'s own arguments every time the CLI is started.',
      when: 'For a flag Moon-Pie has no setting for.',
      risk: 'caution',
      risks: ['A flag can turn off the CLI\'s own approvals or sandbox.'],
      examples: ['`--dangerously-skip-permissions` here would make every chat run commands without asking.'],
      recommended: 'Empty.',
    },
  };
}

/** `frontier.*`: the frontier CLIs (packages/shared/src/frontier.ts, apps/server/src/frontier/, docs/FRONTIER-CLIS.md). */
export const FRONTIER_HELP: HelpTable = {
  frontier: {
    summary: 'Claude Code, Codex and Antigravity (Gemini) as models in Moon-Pie, each account on its own subscription.',
    details: 'The official CLIs run on the server and do their own tool calls; Moon-Pie streams what they do and answers their approvals. Each Moon-Pie account signs in to them once on the CLIs page; nobody uses anyone else\'s subscription.',
    when: 'Install a CLI on the server (CLIs page shows how), sign in, and pick its model anywhere.',
    risk: 'caution',
    risks: ['The CLIs run commands on the server as the Moon-Pie service user, within their own sandbox and approval rules.'],
    examples: ['An approval answered without reading lets a CLI change files outside its folder.'],
    recommended: 'On, approvals set to ask, Gemini only when a person drives it.',
    related: [GUIDE, PAGE],
  },
  'frontier.enabled': {
    summary: 'Offer the installed frontier CLIs as models.',
    details: 'Off: none of them shows, running ones are left to finish.',
    when: 'Turn it off to stop all use of the CLIs.',
    risk: 'safe',
    recommended: 'On.',
  },
  ...Object.assign({}, ...PROVIDERS.map(([id, label, models]) => providerHelp(id, label, models))),
  'frontier.gemini.args': {
    summary: 'How Antigravity\'s ACP agent is started.',
    details: '`acp` runs `agy acp`. Leave it empty for the `antigravity-acp` program, which speaks ACP on its own.',
    when: 'Change it if Google renames the command.',
    risk: 'safe',
    recommended: 'acp.',
  },
  'frontier.gemini.unattended': {
    summary: 'Whether Gemini may run with nobody driving it.',
    details: 'Google allows its official ACP agent with a personal sign-in for one person working with it directly, and says wrapping it as a background worker on consumer plans can get access suspended. `never` refuses sub-agent, scheduled, fleet and other background use. `allow` is for an Antigravity sign-in with an AI Studio API key or Gemini Enterprise.',
    when: 'Set `allow` only after signing Antigravity in with an API key or a business account.',
    risk: 'danger',
    risks: ['On a personal Google AI plan, background use can get Antigravity and Gemini CLI access paused or closed.'],
    examples: ['A scheduled agent calls Gemini as a sub-agent every hour on a personal plan and the account gets suspended.'],
    riskyWhen: { equals: ['allow'] },
    recommended: 'never.',
    related: [GUIDE],
  },
  'frontier.allow': {
    summary: 'Who may use the frontier CLIs.',
    details: 'Each account signs in with its own subscription, but the CLIs run on the server as the Moon-Pie service user and can run commands there (Codex inside its own sandbox, Claude Code and Antigravity with their approvals). `admins`: owner and admin accounts only. `everyone`: every account with the `llm` scope.',
    when: 'Choose `everyone` only when you trust every account with commands on the server.',
    risk: 'danger',
    risks: ['Anyone who may use a CLI can, with its approvals, run commands on the server and read files the service user can read.'],
    examples: ['A friend\'s account asks Claude Code to read ~/moonpie-data/config.json and approves its own request.'],
    riskyWhen: { equals: ['everyone'] },
    recommended: 'admins.',
    related: [GUIDE],
  },
  'frontier.attach_mcp': {
    summary: 'Give the CLIs Moon-Pie\'s own tools.',
    details: 'Each CLI gets Moon-Pie\'s MCP server with the caller\'s own access: local agents and models (run_local_agent, chat), the studios, and the other frontier CLIs. Off: they only have their own tools.',
    when: 'Turn it off if a CLI should not reach anything in Moon-Pie.',
    risk: 'caution',
    risks: ['A CLI can start local agents and studio jobs as the person who is using it.'],
    examples: ['A Claude Code chat asked to "make 50 variations" queues 50 image jobs on the GPUs.'],
    recommended: 'On.',
  },
  'frontier.idle_minutes': {
    summary: 'Close an idle chat\'s CLI process after this long.',
    details: 'The conversation is not lost: the next message starts the CLI again on its own saved session.',
    when: 'Lower it when many people use the CLIs at once.',
    risk: 'safe',
    range: { unit: 'minutes', typical: '10 to 60', low: 'The CLI restarts often, adding a few seconds to replies.', high: 'Idle CLI processes keep memory for longer.' },
    recommended: '20.',
  },
  'frontier.max_processes': {
    summary: 'CLI processes one account may run at once.',
    details: 'Chats, Live, meetings, sub-agents, Image Studio and terminals together. A request past it waits for the oldest idle one to close, or is refused.',
    when: 'Raise it for big meetings with several frontier models.',
    risk: 'safe',
    range: { unit: 'processes per account', typical: '4 to 12', low: 'Meetings with several CLIs wait for each other.', high: 'Each process holds a few hundred MB of RAM.' },
    recommended: '8.',
  },
  'frontier.terminal': {
    summary: 'Let people open the CLIs\' own screens in a terminal.',
    details: 'Used to sign in, and to look at or change a session Moon-Pie started. The terminal only starts the CLI itself, never a shell, as the Moon-Pie service user with the account\'s own sign-in folder.',
    when: 'Turn it off once everyone is signed in, if you do not want the CLIs\' screens reachable from the browser.',
    risk: 'caution',
    risks: ['A CLI\'s own screen can run commands (with its own approvals) on the server.'],
    examples: ['Someone with a Moon-Pie account opens Codex\'s screen and switches it to full access.'],
    recommended: 'On.',
  },
  'frontier.approval_timeout_minutes': {
    summary: 'Decline an approval nobody answered after this long.',
    details: 'The CLI is told it was declined and carries on or stops. 0 waits for ever.',
    when: 'Lower it for unattended work.',
    risk: 'safe',
    range: { unit: 'minutes', typical: '10 to 60', low: '0 waits for ever.', high: 'A forgotten approval holds the CLI that long.' },
    recommended: '30.',
  },
};
