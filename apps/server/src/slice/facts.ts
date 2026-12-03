import { statfsSync } from 'node:fs';
import { SLICE_SECTIONS, type SliceFacts, type SliceSection } from '@moonpie/shared';
import { principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { JOB_NOT_HIDDEN as NOT_HIDDEN } from '../db/job-sql.js';
import { mineSql, type MineScope } from '../generators/jobs.js';

/**
 * What a Daily Slice reports, read straight from the tables the other modules keep (read-only). Everything is the
 * owner's own (their schedules, sessions and jobs); server health needs `monitor:read`. Incognito work is never in
 * it: incognito jobs have no row, and incognito agent sessions are filtered out.
 */

/** Not a helper job, and not the briefing's own video. */
const JOB_NOT_HIDDEN = `${NOT_HIDDEN} AND json_extract(params, '$.meta.slice') IS NULL`;

const GENERATOR_SCOPES = ['images', '3d', 'sound', 'video', 'avatar', 'voice', 'training', 'render'] as const;

/** The sections a credential may have in its briefing. */
export function allowedSections(principal: Principal): Record<SliceSection, boolean> {
  const agents = principalAllows(principal, 'agents');
  const media = GENERATOR_SCOPES.some((scope) => principalAllows(principal, scope));
  return { agents, jobs: media, results: media, health: principalAllows(principal, 'monitor:read'), schedules: agents };
}

export interface FactsInput {
  ctx: AppContext;
  principal: Principal;
  /** `user:<id>` or `key:<id>`. */
  owner: string;
  /** Whose jobs count as the owner's (the account's sessions and keys). */
  mine: MineScope;
  /** Epoch seconds. */
  from: number;
  to: number;
  sections: Record<SliceSection, boolean>;
}

function hasTable(ctx: AppContext, name: string): boolean {
  return ctx.db.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined;
}

export function diskPercent(path: string): number | null {
  try {
    const fs = statfsSync(path);
    const total = Number(fs.blocks);
    return total > 0 ? ((total - Number(fs.bavail)) / total) * 100 : null;
  } catch {
    return null;
  }
}

export function gatherFacts(input: FactsInput): SliceFacts {
  const { ctx, owner, from, to } = input;
  const may = allowedSections(input.principal);
  const on = Object.fromEntries(SLICE_SECTIONS.map((section) => [section, input.sections[section] && may[section]])) as Record<SliceSection, boolean>;
  const facts: SliceFacts = {};
  const mine = mineSql(input.mine);

  if (on.agents) {
    const agents: NonNullable<SliceFacts['agents']> = { runs_ok: 0, runs_failed: 0, failures: [], sessions_finished: 0, sessions_failed: 0 };
    const runSessions = new Set<string>();
    if (hasTable(ctx, 'schedule_runs') && hasTable(ctx, 'schedules')) {
      const runs = ctx.db.all<{ status: string; error: string | null; schedule_id: string; name: string; session_id: string | null }>(
        "SELECT r.status, r.error, r.schedule_id, s.name, r.session_id FROM schedule_runs r JOIN schedules s ON s.id = r.schedule_id WHERE s.owner = ? AND r.finished_at >= ? AND r.finished_at < ? AND r.status IN ('succeeded','failed','timed_out') ORDER BY r.finished_at DESC LIMIT 500",
        owner, from, to,
      );
      for (const run of runs) {
        if (run.session_id) runSessions.add(run.session_id);
        if (run.status === 'succeeded') agents.runs_ok += 1;
        else {
          agents.runs_failed += 1;
          if (agents.failures.length < 3) agents.failures.push({ name: run.name, error: run.status === 'timed_out' ? 'it ran out of time' : (run.error ?? '').slice(0, 200), link: `/agents/schedules/${run.schedule_id}` });
        }
      }
    }
    if (hasTable(ctx, 'agent_sessions')) {
      const sessions = ctx.db.all<{ id: string; state: string }>(
        "SELECT id, state FROM agent_sessions WHERE owner = ? AND updated_at >= ? AND updated_at < ? AND state IN ('finished','failed') AND fleet_id IS NULL AND COALESCE(json_extract(options, '$.incognito'), 0) != 1 LIMIT 500",
        owner, from, to,
      );
      for (const session of sessions) {
        if (runSessions.has(session.id)) continue;
        if (session.state === 'failed') agents.sessions_failed += 1;
        else agents.sessions_finished += 1;
      }
    }
    facts.agents = agents;
  }

  if (on.jobs) {
    const jobs: NonNullable<SliceFacts['jobs']> = { done: {}, failed: 0, active: 0, failures: [] };
    for (const row of ctx.db.all<{ kind: string; state: string; n: number }>(
      `SELECT kind, state, COUNT(*) AS n FROM jobs WHERE ${mine.sql} AND ${JOB_NOT_HIDDEN} AND finished_at >= ? AND finished_at < ? AND state IN ('succeeded','failed') GROUP BY kind, state`, ...mine.args, from, to,
    )) {
      if (row.state === 'succeeded') jobs.done[row.kind] = (jobs.done[row.kind] ?? 0) + row.n;
      else jobs.failed += row.n;
    }
    jobs.active = ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE ${mine.sql} AND ${JOB_NOT_HIDDEN} AND state IN ('queued','loading','running')`, ...mine.args)?.n ?? 0;
    jobs.failures = ctx.db.all<{ kind: string; name: string | null; prompt: string | null }>(
      `SELECT kind, json_extract(params, '$.meta.name') AS name, json_extract(params, '$.public.prompt') AS prompt FROM jobs WHERE ${mine.sql} AND ${JOB_NOT_HIDDEN} AND state = 'failed' AND finished_at >= ? AND finished_at < ? ORDER BY finished_at DESC LIMIT 3`, ...mine.args, from, to,
    ).map((row) => ({ kind: row.kind, name: (row.name || row.prompt || row.kind).slice(0, 80) }));
    facts.jobs = jobs;
  }

  if (on.results) {
    const where = `${mine.sql} AND ${JOB_NOT_HIDDEN} AND state = 'succeeded' AND kind != 'train' AND finished_at >= ? AND finished_at < ?`;
    const total = ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE ${where}`, ...mine.args, from, to)?.n ?? 0;
    // The long jobs first (a video or a model is news; the fortieth picture is not), then the newest.
    const items = ctx.db.all<{ id: string; kind: string; name: string | null; prompt: string | null }>(
      `SELECT id, kind, json_extract(params, '$.meta.name') AS name, json_extract(params, '$.public.prompt') AS prompt FROM jobs WHERE ${where} ORDER BY CASE kind WHEN 'video' THEN 0 WHEN 'avatar' THEN 0 WHEN '3d' THEN 1 WHEN 'music' THEN 2 ELSE 3 END, finished_at DESC LIMIT 5`, ...mine.args, from, to,
    ).map((row) => ({ id: row.id, kind: row.kind, name: (row.name || row.prompt || 'untitled').slice(0, 80), link: '/library' }));
    facts.results = { total, items };
  }

  if (on.health) {
    const health: NonNullable<SliceFacts['health']> = { incidents_opened: 0, open: [], disk_percent: diskPercent(ctx.paths.home), restarted_at: ctx.startedAt >= from && ctx.startedAt < to ? ctx.startedAt : null };
    if (hasTable(ctx, 'watchdog_incidents')) {
      health.incidents_opened = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM watchdog_incidents WHERE opened_at >= ? AND opened_at < ?', from, to)?.n ?? 0;
      health.open = ctx.db.all<{ title: string; severity: string }>("SELECT title, severity FROM watchdog_incidents WHERE state = 'open' ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, opened_at DESC LIMIT 5");
    }
    facts.health = health;
  }

  if (on.schedules) {
    const schedules: NonNullable<SliceFacts['schedules']> = { total: 0, upcoming: [] };
    if (hasTable(ctx, 'schedules')) {
      const rows = ctx.db.all<{ name: string; next_run_at: number }>('SELECT name, next_run_at FROM schedules WHERE owner = ? AND enabled = 1 AND next_run_at IS NOT NULL AND next_run_at >= ? AND next_run_at < ? ORDER BY next_run_at LIMIT 50', owner, to, to + 86_400);
      schedules.total = rows.length;
      schedules.upcoming = rows.slice(0, 5).map((row) => ({ name: row.name, at: row.next_run_at }));
    }
    facts.schedules = schedules;
  }
  return facts;
}
