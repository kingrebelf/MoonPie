import { existsSync, lstatSync, mkdirSync, promises as fs, renameSync, rmSync, unlinkSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { EnvironmentError, LocalEnvironment, looksBinary, shQuote } from '@moonpie/harness';
import type {
  AgentsConfig, FileContent, FileNode, FileWriteResult, Project, ProjectMcpServer, SandboxNetwork, UploadResult,
} from '@moonpie/shared';
import { principalActor, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, badRequest, notFound } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, nowS } from '../util/misc.js';
import { resolvePublicTarget, SsrfError } from '../util/ssrf.js';
import { maxModeFor, modeAllowed, seesAll } from './config.js';
import type { ProjectQuotaState } from './environment.js';
import { SafeFs } from './safe-fs.js';
import type { Sandbox } from './sandbox.js';
import type { AgentStore, ProjectRow } from './store.js';
import { findTemplate } from './templates.js';
import { handleSource, readZip, ZipError, zipStream, type ZipStreamEntry } from './zip.js';
import { isGitConfigPath, isGitHookPath, sanitizeGitConfig } from './git-config.js';

/** Directory inside a project that only the server writes (transcripts and event logs). */
export const SESSIONS_SUBDIR = '.moonpie/sessions';

const LANGUAGES: Record<string, string> = {
  '.ts': 'ts', '.tsx': 'tsx', '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'jsx', '.py': 'py', '.md': 'md', '.json': 'json', '.jsonl': 'json',
  '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'toml', '.html': 'html', '.css': 'css', '.sh': 'bash', '.rs': 'rust', '.go': 'go', '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.java': 'java', '.rb': 'ruby', '.php': 'php', '.sql': 'sql', '.xml': 'xml', '.svg': 'xml', '.txt': 'text',
};

export interface ProjectServiceDeps {
  ctx: AppContext;
  store: AgentStore;
  config: () => AgentsConfig;
  sandbox: () => Sandbox;
  /** Called before a project's directory is moved away, so live sessions can be closed. */
  closing: (projectId: string) => Promise<void>;
  /** Test hooks for git clone; never set from request data. */
  git?: { allowHttp?: boolean; allowAddresses?: readonly string[] };
}

interface Usage {
  bytes: number;
  files: number;
  at: number;
  dirty: boolean;
}

/** Map an error from the confined file layer to the HTTP error to send. */
export function fileError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof ZipError) return badRequest(error.message);
  const code = (error as { code?: string } | null)?.code;
  const message = errorMessage(error);
  switch (code) {
    case 'EOUTSIDE':
    case 'EINVAL':
    case 'EISDIR':
    case 'ENOTDIR':
      return badRequest(message, 'path');
    case 'EACCES':
      return new ApiError(403, 'forbidden', message);
    case 'ENOENT':
      return notFound('no such file or directory');
    case 'EFBIG':
    case 'EDQUOT':
      return new ApiError(413, 'payload_too_large', message);
    case 'ENOTEMPTY':
      return new ApiError(409, 'conflict', 'the directory is not empty; pass ?recursive=1');
    default:
      return new ApiError(500, 'internal_error', message);
  }
}

