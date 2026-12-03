/** Seed data of the mock schedules: a handful of realistic schedules, their history and the words their runs end with. */
import type { ScheduleCreate, ScheduleRunStatus } from '@moonpie/shared';

/** The mock server's own time zone (what `GET /api/schedules/info` calls `server_timezone`). */
export const MOCK_SERVER_TZ = 'America/Denver';

export interface SeedSchedule {
  id: string;
  body: ScheduleCreate;
  /** Days ago it was created. */
  createdDays: number;
  /** How the past runs ended, oldest first, repeated over the history (`f` failed, `s` succeeded, `k` skipped, `t` timed out). */
  pattern: string;
  /** Past runs to keep at most. */
  history: number;
  /** A failure streak that is still going (the last N runs failed). */
  streak?: number;
  /** One run of it is in progress at boot. */
  running?: boolean;
  /** Webhook with a secret already set. */
  secret?: boolean;
  /** Runs of this one fail now and then on their own (on top of the 1-in-12 every run has). */
  flaky?: boolean;
}

const weekdays = [1, 2, 3, 4, 5];

export const SEED_SCHEDULES: SeedSchedule[] = [
  {
    id: 'sch_digest',
    createdDays: 18,
    pattern: 'sssssssfss',
    history: 14,
    body: {
      name: 'Morning issue digest',
      description: 'Summarises new issues and failing checks before stand-up.',
      trigger: { type: 'daily', times: ['08:30'], weekdays },
      timezone: MOCK_SERVER_TZ,
      task: {
        prompt: 'Read the open issues and the CI results from the last 24 hours. Write a short digest: what is new, what is blocked, and which failing check to look at first. Put it in reports/digest.md.',
        project: { mode: 'existing', project_id: 'prj_inventory' },
        permission_mode: 'auto',
        session: 'new',
        agent_mode: 'single',
        max_turns: 30,
      },
      policies: { overlap: 'skip', missed: 'run_once', retries: 1, retry_backoff_s: 120, timeout_s: 1800, priority: 'batch' },
      notify: { on: 'always', in_app: true, email: false },
    },
  },
  {
    id: 'sch_health',
    createdDays: 3,
    pattern: 'ssssskssssss',
    history: 24,
    running: true,
    flaky: true,
    body: {
      name: 'Queue health check',
      description: '',
      trigger: { type: 'interval', every: 10, unit: 'minutes' },
      timezone: MOCK_SERVER_TZ,
      jitter_s: 30,
      task: {
        prompt: 'Run the smoke prompts in evals/smoke.jsonl against the default model and compare the answers with the expected ones. Say PASS or FAIL on the first line, then list what changed.',
        project: { mode: 'existing', project_id: 'prj_prompt_lab' },
        permission_mode: 'auto',
        session: 'new',
        agent_mode: 'single',
        max_turns: 12,
        token_budget: 40_000,
      },
      policies: { overlap: 'skip', missed: 'skip', retries: 0, timeout_s: 300, priority: 'batch' },
      notify: { on: 'failure', in_app: true, email: false },
    },
  },
  {
    id: 'sch_audit',
    createdDays: 26,
    pattern: 'sssssssss',
    history: 16,
    streak: 2,
    secret: true,
    body: {
      name: 'Nightly dependency audit',
      description: 'Keeps one long session so the agent remembers what it already flagged.',
      trigger: { type: 'daily', times: ['02:15'] },
      timezone: MOCK_SERVER_TZ,
      task: {
        prompt: 'Check package.json and the lockfile for known vulnerabilities and outdated majors. Compare with what you reported last night and only report what changed.',
        project: { mode: 'existing', project_id: 'prj_inventory' },
        permission_mode: 'auto',
        session: 'continue',
        agent_mode: 'single',
        tools: ['bash', 'read', 'grep', 'glob', 'ls', 'write'],
      },
      policies: { overlap: 'queue', missed: 'run_once', retries: 2, retry_backoff_s: 300, timeout_s: 3600, priority: 'batch' },
      notify: { on: 'failure', in_app: true, email: false, webhook: { url: 'https://hooks.example.com/moonpie/audit' } },
    },
  },
  {
    id: 'sch_report',
    createdDays: 120,
    pattern: 'sss',
    history: 4,
    body: {
      name: 'Monthly usage report',
      description: 'A fresh project each month, kept for half a year.',
      trigger: { type: 'monthly', on: { nth: 1, weekday: 1 }, times: ['09:00'] },
      timezone: MOCK_SERVER_TZ,
      task: {
        prompt: 'Build the monthly usage report: tokens per model, busiest hours and the slowest requests, as report.md with one chart per section.',
        project: { mode: 'fresh', template: 'node-script', keep: 6, name_prefix: 'usage-report' },
        permission_mode: 'auto',
        session: 'new',
        agent_mode: 'single',
        max_turns: 40,
        token_budget: 200_000,
      },
      policies: { overlap: 'skip', missed: 'run_all', missed_cap: 2, retries: 2, retry_backoff_s: 600, timeout_s: 7200, priority: 'standard' },
      notify: { on: 'success', in_app: true, email: false },
    },
  },
  {
    id: 'sch_release',
    createdDays: 1,
    pattern: '',
    history: 0,
    body: {
      name: 'Release notes draft',
      description: '',
      // Filled in at boot: two days from now at 16:00.
      trigger: { type: 'once', at: '2026-01-01T16:00' },
      timezone: MOCK_SERVER_TZ,
      task: {
        prompt: 'Draft the release notes for the next version from the merged changes since the last tag. Group them as Added, Changed and Fixed.',
        project: { mode: 'fresh', git: { url: 'https://git.example.com/moonpie/handbook.git', shallow: true }, keep: 3 },
        permission_mode: 'ask',
        session: 'new',
        agent_mode: 'single',
      },
      policies: { overlap: 'skip', missed: 'run_once', retries: 0, timeout_s: 3600, priority: 'batch' },
      notify: { on: 'always', in_app: true, email: false },
    },
  },
  {
    id: 'sch_cleanup',
    createdDays: 40,
    pattern: 'ssst',
    history: 8,
    body: {
      name: 'Weekend log cleanup',
      description: 'Paused while the log format changes.',
      enabled: false,
      trigger: { type: 'cron', expression: '0 */6 * * 6,0' },
      timezone: 'UTC',
      task: {
        prompt: 'Compress logs older than 7 days in data/logs and delete archives older than 90 days. List what you removed.',
        project: { mode: 'existing', project_id: 'prj_sensor_etl' },
        permission_mode: 'auto',
        session: 'new',
        agent_mode: 'single',
      },
      policies: { overlap: 'skip', missed: 'skip', retries: 0, timeout_s: 900, priority: 'batch' },
      notify: { on: 'never', in_app: false, email: false },
    },
  },
];

