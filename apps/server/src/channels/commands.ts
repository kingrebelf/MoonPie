import { CHANNEL_COMMANDS, CHANNEL_MODES, PERMISSION_MODE_RANK, aboutGpuTime, formatGpuTime, type ChannelMode } from '@moonpie/shared';
import { moonlightHooks } from '../moonlight/hooks.js';
import { chatFileOf } from '../recipes/files.js';
import { recipeHooks } from '../recipes/hooks.js';
import { waitForRun } from '../recipes/tools.js';
import type { SessionRow } from '../agents/store.js';
import type { AppContext } from '../context.js';
import { toApiError } from '../http/errors.js';
import { monitorHooks } from '../monitor/hooks.js';
import { nowS } from '../util/misc.js';
import type { Actor } from './bridge.js';
import type { Button, ChatRef, InboundMessage, OutboundMessage } from './connector.js';
import { oneLine } from './format.js';
import type { MediaKind } from './router.js';
import type { ChannelService, Runtime } from './service.js';
import { chatKeyOf } from './service.js';
import type { ChatRow, IdentityRow } from './store.js';

export interface ParsedCommand {
  name: string;
  args: string;
}

const ALIASES: Record<string, string> = { start: 'help', commands: 'help', h: 'help', ls: 'sessions', sw: 'switch', cancel: 'stop', yes: 'approve', no: 'deny', img: 'image', tts: 'say', me: 'whoami' };
const KNOWN = new Set(CHANNEL_COMMANDS.map((command) => command.name));