export class ProjectService {
  private readonly safeFs = new Map<string, SafeFs>();
  private readonly usage = new Map<string, Usage>();
  /** Environments with commands that may be writing right now, per project. */
  private readonly watched = new Map<string, Set<{ isBusy(): Promise<boolean>; killAll(): Promise<void> }>>();
  private readonly trashRoot: string;
  private timer: NodeJS.Timeout | null = null;
  private purgeTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: ProjectServiceDeps) {
    this.trashRoot = join(deps.ctx.paths.home, 'projects-trash');
    mkdirSync(deps.ctx.paths.projects, { recursive: true });
    mkdirSync(this.trashRoot, { recursive: true, mode: 0o700 });
  }

  start(): void {
    const tick = (): void => {
      void this.measureDirty().finally(() => {
        this.timer = setTimeout(tick, this.deps.config().projects.quota_check_interval_s * 1000);
        this.timer.unref();
      });
    };
    this.timer = setTimeout(tick, this.deps.config().projects.quota_check_interval_s * 1000);
    this.timer.unref();
    this.purgeTimer = setInterval(() => void this.purgeTrash(), 3_600_000);
    this.purgeTimer.unref();
    void this.purgeTrash();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    this.timer = null;
    this.purgeTimer = null;
  }

  dir(id: string): string {
    if (!/^prj_[A-Za-z0-9]{6,40}$/.test(id)) throw notFound('no such project');
    return join(this.deps.ctx.paths.projects, id);
  }

  fs(id: string): SafeFs {
    let safe = this.safeFs.get(id);
    if (!safe) {
      safe = new SafeFs(this.dir(id), { readOnly: [SESSIONS_SUBDIR], quarantineDir: join(this.trashRoot, '.rm') });
      this.safeFs.set(id, safe);
    }
    return safe;
  }

  /** The directory for transcripts and event logs, guaranteed to be a real directory inside the project. */
  sessionsDir(id: string): string {
    this.ensureManaged(id);
    return join(this.dir(id), SESSIONS_SUBDIR);
  }

  /**
   * `.moonpie` and `.moonpie/sessions` must be real directories: the server writes there outside the sandbox, so
   * a link planted by a clone or an upload must never be followed. Anything else at those names is removed.
   */
  ensureManaged(id: string): void {
    const root = this.dir(id);
    for (const rel of ['.moonpie', SESSIONS_SUBDIR]) {
      const path = join(root, rel);
      try {
        const stat = lstatSync(path);
        if (stat.isDirectory()) continue;
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      mkdirSync(path, { mode: 0o755 });
    }
  }

  // ---- access ----

  canSee(principal: Principal, project: ProjectRow): boolean {
    if (seesAll(principal)) return true;
    if (project.owner === principalActor(principal)) return true;
    return principal.kind === 'key' && project.shared_with.includes(principal.key.id);
  }

  canManage(principal: Principal, project: ProjectRow): boolean {
    return seesAll(principal) || project.owner === principalActor(principal);
  }

  /** The project, or 404 (also when it exists but is not visible: ids of other keys' projects are not confirmed). */
  require(principal: Principal, id: string, options: { manage?: boolean; trash?: boolean } = {}): ProjectRow {
    const project = /^prj_[A-Za-z0-9]{6,40}$/.test(id) ? this.deps.store.getProject(id) : null;
    if (!project || !this.canSee(principal, project)) throw notFound('no such project');
    if ((project.deleted_at !== null) !== Boolean(options.trash)) throw notFound('no such project');
    if (options.manage && !this.canManage(principal, project)) throw new ApiError(403, 'forbidden', 'only the owner of this project may do that');
    return project;
  }

  /** Without a principal: for internal callers that already checked access. */
  get(id: string): ProjectRow | null {
    return this.deps.store.getProject(id);
  }

  /**
   * The API form. `canManage`: the caller owns or administers the project. Others (keys it is shared with) see which
   * MCP servers exist, not what they run or where they connect: commands, arguments and URLs can carry tokens.
   */
  toApi(project: ProjectRow, sessionCount: number, canManage: boolean): Project {
    const config = this.deps.config();
    const usage = this.usage.get(project.id);
    return {
      id: project.id,
      name: project.name,
      description: project.description,
      origin: project.origin,
      created_by: project.created_by,
      created_at: project.created_at,
      updated_at: project.updated_at,
      owner: project.owner,
      shared_with: project.shared_with,
      network: project.network,
      size_bytes: usage?.bytes ?? project.size_bytes,
      file_count: usage?.files ?? project.file_count,
      over_quota: project.over_quota,
      quota: { max_bytes: config.projects.max_bytes, max_files: config.projects.max_files },
      session_count: sessionCount,
      mcp_servers: project.mcp_servers.map(canManage ? redactMcp : outlineMcp),
      deleted_at: project.deleted_at,
    };
  }

  list(principal: Principal, options: { trash?: boolean } = {}): Project[] {
    const counts = this.deps.store.sessionCounts();
    return this.deps.store
      .listProjects(options)
      .filter((project) => this.canSee(principal, project))
      .map((project) => this.toApi(project, counts.get(project.id) ?? 0, this.canManage(principal, project)));
  }

  // ---- lifecycle ----

  private checkNetwork(network: SandboxNetwork | undefined): SandboxNetwork {
    const config = this.deps.config();
    const wanted = network ?? config.sandbox.default_network;
    if (wanted === 'host' && !config.sandbox.allow_host_network) {
      throw new ApiError(403, 'forbidden', 'network "host" is turned off on this server (agents.sandbox.allow_host_network)');
    }
    return wanted;
  }

  async create(
    principal: Principal,
    input: { name: string; description: string; template?: string; git?: { url: string; shallow: boolean; branch?: string }; network?: SandboxNetwork; shared_with: string[] },
  ): Promise<ProjectRow> {
    const config = this.deps.config();
    const owner = principalActor(principal);
    if (config.projects.max_per_key > 0 && !seesAll(principal) && this.deps.store.countProjects(owner) >= config.projects.max_per_key) {
      throw new ApiError(429, 'quota_exceeded', `this credential already owns ${config.projects.max_per_key} projects, the most it may have; delete one first`);
    }
    const template = input.template ? findTemplate(input.template) : undefined;
    if (input.template && !template) throw badRequest(`no template named "${input.template}"; see GET /api/projects/templates`, 'template');
    const gitUrl = input.git ? await this.checkGitUrl(input.git.url) : null;
    const network = this.checkNetwork(input.network);

    const id = `prj_${randomId(16)}`;
    const dir = this.dir(id);
    mkdirSync(dir, { mode: 0o755 });
    try {
      if (gitUrl && input.git) await this.clone(id, gitUrl, input.git);
      this.ensureManaged(id);
      if (template) {
        const safe = this.fs(id);
        for (const [path, content] of Object.entries(template.files)) await safe.writeFile(path, content);
      }
      const measured = await this.fs(id).usage();
      if (measured.bytes > config.projects.max_bytes || measured.files > config.projects.max_files) {
        throw new ApiError(413, 'payload_too_large', `the repository is larger than a project may be (${measured.bytes} bytes, ${measured.files} files)`);
      }
      const now = nowS();
      const row: ProjectRow = {
        id,
        name: input.name,
        description: input.description,
        origin: gitUrl ? { type: 'git', url: gitUrl } : template ? { type: 'template', template: template.id } : { type: 'empty' },
        owner,
        created_by: owner,
        shared_with: input.shared_with,
        network,
        mcp_servers: [],
        size_bytes: measured.bytes,
        file_count: measured.files,
        over_quota: false,
        measured_at: now,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
      this.deps.store.insertProject(row);
      this.deps.store.setProjectUsage(id, measured.bytes, measured.files, false);
      this.usage.set(id, { ...measured, at: Date.now(), dirty: false });
      return row;
    } catch (error) {
      this.safeFs.delete(id);
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** Only https URLs of public hosts, without credentials. Returns the URL as it will be stored and cloned. */
  private async checkGitUrl(raw: string): Promise<string> {
    const config = this.deps.config().projects.git;
    if (!config.enabled) throw new ApiError(403, 'forbidden', 'cloning is turned off on this server (agents.projects.git.enabled)');
    let url: URL;
    try {
      url = new URL(raw.trim());
    } catch {
      throw badRequest('git.url is not a URL', 'git.url');
    }
    const httpOk = this.deps.git?.allowHttp === true && url.protocol === 'http:';
    if (url.protocol !== 'https:' && !httpOk) throw badRequest('only https:// repository URLs can be cloned', 'git.url');
    if (url.username || url.password) throw badRequest('repository URLs with credentials are not accepted (they would be stored)', 'git.url');
    if (/[\s'"\\`$;&|<>]/.test(url.href) || url.href.startsWith('-')) throw badRequest('git.url contains characters that are not allowed', 'git.url');
    const host = url.hostname.toLowerCase();
    if (config.allowed_hosts.length > 0 && !config.allowed_hosts.some((allowed) => host === allowed.toLowerCase() || host.endsWith(`.${allowed.toLowerCase()}`))) {
      throw new ApiError(403, 'forbidden', `cloning from ${host} is not allowed on this server (agents.projects.git.allowed_hosts)`);
    }
    try {
      await resolvePublicTarget(url.href, undefined, this.deps.git?.allowAddresses ?? []);
    } catch (error) {
      if (error instanceof SsrfError) throw badRequest(`refused to clone: ${error.message}`, 'git.url');
      throw error;
    }
    url.hash = '';
    return url.href;
  }

  /** `git clone` inside the sandbox: it only sees the new project directory and only reaches the guarded proxy. */
  private async clone(id: string, url: string, options: { shallow: boolean; branch?: string }): Promise<void> {
    const config = this.deps.config();
    const sandbox = this.deps.sandbox();
    if (!sandbox.info.exec_available) throw new ApiError(503, 'model_unavailable', `cloning needs the sandbox. ${sandbox.info.detail}`);
    const network = sandbox.network('egress');
    if (network === 'none') throw new ApiError(503, 'model_unavailable', 'cloning needs network access from the sandbox, which this server cannot give (see GET /api/agents/info)');
    const dir = this.dir(id);
    const args = [
      'git', '-c', 'protocol.allow=never', '-c', `protocol.${new URL(url).protocol.replace(':', '')}.allow=always`, '-c', 'credential.helper=',
      '-c', 'core.hooksPath=/dev/null', 'clone', '--no-recurse-submodules', '--single-branch',
      ...(options.shallow ? ['--depth', '1'] : []), ...(options.branch ? ['--branch', options.branch] : []), '--', url, '.',
    ];
    const host = new LocalEnvironment({ cwd: dir, shell: '/bin/bash', env: sandbox.hostEnv, ripgrepPath: false });
    try {
      const line = sandbox.wrapShell(args.map(shQuote).join(' '), { projectDir: dir, cwd: dir, network, maxFileBytes: config.projects.max_bytes, env: { GIT_CONFIG_NOSYSTEM: '1' } });
      const result = await host.exec(line, { timeoutMs: config.projects.git.timeout_s * 1000, maxOutputChars: 8000 });
      if (result.timedOut) throw new ApiError(504 as number, 'upstream_error', `the clone did not finish within ${config.projects.git.timeout_s} s`);
      if (result.exitCode !== 0) {
        const detail = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 400);
        throw new ApiError(502, 'upstream_error', `git clone failed: ${detail || `exit code ${result.exitCode}`}`);
      }
    } finally {
      await host.dispose();
    }
  }

  update(principal: Principal, project: ProjectRow, patch: { name?: string; description?: string; shared_with?: string[]; network?: SandboxNetwork; mcp_servers?: ProjectMcpServer[] }): ProjectRow {
    const config = this.deps.config();
    // A stdio server runs its command without a prompt: a credential capped below `auto` may keep or remove the ones
    // that exist, not add or change one (sessions refuse to start them for it anyway).
    const stdioAllowed = modeAllowed('auto', maxModeFor(config, principal));
    const next: Parameters<AgentStore['updateProject']>[1] = {};
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.shared_with !== undefined) next.shared_with = [...new Set(patch.shared_with)];
    if (patch.network !== undefined) next.network = this.checkNetwork(patch.network);
    if (patch.mcp_servers !== undefined) {
      if (patch.mcp_servers.length > config.mcp.max_servers_per_project) throw badRequest(`a project may have at most ${config.mcp.max_servers_per_project} MCP servers`, 'mcp_servers');
      const names = new Set<string>();
      const previous = new Map(project.mcp_servers.map((server) => [server.name, server]));
      next.mcp_servers = patch.mcp_servers.map((server) => {
        if (names.has(server.name)) throw badRequest(`MCP server name "${server.name}" is used twice`, 'mcp_servers');
        names.add(server.name);
        if (server.transport === 'stdio' && !config.mcp.allow_stdio) throw new ApiError(403, 'forbidden', 'stdio MCP servers are turned off on this server (agents.mcp.allow_stdio)');
        if (server.transport === 'http' && !config.mcp.allow_http) throw new ApiError(403, 'forbidden', 'http MCP servers are turned off on this server (agents.mcp.allow_http)');
        if (server.transport === 'http') {
          let url: URL | null = null;
          try {
            url = new URL(server.url ?? '');
          } catch {
            url = null;
          }
          if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) throw badRequest(`MCP server "${server.name}" needs an http(s) URL without credentials`, 'mcp_servers');
        }
        // `***` keeps the stored secret, so a client can send back what it read.
        const before = previous.get(server.name);
        const keep = (now: Record<string, string> | undefined, was: Record<string, string> | undefined): Record<string, string> | undefined =>
          now && Object.fromEntries(Object.entries(now).map(([name, value]) => [name, value === '***' && was?.[name] !== undefined ? was[name] : value]));
        const kept = { ...server, env: keep(server.env, before?.env), headers: keep(server.headers, before?.headers) };
        if (kept.transport === 'stdio' && !stdioAllowed && !sameStdioServer(kept, before)) {
          throw new ApiError(403, 'forbidden', `this credential's mode cap is below "auto": it may not add or change stdio MCP servers ("${server.name}")`);
        }
        return kept;
      });
    }
    this.deps.store.updateProject(project.id, next);
    return this.deps.store.getProject(project.id) as ProjectRow;
  }

  /** Move to the trash. The directory and the rows are kept for `trash_retention_days`. */
  async trash(project: ProjectRow): Promise<void> {
    await this.deps.closing(project.id);
    const from = this.dir(project.id);
    if (existsSync(from)) renameSync(from, join(this.trashRoot, project.id));
    this.safeFs.delete(project.id);
    this.usage.delete(project.id);
    this.deps.store.updateProject(project.id, { deleted_at: nowS() });
  }

  restore(principal: Principal, project: ProjectRow): ProjectRow {
    const config = this.deps.config();
    if (config.projects.max_per_key > 0 && !seesAll(principal) && this.deps.store.countProjects(project.owner) >= config.projects.max_per_key) {
      throw new ApiError(429, 'quota_exceeded', 'the owner is at the project limit; delete a project first');
    }
    const parked = join(this.trashRoot, project.id);
    if (!existsSync(parked)) throw new ApiError(409, 'conflict', 'the files of this project were already purged');
    renameSync(parked, this.dir(project.id));
    this.deps.store.updateProject(project.id, { deleted_at: null });
    this.ensureManaged(project.id);
    return this.deps.store.getProject(project.id) as ProjectRow;
  }

  /** Delete what has been in the trash longer than the retention period. `all` empties it (tests, admin). */
  async purgeTrash(all = false): Promise<number> {
    const cutoff = nowS() - this.deps.config().projects.trash_retention_days * 86_400;
    let purged = 0;
    for (const project of this.deps.store.listProjects({ trash: true })) {
      if (!all && (project.deleted_at ?? 0) > cutoff) continue;
      await fs.rm(join(this.trashRoot, project.id), { recursive: true, force: true });
      this.deps.store.deleteProject(project.id);
      purged += 1;
    }
    await fs.rm(join(this.trashRoot, '.rm'), { recursive: true, force: true }).catch(() => undefined);
    return purged;
  }

  // ---- quota ----

  /** Follow an environment of a project: while it runs commands the project is measured on every check. */
  watch(id: string, environment: { isBusy(): Promise<boolean>; killAll(): Promise<void> }, attached: boolean): void {
    let set = this.watched.get(id);
    if (!attached) {
      set?.delete(environment);
      if (set?.size === 0) this.watched.delete(id);
      return;
    }
    if (!set) this.watched.set(id, (set = new Set()));
    set.add(environment);
  }

  /** Mark a project as changed; it is measured on the next periodic check (or before the next API write). */
  touched(id: string): void {
    const usage = this.usage.get(id);
    if (usage) usage.dirty = true;
    else this.usage.set(id, { bytes: 0, files: 0, at: 0, dirty: true });
  }

  async measure(id: string): Promise<Usage> {
    const config = this.deps.config().projects;
    const measured = await this.fs(id).usage();
    const usage: Usage = { ...measured, at: Date.now(), dirty: false };
    this.usage.set(id, usage);
    const over = measured.bytes > config.max_bytes || measured.files > config.max_files;
    this.deps.store.setProjectUsage(id, measured.bytes, measured.files, over);
    if (over) {
      // Whatever is still writing is stopped; nothing new starts until files are removed.
      for (const environment of this.watched.get(id) ?? []) {
        if (await environment.isBusy()) {
          this.deps.ctx.log.warn({ project: id, bytes: measured.bytes, files: measured.files }, 'project over quota: stopping its running commands');
          await environment.killAll();
        }
      }
    }
    return usage;
  }

  private async fresh(id: string, maxAgeMs = 3000): Promise<Usage> {
    const usage = this.usage.get(id);
    if (usage && !usage.dirty && Date.now() - usage.at < maxAgeMs) return usage;
    return this.measure(id);
  }

  private async measureDirty(): Promise<void> {
    for (const [id, environments] of this.watched) {
      for (const environment of environments) {
        if (await environment.isBusy()) {
          this.touched(id);
          break;
        }
      }
    }
    for (const [id, usage] of this.usage) {
      if (!usage.dirty) continue;
      try {
        if (existsSync(this.dir(id))) await this.measure(id);
        else this.usage.delete(id);
      } catch (error) {
        this.deps.ctx.log.warn({ project: id, err: errorMessage(error) }, 'could not measure a project');
      }
    }
  }

  /** What the sandbox and the file tools may still use. From the last measurement: cheap, called on every tool use. */
  quotaState(id: string): ProjectQuotaState {
    const config = this.deps.config().projects;
    const usage = this.usage.get(id);
    const row = usage && usage.at > 0 ? usage : this.deps.store.getProject(id);
    const bytes = row ? ('bytes' in row ? row.bytes : row.size_bytes) : 0;
    const files = row ? ('files' in row ? row.files : row.file_count) : 0;
    return {
      remainingBytes: Math.max(0, config.max_bytes - bytes),
      remainingFiles: Math.max(0, config.max_files - files),
      overQuota: bytes > config.max_bytes || files > config.max_files,
    };
  }

  // ---- files ----

  async tree(id: string, path: string, depth: number): Promise<FileNode> {
    const safe = this.fs(id);
    const perDir = 2000;
    let budget = 20_000;
    const build = async (canonical: string, level: number): Promise<FileNode> => {
      const stat = await safe.stat(canonical);
      if (!stat) throw new EnvironmentError('No such file or directory', 'ENOENT');
      const rel = await safe.relative(canonical);
      const node: FileNode = {
        path: rel,
        name: rel.split('/').pop() ?? '',
        type: stat.isSymlink ? 'symlink' : stat.type,
        size: stat.type === 'dir' ? 0 : stat.size,
        modified_at: stat.mtimeMs / 1000,
      };
      if (stat.type !== 'dir' || stat.isSymlink || level <= 0) return node;
      const entries = (await safe.readdir(canonical)).sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || (a.name < b.name ? -1 : 1));
      node.children = [];
      for (const entry of entries.slice(0, perDir)) {
        if (budget <= 0) {
          node.truncated = true;
          break;
        }
        budget -= 1;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.type === 'dir' && !entry.isSymlink) {
          node.children.push(await build(join(canonical, entry.name), level - 1));
        } else {
          node.children.push({ path: childRel, name: entry.name, type: entry.isSymlink ? 'symlink' : entry.type, size: entry.size ?? 0, modified_at: (entry.mtimeMs ?? 0) / 1000 });
        }
      }
      if (entries.length > perDir) node.truncated = true;
      return node;
    };
    return build(await safe.locate(path || '.'), Math.max(0, Math.min(depth, 12)));
  }

  async read(id: string, path: string): Promise<FileContent> {
    const safe = this.fs(id);
    const limit = this.deps.config().projects.max_inline_bytes;
    const { data, stat } = await safe.readHead(path, limit);
    const text = data.toString('utf8');
    const binary = looksBinary(data) || (text.includes('\ufffd') && !isCutMidCharacter(data, stat.size));
    return {
      path: await safe.relative(await safe.locate(path)),
      size: stat.size,
      binary,
      encoding: binary ? 'base64' : 'utf8',
      content: binary ? data.toString('base64') : text,
      truncated: stat.size > data.length,
      language: LANGUAGES[extname(path).toLowerCase()] ?? 'text',
      modified_at: stat.mtimeMs / 1000,
    };
  }

  openRaw(id: string, path: string): Promise<{ handle: FileHandle; size: number; mtimeMs: number; name: string }> {
    return this.fs(id)
      .openRead(path)
      .then(({ handle, stat, path: canonical }) => ({ handle, size: stat.size, mtimeMs: stat.mtimeMs, name: canonical.split('/').pop() ?? 'file' }));
  }

  /** Enforce the per-file, per-project byte and file-count quotas for a write of `bytes` to `path`. */
  private async admitWrite(id: string, path: string, bytes: number, pending = { bytes: 0, files: 0 }): Promise<void> {
    const config = this.deps.config().projects;
    if (bytes > config.max_file_bytes) throw new ApiError(413, 'payload_too_large', `the file is ${bytes} bytes; a single file may be at most ${config.max_file_bytes}`);
    const usage = await this.fresh(id);
    const existing = await this.fs(id).stat(path).catch(() => null);
    const growth = bytes - (existing?.type === 'file' ? existing.size : 0);
    if (usage.bytes + pending.bytes + growth > config.max_bytes) {
      throw new ApiError(413, 'payload_too_large', `the project would exceed its ${config.max_bytes} byte quota (it uses ${usage.bytes})`);
    }
    if (!existing && usage.files + pending.files + 1 > config.max_files) {
      throw new ApiError(413, 'payload_too_large', `the project would exceed its quota of ${config.max_files} files`);
    }
  }

  /** `ifModifiedAt`: the `modified_at` the edit started from; a file changed (or deleted) since is a 409. */
  async write(id: string, path: string, data: Buffer, ifModifiedAt?: number): Promise<FileWriteResult> {
    if (!path) throw badRequest('give a file path', 'path');
    if (ifModifiedAt !== undefined) {
      const current = await this.fs(id).stat(path).catch(() => null);
      const now = current?.type === 'file' ? current.mtimeMs / 1000 : null;
      // `modified_at` travels as JSON seconds with a fraction; a millisecond of slack absorbs rounding.
      if (now === null || Math.abs(now - ifModifiedAt) > 0.001) {
        throw new ApiError(409, 'conflict', now === null ? 'The file was deleted since it was opened.' : 'The file changed since it was opened (an agent or someone else wrote it).', {
          extra: { modified_at: now },
        });
      }
    }
    await this.admitWrite(id, path, data.length);
    const safe = this.fs(id);
    const { path: canonical, created } = await safe.writeFile(path, data);
    this.touched(id);
    this.deps.store.touchProject(id);
    return { path: await safe.relative(canonical), size: data.length, created };
  }

  async remove(id: string, path: string, recursive: boolean): Promise<boolean> {
    if (!path) throw badRequest('give a file path', 'path');
    const removed = await this.fs(id).remove(path, { recursive });
    this.touched(id);
    this.deps.store.touchProject(id);
    return removed;
  }

  /**
   * The whole project as a zip stream. Links and special files are left out, and so are the server's session logs.
   * The sizes are added up before the first byte goes out (413 past the cap); each file is opened through the
   * project's confined file system when its turn comes, and contributes at most what the cap has left: a file that
   * grew past that meanwhile is left out rather than read.
   */
  async archive(id: string, options: { includeSessions?: boolean } = {}): Promise<Readable> {
    const safe = this.fs(id);
    const cap = Math.min(this.deps.config().projects.max_bytes, 1024 * 1024 * 1024);
    let planned = 0;
    const entries: ZipStreamEntry[] = [];
    const files: { rel: string; path: string; mtimeMs: number; mode: number }[] = [];
    await safe.walk('.', ({ path, rel, stat }) => {
      if (!options.includeSessions && (rel === SESSIONS_SUBDIR || rel.startsWith(`${SESSIONS_SUBDIR}/`))) return false;
      if (isGitHookPath(rel)) return false; // git hooks would run on the receiver's machine (SEC-36)
      if (stat.isDirectory()) {
        entries.push({ path: `${rel}/`, mtimeMs: stat.mtimeMs });
        return true;
      }
      if (stat.isFile()) {
        planned += stat.size;
        if (planned > cap) throw new ApiError(413, 'payload_too_large', 'the project is too large to download as one archive');
        files.push({ rel, path, mtimeMs: stat.mtimeMs, mode: stat.mode });
      }
      return true;
    });
    let used = 0;
    for (const file of files) {
      entries.push({
        path: file.rel,
        mtimeMs: file.mtimeMs,
        mode: file.mode,
        data: async () => {
          let opened: Awaited<ReturnType<SafeFs['openRead']>>;
          try {
            opened = await safe.openRead(file.path);
          } catch {
            return null; // removed or swapped while we were reading
          }
          if (opened.stat.size > cap - used) {
            await opened.handle.close().catch(() => undefined);
            return null;
          }
          if (isGitConfigPath(file.rel)) {
            // Settings that run programs are dropped from an archived git config (SEC-36).
            let text: string;
            try {
              text = (await opened.handle.readFile()).toString('utf8');
            } finally {
              await opened.handle.close().catch(() => undefined);
            }
            const clean = Buffer.from(sanitizeGitConfig(text), 'utf8');
            used += clean.length;
            return Readable.from([clean]);
          }
          used += opened.stat.size;
          return handleSource(opened.handle, opened.stat.size);
        },
      });
    }
    return zipStream(entries);
  }

  /** Extract a zip below `base`. Entries that would leave the project, links and special files are skipped. */
  async upload(id: string, archive: Buffer, base: string): Promise<UploadResult> {
    const config = this.deps.config().projects;
    const entries = readZip(archive, { maxEntries: config.max_files, maxEntryBytes: config.max_file_bytes });
    const safe = this.fs(id);
    const result: UploadResult = { files: 0, bytes: 0, skipped: [] };
    const pending = { bytes: 0, files: 0 };
    for (const entry of entries) {
      const skip = (reason: string): void => void result.skipped.push({ path: entry.path.slice(0, 300), reason });
      const parts = entry.path.split('/').filter((part) => part !== '' && part !== '.');
      if (entry.special) {
        skip('links and special files are not extracted');
        continue;
      }
      if (entry.path.startsWith('/') || entry.path.includes('\\') || entry.path.includes('\0') || parts.includes('..') || parts.length === 0) {
        skip('unsafe path');
        continue;
      }
      const target = [base, ...parts].filter(Boolean).join('/');
      try {
        if (entry.directory) {
          await safe.mkdir(target);
          continue;
        }
        await this.admitWrite(id, target, entry.size, pending);
        const data = entry.read();
        // What the entry really holds counts, not what the archive says it holds.
        if (data.length !== entry.size) await this.admitWrite(id, target, data.length, pending);
        const existing = await safe.stat(target).catch(() => null);
        await safe.writeFile(target, data);
        pending.bytes += data.length - (existing?.type === 'file' ? existing.size : 0);
        if (!existing) pending.files += 1;
        result.files += 1;
        result.bytes += data.length;
      } catch (error) {
        const api = fileError(error);
        if (api.status === 413 && /quota/.test(api.message)) {
          this.touched(id);
          throw api;
        }
        skip(api.message);
      }
    }
    this.touched(id);
    this.deps.store.touchProject(id);
    this.ensureManaged(id);
    return result;
  }
}

