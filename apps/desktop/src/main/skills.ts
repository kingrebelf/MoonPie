/** Skills: built-in (shipped with the app), global (the app's data folder) and project (inside a workspace). */
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { unzipSync } from 'fflate';
import { envFs, localFs, parseFrontmatter, SkillRegistry, type Environment, type SimpleFs, type SkillSource } from '@moonpie/harness';
import type { EnvSpec, SkillDoc, SkillImportResult, SkillInfo, SkillTemplate } from '../shared/types.js';
import { AppError, type AppContext } from './context.js';
import type { EnvManager } from './env-manager.js';
import { writeFileAtomic } from './files.js';
import { IMPORT_LIMITS, planSkillImport, skillTemplate, validateSkillMd, type ImportFile } from './skill-import.js';

function frontmatterName(raw: string): string | null {
  try {
    const parsed = parseFrontmatter(raw) as { data?: Record<string, unknown>; attributes?: Record<string, unknown> };
    const name = (parsed.data ?? parsed.attributes ?? {}).name;
    return typeof name === 'string' ? name.trim() : null;
  } catch {
    return null;
  }
}

/** A view of a file system in which disabled skills do not exist. */
function withoutDisabled(fs0: SimpleFs, disabled: Set<string>): SimpleFs {
  if (disabled.size === 0) return fs0;
  return {
    ...fs0,
    join: fs0.join.bind(fs0),
    dirname: fs0.dirname.bind(fs0),
    async readText(path: string) {
      const text = await fs0.readText(path);
      if (text !== null && /[\\/]SKILL\.md$/.test(path)) {
        const folder = path.split(/[\\/]/).slice(-2, -1)[0] ?? '';
        if (disabled.has(frontmatterName(text) ?? folder)) return null;
      }
      return text;
    },
  };
}

export class SkillsService {
  constructor(
    private readonly ctx: AppContext,
    private readonly envs: EnvManager,
  ) {}

  get builtinDir(): string {
    return nodePath.join(this.ctx.paths.resources, 'skills');
  }

  get globalDir(): string {
    return nodePath.join(this.ctx.paths.harness, 'skills');
  }

  private sources(env?: Environment): SkillSource[] {
    const list: SkillSource[] = [
      { fs: localFs, dir: this.builtinDir, origin: 'builtin' },
      { fs: localFs, dir: this.globalDir, origin: 'global' },
    ];
    if (env) list.push({ fs: envFs(env), dir: env.path.join(env.cwd, '.moonpie', 'skills'), origin: 'project' });
    return list;
  }

  /** The registry an agent uses: every source, minus the skills switched off in the app. */
  async registryFor(env: Environment): Promise<SkillRegistry> {
    const disabled = new Set(this.ctx.settings.value.skills.disabled);
    return new SkillRegistry(this.sources(env).map((s) => ({ ...s, fs: withoutDisabled(s.fs, disabled) })));
  }

  private async withEnv<T>(spec: EnvSpec | undefined, fn: (env?: Environment) => Promise<T>): Promise<T> {
    if (!spec) return fn();
    let lease;
    try {
      lease = await this.envs.acquire(spec);
    } catch {
      return fn();
    }
    try {
      return await fn(lease.env);
    } finally {
      await lease.release();
    }
  }

  list(spec?: EnvSpec): Promise<SkillInfo[]> {
    return this.withEnv(spec, async (env) => {
      const disabled = new Set(this.ctx.settings.value.skills.disabled);
      const out: SkillInfo[] = [];
      for (const source of this.sources(env)) {
        const found = await new SkillRegistry([source]).discover().catch(() => []);
        for (const s of found) {
          for (const earlier of out) if (earlier.name === s.name) earlier.shadowed = true;
          out.push({ name: s.name, description: s.description, origin: s.origin, dir: s.dir, enabled: !disabled.has(s.name), shadowed: false });
        }
      }
      return out;
    });
  }

