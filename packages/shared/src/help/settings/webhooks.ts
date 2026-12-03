import type { HelpTable } from '../types.js';

/** `webhooks.*`: incoming webhooks (packages/shared/src/webhooks.ts, apps/server/src/webhooks/, docs/WEBHOOKS.md). */
export const WEBHOOKS_HELP: HelpTable = {
  webhooks: {
    summary: 'Incoming webhooks: secret URLs an outside system POSTs to, to start an agent run or a generation job you set up.',
    details: 'Each webhook belongs to the key or user that made it and runs with that owner\'s rights, never more: no Don\'t ask mode, the same permission caps, sandbox and quotas as a session started by hand. The request body is untrusted data; it fills the prompt template as quoted values. Every call needs the URL\'s 256-bit token and, by default, a timestamped HMAC signature that expires after 5 minutes; an IP allowlist, a rate limit and a 64 KB JSON-only body limit apply per webhook. These settings switch the inbound URLs on and cap how many webhooks exist and how many runs they start at once.',
    when: 'Turn the inbound URLs on once you have a webhook you want an outside system to call.',
    risk: 'caution',
    risks: ['Anyone who learns a webhook URL can start its action until the URL is rotated.', 'Every delivery spends GPU time and its owner\'s quota while nobody is watching.'],
    examples: ['A token pasted into a website\'s browser JavaScript is read by a visitor, who calls it in a loop until the rate limit stops them.'],
    recommended: 'Off until you need it; then call the URLs only from a server, and turn on signature checks.',
  },
  'webhooks.enabled': {
    summary: 'Answer the inbound webhook URLs (`/hooks/in/...`) at all.',
    details: 'Off (the default), every inbound URL answers 404, whatever its own switch says; webhooks can still be created, edited and tested from the owner\'s page. On, the URLs of webhooks that are switched on start their action. The route needs no API key and is served wherever the API is, a public tunnel included.',
    when: 'Turn it on when an outside system should start work on this server. Turn it off to stop every webhook at once.',
    risk: 'danger',
    risks: ['A new route that needs no API key becomes reachable from wherever the API is: through a public tunnel, from the whole internet.'],
    examples: ['A webhook URL leaks in a public repository; until it is rotated, anyone can start the agent run behind it.'],
    recommended: 'Off unless you use incoming webhooks.',
    riskyWhen: { equals: [true] },
  },
  'webhooks.max_per_owner': {
    summary: 'Webhooks one key or user may own. 0 = unlimited.',
    details: 'Creating one more is refused once an owner has this many.',
    when: 'Lower it on a shared server.',
    risk: 'safe',
    recommended: 'The default of 20.',
    range: { unit: 'webhooks per owner', typical: '5 to 50', low: '0 means no limit.', high: 'Hundreds: more secret URLs to keep track of.' },
  },
  'webhooks.max_concurrent_runs': {
    summary: 'Webhook-started agent runs at once on the whole server.',
    details: 'Deliveries over the limit wait their turn (see `webhooks.max_waiting`). Agent runs also count against the agents\' own concurrency caps.',
    when: 'Raise it if bursts of deliveries wait too long; lower it if they crowd out interactive use.',
    risk: 'safe',
    recommended: 'The default of 2.',
    range: { unit: 'runs', typical: '1 to 4', low: '1: deliveries run one after another.', high: 'Many: a burst of calls starts many agents at once and fills the GPUs.' },
  },
  'webhooks.max_waiting': {
    summary: 'Deliveries that may wait for a free run slot; more are answered 429.',
    details: 'Waiting deliveries live in memory: a restart marks them failed in the delivery log. A caller answered 429 can try again later.',
    when: 'Raise it if a burst of sign-ups gets 429 answers.',
    risk: 'safe',
    recommended: 'The default of 50.',
    range: { unit: 'deliveries', typical: '10 to 200', low: '0: a delivery that cannot start at once is refused.', high: 'Thousands: a flood of calls queues hours of agent work.' },
  },
  'webhooks.log_per_webhook': {
    summary: 'Delivery log entries kept per webhook; older ones are deleted.',
    details: 'Each entry keeps the time, the answer, what it started and the first 2,000 characters of the body, which may hold personal data such as email addresses.',
    when: 'Lower it to keep less of the callers\' data.',
    risk: 'safe',
    recommended: 'The default of 200.',
    range: { unit: 'entries', typical: '50 to 1000', low: '10: little history to debug with.', high: 'Many thousands: more stored request data.' },
  },
};

