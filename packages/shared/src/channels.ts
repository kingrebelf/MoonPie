import { z } from 'zod';

/**
 * Messaging channels: talk to your agents from Telegram, Discord, Slack or Matrix (docs/CHANNELS.md).
 *
 * The server keeps the connections outbound (long polling, a gateway WebSocket, Socket Mode, a sync loop); nothing
 * new is exposed to the internet unless the owner turns on Telegram's webhook mode. A person on a chat platform is
 * linked to a Moon-Pie user (or a dedicated API key) with a one-time code from the web UI, and acts with explicit
 * caps: scopes, a permission-mode ceiling and a message rate.
 */

export const CHANNEL_PLATFORMS = ['telegram', 'discord', 'slack', 'matrix'] as const;
export type ChannelPlatform = (typeof CHANNEL_PLATFORMS)[number];

/** What a linked identity may be allowed to do. Never `admin` or `keys:manage`: chat is not an admin console. */
export const CHANNEL_SCOPES = ['agents', 'projects', 'llm', 'images', 'sound', 'video', 'voice', 'monitor:read'] as const;
export type ChannelScope = (typeof CHANNEL_SCOPES)[number];

export const CHANNEL_MODES = ['ask', 'auto', 'bypass'] as const;
export type ChannelMode = (typeof CHANNEL_MODES)[number];

// ---- config.channels ------------------------------------------------------------------------------------------

export const ChannelsConfigSchema = z.object({
  enabled: z.boolean().default(true).describe('Run the chat connectors. Off: every connector is stopped; links and settings are kept.'),
  link_code_ttl_s: z.number().int().min(60).max(86_400).default(600).describe('How long a link code from the web UI stays valid (seconds). Codes are single use. Values above 3600 are treated as 3600.'),
  allow_bypass: z.boolean().default(false).describe('Let an identity be given the "bypass" permission mode (no approvals). Off: chat is capped at "auto" whatever an identity says.'),
  notify_key_creator: z.boolean().default(true).describe("When an agent session started with an API key calls notify_me and that key has no linked chat, send the message to the chats of the user who created the key instead. Off: such messages are not sent."),
  defaults: z
    .object({
      scopes: z.array(z.enum(CHANNEL_SCOPES)).default(['agents', 'projects', 'llm']).describe('Scopes a newly linked identity gets.'),
      max_mode: z.enum(CHANNEL_MODES).default('auto').describe('Highest permission mode a newly linked identity may use.'),
      messages_per_minute: z.number().int().min(1).max(600).default(20).describe('Messages a linked identity may send per minute.'),
    })
    .prefault({}),
  router: z
    .object({
      enabled: z.boolean().default(true).describe('Let a small model decide which session a message is for. Off: messages go to the current session, or start a new one.'),
      model: z.string().max(200).nullable().default(null).describe('Model of the router; null = the server default. Its tokens are accounted to the linked identity.'),
      timeout_s: z.number().int().min(2).max(120).default(20).describe('How long the router may think before the simple rules decide (seconds).'),
      sticky_s: z.number().int().min(0).max(86_400).default(300).describe('Within this many seconds of the last exchange a message simply continues the current session (unless it asks for something else). 0 = always ask the router.'),
      max_steps: z.number().int().min(1).max(6).default(3).describe('Tool calls the router may make before it must decide.'),
    })
    .prefault({}),
  relay: z
    .object({
      edit_interval_ms: z.number().int().min(300).max(30_000).default(1500).describe('Least time between two edits of the live status message (milliseconds).'),
      answer_as_file_chars: z.number().int().min(1000).max(200_000).default(8000).describe('Answers longer than this are sent as a Markdown file with a short excerpt.'),
      typing: z.boolean().default(true).describe('Show "typing…" while an agent works.'),
    })
    .prefault({}),
  media: z
    .object({
      max_download_mb: z.number().int().min(1).max(100).default(20).describe('Largest attachment taken from a chat (MiB).'),
      transcribe_voice: z.boolean().default(true).describe('Turn voice notes into text with the voice worker, when it is installed.'),
    })
    .prefault({}),
  public_base_url: z.string().max(500).default('').describe('Public https address of this server (for Telegram webhook mode only). Empty = long polling, nothing exposed.'),
});
export type ChannelsConfig = z.infer<typeof ChannelsConfigSchema>;

