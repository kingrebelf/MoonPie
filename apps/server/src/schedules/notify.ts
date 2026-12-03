import { createHmac } from 'node:crypto';
import type { ScheduleNotification, ScheduleRun } from '@moonpie/shared';
import { channelHooks } from '../channels/hooks.js';
import type { AppContext } from '../context.js';
import type { MailContent } from '../mail/message.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, nowS } from '../util/misc.js';
import { guardedFetch, type Resolver } from '../util/ssrf.js';
import type { ScheduleRow } from './store.js';

export interface NotifyDeps {
  ctx: AppContext;
  /** The run as the API shows it. */
  runApi: (run: ScheduleRun['id']) => ScheduleRun | null;
  saveInApp: (notification: ScheduleNotification & { owner: string }) => void;
  webhookTimeoutS: () => number;
  /** Test hooks: never set from request data. */
  test?: { allowAddresses?: readonly string[]; resolver?: Resolver };
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);

/** Does this outcome call for a notification under the schedule's rule? */
export function wants(on: ScheduleRow['notify']['on'], status: ScheduleRun['status']): boolean {
  if (on === 'never') return false;
  if (on === 'always') return status !== 'skipped';
  if (on === 'success') return status === 'succeeded';
  return status === 'failed' || status === 'timed_out';
}

function statusWord(status: ScheduleRun['status']): string {
  return { succeeded: 'succeeded', failed: 'failed', timed_out: 'timed out', cancelled: 'was cancelled', skipped: 'was skipped', queued: 'is queued', running: 'is running' }[status];
}

/** `X-MoonPie-Signature`: `sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">` with the schedule's webhook secret. */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/** Where links in notifications point: `settings.mail.base_url` when set, else a path. */
export function absolute(ctx: AppContext, path: string): string {
  const base = ctx.config.settings.mail.base_url.trim().replace(/\/+$/, '');
  return base ? `${base}${path}` : path;
}

/** The verified address a schedule's notifications go to: its user's, or for a key the user who created the key. */
export function recipientOf(ctx: AppContext, schedule: Pick<ScheduleRow, 'user_id' | 'key_id'>): string | null {
  let userId = schedule.user_id;
  if (!userId && schedule.key_id) {
    // `created_by` is the creating principal (`user:<id>`), or `system` for keys made on the command line.
    const createdBy = ctx.keys.get(schedule.key_id)?.created_by ?? '';
    userId = createdBy.startsWith('user:') ? createdBy.slice(5) : null;
  }
  if (!userId) return null;
  const user = ctx.users.get(userId);
  return user && !user.disabled ? user.email : null;
}

export function mailFor(schedule: ScheduleRow, run: ScheduleRun, link: string, server: string): MailContent {
  const ok = run.status === 'succeeded';
  const subject = `${ok ? 'Done' : 'Problem'}: scheduled task "${schedule.name}" ${statusWord(run.status)}`;
  const answer = run.final_text.trim().slice(0, 2000);
  const lines = [
    `Your scheduled task "${schedule.name}" on ${server} ${statusWord(run.status)}.`,
    '',
    run.error ? `What went wrong: ${run.error}` : '',
    answer ? `The agent's answer:\n\n${answer}${run.final_text.length > 2000 ? '\n[...]' : ''}` : '',
    '',
    `Details and the full transcript: ${link}`,
    '',
    'You get this email because the schedule notifies by email. Change it in the schedule\'s "Tell me" settings.',
  ].filter((line, index, all) => line !== '' || (all[index - 1] ?? '') !== '');
  const html = `<p>Your scheduled task <strong>${escapeHtml(schedule.name)}</strong> on ${escapeHtml(server)} ${statusWord(run.status)}.</p>`
    + (run.error ? `<p><strong>What went wrong:</strong> ${escapeHtml(run.error)}</p>` : '')
    + (answer ? `<p><strong>The agent's answer:</strong></p><pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(answer)}${run.final_text.length > 2000 ? '\n[...]' : ''}</pre>` : '')
    + `<p><a href="${escapeHtml(link)}">Details and the full transcript</a></p>`
    + '<p style="color:#777;font-size:12px">You get this email because the schedule notifies by email. Change it in the schedule\'s "Tell me" settings.</p>';
  return { subject, text: lines.join('\n'), html };
}

