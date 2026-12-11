import type {
  AgentPermissionMode, AgentSessionState, AgentUsage, FleetTaskState, ProjectMcpServer, ProjectOrigin, SandboxNetwork,
} from '@moonpie/shared';
import type { Database } from '../db/database.js';
import type { Secrets } from '../config/secrets.js';
import { nowS } from '../util/misc.js';
import { RecallIndex } from './recall.js';

/**
 * Tables of the agents module. They are created here (idempotently) rather than in `src/db/migrations.ts`, which
 * several teams append to at the same time; `agent_schema` records the version so later changes can migrate.
 */
const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS agent_schema (version INTEGER NOT NULL);

  CREATE TABLE IF NOT EXISTS agent_projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL,
    owner TEXT NOT NULL,
    created_by TEXT,
    shared_with TEXT NOT NULL DEFAULT '[]',
    network TEXT NOT NULL,
    mcp_servers TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    over_quota INTEGER NOT NULL DEFAULT 0,
    measured_at REAL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    deleted_at REAL
  );
  CREATE INDEX IF NOT EXISTS agent_projects_owner ON agent_projects(owner, deleted_at);

  CREATE TABLE IF NOT EXISTS agent_sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    state TEXT NOT NULL,
    model TEXT NOT NULL,
    title TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '{}',
    fleet_id TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    usage TEXT NOT NULL DEFAULT '{}',
    turns INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    last_seq INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_sessions_project ON agent_sessions(project_id, updated_at);
  CREATE INDEX IF NOT EXISTS agent_sessions_owner ON agent_sessions(owner, updated_at);

  CREATE TABLE IF NOT EXISTS agent_fleets (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    name TEXT NOT NULL,
    project_id TEXT,
    per_task TEXT,
    model TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    concurrency INTEGER NOT NULL,
    options TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL,
    created_at REAL NOT NULL,
    finished_at REAL
  );
  CREATE INDEX IF NOT EXISTS agent_fleets_owner ON agent_fleets(owner, created_at);

  CREATE TABLE IF NOT EXISTS agent_fleet_tasks (
    id TEXT PRIMARY KEY,
    fleet_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    label TEXT NOT NULL,
    prompt TEXT NOT NULL,
    state TEXT NOT NULL,
    session_id TEXT,
    project_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    result_text TEXT NOT NULL DEFAULT '',
    usage TEXT NOT NULL DEFAULT '{}',
    turns INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    started_at REAL,
    finished_at REAL
  );
  CREATE INDEX IF NOT EXISTS agent_fleet_tasks_fleet ON agent_fleet_tasks(fleet_id, idx);