export const FINAL_TEXTS: Record<string, string[]> = {
  sch_digest: [
    '## Digest\n\n- 3 new issues: two about pagination, one duplicate.\n- CI: `items.test.ts` flaky on Node 22 (1 of 5 runs).\n- Blocked: the users route waits for the audit table migration.\n\nLook at the flaky test first; it hides real failures.',
    '## Digest\n\nQuiet night. 1 new issue (docs typo), all checks green. Nothing blocked.',
  ],
  sch_health: ['PASS\n\n12/12 smoke prompts matched. Median latency 640 ms (was 655 ms).', 'PASS\n\nAll answers matched; one answer got longer (prompt 7, +18 tokens).'],
  sch_audit: [
    'No new advisories since last night. 2 outdated majors remain (fastify 5 → 6, vitest 4 → 5), both reported before.',
    'One new advisory: `undici` < 7.4.1 (moderate, request smuggling). Fixed by updating fastify. Wrote the details to reports/audit.md.',
  ],
  sch_report: ['Wrote report.md: 41.2 M tokens this month (+12 %), busiest hour 14:00-15:00, slowest route /v1/chat/completions with long contexts.'],
  sch_release: ['Drafted RELEASE_NOTES.md with 4 added, 7 changed and 5 fixed entries.'],
  sch_cleanup: ['Compressed 38 log files (412 MB → 51 MB) and deleted 6 archives older than 90 days.'],
  manual: ['Done. The task finished without changes worth reporting.'],
};

export const RUN_ERRORS = [
  'npm audit: request to registry.npmjs.org failed: getaddrinfo EAI_AGAIN (the project network is "none")',
  'the agent stopped after reaching max_turns (30) before writing the report',
  'model call failed: upstream timed out after 120 s',
];

/** How each seeded pattern letter ends a run. */
export const PATTERN_STATUS: Record<string, ScheduleRunStatus> = { s: 'succeeded', f: 'failed', k: 'skipped', t: 'timed_out' };