/**
 * Tell the schedule's owner how a run ended, on every channel the schedule asks for. Returns what happened per
 * channel (`sent`, `failed: <why>`, `skipped: <why>`). Never throws.
 */
export async function deliver(deps: NotifyDeps, schedule: ScheduleRow, run: ScheduleRun, webhookSecret: string | null): Promise<Record<string, string>> {
  const results: Record<string, string> = {};
  const notify = schedule.notify;
  if (!wants(notify.on, run.status)) return results;
  const ok = run.status === 'succeeded';
  const link = absolute(deps.ctx, run.links.run);
  const excerpt = (run.error && !ok ? run.error : run.final_text).replace(/\s+/g, ' ').trim().slice(0, 280);

  if (notify.in_app) {
    try {
      deps.saveInApp({
        id: `ntf_${randomId(16)}`,
        owner: schedule.owner,
        schedule_id: schedule.id,
        run_id: run.id,
        level: ok ? 'success' : 'failure',
        title: `"${schedule.name}" ${statusWord(run.status)}`,
        body: excerpt,
        link: run.links.run,
        created_at: nowS(),
        read_at: null,
      });
      results.in_app = 'sent';
    } catch (error) {
      results.in_app = `failed: ${errorMessage(error)}`;
    }
  }

  // Linked chats (Telegram, Discord, Slack, Matrix) with notifications on: the owner's, and for a key with no linked
  // chat of its own, those of the user who created the key (as for email). Without the channels module, or with no
  // such chat, nothing is sent.
  try {
    const message = {
      title: `"${schedule.name}" ${statusWord(run.status)}`,
      text: [excerpt, `Details: ${link}`].filter(Boolean).join('\n\n'),
      level: ok ? ('success' as const) : ('failure' as const),
    };
    const hooks = channelHooks(deps.ctx);
    let sent = await hooks.notify(schedule.owner, message);
    if (sent === 0 && schedule.owner.startsWith('key:')) {
      const createdBy = deps.ctx.keys.get(schedule.owner.slice(4))?.created_by ?? '';
      if (createdBy.startsWith('user:')) sent = await hooks.notify(createdBy, message);
    }
    results.chat = sent > 0 ? 'sent' : 'skipped: no linked chat';
  } catch (error) {
    results.chat = `failed: ${errorMessage(error)}`;
  }

  if (notify.email) {
    const to = recipientOf(deps.ctx, schedule);
    if (!deps.ctx.mailer.configured()) results.email = 'skipped: outgoing mail is not set up on this server';
    else if (!to) results.email = 'skipped: no verified email address for the owner';
    else {
      try {
        const server = deps.ctx.config.settings.mail.base_url.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '') || 'your Moon-Pie server';
        await deps.ctx.mailer.send(to, mailFor(schedule, run, link, server));
        results.email = 'sent';
      } catch (error) {
        results.email = `failed: ${errorMessage(error)}`;
      }
    }
  }

  if (notify.webhook) {
    const timestamp = Math.floor(nowS());
    const body = JSON.stringify({
      event: 'schedule.run.finished',
      schedule: { id: schedule.id, name: schedule.name },
      run: { ...run, links: { session: run.links.session ? absolute(deps.ctx, run.links.session) : null, run: link } },
      link,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'MoonPie-Schedules/1.0',
      'x-moonpie-event': 'schedule.run.finished',
      'x-moonpie-delivery': run.id,
      'x-moonpie-timestamp': String(timestamp),
    };
    if (webhookSecret) headers['x-moonpie-signature'] = signWebhook(webhookSecret, timestamp, body);
    try {
      const response = await guardedFetch(notify.webhook.url, {
        method: 'POST',
        headers,
        body,
        maxBytes: 64 * 1024,
        timeoutMs: deps.webhookTimeoutS() * 1000,
        maxRedirects: 0,
        ...(deps.test?.allowAddresses ? { allowAddresses: deps.test.allowAddresses } : {}),
        ...(deps.test?.resolver ? { resolver: deps.test.resolver } : {}),
      });
      results.webhook = response.status >= 200 && response.status < 300 ? 'sent' : `failed: HTTP ${response.status}`;
    } catch (error) {
      results.webhook = `failed: ${errorMessage(error)}`;
    }
  }
  return results;
}