// ---- connectors -----------------------------------------------------------------------------------------------

export const ChannelAllowSchema = z.object({
  /** Platform user ids that may use the bot at all (empty = any linked user). */
  user_ids: z.array(z.string().trim().min(1).max(100)).max(200).default([]),
  /** Group chats / channels / rooms where the bot answers (empty = direct messages only). */
  chat_ids: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
  /** Discord servers (guilds) the bot answers in, on top of `chat_ids` (empty = none). */
  guild_ids: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
});
export type ChannelAllow = z.infer<typeof ChannelAllowSchema>;

export const ChannelOptionsSchema = z.object({
  /** Override of the platform's API address (a local Telegram Bot API server, a self-hosted Matrix homeserver). */
  api_base: z.string().max(500).optional(),
  /** Telegram: `polling` (default; nothing exposed) or `webhook` (needs `channels.public_base_url`). */
  mode: z.enum(['polling', 'webhook']).optional(),
  /** Discord: the gateway address (tests). */
  gateway_url: z.string().max(500).optional(),
  /** Answer in direct messages (default true). */
  dms: z.boolean().optional(),
  /** In group chats, only answer messages that mention the bot, reply to it, or are commands (default true). */
  require_mention: z.boolean().optional(),
  /** Discord: open a thread per session in a channel (default true). */
  threads: z.boolean().optional(),
  /** Discord and Telegram: register the slash commands with the platform at start (default true). */
  register_commands: z.boolean().optional(),
  /** Matrix: the bot's user id (`@moonpie:example.org`). */
  user_id: z.string().max(200).optional(),
});
export type ChannelOptions = z.infer<typeof ChannelOptionsSchema>;

export const CHANNEL_CONNECTOR_STATES = ['disabled', 'stopped', 'connecting', 'connected', 'backoff', 'failed'] as const;
export type ChannelConnectorState = (typeof CHANNEL_CONNECTOR_STATES)[number];

export interface ChannelBotInfo {
  id: string;
  username: string | null;
  display_name: string;
  /** Where to open a chat with the bot (`https://t.me/<bot>`), or the invite URL on Discord. */
  link: string | null;
  /** Discord: the application id (for the invite URL). */
  application_id?: string | null;
}

export interface ChannelConnectorStatus {
  state: ChannelConnectorState;
  healthy: boolean;
  /** Never contains a token. */
  last_error: string | null;
  last_error_at: number | null;
  connected_at: number | null;
  last_event_at: number | null;
  last_message_at: number | null;
  restarts: number;
  messages_in: number;
  messages_out: number;
}

export interface ChannelConnector {
  id: string;
  platform: ChannelPlatform;
  name: string;
  enabled: boolean;
  /** Only identities that act as an `owner` user may use this connector. */
  owner_only: boolean;
  options: ChannelOptions;
  allow: ChannelAllow;
  /** The bot token is stored sealed and never returned. */
  token_set: boolean;
  /** Slack: the app-level token for Socket Mode. */
  app_token_set: boolean;
  bot: ChannelBotInfo | null;
  /** Discord: the invite URL with the right permissions. */
  invite_url: string | null;
  status: ChannelConnectorStatus;
  identities: number;
  created_at: number;
  updated_at: number;
}

export const ChannelConnectorCreateSchema = z.object({
  platform: z.enum(CHANNEL_PLATFORMS),
  name: z.string().trim().min(1).max(80),
  /** Telegram: the BotFather token. Discord: the bot token. Slack: the bot token (`xoxb-`). Matrix: an access token. */
  token: z.string().trim().min(8).max(500),
  /** Slack Socket Mode: the app-level token (`xapp-`). */
  app_token: z.string().trim().min(8).max(500).optional(),
  enabled: z.boolean().default(true),
  owner_only: z.boolean().default(true),
  options: ChannelOptionsSchema.prefault({}),
  allow: ChannelAllowSchema.prefault({}),
  /** Skip the token check with the platform (tests, or a platform that is down right now). */
  skip_verify: z.boolean().default(false),
});
export type ChannelConnectorCreate = z.input<typeof ChannelConnectorCreateSchema>;