`;

export const EMPTY_USAGE: AgentUsage = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, total_tokens: 0, requests: 0 };

export interface ProjectRow {
  id: string;
  name: string;
  description: string;
  origin: ProjectOrigin;
  owner: string;
  created_by: string | null;
  shared_with: string[];
  network: SandboxNetwork;
  mcp_servers: ProjectMcpServer[];
  size_bytes: number;
  file_count: number;
  over_quota: boolean;
  measured_at: number | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface SessionOptions {
  system_prompt: string | null;
  tools: string[] | null;
  /** The turn limit the client asked for; 0 = none (server default). See effectiveMaxTurns. */
  max_turns: number;
  /** Set on sessions whose `max_turns` is a request, not an old clamped value (see legacyTurns). */
  turns_v2?: boolean;
  max_tokens: number | null;
  token_budget: number | null;
  /** `orchestrator`: a coordinator running worker sessions (docs/SWARM.md). Absent = `agent`. */
  type?: 'agent' | 'orchestrator';
  /** Swarm mode of an agent session. Absent or null = off. */
  swarm?: { mode: 'off' | 'auto' | 'always'; max_sessions: number } | null;
  orchestrator_model?: string | null;
  worker_model?: string | null;
  /** Incognito (docs/INCOGNITO.md): no transcript or event log; the row is deleted on unload, on end and at start. */
  incognito?: boolean;
  /** The incognito session (`X-MoonPie-Incognito: inc_...`) it belongs to, ended with it. */
  incognito_session?: string | null;
}

export interface SessionRow {
  id: string;
  project_id: string;
  owner: string;
  key_id: string | null;
  user_id: string | null;
  state: AgentSessionState;
  model: string;
  title: string;
  permission_mode: AgentPermissionMode;
  options: SessionOptions;
  fleet_id: string | null;
  archived: boolean;
  message_count: number;
  usage: AgentUsage;
  turns: number;
  tool_calls: number;
  error: string | null;
  last_seq: number;
  created_at: number;
  updated_at: number;
}

export interface FleetRow {
  id: string;
  owner: string;
  key_id: string | null;
  user_id: string | null;
  name: string;
  project_id: string | null;
  per_task: { template?: string; git?: { url: string; shallow: boolean; branch?: string }; name_prefix?: string; network?: SandboxNetwork } | null;
  model: string;
  permission_mode: AgentPermissionMode;
  concurrency: number;
  options: Omit<SessionOptions, 'max_turns'> & { max_turns: number };
  state: 'running' | 'done' | 'cancelled';
  created_at: number;
  finished_at: number | null;
}

export interface FleetTaskRow {
  id: string;
  fleet_id: string;
  idx: number;
  label: string;
  prompt: string;
  state: FleetTaskState;
  session_id: string | null;
  project_id: string | null;
  attempts: number;
  error: string | null;
  result_text: string;
  usage: AgentUsage;
  turns: number;
  tool_calls: number;
  started_at: number | null;
  finished_at: number | null;
}

type Raw = Record<string, string | number | bigint | null | Uint8Array>;

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value === '') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const str = (value: unknown): string => (typeof value === 'string' ? value : String(value ?? ''));
const strOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const num = (value: unknown): number => Number(value ?? 0);
const numOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

export class AgentStore {
  /** The FTS5 index of past session text (MEM-02, ./recall.ts). Its rows go with their session. */
  readonly recall: RecallIndex;

  constructor(private readonly db: Database, private readonly secrets: Secrets) {
    db.exec(SCHEMA);
    if (!db.get('SELECT version FROM agent_schema')) db.run('INSERT INTO agent_schema (version) VALUES (?)', SCHEMA_VERSION);
    this.recall = new RecallIndex(db);
  }

  // ---- projects ----

  private projectOf(row: Raw): ProjectRow {
    let mcp: ProjectMcpServer[] = [];
    if (typeof row.mcp_servers === 'string' && row.mcp_servers) {
      try {
        mcp = JSON.parse(this.secrets.open(row.mcp_servers)) as ProjectMcpServer[];
      } catch {
        mcp = [];
      }
    }
    return {
      id: str(row.id),
      name: str(row.name),
      description: str(row.description),
      origin: json<ProjectOrigin>(row.origin, { type: 'empty' }),
      owner: str(row.owner),
      created_by: strOrNull(row.created_by),
      shared_with: json<string[]>(row.shared_with, []),
      network: str(row.network) as SandboxNetwork,
      mcp_servers: mcp,
      size_bytes: num(row.size_bytes),
      file_count: num(row.file_count),
      over_quota: num(row.over_quota) === 1,
      measured_at: numOrNull(row.measured_at),
      created_at: num(row.created_at),
      updated_at: num(row.updated_at),
      deleted_at: numOrNull(row.deleted_at),
    };
  }

  insertProject(project: ProjectRow): void {
    this.db.run(
      `INSERT INTO agent_projects (id, name, description, origin, owner, created_by, shared_with, network, mcp_servers, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      project.id, project.name, project.description, JSON.stringify(project.origin), project.owner, project.created_by,
      JSON.stringify(project.shared_with), project.network, this.secrets.seal(JSON.stringify(project.mcp_servers)), project.created_at, project.updated_at,
    );
  }

  getProject(id: string): ProjectRow | null {
    const row = this.db.get<Raw>('SELECT * FROM agent_projects WHERE id = ?', id);
    return row ? this.projectOf(row) : null;
  }

  listProjects(options: { trash?: boolean } = {}): ProjectRow[] {
    const where = options.trash ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL';
    return this.db.all<Raw>(`SELECT * FROM agent_projects WHERE ${where} ORDER BY updated_at DESC`).map((row) => this.projectOf(row));
  }

  countProjects(owner: string): number {
    return num(this.db.get<Raw>('SELECT COUNT(*) AS n FROM agent_projects WHERE owner = ? AND deleted_at IS NULL', owner)?.n);
  }

  updateProject(id: string, patch: Partial<Pick<ProjectRow, 'name' | 'description' | 'shared_with' | 'network' | 'mcp_servers' | 'deleted_at'>>): void {
    const sets: string[] = ['updated_at = ?'];
    const values: (string | number | null)[] = [nowS()];
    if (patch.name !== undefined) (sets.push('name = ?'), values.push(patch.name));
    if (patch.description !== undefined) (sets.push('description = ?'), values.push(patch.description));
    if (patch.shared_with !== undefined) (sets.push('shared_with = ?'), values.push(JSON.stringify(patch.shared_with)));
    if (patch.network !== undefined) (sets.push('network = ?'), values.push(patch.network));
    if (patch.mcp_servers !== undefined) (sets.push('mcp_servers = ?'), values.push(this.secrets.seal(JSON.stringify(patch.mcp_servers))));
    if (patch.deleted_at !== undefined) (sets.push('deleted_at = ?'), values.push(patch.deleted_at));
    this.db.run(`UPDATE agent_projects SET ${sets.join(', ')} WHERE id = ?`, ...values, id);
  }

  setProjectUsage(id: string, bytes: number, files: number, overQuota: boolean): void {
    this.db.run('UPDATE agent_projects SET size_bytes = ?, file_count = ?, over_quota = ?, measured_at = ? WHERE id = ?', bytes, files, overQuota ? 1 : 0, nowS(), id);
  }

  touchProject(id: string): void {
    this.db.run('UPDATE agent_projects SET updated_at = ? WHERE id = ?', nowS(), id);
  }

  deleteProject(id: string): void {
    this.db.transaction(() => {
      for (const row of this.db.all<{ id: string }>('SELECT id FROM agent_sessions WHERE project_id = ?', id)) this.recall.removeSession(row.id);
      this.db.run('DELETE FROM agent_sessions WHERE project_id = ?', id);
      this.db.run('DELETE FROM agent_projects WHERE id = ?', id);
    });
  }

  // ---- sessions ----

  private sessionOf(row: Raw): SessionRow {
    return {
      id: str(row.id),
      project_id: str(row.project_id),
      owner: str(row.owner),
      key_id: strOrNull(row.key_id),
      user_id: strOrNull(row.user_id),
      state: str(row.state) as AgentSessionState,
      model: str(row.model),
      title: str(row.title),
      permission_mode: str(row.permission_mode) as AgentPermissionMode,
      options: legacyTurns({ system_prompt: null, tools: null, max_turns: 0, max_tokens: null, token_budget: null, ...json<Partial<SessionOptions>>(row.options, {}) }),
      fleet_id: strOrNull(row.fleet_id),
      archived: num(row.archived) === 1,
      message_count: num(row.message_count),
      usage: { ...EMPTY_USAGE, ...json<Partial<AgentUsage>>(row.usage, {}) },
      turns: num(row.turns),
      tool_calls: num(row.tool_calls),
      error: strOrNull(row.error),
      last_seq: num(row.last_seq),
      created_at: num(row.created_at),
      updated_at: num(row.updated_at),
    };
  }

  insertSession(session: SessionRow): void {
    this.db.run(
      `INSERT INTO agent_sessions (id, project_id, owner, key_id, user_id, state, model, title, permission_mode, options, fleet_id, archived,
         message_count, usage, turns, tool_calls, error, last_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      session.id, session.project_id, session.owner, session.key_id, session.user_id, session.state, session.model, session.title,
      session.permission_mode, JSON.stringify(session.options), session.fleet_id, session.archived ? 1 : 0, session.message_count,
      JSON.stringify(session.usage), session.turns, session.tool_calls, session.error, session.last_seq, session.created_at, session.updated_at,
    );
  }

  saveSession(session: SessionRow): void {
    this.db.run(
      `UPDATE agent_sessions SET state = ?, model = ?, title = ?, permission_mode = ?, archived = ?, message_count = ?, usage = ?, turns = ?,
         tool_calls = ?, error = ?, last_seq = ?, updated_at = ? WHERE id = ?`,
      session.state, session.model, session.title, session.permission_mode, session.archived ? 1 : 0, session.message_count,
      JSON.stringify(session.usage), session.turns, session.tool_calls, session.error, session.last_seq, session.updated_at, session.id,
    );
  }

  getSession(id: string): SessionRow | null {
    const row = this.db.get<Raw>('SELECT * FROM agent_sessions WHERE id = ?', id);
    return row ? this.sessionOf(row) : null;
  }

  listSessions(filter: { project_id?: string; owner?: string; fleet_id?: string; archived?: boolean; limit?: number } = {}): SessionRow[] {
    const where: string[] = [];
    const values: (string | number)[] = [];
    if (filter.project_id) (where.push('project_id = ?'), values.push(filter.project_id));
    if (filter.owner) (where.push('owner = ?'), values.push(filter.owner));
    if (filter.fleet_id) (where.push('fleet_id = ?'), values.push(filter.fleet_id));
    if (filter.archived !== undefined) (where.push('archived = ?'), values.push(filter.archived ? 1 : 0));
    const sql = `SELECT * FROM agent_sessions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`;
    return this.db.all<Raw>(sql, ...values, Math.min(filter.limit ?? 500, 2000)).map((row) => this.sessionOf(row));
  }

  /** Incognito sessions (docs/INCOGNITO.md), all or of one owner. */
  incognitoSessions(owner?: string): SessionRow[] {
    const sql = `SELECT * FROM agent_sessions WHERE json_extract(options, '$.incognito') = 1${owner ? ' AND owner = ?' : ''}`;
    return this.db.all<Raw>(sql, ...(owner ? [owner] : [])).map((row) => this.sessionOf(row));
  }

  countSessions(projectId: string): number {
    return num(this.db.get<Raw>('SELECT COUNT(*) AS n FROM agent_sessions WHERE project_id = ?', projectId)?.n);
  }

  sessionCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const row of this.db.all<Raw>('SELECT project_id, COUNT(*) AS n FROM agent_sessions GROUP BY project_id')) counts.set(str(row.project_id), num(row.n));
    return counts;
  }

  sessionsInStates(states: AgentSessionState[]): SessionRow[] {
    const marks = states.map(() => '?').join(', ');
    return this.db.all<Raw>(`SELECT * FROM agent_sessions WHERE state IN (${marks})`, ...states).map((row) => this.sessionOf(row));
  }

  totals(): { sessions: number; tokens: number } {
    let tokens = 0;
    let sessions = 0;
    for (const row of this.db.all<Raw>('SELECT usage FROM agent_sessions')) {
      sessions += 1;
      tokens += json<Partial<AgentUsage>>(row.usage, {}).total_tokens ?? 0;
    }
    return { sessions, tokens };
  }

  deleteSession(id: string): void {
    this.db.transaction(() => {
      this.recall.removeSession(id);
      this.db.run('DELETE FROM agent_sessions WHERE id = ?', id);
    });
  }

  // ---- fleets ----

  private fleetOf(row: Raw): FleetRow {
    return {
      id: str(row.id),
      owner: str(row.owner),
      key_id: strOrNull(row.key_id),
      user_id: strOrNull(row.user_id),
      name: str(row.name),
      project_id: strOrNull(row.project_id),
      per_task: json<FleetRow['per_task']>(row.per_task, null),
      model: str(row.model),
      permission_mode: str(row.permission_mode) as AgentPermissionMode,
      concurrency: num(row.concurrency),
      options: legacyTurns({ system_prompt: null, tools: null, max_turns: 0, max_tokens: null, token_budget: null, ...json<Partial<SessionOptions>>(row.options, {}) }),
      state: str(row.state) as FleetRow['state'],
      created_at: num(row.created_at),
      finished_at: numOrNull(row.finished_at),
    };
  }

  private taskOf(row: Raw): FleetTaskRow {
    return {
      id: str(row.id),
      fleet_id: str(row.fleet_id),
      idx: num(row.idx),
      label: str(row.label),
      prompt: str(row.prompt),
      state: str(row.state) as FleetTaskState,
      session_id: strOrNull(row.session_id),
      project_id: strOrNull(row.project_id),
      attempts: num(row.attempts),
      error: strOrNull(row.error),
      result_text: str(row.result_text),
      usage: { ...EMPTY_USAGE, ...json<Partial<AgentUsage>>(row.usage, {}) },
      turns: num(row.turns),
      tool_calls: num(row.tool_calls),
      started_at: numOrNull(row.started_at),
      finished_at: numOrNull(row.finished_at),
    };
  }

  insertFleet(fleet: FleetRow, tasks: FleetTaskRow[]): void {
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO agent_fleets (id, owner, key_id, user_id, name, project_id, per_task, model, permission_mode, concurrency, options, state, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        fleet.id, fleet.owner, fleet.key_id, fleet.user_id, fleet.name, fleet.project_id, fleet.per_task ? JSON.stringify(fleet.per_task) : null,
        fleet.model, fleet.permission_mode, fleet.concurrency, JSON.stringify(fleet.options), fleet.state, fleet.created_at, fleet.finished_at,
      );
      for (const task of tasks) {
        this.db.run(
          'INSERT INTO agent_fleet_tasks (id, fleet_id, idx, label, prompt, state, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
          task.id, task.fleet_id, task.idx, task.label, task.prompt, task.state, task.project_id,
        );
      }
    });
  }

  getFleet(id: string): FleetRow | null {
    const row = this.db.get<Raw>('SELECT * FROM agent_fleets WHERE id = ?', id);
    return row ? this.fleetOf(row) : null;
  }

  listFleets(owner?: string, limit = 200): FleetRow[] {
    const rows = owner
      ? this.db.all<Raw>('SELECT * FROM agent_fleets WHERE owner = ? ORDER BY created_at DESC LIMIT ?', owner, limit)
      : this.db.all<Raw>('SELECT * FROM agent_fleets ORDER BY created_at DESC LIMIT ?', limit);
    return rows.map((row) => this.fleetOf(row));
  }

  fleetsInState(state: FleetRow['state']): FleetRow[] {
    return this.db.all<Raw>('SELECT * FROM agent_fleets WHERE state = ? ORDER BY created_at', state).map((row) => this.fleetOf(row));
  }

  setFleetState(id: string, state: FleetRow['state'], finishedAt: number | null): void {
    this.db.run('UPDATE agent_fleets SET state = ?, finished_at = ? WHERE id = ?', state, finishedAt, id);
  }

  fleetTasks(fleetId: string): FleetTaskRow[] {
    return this.db.all<Raw>('SELECT * FROM agent_fleet_tasks WHERE fleet_id = ? ORDER BY idx', fleetId).map((row) => this.taskOf(row));
  }

  saveTask(task: FleetTaskRow): void {
    this.db.run(
      `UPDATE agent_fleet_tasks SET state = ?, session_id = ?, project_id = ?, attempts = ?, error = ?, result_text = ?, usage = ?, turns = ?,
         tool_calls = ?, started_at = ?, finished_at = ? WHERE id = ?`,
      task.state, task.session_id, task.project_id, task.attempts, task.error, task.result_text, JSON.stringify(task.usage), task.turns,
      task.tool_calls, task.started_at, task.finished_at, task.id,
    );
  }

  deleteFleet(id: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM agent_fleet_tasks WHERE fleet_id = ?', id);
      this.db.run('DELETE FROM agent_fleets WHERE id = ?', id);
    });
  }

  pruneFleets(olderThan: number): number {
    const old = this.db.all<Raw>("SELECT id FROM agent_fleets WHERE state != 'running' AND finished_at IS NOT NULL AND finished_at < ?", olderThan);
    for (const row of old) this.deleteFleet(str(row.id));
    return old.length;
  }
}

/**
 * Sessions made before turn limits were worked out per run stored the clamped result, and 50 and 200 were simply the
 * old default and cap: read those as "no request", so the server's current settings apply to them (0 = no limit).
 */
function legacyTurns<T extends { max_turns: number; turns_v2?: boolean }>(options: T): T {
  if (!options.turns_v2 && (options.max_turns === 50 || options.max_turns === 200)) return { ...options, max_turns: 0 };
  return options;
}