  read(name: string, spec?: EnvSpec): Promise<SkillDoc | null> {
    return this.withEnv(spec, async (env) => {
      const sources = this.sources(env);
      const registry = new SkillRegistry(sources);
      await registry.discover().catch(() => []);
      const skill = await registry.load(name);
      if (!skill) return null;
      const source = sources.find((s) => s.origin === skill.origin)!;
      const raw = (await source.fs.readText(source.fs.join(skill.dir, 'SKILL.md'))) ?? '';
      return {
        name: skill.name,
        description: skill.description,
        origin: skill.origin,
        dir: skill.dir,
        enabled: !this.ctx.settings.value.skills.disabled.includes(skill.name),
        shadowed: false,
        body: skill.body,
        raw,
        resources: skill.resources,
        editable: skill.origin === 'global',
      };
    });
  }

  setEnabled(name: string, enabled: boolean): void {
    this.ctx.settings.update((s) => {
      const set = new Set(s.skills.disabled);
      if (enabled) set.delete(name);
      else set.add(name);
      s.skills.disabled = [...set].sort();
    });
  }

  private async globalSkillDir(name: string): Promise<string> {
    const all = await this.list();
    const skill = all.find((s) => s.name === name && s.origin === 'global');
    if (!skill) throw new AppError('not_found', 'Only skills in your global folder can be changed here.');
    const dir = nodePath.resolve(skill.dir);
    if (!dir.startsWith(nodePath.resolve(this.globalDir) + nodePath.sep)) throw new AppError('forbidden', 'That skill is outside the global skills folder.');
    return dir;
  }

  async create(name: string, description: string, template: SkillTemplate): Promise<SkillInfo> {
    const dir = nodePath.join(this.globalDir, name);
    if (await fs.stat(dir).catch(() => null)) throw new AppError('conflict', `A skill folder named "${name}" already exists.`);
    await fs.mkdir(dir, { recursive: true });
    await writeFileAtomic(nodePath.join(dir, 'SKILL.md'), skillTemplate(template, name, description), 0o644);
    return { name, description, origin: 'global', dir, enabled: true, shadowed: false };
  }

  async save(name: string, raw: string): Promise<SkillDoc> {
    const dir = await this.globalSkillDir(name);
    const check = validateSkillMd(raw);
    if (check.errors.length) throw new AppError('invalid_skill', check.errors.join(' '));
    await writeFileAtomic(nodePath.join(dir, 'SKILL.md'), raw, 0o644);
    const doc = await this.read(check.name!);
    if (!doc) throw new AppError('not_found', 'The skill could not be read back.');
    return doc;
  }

  async remove(name: string): Promise<void> {
    const dir = await this.globalSkillDir(name);
    await fs.rm(dir, { recursive: true, force: true });
    this.setEnabled(name, true);
  }

  /** Folder to open in the file manager: one global or built-in skill, or the global skills folder. */
  async folderOf(name?: string): Promise<string> {
    if (!name) {
      await fs.mkdir(this.globalDir, { recursive: true });
      return this.globalDir;
    }
    const skill = (await this.list()).filter((s) => s.name === name && s.origin !== 'project').pop();
    if (!skill) throw new AppError('not_found', 'That skill is not stored on this computer.');
    return skill.dir;
  }

