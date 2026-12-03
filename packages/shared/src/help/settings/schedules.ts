import type { HelpTable, SectionHelp } from '../types.js';

/** `schedules.*`: scheduled tasks (packages/shared/src/schedules.ts, apps/server/src/schedules/). */
export const SCHEDULES_HELP: HelpTable = {
  schedules: {
    summary: 'Scheduled tasks: prompts, agent runs and jobs that start by themselves on a timetable.',
    details: 'A schedule belongs to the key or user that made it and runs with that owner\'s rights, at the times its timing names. Results can be sent as an in-app notification or to a webhook. These settings cap how many schedules exist, how often they may run and how many run at once.',
    when: 'Tighten the limits on a server shared with people you know less well; loosen them for your own automation.',
    risk: 'caution',
    risks: ['A schedule keeps using GPU time and its owner\'s quota while nobody is watching.', 'Results can be posted to a webhook outside the machine.'],
    examples: ['A schedule set to every minute by mistake runs an agent all night and uses up the key\'s monthly token quota.'],
    recommended: 'The defaults: at most 50 schedules per owner, no run more often than once a minute, 4 runs at once.',
  },
  'schedules.enabled': {
    summary: 'Turn scheduled tasks on or off for the whole server.',
    details: 'Off, the schedule routes answer 404 and nothing runs; schedules are kept and run again when you turn it back on. Read when the server starts.',
    when: 'Turn it off to stop every scheduled run at once, for example while you investigate unexpected load.',
    risk: 'safe',
    recommended: 'On, if anyone uses schedules.',
  },
  'schedules.max_per_owner': {
    summary: 'Schedules one key or user may own. 0 = unlimited.',
    details: 'Creating one more is refused once an owner has this many.',
    when: 'Lower it on a shared server; raise it for heavy automation of your own.',
    risk: 'safe',
    recommended: 'The default of 50.',
    range: { unit: 'schedules per owner', typical: '10 to 100', low: '0 means no limit: one key can create schedules without end.', high: 'Thousands: more timers and runs to keep track of, and more load if they all fire.' },
  },
  'schedules.min_interval_s': {
    summary: 'Shortest allowed gap between two runs of one schedule.',
    details: 'A timing that would run more often than this is refused, and previews respect it. It stops a schedule from firing in a tight loop.',
    when: 'Raise it if people create schedules that run too often for your GPUs.',
    risk: 'safe',
    recommended: 'The default of 60 seconds.',
    range: { unit: 'seconds', typical: '60 to 3600', low: 'A few seconds: a schedule can run almost continuously and keep a GPU busy.', high: 'Hours: frequent schedules (hourly reports) become impossible.' },
  },
  'schedules.max_concurrent_runs': {
    summary: 'Scheduled runs at once on the whole server, on top of the agents\' own limits.',
    details: 'Runs over the limit wait for a free slot. Agent runs also count against the agents\' concurrency caps.',
    when: 'Lower it if scheduled work crowds out interactive use; raise it on a large machine.',
    risk: 'safe',
    recommended: 'The default of 4.',
    range: { unit: 'runs at once', typical: '2 to 8', low: '1: scheduled runs go one after another and may start late.', high: 'Dozens: many schedules firing together can fill the queues and slow everyone else.' },
  },
  'schedules.missed_grace_s': {
    summary: 'How late a run may start and still count as on time instead of missed.',
    details: 'Timers can fire late when the server is busy or was asleep. A run later than this is recorded as missed.',
    when: 'Raise it if busy periods mark runs as missed that you would rather have run late.',
    risk: 'safe',
    recommended: 'The default of 120 seconds.',
    range: { unit: 'seconds', typical: '60 to 600', low: 'A second or two: small delays mark runs as missed.', high: 'Hours: a run due long ago still starts, possibly at an unexpected time.' },
  },
  'schedules.history_per_schedule': {
    summary: 'Runs kept per schedule; older ones are deleted.',
    details: 'Each run\'s record and result stay until there are more than this many for the schedule.',
    when: 'Lower it to save database space; raise it if you need a long history.',
    risk: 'safe',
    recommended: 'The default of 500.',
    range: { unit: 'runs', typical: '100 to 1000', low: '10: little history to look back on.', high: 'Very large: the database and backups grow with every run.' },
  },
  'schedules.notifications_per_owner': {
    summary: 'In-app notifications kept per owner; older ones are deleted.',
    details: 'Schedules can notify their owner inside the app. Only the newest this many are kept.',
    when: 'Change it only if owners lose notifications they wanted or the list grows too long.',
    risk: 'safe',
    recommended: 'The default of 500.',
    range: { unit: 'notifications', typical: '100 to 1000', low: '10: older notices disappear quickly.', high: 'Very large: a longer list and more database rows.' },
  },
  'schedules.max_preview': {
    summary: 'Most upcoming run times a timing preview shows.',
    details: 'When you edit a schedule, the preview lists the next run times; this caps how many.',
    when: 'Rarely worth changing.',
    risk: 'safe',
    recommended: 'The default of 50.',
    range: { unit: 'run times', typical: '10 to 50', low: '1: only the next run is shown.', high: '100: a long list, a little more work per preview.' },
  },
  'schedules.webhook_timeout_s': {
    summary: 'How long the server waits for a schedule\'s webhook to answer.',
    details: 'Results are posted to the webhook a schedule names (public addresses only, through the server\'s SSRF guard), signed with the schedule\'s secret. A slower answer counts as a failed delivery.',
    when: 'Raise it if a slow receiver keeps timing out.',
    risk: 'safe',
    recommended: 'The default of 10 seconds.',
    range: { unit: 'seconds', typical: '5 to 30', low: '1 s: slow receivers fail.', high: '60 s: a hanging receiver holds the delivery that long.' },
  },
};

export const SCHEDULES_SECTIONS: Readonly<Record<string, SectionHelp>> = {
  schedules: {
    intro: 'Scheduled tasks run prompts, agents and jobs on a timetable with their owner\'s rights. These limits keep them from crowding out interactive use.',
    points: ['A schedule spends GPU time and quota while nobody watches: keep the minimum interval sensible.', 'Webhook results leave the machine: only public addresses are allowed.'],
  },
};