export const ChannelConnectorPatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  owner_only: z.boolean().optional(),
  /** Replace the token (write-only). */
  token: z.string().trim().min(8).max(500).optional(),
  app_token: z.string().trim().min(8).max(500).optional(),
  options: ChannelOptionsSchema.optional(),
  allow: ChannelAllowSchema.optional(),
});
export type ChannelConnectorPatch = z.input<typeof ChannelConnectorPatchSchema>;

export const ChannelVerifySchema = z.object({
  platform: z.enum(CHANNEL_PLATFORMS),
  token: z.string().trim().min(8).max(500),
  app_token: z.string().trim().min(8).max(500).optional(),
  options: ChannelOptionsSchema.prefault({}),
});
export type ChannelVerify = z.input<typeof ChannelVerifySchema>;

export interface ChannelVerifyResult {
  ok: boolean;
  bot: ChannelBotInfo | null;
  invite_url: string | null;
  /** Things to fix on the platform side ("turn on the Message Content intent"). */
  warnings: string[];
  error: string | null;
}

// ---- identities and linking -----------------------------------------------------------------------------------

export interface ChannelIdentity {
  id: string;
  connector_id: string;
  platform: ChannelPlatform;
  platform_user_id: string;
  /** As the platform showed it when last seen. */
  platform_name: string;
  acts_as: { kind: 'user'; id: string; name: string; role: string | null } | { kind: 'key'; id: string; name: string };
  scopes: ChannelScope[];
  max_mode: ChannelMode;
  messages_per_minute: number;
  notify: boolean;
  enabled: boolean;
  /** The direct-message chat used for notifications. */
  dm_chat_id: string | null;
  created_at: number;
  last_seen_at: number | null;
}

export const ChannelLinkCodeCreateSchema = z.object({
  /** Limit the code to one connector (default: any). */
  connector_id: z.string().max(64).optional(),
  /** Admin only: the identity acts as this API key instead of the signed-in user. */
  key_id: z.string().max(64).optional(),
  scopes: z.array(z.enum(CHANNEL_SCOPES)).min(1).optional(),
  max_mode: z.enum(CHANNEL_MODES).optional(),
});
export type ChannelLinkCodeCreate = z.input<typeof ChannelLinkCodeCreateSchema>;

export interface ChannelLinkCode {
  code: string;
  expires_at: number;
  /** What to send in the chat. */
  command: string;
}