/** `/name args` → the command, or null for ordinary text (and for unknown `/words`, which go to the agent). */
export function parseCommand(text: string): ParsedCommand | null {
  const match = /^\/([A-Za-z_]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const raw = (match[1] as string).toLowerCase();
  const name = ALIASES[raw] ?? raw;
  if (!KNOWN.has(name)) return null;
  return { name, args: (match[2] ?? '').trim() };
}

const ago = (seconds: number): string => (seconds < 90 ? 'just now' : seconds < 5400 ? `${Math.round(seconds / 60)} min ago` : seconds < 172_800 ? `${Math.round(seconds / 3600)} h ago` : `${Math.round(seconds / 86_400)} d ago`);
const STATE_ICON: Record<string, string> = { running: '▶️', queued: '⏳', awaiting_permission: '🔐', awaiting_input: '❓', finished: '✅', failed: '❌', interrupted: '⏹', idle: '·' };

interface Who {
  identity: IdentityRow;
  actor: Actor;
  chat: ChatRow;
}

/** The commands, the same on every platform. */
export class CommandRunner {
  constructor(private readonly service: ChannelService) {}

  private get ctx(): AppContext {
    return this.service.ctx;
  }

  private say(runtime: Runtime, where: ChatRef, message: OutboundMessage | string): Promise<string | null> {
    return this.service.reply(runtime, where, typeof message === 'string' ? { text: message } : message);
  }

  private can(who: Who, scope: string): boolean {
    return this.service.allowed(who.identity, who.actor.principal, scope);
  }

  async run(runtime: Runtime, event: InboundMessage, command: ParsedCommand, who: Who): Promise<void> {
    const where = event.chat;
    const bridge = this.service.deps.bridge;
    const needAgents = (): boolean => {
      if (bridge.available && this.can(who, 'agents')) return true;
      void this.say(runtime, where, bridge.available ? 'This chat account may not run agents (no "agents" scope).' : 'Agents are turned off on this server.');
      return false;
    };
    try {
      switch (command.name) {
        case 'help':
          await this.help(runtime, where, who);
          return;
        case 'whoami':
          await this.whoami(runtime, event, who);
          return;
        case 'unlink':
          this.service.store.deleteIdentity(who.identity.id);
          who.chat.identity_id = null;
          who.chat.session_id = null;
          this.ctx.audit.record({ action: 'channel.unlink', actor: who.actor.principal, target: who.identity.id, detail: { connector: runtime.row.id, platform: runtime.row.platform, platform_user_id: who.identity.platform_user_id } });
          await this.say(runtime, where, { text: 'Unlinked. This chat account can no longer use the bot; link it again with a new code from the web UI.', format: 'plain' });
          return;
        case 'notify': {
          const on = /^(on|yes|1|true)$/i.test(command.args) ? true : /^(off|no|0|false)$/i.test(command.args) ? false : null;
          if (on === null) {
            await this.say(runtime, where, `Notifications are ${who.identity.notify ? 'on' : 'off'}. Send /notify on or /notify off.`);
            return;
          }
          this.service.store.updateIdentity(who.identity.id, { notify: on, ...(event.chat.type === 'dm' ? { dm_chat_id: event.chat.chatId } : {}) });
          await this.say(runtime, where, on ? '🔔 I will message you here when scheduled tasks and long jobs finish.' : '🔕 No more notifications here.');
          return;
        }
        case 'status':
          await this.status(runtime, where, who.actor, who.identity);
          return;
        case 'projects':
          if (!needAgents()) return;
          await this.projects(runtime, where, who);
          return;
        case 'sessions':
          if (!needAgents()) return;
          await this.sessions(runtime, where, who);
          return;
        case 'switch':
          if (!needAgents()) return;
          await this.switchTo(runtime, where, who, command.args);
          return;
        case 'new':
          if (!needAgents()) return;
          await this.newSession(runtime, event, who, command.args);
          return;
        case 'stop': {
          if (!needAgents()) return;
          const row = bridge.sessionOrNull(who.actor, who.chat.session_id, true);
          if (!row) {
            await this.say(runtime, where, 'There is no current session in this chat.');
            return;
          }
          const stopped = bridge.interrupt(row);
          await this.say(runtime, where, stopped ? `⏹ Stopping **${row.title}**.` : `**${row.title}** is not running.`);
          return;
        }
        case 'approve':
        case 'deny':
          if (!needAgents()) return;
          await this.answerPermission(runtime, event, who, command.name === 'approve' ? 'allow_once' : 'deny', command.args);
          return;
        case 'mode':
          if (!needAgents()) return;
          await this.mode(runtime, where, who, command.args);
          return;
        case 'model':
          await this.model(runtime, where, who, command.args);
          return;
        case 'schedules':
          await this.schedules(runtime, where, who, command.args);
          return;
        case 'image':
        case 'sound':
        case 'video':
        case 'say': {
          const kind: MediaKind = command.name === 'say' ? 'speech' : (command.name as MediaKind);
          await this.media(runtime, event, who.actor, who.identity, kind, command.args);
          return;
        }
        case 'bake':
          await this.bake(runtime, event, who, command.args);
          return;
        case 'wish':
          await this.wish(runtime, event, who, command.args);
          return;
        default:
          await this.help(runtime, where, who);
      }
    } catch (error) {
      await this.say(runtime, where, { text: `That did not work: ${toApiError(error).message}`, format: 'plain' });
    } finally {
      this.service.saveChat(who.chat);
    }
  }

  private async help(runtime: Runtime, where: ChatRef, who: Who): Promise<void> {
    const current = this.service.deps.bridge.sessionOrNull(who.actor, who.chat.session_id);
    const lines = [
      '**Moon-Pie** — write what you need and I pick the right session (or start one). Reply to one of my messages to keep talking to that session.',
      current ? `Current session: **${current.title}** (${this.service.deps.bridge.projectName(current.project_id)})` : 'No current session yet.',
      '',
      ...CHANNEL_COMMANDS.filter((command) => command.name !== 'link').map((command) => `/${command.name}${command.args ? ` ${command.args}` : ''} — ${command.description}`),
    ];
    await this.say(runtime, where, lines.join('\n'));
  }

  private async whoami(runtime: Runtime, event: InboundMessage, who: Who): Promise<void> {
    const api = this.service.identityApi(who.identity);
    const bridge = this.service.deps.bridge;
    const current = bridge.sessionOrNull(who.actor, who.chat.session_id);
    await this.say(runtime, event.chat, {
      text: '',
      card: {
        title: `${event.user.displayName} → ${api.acts_as.kind === 'user' ? `user ${api.acts_as.name}` : `key ${api.acts_as.name}`}`,
        color: 'info',
        fields: [
          { name: 'Scopes', value: api.scopes.join(', ') },
          { name: 'Highest mode', value: bridge.available ? bridge.maxMode(who.actor) : api.max_mode },
          { name: 'Rate', value: `${api.messages_per_minute} messages / minute` },
          { name: 'Notifications', value: api.notify ? 'on' : 'off' },
          { name: 'Current session', value: current ? current.title : 'none' },
          { name: `${runtime.row.platform} id`, value: who.identity.platform_user_id },
        ],
      },
    });
  }

  async status(runtime: Runtime, where: ChatRef, actor: Actor, identity: IdentityRow): Promise<void> {
    const fields: { name: string; value: string }[] = [];
    const bridge = this.service.deps.bridge;
    if (bridge.available) {
      const stats = bridge.stats(actor);
      fields.push({ name: 'Agents', value: `${stats.mine} yours running · ${stats.server} on the server · ${stats.waiting} waiting · ${stats.awaiting} need approval` });
      const active = bridge.recentSessions(actor, 30).filter((row) => ['running', 'queued', 'awaiting_permission', 'awaiting_input'].includes(row.state)).slice(0, 5);
      if (active.length) fields.push({ name: 'Active', value: active.map((row) => `${STATE_ICON[row.state] ?? ''} ${oneLine(row.title, 40)}`).join('\n') });
    }
    const models = this.ctx.models.list().map((model) => model.id);
    const queues = this.ctx.queue.snapshot(models).filter((queue) => queue.waiting > 0 || queue.running > 0);
    fields.push({ name: 'LLM queue', value: queues.length ? queues.map((queue) => `${queue.model}: ${queue.running} running, ${queue.waiting} waiting`).join('\n') : 'idle' });
    if (this.service.allowed(identity, actor.principal, 'monitor:read') || this.service.allowed(identity, actor.principal, 'agents')) {
      const pool = monitorHooks(this.ctx).pool?.() ?? null;
      if (pool?.gpus.length) {
        fields.push({
          name: 'GPUs',
          value: pool.gpus.map((gpu) => {
            const residents = gpu.residents.map((id) => id.split('@')[0]).join(', ');
            return `GPU ${gpu.index}: ${Math.round(gpu.vram_used_mb / 1024)}/${Math.round(gpu.vram_total_mb / 1024)} GB${residents ? ` · ${residents}` : ''}${gpu.draining ? ' · draining' : ''}`;
          }).join('\n'),
        });
        const waiting = pool.queues.filter((queue) => queue.waiting > 0);
        if (waiting.length) fields.push({ name: 'Generators', value: waiting.map((queue) => `${queue.model}: ${queue.waiting} waiting${queue.waiting_reason ? ` (${oneLine(queue.waiting_reason, 60)})` : ''}`).join('\n') });
      }
    }
    await this.say(runtime, where, { text: '', card: { title: 'Server status', color: 'info', fields } });
  }

  private async projects(runtime: Runtime, where: ChatRef, who: Who): Promise<void> {
    const list = this.service.deps.bridge.projects(who.actor);
    if (list.length === 0) {
      await this.say(runtime, where, 'No projects yet. /new <your task> starts one called "Chat", or create projects in the web UI.');
      return;
    }
    const lines = list.slice(0, 25).map((project) => `• **${project.name}** — ${project.session_count} session${project.session_count === 1 ? '' : 's'}${project.description ? ` · ${oneLine(project.description, 60)}` : ''}`);
    await this.say(runtime, where, `${lines.join('\n')}\n\n/new <project> <task> starts a session in one.`);
  }

  private async sessions(runtime: Runtime, where: ChatRef, who: Who): Promise<void> {
    const bridge = this.service.deps.bridge;
    const rows = bridge.recentSessions(who.actor, 10);
    if (rows.length === 0) {
      await this.say(runtime, where, 'No sessions yet. Just write what you need, or /new <project> <task>.');
      return;
    }
    who.chat.listing = rows.map((row) => row.id);
    const now = nowS();
    const lines = rows.map((row, index) => `${index + 1}. ${STATE_ICON[row.state] ?? ''} **${oneLine(row.title, 50)}** — ${bridge.projectName(row.project_id)} · ${ago(now - row.updated_at)}${row.id === who.chat.session_id ? ' ← current' : ''}`);
    const id = runtime.connector.buttons ? this.service.addAction(who.identity.id, runtime.row.id, chatKeyOf(where), { kind: 'switch', sessionIds: rows.map((row) => row.id) }) : null;
    const buttons: Button[][] = id ? [rows.slice(0, 5).map((_, index) => ({ label: String(index + 1), data: `${id}:${index}` })), rows.slice(5, 10).map((_, index) => ({ label: String(index + 6), data: `${id}:${index + 5}` }))].filter((row) => row.length > 0) : [];
    await this.say(runtime, where, { text: `${lines.join('\n')}\n\n/switch <number or name> to talk to one.`, buttons });
  }

  private async switchTo(runtime: Runtime, where: ChatRef, who: Who, args: string): Promise<void> {
    const bridge = this.service.deps.bridge;
    if (!args) {
      await this.say(runtime, where, 'Which one? /switch <number from /sessions> or /switch <part of the title>.');
      return;
    }
    let row: SessionRow | null = null;
    if (/^\d{1,2}$/.test(args)) {
      const listing = who.chat.listing.length ? who.chat.listing : bridge.recentSessions(who.actor, 10).map((session) => session.id);
      row = bridge.sessionOrNull(who.actor, listing[Number(args) - 1] ?? null, true);
    } else if (/^ses_/.test(args)) {
      row = bridge.sessionOrNull(who.actor, args, true);
    } else {
      const wanted = args.toLowerCase();
      const rows = bridge.recentSessions(who.actor, 50);
      row = rows.find((session) => session.title.toLowerCase() === wanted) ?? rows.find((session) => session.title.toLowerCase().includes(wanted)) ?? rows.find((session) => bridge.projectName(session.project_id).toLowerCase().includes(wanted)) ?? null;
    }
    if (!row) {
      await this.say(runtime, where, 'I did not find that session. /sessions lists yours.');
      return;
    }
    who.chat.session_id = row.id;
    await this.say(runtime, where, `→ continuing **${row.title}** (project *${bridge.projectName(row.project_id)}*)`);
  }

  private async newSession(runtime: Runtime, event: InboundMessage, who: Who, args: string): Promise<void> {
    const bridge = this.service.deps.bridge;
    const words = args.split(/\s+/).filter(Boolean);
    let projectId: string | null = null;
    let prompt = args;
    // The longest run of leading words that names a project exactly (or its id) is the project.
    const projects = bridge.projects(who.actor);
    for (let count = Math.min(4, words.length); count >= 1 && !projectId; count -= 1) {
      const candidate = words.slice(0, count).join(' ').toLowerCase();
      const found = projects.find((project) => project.id === candidate || project.name.toLowerCase() === candidate);
      if (found) {
        projectId = found.id;
        prompt = words.slice(count).join(' ');
      }
    }
    if (!projectId) {
      const current = bridge.sessionOrNull(who.actor, who.chat.session_id);
      projectId = current?.project_id ?? null;
    }
    const row = await this.service.newSession(runtime, event.chat, who.actor, who.identity, who.chat, projectId, prompt ? oneLine(prompt, 60) : 'Chat session');
    if (!row) return;
    if (prompt) {
      await this.service.deliver(runtime, event.chat, event.messageId, who.actor, who.chat, row, prompt, [], 'new');
      return;
    }
    who.chat.session_id = row.id;
    await this.say(runtime, event.chat, `→ new session **${row.title}** (project *${bridge.projectName(row.project_id)}*). What should it do?`);
  }

  private async answerPermission(runtime: Runtime, event: InboundMessage, who: Who, decision: 'allow_once' | 'deny', reason: string): Promise<void> {
    const entry = this.service.pendingPermission(runtime.row.id, chatKeyOf(event.chat), who.identity.id);
    if (entry) {
      const ok = await this.service.resolvePermission(runtime, who.actor, entry, decision, decision === 'deny' && reason ? reason : undefined, event.user.displayName);
      if (!ok) await this.say(runtime, event.chat, 'That request is no longer waiting.');
      return;
    }
    // No prompt of ours (asked while we were not watching): the current session's oldest open request.
    const bridge = this.service.deps.bridge;
    const row = bridge.sessionOrNull(who.actor, who.chat.session_id, true);
    const request = row ? bridge.toApi(row).pending_permissions[0] : undefined;
    if (!row || !request) {
      await this.say(runtime, event.chat, 'Nothing is waiting for approval here.');
      return;
    }
    bridge.resolvePermission(who.actor, row, request.id, decision, decision === 'deny' && reason ? reason : undefined);
    await this.say(runtime, event.chat, `${decision === 'deny' ? '⛔ Denied' : '✅ Allowed'}: \`${request.tool}\` ${oneLine(request.summary, 120)}`);
  }

  private async mode(runtime: Runtime, where: ChatRef, who: Who, args: string): Promise<void> {
    const bridge = this.service.deps.bridge;
    const cap = bridge.maxMode(who.actor);
    const wanted = args.toLowerCase() as ChannelMode;
    if (!CHANNEL_MODES.includes(wanted)) {
      await this.say(runtime, where, `Mode is ${who.chat.mode ?? 'the server default'} for new sessions here (at most "${cap}"). /mode ask or /mode auto.`);
      return;
    }
    if (PERMISSION_MODE_RANK[wanted] > PERMISSION_MODE_RANK[cap]) {
      await this.say(runtime, where, `"${wanted}" is above what this chat may use ("${cap}"). The owner can raise an identity's ceiling in Settings → Channels.`);
      return;
    }
    who.chat.mode = wanted;
    const row = bridge.sessionOrNull(who.actor, who.chat.session_id, true);
    if (row) await bridge.setMode(who.actor, row, wanted);
    await this.say(runtime, where, `Mode: **${wanted}**${row ? ` for **${row.title}** and` : ' for'} new sessions in this chat.`);
  }

  private async model(runtime: Runtime, where: ChatRef, who: Who, args: string): Promise<void> {
    const principal = who.actor.principal;
    const allowed = this.ctx.models.list().filter((model) => this.ctx.models.allowedFor(this.ctx.accounts.models(principal), model));
    if (!args) {
      const lines = allowed.map((model) => `• ${model.id}${model.id === who.chat.model ? ' ← new sessions here' : ''}`);
      await this.say(runtime, where, `${lines.join('\n') || 'No models.'}\n\n/model <id> picks one for new sessions in this chat.`);
      return;
    }
    if (/^(default|reset)$/i.test(args)) {
      who.chat.model = null;
      await this.say(runtime, where, 'New sessions here use the server default model.');
      return;
    }
    const admission = this.ctx.llm.admit(principal, args);
    who.chat.model = admission.model.id;
    await this.say(runtime, where, `New sessions here use **${admission.model.id}**. (A running session keeps its model.)`);
  }

  private async schedules(runtime: Runtime, where: ChatRef, who: Who, args: string): Promise<void> {
    const api = this.service.deps.api;
    if (!api.has('GET', '/api/schedules')) {
      await this.say(runtime, where, 'Scheduled tasks are not installed on this server.');
      return;
    }
    const allowed = (scope: string): boolean => this.can(who, scope);
    const listing = await api.call<{ schedules?: { id: string; name: string; enabled: boolean; status?: string; summary?: string; next_run_at: number | null; last_run?: { state?: string; finished_at?: number | null } | null }[] }>(who.actor.principal, 'GET', '/api/schedules', { allowed });
    const list = listing.schedules ?? [];
    const [verb, which] = args.split(/\s+/, 2);
    if (verb && /^(pause|resume|run)$/i.test(verb)) {
      const index = Number(which) - 1;
      const target = Number.isInteger(index) && index >= 0 ? list[index] : list.find((item) => item.name.toLowerCase().includes(String(which ?? '').toLowerCase()) && which);
      if (!target) {
        await this.say(runtime, where, `Which one? /schedules ${verb.toLowerCase()} <number>.`);
        return;
      }
      const path = `/api/schedules/${encodeURIComponent(target.id)}/${verb.toLowerCase()}`;
      await api.call(who.actor.principal, 'POST', path, { allowed });
      this.ctx.audit.record({ action: `channel.schedule_${verb.toLowerCase()}`, actor: who.actor.principal, target: target.id, detail: { ...who.actor.via } });
      await this.say(runtime, where, `${verb.toLowerCase() === 'run' ? '▶️ Started' : verb.toLowerCase() === 'pause' ? '⏸ Paused' : '▶️ Resumed'} **${target.name}**.`);
      return;
    }
    if (list.length === 0) {
      await this.say(runtime, where, 'No scheduled tasks. Make them in the web UI (Schedules).');
      return;
    }
    const lines = list.slice(0, 20).map((item, index) => {
      const next = item.next_run_at ? new Date(item.next_run_at * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—';
      return `${index + 1}. ${item.enabled ? '🟢' : '⏸'} **${item.name}** — ${item.summary ? oneLine(item.summary, 50) : ''} · next ${next}${item.last_run?.state ? ` · last ${item.last_run.state}` : ''}`;
    });
    await this.say(runtime, where, `${lines.join('\n')}\n\n/schedules pause|resume|run <number>`);
  }

  /** A media shortcut. Runs in the background so the chat stays responsive; the file is posted when ready. */
  async media(runtime: Runtime, event: InboundMessage, actor: Actor, identity: IdentityRow, kind: MediaKind, prompt: string): Promise<void> {
    const media = this.service.deps.media;
    const word = { image: 'a picture', sound: 'a sound', video: 'a video', speech: 'speech' }[kind];
    if (!prompt.trim()) {
      await this.say(runtime, event.chat, `What should it be? For example: /${kind === 'speech' ? 'say Good morning!' : `${kind} a red fox in the snow`}`);
      return;
    }
    if (!media.installed) {
      await this.say(runtime, event.chat, 'The generators are not installed on this server.');
      return;
    }
    if (!this.service.allowed(identity, actor.principal, media.scopeOf(kind))) {
      await this.say(runtime, event.chat, `This chat account may not make ${word} (no "${media.scopeOf(kind)}" scope).`);
      return;
    }
    await this.say(runtime, event.chat, { text: `${kind === 'video' ? '🎬 Making a video; this takes a few minutes. I will post it here.' : `⏳ Making ${word}…`}`, format: 'plain', replyTo: event.messageId });
    this.ctx.audit.record({ action: 'channel.media', actor: actor.principal, target: kind, detail: { ...actor.via } });
    void (async () => {
      const typing = setInterval(() => void runtime.connector.typing(event.chat).catch(() => undefined), 4500);
      typing.unref();
      try {
        const file = await media.make(actor.principal, kind, prompt);
        await this.service.replyFile(runtime, event.chat, file, event.messageId);
      } catch (error) {
        await this.say(runtime, event.chat, { text: `Could not make ${word}: ${toApiError(error).message}`, format: 'plain' });
      } finally {
        clearInterval(typing);
      }
    })();
  }
  /** `/bake [recipe] [the blank]`: run a recipe (docs/RECIPES.md) as the linked account and post what it made. */
  async bake(runtime: Runtime, event: InboundMessage, who: Who, args: string): Promise<void> {
    const recipes = recipeHooks(this.ctx).get();
    const where = event.chat;
    if (!recipes) {
      await this.say(runtime, where, 'Recipes are not available on this server.');
      return;
    }
    const principal = who.actor.principal;
    const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const [name = '', ...rest] = args.split(/\s+/).filter(Boolean);
    if (!name) {
      const all = recipes.list(principal);
      await this.say(runtime, where, all.length ? ['**Your recipes** — /bake <recipe> <the blank>', ...all.slice(0, 20).map((r) => `• \`${slug(r.recipe.name)}\` — ${r.recipe.blanks[0]?.label ?? 'no blank'}${r.recipe.blanks[0]?.example ? ` (e.g. ${oneLine(r.recipe.blanks[0].example, 60)})` : ''}`)].join('\n') : 'There are no recipes yet. Make one on the Workflows page.');
      return;
    }
    const found = recipes.find(principal, name);
    // Each kind the recipe makes must be one this chat link may make (the link can be narrower than the account).
    const scopes: Record<string, string> = { image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'sound', video: 'video', speech: 'voice', llm: 'llm' };
    const denied = found.doc.steps.map((step) => scopes[step.kind]).find((scope) => scope && !this.can(who, scope));
    if (denied) {
      await this.say(runtime, where, `This chat account may not run that recipe (no "${denied}" scope).`);
      return;
    }
    const run = recipes.startById(principal, found.id, rest.join(' '), { trigger: 'channel' });
    this.ctx.audit.record({ action: 'channel.bake', actor: principal, target: run.id, detail: { ...who.actor.via, recipe: found.id } });
    await this.say(runtime, where, { text: `🥧 Baking ${found.doc.name}: ${found.doc.steps.map((step) => step.title || step.kind).join(' → ')}. I will post the results here.`, format: 'plain', replyTo: event.messageId });
    void (async () => {
      try {
        const done = (await waitForRun(recipes, run.id, undefined)) ?? run;
        const jobs = this.service.deps.media.jobs();
        const lines = [`${done.state === 'succeeded' ? '✅' : '❌'} **${done.recipe_name}** ${done.state === 'succeeded' ? 'is ready' : `stopped: ${done.error ?? done.state}`}`];
        for (const step of done.steps) if (step.fields) for (const [field, text] of Object.entries(step.fields)) lines.push(`_${field}_: ${oneLine(text, 300)}`);
        await this.say(runtime, where, lines.join('\n'));
        for (const step of done.steps) {
          const record = step.result && jobs ? jobs.get(step.result) : null;
          const file = record && jobs ? chatFileOf(jobs, record, `${step.title} · \`${record.id}\``) : null;
          if (file) await this.service.replyFile(runtime, where, file);
        }
      } catch (error) {
        await this.say(runtime, where, { text: `The recipe did not finish: ${toApiError(error).message}`, format: 'plain' });
      }
    })();
  }

  /** `/wish [text]`: leave a wish for tonight's Moonlight Shift (docs/MOONLIGHT.md), or show the list. */
  async wish(runtime: Runtime, event: InboundMessage, who: Who, args: string): Promise<void> {
    const moonlight = moonlightHooks(this.ctx).get();
    const where = event.chat;
    if (!moonlight) {
      await this.say(runtime, where, 'Moonlight Shift is not available on this server.');
      return;
    }
    const principal = who.actor.principal;
    if (!args.trim()) {
      const status = moonlight.status(principal);
      const waiting = status.wishes.filter((wish) => wish.state === 'waiting');
      await this.say(runtime, where, waiting.length
        ? [`🌙 **Tonight's wish list** (${status.window.start} to ${status.window.end}) — ${aboutGpuTime(status.total.gpu_s)} of GPU time`, ...waiting.map((wish) => `• ${oneLine(wish.text, 80)} — ${formatGpuTime(wish.estimate.gpu_s)}`)].join('\n')
        : `🌙 The wish list is empty. Send /wish and what you want, for example: /wish 20 logo ideas for the bakery`);
      return;
    }
    const wish = moonlight.addWish(principal, { text: args.trim().slice(0, 500) }, 'chat');
    this.ctx.audit.record({ action: 'channel.wish', actor: principal, target: wish.id, detail: { ...who.actor.via } });
    const status = moonlight.status(principal);
    await this.say(runtime, where, { text: `🌙 On tonight's list: ${wish.text} (${aboutGpuTime(wish.estimate.gpu_s)} of GPU time, ${wish.estimate.jobs} job${wish.estimate.jobs === 1 ? '' : 's'}). ${status.enabled ? `The shift runs ${status.window.start} to ${status.window.end}.` : 'The night shift is turned off on this server right now.'}`, format: 'plain', replyTo: event.messageId });
  }
}
