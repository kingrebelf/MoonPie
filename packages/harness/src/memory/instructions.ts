import type { Environment } from '../env/types.js';

export const INSTRUCTION_FILES = ['MOONPIE.md', 'AGENTS.md', 'CLAUDE.md'] as const;

export interface ProjectInstructions {
  /** Absolute path in the environment. */
  path: string;
  content: string;
  truncated: boolean;
}

/**
 * Load project instruction files walking up from `cwd` to `workspaceRoot`
 * (inclusive). In each directory the first of MOONPIE.md, AGENTS.md,
 * CLAUDE.md wins. Returned outermost first, so nearer files come last and
 * take precedence when the model reads them.
 */
export async function loadProjectInstructions(env: Environment, cwd: string, workspaceRoot: string, maxCharsPerFile = 24_000): Promise<ProjectInstructions[]> {
  const P = env.path;
  const root = P.resolve(workspaceRoot);
  const dirs: string[] = [];
  let dir = P.resolve(cwd);
  const rel = P.relative(root, dir);
  const inside = rel === '' || (!rel.startsWith('..') && !P.isAbsolute(rel));
  if (!inside) {
    dirs.push(dir);
  } else {
    for (let i = 0; i < 64; i++) {
      dirs.push(dir);
      if (dir === root) break;
      const parent = P.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const out: ProjectInstructions[] = [];
  for (const d of dirs.reverse()) {
    for (const name of INSTRUCTION_FILES) {
      const file = P.join(d, name);
      try {
        const st = await env.stat(file);
        if (!st || st.type !== 'file') continue;
        let content = Buffer.from(await env.readFile(file)).toString('utf8').replace(/^﻿/, '').trim();
        if (!content) continue;
        const truncated = content.length > maxCharsPerFile;
        if (truncated) content = content.slice(0, maxCharsPerFile) + '\n[... truncated ...]';
        out.push({ path: file, content, truncated });
        break;
      } catch {
        // unreadable file: skip
      }
    }
  }
  return out;
}