/** What a key the project is shared with sees of an MCP server. */
function outlineMcp(server: ProjectMcpServer): ProjectMcpServer {
  return { name: server.name, transport: server.transport, enabled: server.enabled, ...(server.shared !== undefined ? { shared: server.shared } : {}) };
}

/** Whether a stdio server runs what it ran before: same command, arguments and environment, and not newly enabled. */
function sameStdioServer(next: ProjectMcpServer, before: ProjectMcpServer | undefined): boolean {
  if (!before || before.transport !== 'stdio') return false;
  if (next.enabled !== false && before.enabled === false) return false;
  const env = (values: Record<string, string> | undefined): string => JSON.stringify(Object.entries(values ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return next.command === before.command && JSON.stringify(next.args ?? []) === JSON.stringify(before.args ?? []) && env(next.env) === env(before.env);
}

function redactMcp(server: ProjectMcpServer): ProjectMcpServer {
  const hide = (values: Record<string, string> | undefined): Record<string, string> | undefined =>
    values && Object.fromEntries(Object.keys(values).map((name) => [name, '***']));
  return { ...server, env: hide(server.env), headers: hide(server.headers) };
}

/** A read cut at the byte limit can end inside a multi-byte character; that alone does not make a file binary. */
function isCutMidCharacter(data: Buffer, fullSize: number): boolean {
  if (fullSize <= data.length) return false;
  const text = data.toString('utf8');
  return text.indexOf('\ufffd') >= text.length - 3;
}
