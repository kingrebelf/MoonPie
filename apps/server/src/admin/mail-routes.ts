import { MailPasswordSchema, MailTestSchema, ROUTES, type MailStatus, type MailTestResult } from '@moonpie/shared';
import { principalActor, principalLabel } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteDef } from '../http/registry.js';
import { MailError } from '../mail/mailer.js';
import { testMessage } from '../mail/message.js';
import { audit, parseBody, principalOf } from './helpers.js';

/**
 * Outgoing mail (admin): its status, the SMTP password (write-only: stored sealed in `secrets/smtp-password`, never
 * returned) and a test message. The rest of the mail setup is `settings.mail`, edited like any other setting.
 */
export function mailRoutes(ctx: AppContext): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  const status = (): MailStatus => ctx.mailer.status(ctx.users.ownersWithoutEmail());
  return [
    { method: 'GET', path: ROUTES.mail, profiles: ADMIN_PROFILES, auth: admin, handler: status },
    {
      method: 'PUT',
      path: ROUTES.mailPassword,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc): MailStatus => {
        const { password } = parseBody(MailPasswordSchema, rc.req.body);
        ctx.mailer.setPassword(password);
        audit(ctx, rc, 'mail.password_set', null);
        return status();
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.mailPassword,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc): MailStatus => {
        ctx.mailer.removePassword();
        audit(ctx, rc, 'mail.password_removed', null);
        return status();
      },
    },
    {
      method: 'POST',
      path: ROUTES.mailTest,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc): Promise<MailTestResult> => {
        const principal = principalOf(rc);
        const body = parseBody(MailTestSchema, rc.req.body);
        const to = body.to ?? (principal.kind === 'session' ? ctx.users.get(principal.user.id)?.email : null);
        if (!to) throw new ApiError(400, 'invalid_request', 'give an address to send the test to (to), or verify your recovery email first', { param: 'to' });
        const wait = ctx.accountLimits.test(principalActor(principal));
        if (wait > 0) throw new ApiError(429, 'rate_limited', 'too many test messages; try again later', { retryAfterS: wait });
        try {
          const sent = await ctx.mailer.send(to, testMessage({ server: ctx.config.settings.mail.base_url.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '') || 'your Moon-Pie server', requestedBy: principalLabel(principal) ?? 'an admin' }));
          audit(ctx, rc, 'mail.test', null);
          return { sent_to: to, message_id: sent.messageId };
        } catch (error) {
          ctx.audit.record({ action: 'mail.test', actor: principal, ip: rc.client.ip, ok: false, detail: { reason: 'delivery_failed' } });
          if (error instanceof MailError) throw new ApiError(502, 'upstream_error', `the test message could not be sent: ${error.message}`);
          throw error;
        }
      },
    },
  ];
}
