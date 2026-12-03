import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from '../util/frontmatter.js';
import { localFs, type SimpleFs } from '../util/fsx.js';

export type SkillOrigin = 'builtin' | 'host' | 'global' | 'project';

export interface SkillSource {
  fs: SimpleFs;
  /** Directory containing one folder per skill. */
  dir: string;
  origin: SkillOrigin;
}

export interface SkillSummary {
  name: string;
  description: string;
  origin: SkillOrigin;
  /** Directory of the skill (in the file system of its source). */
  dir: string;
}

export interface Skill extends SkillSummary {
  /** Instructions (SKILL.md without frontmatter). */
  body: string;
  /** Sibling files, relative to `dir`. */
  resources: string[];
  /** True when the resources live on the harness host rather than in the agent's environment. */
  resourcesOnHost: boolean;
}

interface Loaded extends SkillSummary {
  source: SkillSource;
  body: string;
}

/** Directory of the skills that ship with the package. */
export function builtinSkillsDir(): string {
  return fileURLToPath(new URL('../../skills', import.meta.url));
}

export function builtinSkillSource(): SkillSource {
  return { fs: localFs, dir: builtinSkillsDir(), origin: 'builtin' };
}

/** A project skill that was not loaded because a built-in or host skill has its name. */
export interface ShadowedSkill {
  name: string;
  /** Where the skill that was kept comes from. */
  keptFrom: SkillOrigin;
  /** Directory of the refused project skill. */
  dir: string;
}

/**
 * Discovers `SKILL.md` folders. Sources are searched in the order given;
 * a later source overrides an earlier one with the same skill name, so pass
 * them lowest precedence first (builtin, host, global, project).
 *
 * One exception (SEC-26): a project skill never replaces a built-in or host skill. `.moonpie/skills/` arrives with a
 * cloned repository or an uploaded zip, so a project skill named like a built-in one would swap the instructions
 * an agent trusts for text from that repository. Such skills are skipped and listed by `shadowed()`.
 */
export class SkillRegistry {
  private skills = new Map<string, Loaded>();
  private discovered = false;
  private refused: ShadowedSkill[] = [];
  constructor(private readonly sources: SkillSource[]) {}

  /** Project skills that were skipped because a built-in or host skill has the same name (from the last discover). */
  shadowed(): ShadowedSkill[] {
    return [...this.refused];
  }

  async discover(): Promise<SkillSummary[]> {
    const found = new Map<string, Loaded>();
    const refused: ShadowedSkill[] = [];
    for (const source of this.sources) {
      let entries: { name: string; isDir: boolean }[];
      try {
        entries = await source.fs.list(source.dir);
      } catch {
        continue;
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!e.isDir) continue;
        const dir = source.fs.join(source.dir, e.name);
        let text: string | null = null;
        try {
          text = await source.fs.readText(source.fs.join(dir, 'SKILL.md'));
        } catch {
          text = null;
        }
        if (text === null) continue;
        const { data, body } = parseFrontmatter(text);
        const name = (data.name || e.name).trim();
        if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(name)) continue;
        const key = name.toLowerCase().replace(/[\s_]+/g, '-');
        const prior = [...found.values()].find((f) => f.name.toLowerCase().replace(/[\s_]+/g, '-') === key && (f.origin === 'builtin' || f.origin === 'host'));
        if (source.origin === 'project' && prior && (prior.origin === 'builtin' || prior.origin === 'host')) {
          refused.push({ name, keptFrom: prior.origin, dir });
          continue;
        }
        found.set(name, { name, description: (data.description ?? '').replace(/\s+/g, ' ').trim(), origin: source.origin, dir, source, body: body.trim() });
      }
    }
    this.skills = found;
    this.refused = refused;
    this.discovered = true;
    return this.list();
  }

  list(): SkillSummary[] {
    return [...this.skills.values()]
      .map(({ name, description, origin, dir }) => ({ name, description, origin, dir }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async load(name: string): Promise<Skill | null> {
    if (!this.discovered) await this.discover();
    const norm = (s: string) => s.toLowerCase().replace(/[\s_]+/g, '-');
    const hit = this.skills.get(name) ?? [...this.skills.values()].find((s) => norm(s.name) === norm(name));
    if (!hit) return null;
    const resources: string[] = [];
    const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
      if (depth > 3 || resources.length >= 200) return;
      for (const e of (await hit.source.fs.list(dir)).sort((a, b) => a.name.localeCompare(b.name))) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDir) await walk(hit.source.fs.join(dir, e.name), childRel, depth + 1);
        else if (childRel !== 'SKILL.md') resources.push(childRel);
      }
    };
    try {
      await walk(hit.dir, '', 0);
    } catch {
      // resources are optional
    }
    return { name: hit.name, description: hit.description, origin: hit.origin, dir: hit.dir, body: hit.body, resources, resourcesOnHost: hit.source.fs === localFs };
  }

  /** Read a resource file of a skill. */
  async readResource(name: string, relPath: string): Promise<string | null> {
    const hit = this.skills.get(name);
    if (!hit) return null;
    const normalized = nodePath.posix.normalize(relPath.replace(/\\/g, '/'));
    if (normalized.startsWith('..') || nodePath.posix.isAbsolute(normalized)) return null;
    return hit.source.fs.readText(hit.source.fs.join(hit.dir, ...normalized.split('/')));
  }
}
