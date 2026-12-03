/**
 * Ready-to-paste calls for an incoming webhook (docs/WEBHOOKS.md): a curl line and a server-side Node.js snippet.
 * Pure functions, so the desktop tests can check them.
 *
 * Signatures: `moonpie-v1` sends `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` (the server refuses it after
 * 5 minutes, so a captured call cannot be replayed); `sha256-body` sends `sha256=<hex HMAC-SHA256 of the body>`.
 */
import type { WebhookSignatureScheme } from '@moonpie/shared';

export const SAMPLE_BODY = { event: 'user.created', user: { email: 'ada@example.com', name: 'Ada' } };

export interface SnippetSignature {
  header: string;
  scheme: WebhookSignatureScheme;
  /** The signing secret when known (just created); else a placeholder to fill in. */
  secret?: string | null;
}

const shellQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** `base` without a trailing slash, then the path. */
export function webhookUrl(base: string, path: string): string {
  return `${base.trim().replace(/\/+$/, '')}${path}`;
}

/** A curl call that signs the exact bytes it sends (`--data-binary`), as the server checks them. */
export function curlExample(url: string, signature: SnippetSignature | null, body: unknown = SAMPLE_BODY): string {
  const json = JSON.stringify(body);
  const tail = [`curl -X POST ${shellQuote(url)} \\`, `  -H 'Content-Type: application/json' \\`, `  -H "Idempotency-Key: signup-$(date +%s)" \\`];
  if (!signature) return [...tail, `  --data-binary ${shellQuote(json)}`].join('\n');
  const lines = [`BODY=${shellQuote(json)}`, `SECRET=${shellQuote(signature.secret ?? 'paste-the-signing-secret-here')}`];
  if (signature.scheme === 'moonpie-v1') {
    lines.push(
      'T=$(date +%s)',
      `SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')`,
      ...tail,
      `  -H "${signature.header}: t=$T,v1=$SIG" \\`,
    );
  } else {
    lines.push(`SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')`, ...tail, `  -H "${signature.header}: sha256=$SIG" \\`);
  }
  lines.push('  --data-binary "$BODY"');
  return lines.join('\n');
}

/** What a website's server runs (never browser JavaScript: the URL is a secret). Reads both from the environment. */
export function nodeExample(signature: Pick<SnippetSignature, 'header' | 'scheme'> | null): string {
  const lines = [
    "// On your website's SERVER (Node 18+), for example right after a user signs up.",
    '// MOONPIE_WEBHOOK_URL and MOONPIE_WEBHOOK_SECRET live in its environment, never in browser code.',
  ];
  if (signature) lines.push("import { createHmac } from 'node:crypto';");
  lines.push(
    '',
    'async function notifyMoonPie(user) {',
    "  const body = JSON.stringify({ event: 'user.created', user: { id: user.id, email: user.email, name: user.name } });",
    "  const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': `signup-${user.id}` };",
  );
  if (signature?.scheme === 'moonpie-v1') {
    lines.push(
      '  const t = Math.floor(Date.now() / 1000);',
      "  const v1 = createHmac('sha256', process.env.MOONPIE_WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');",
      `  headers['${signature.header}'] = \`t=\${t},v1=\${v1}\`;`,
    );
  } else if (signature) {
    lines.push(
      "  const sig = createHmac('sha256', process.env.MOONPIE_WEBHOOK_SECRET).update(body).digest('hex');",
      `  headers['${signature.header}'] = \`sha256=\${sig}\`;`,
    );
  }
  lines.push(
    "  const res = await fetch(process.env.MOONPIE_WEBHOOK_URL, { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000) });",
    '  // 202 started · 200 already had this Idempotency-Key · 429 too many, retry later. Never let this break the sign-up.',
    "  if (res.status >= 300) console.warn('Moon-Pie webhook answered', res.status);",
    '}',
  );
  return lines.join('\n');
}

/**
 * The editor's warning for an agent action, or null. `auto` mode on an existing project lets the text of a stranger's
 * request steer edits to a project that holds real work, without asking.
 */
export function modeWarning(mode: string, existingProject: boolean): string | null {
  if (mode !== 'auto' || !existingProject) return null;
  return 'Auto mode on an existing project: whatever the caller puts in the request can steer edits to that project without asking you. Prefer Ask or Plan, or a fresh project each time.';
}

/** What webhook runs do not get unless the action's tools list names them (WEBHOOK_TOOLS_OFF_BY_DEFAULT on the server). */
export const TOOLS_OFF_NOTE = "Webhook runs get no commands (bash), memory, chat messages or MCP tools unless the action's tools list names them, and a fresh project has no network unless you set one.";