export const ChannelIdentityPatchSchema = z.object({
  scopes: z.array(z.enum(CHANNEL_SCOPES)).optional(),
  max_mode: z.enum(CHANNEL_MODES).optional(),
  messages_per_minute: z.number().int().min(1).max(600).optional(),
  notify: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
export type ChannelIdentityPatch = z.input<typeof ChannelIdentityPatchSchema>;

export const ChannelTestSchema = z.object({
  identity_id: z.string().max(64).optional(),
  text: z.string().max(2000).optional(),
});

export const ChannelNotifySchema = z.object({
  title: z.string().max(200).optional(),
  text: z.string().min(1).max(20_000),
  level: z.enum(['info', 'success', 'failure']).default('info'),
});
export type ChannelNotify = z.input<typeof ChannelNotifySchema>;

export interface ChannelPlatformInfo {
  platform: ChannelPlatform;
  label: string;
  /** Short note for the "Add a connector" picker. */
  summary: string;
  /** Needs a public address (none of the built ones do by default). */
  needs_public_url: boolean;
}

/** `GET /api/channels`. */
export interface ChannelsOverview {
  enabled: boolean;
  platforms: ChannelPlatformInfo[];
  connectors: ChannelConnector[];
  identities: ChannelIdentity[];
  commands: ChannelCommandInfo[];
  defaults: ChannelsConfig['defaults'];
  allow_bypass: boolean;
  router: { enabled: boolean; model: string | null };
  /** Media shortcuts and voice notes need the generators. */
  media_available: boolean;
  public_base_url: string;
  /** May this caller add and change connectors (`admin`). */
  can_manage: boolean;
}

// ---- commands --------------------------------------------------------------------------------------------------

export interface ChannelCommandInfo {
  name: string;
  args: string;
  description: string;
}

/** The same commands on every platform (Telegram `/x`, Discord slash commands, Slack `/moonpie x`, Matrix `!x` or `/x`). */
export const CHANNEL_COMMANDS: readonly ChannelCommandInfo[] = [
  { name: 'help', args: '', description: 'What I can do and the commands' },
  { name: 'link', args: '<code>', description: 'Link this chat account with a code from the web UI' },
  { name: 'new', args: '[project] [prompt]', description: 'Start a new session (in a project, with a first message)' },
  { name: 'sessions', args: '', description: 'Your recent sessions, numbered' },
  { name: 'switch', args: '<name|number>', description: 'Talk to another session' },
  { name: 'status', args: '', description: 'Running agents, the queue and the GPUs at a glance' },
  { name: 'stop', args: '', description: 'Interrupt the current session' },
  { name: 'approve', args: '', description: 'Allow the waiting tool call' },
  { name: 'deny', args: '[reason]', description: 'Refuse the waiting tool call' },
  { name: 'mode', args: 'ask|auto', description: 'Permission mode of the current session' },
  { name: 'model', args: '[id]', description: 'Model for new sessions (no id: list them)' },
  { name: 'projects', args: '', description: 'Your projects' },
  { name: 'schedules', args: '[pause|resume|run <n>]', description: 'Scheduled tasks: list, pause, resume, run now' },
  { name: 'image', args: '<prompt>', description: 'Make a picture' },
  { name: 'sound', args: '<prompt>', description: 'Make a sound effect' },
  { name: 'video', args: '<prompt>', description: 'Make a short video' },
  { name: 'say', args: '<text>', description: 'Speak text aloud' },
  { name: 'bake', args: '[recipe] [the blank]', description: 'Run one of your recipes (no recipe: list them)' },
  { name: 'wish', args: '[what you want]', description: 'Leave a wish for tonight\'s Moonlight Shift (no text: the list)' },
  { name: 'notify', args: 'on|off', description: 'Get notified here when agents and schedules finish' },
  { name: 'whoami', args: '', description: 'Who this chat account is linked to, and what it may do' },
  { name: 'unlink', args: '', description: 'Remove the link of this chat account' },
];

export const CHANNEL_PLATFORM_INFO: readonly ChannelPlatformInfo[] = [
  { platform: 'telegram', label: 'Telegram', summary: 'A bot from @BotFather. Long polling: nothing exposed to the internet.', needs_public_url: false },
  { platform: 'discord', label: 'Discord', summary: 'A bot application. Outbound gateway connection; DMs and the channels you allow.', needs_public_url: false },
  { platform: 'slack', label: 'Slack', summary: 'A Slack app in Socket Mode: no public URL needed.', needs_public_url: false },
  { platform: 'matrix', label: 'Matrix', summary: 'Any Matrix homeserver (Element and others), with a bot account.', needs_public_url: false },
];

export const CHANNEL_ROUTES = {
  overview: '/api/channels',
  verify: '/api/channels/verify',
  connectors: '/api/channels/connectors',
  connector: '/api/channels/connectors/:id',
  connectorRestart: '/api/channels/connectors/:id/restart',
  connectorTest: '/api/channels/connectors/:id/test',
  linkCodes: '/api/channels/link-codes',
  identities: '/api/channels/identities',
  identity: '/api/channels/identities/:id',
  notify: '/api/channels/notify',
  telegramWebhook: '/api/channels/webhook/telegram/:id',
} as const;