  private async install(plan: ReturnType<typeof planSkillImport>, read: (rel: string) => Promise<Uint8Array>, overwrite: boolean): Promise<SkillImportResult> {
    const result: SkillImportResult = { ok: false, name: plan.name, dir: null, files: plan.files.length, bytes: plan.bytes, errors: [...plan.errors], warnings: [...plan.warnings] };
    if (!plan.ok || !plan.folder) return result;
    const dir = nodePath.join(this.globalDir, plan.folder);
    const root = nodePath.resolve(this.globalDir) + nodePath.sep;
    if (!nodePath.resolve(dir).startsWith(root)) {
      result.errors.push('The skill name does not make a safe folder name.');
      return result;
    }
    if (await fs.stat(dir).catch(() => null)) {
      if (!overwrite) {
        result.errors.push(`A skill named "${plan.folder}" is already installed. Import again and choose to replace it.`);
        return result;
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
    // Stage next to the target, then rename: a failed import leaves nothing half-installed.
    const staging = `${dir}.importing-${Date.now().toString(36)}`;
    try {
      for (const f of plan.files) {
        const target = nodePath.resolve(staging, ...f.path.split('/'));
        if (!target.startsWith(nodePath.resolve(staging) + nodePath.sep)) throw new Error(`Unsafe path ${f.path}`);
        await fs.mkdir(nodePath.dirname(target), { recursive: true });
        // Plain files without the executable bit, whatever the source said.
        await fs.writeFile(target, await read(f.path), { mode: 0o644, flag: 'wx' });
      }
      await fs.rename(staging, dir);
    } catch (err) {
      await fs.rm(staging, { recursive: true, force: true });
      result.errors.push(`Could not write the skill: ${(err as Error).message}`);
      return result;
    }
    result.ok = true;
    result.dir = dir;
    return result;
  }

  async importFolder(folder: string, overwrite = false): Promise<SkillImportResult> {
    const files: ImportFile[] = [];
    const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
      if (depth > IMPORT_LIMITS.maxDepth || files.length > IMPORT_LIMITS.maxFiles + 1) return;
      for (const d of await fs.readdir(dir, { withFileTypes: true })) {
        const child = rel ? `${rel}/${d.name}` : d.name;
        if (d.isSymbolicLink()) continue; // never follow links out of the folder
        if (d.isDirectory()) {
          if (d.name === '.git' || d.name === 'node_modules') continue;
          await walk(nodePath.join(dir, d.name), child, depth + 1);
        } else if (d.isFile()) files.push({ path: child, size: (await fs.stat(nodePath.join(dir, d.name))).size });
      }
    };
    try {
      await walk(folder, '', 0);
    } catch (err) {
      return { ok: false, name: null, dir: null, files: 0, bytes: 0, errors: [`Could not read the folder: ${(err as Error).message}`], warnings: [] };
    }
    let skillMd: string | null = null;
    try {
      skillMd = await fs.readFile(nodePath.join(folder, 'SKILL.md'), 'utf8');
    } catch {
      skillMd = null;
    }
    const plan = planSkillImport(files, () => skillMd);
    return this.install(plan, (rel) => fs.readFile(nodePath.join(folder, ...(plan.root + rel).split('/'))), overwrite);
  }

  async importZip(zipPath: string, overwrite = false): Promise<SkillImportResult> {
    const fail = (message: string): SkillImportResult => ({ ok: false, name: null, dir: null, files: 0, bytes: 0, errors: [message], warnings: [] });
    const st = await fs.stat(zipPath).catch(() => null);
    if (!st?.isFile()) return fail('That file does not exist.');
    if (st.size > IMPORT_LIMITS.maxBytes) return fail(`The archive is larger than ${IMPORT_LIMITS.maxBytes / 1024 / 1024} MB.`);
    let entries: Record<string, Uint8Array>;
    try {
      let total = 0;
      let count = 0;
      entries = unzipSync(new Uint8Array(await fs.readFile(zipPath)), {
        // Refuse to inflate more than the limits allow (zip bombs).
        filter: (file) => {
          count++;
          total += file.originalSize;
          if (count > IMPORT_LIMITS.maxFiles * 2 || total > IMPORT_LIMITS.maxBytes * 2 || file.originalSize > IMPORT_LIMITS.maxFileBytes * 2) throw new Error('The archive expands to more than the import limits allow.');
          return true;
        },
      });
    } catch (err) {
      return fail(`Not a readable zip archive: ${(err as Error).message}`);
    }
    const files: ImportFile[] = Object.entries(entries).map(([path, data]) => ({ path: path.replace(/\\/g, '/'), size: data.length }));
    const byPath = new Map(Object.entries(entries).map(([p, d]) => [p.replace(/\\/g, '/'), d]));
    const plan = planSkillImport(files, (p) => {
      const data = byPath.get(p);
      return data ? Buffer.from(data).toString('utf8') : null;
    });
    return this.install(plan, async (rel) => byPath.get(plan.root + rel) ?? new Uint8Array(), overwrite);
  }
}
