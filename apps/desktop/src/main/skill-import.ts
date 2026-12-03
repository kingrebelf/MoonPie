/**
 * Validation for imported skills (a folder or a zip). Pure: it looks at names, sizes and the SKILL.md text and
 * decides what would be written. Nothing in an imported skill is ever executed by the import.
 */
import { parseFrontmatter } from '@moonpie/harness';

export interface ImportFile {
  /** Path inside the folder or archive, with `/` separators. */
  path: string;
  size: number;
}

export interface ImportPlan {
  ok: boolean;
  name: string | null;
  description: string | null;
  /** Folder name the skill is stored under. */
  folder: string | null;
  /** Prefix to strip from each file path (the single top-level folder of an archive), with trailing slash or empty. */
  root: string;
  files: ImportFile[];
  bytes: number;
  errors: string[];
  warnings: string[];
}

export const IMPORT_LIMITS = { maxFiles: 400, maxBytes: 20 * 1024 * 1024, maxFileBytes: 5 * 1024 * 1024, maxDepth: 8 };

const SCRIPT_EXT = /\.(sh|bash|zsh|fish|bat|cmd|ps1|psm1|exe|msi|com|scr|dll|so|dylib|app|jar|py|rb|pl|js|mjs|cjs|ts|php|lua|vbs|wsf)$/i;

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}

/** True when a path stays inside the root it is joined to. */
export function isSafeRelativePath(p: string): boolean {
  if (!p || p.length > 400) return false;
  if (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) return false;
  if (p.includes('\0')) return false;
  const parts = p.split(/[\\/]/);
  if (parts.length > IMPORT_LIMITS.maxDepth) return false;
  return parts.every((part) => part !== '..' && part !== '.' && part !== '' && !/[<>:"|?*\x00-\x1f]/.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(part));
}

export function planSkillImport(files: ImportFile[], readSkillMd: (path: string) => string | null): ImportPlan {
  const plan: ImportPlan = { ok: false, name: null, description: null, folder: null, root: '', files: [], bytes: 0, errors: [], warnings: [] };
  // Directory entries and OS droppings are not content.
  const real = files.filter((f) => !f.path.endsWith('/') && !/(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$)/.test(f.path));
  if (real.length === 0) {
    plan.errors.push('There are no files in it.');
    return plan;
  }

  // SKILL.md at the top, or inside the one top-level folder of an archive.
  let root = '';
  if (!real.some((f) => f.path === 'SKILL.md')) {
    const tops = new Set(real.map((f) => f.path.split('/')[0]!));
    const only = tops.size === 1 ? [...tops][0]! : null;
    if (only && real.some((f) => f.path === `${only}/SKILL.md`)) root = `${only}/`;
    else {
      plan.errors.push('No SKILL.md was found at the top level. A skill is a folder with a SKILL.md file in it.');
      return plan;
    }
  }
  plan.root = root;

  for (const f of real) {
    const rel = f.path.slice(root.length);
    if (!f.path.startsWith(root) || !isSafeRelativePath(rel)) {
      plan.errors.push(`Unsafe file path: ${f.path.slice(0, 120)}`);
      continue;
    }
    if (f.size > IMPORT_LIMITS.maxFileBytes) plan.errors.push(`${rel} is larger than ${IMPORT_LIMITS.maxFileBytes / 1024 / 1024} MB.`);
    plan.files.push({ path: rel, size: f.size });
    plan.bytes += f.size;
  }
  if (plan.files.length > IMPORT_LIMITS.maxFiles) plan.errors.push(`Too many files (${plan.files.length}; the limit is ${IMPORT_LIMITS.maxFiles}).`);
  if (plan.bytes > IMPORT_LIMITS.maxBytes) plan.errors.push(`Too large (${(plan.bytes / 1024 / 1024).toFixed(1)} MB; the limit is ${IMPORT_LIMITS.maxBytes / 1024 / 1024} MB).`);

  const raw = readSkillMd(`${root}SKILL.md`);
  if (raw === null) {
    plan.errors.push('SKILL.md could not be read.');
    return plan;
  }
  const check = validateSkillMd(raw);
  plan.errors.push(...check.errors);
  plan.name = check.name;
  plan.description = check.description;
  plan.folder = check.name ? slugify(check.name) : null;
  if (check.name && !plan.folder) plan.errors.push('The skill name has no letters or digits to make a folder name from.');

  const scripts = plan.files.filter((f) => SCRIPT_EXT.test(f.path));
  if (scripts.length) {
    plan.warnings.push(
      `Contains ${scripts.length} script or program file${scripts.length === 1 ? '' : 's'} (${scripts
        .slice(0, 4)
        .map((s) => s.path)
        .join(', ')}${scripts.length > 4 ? ', …' : ''}). Nothing is run by importing; an agent can only run them through the normal permission prompts.`,
    );
  }
  plan.ok = plan.errors.length === 0;
  return plan;
}

export function validateSkillMd(raw: string): { name: string | null; description: string | null; errors: string[] } {
  const errors: string[] = [];
  let name: string | null = null;
  let description: string | null = null;
  if (raw.length > 400_000) errors.push('SKILL.md is too large.');
  try {
    const parsed = parseFrontmatter(raw) as { data?: Record<string, unknown>; attributes?: Record<string, unknown>; body?: string; content?: string };
    const data = parsed.data ?? parsed.attributes ?? {};
    if (typeof data.name === 'string' && data.name.trim()) name = data.name.trim();
    if (typeof data.description === 'string' && data.description.trim()) description = data.description.trim();
    const body = parsed.body ?? parsed.content ?? '';
    if (!String(body).trim()) errors.push('SKILL.md has no instructions below the frontmatter.');
  } catch {
    errors.push('SKILL.md has frontmatter that cannot be parsed.');
  }
  if (!name) errors.push('SKILL.md needs a "name" in its frontmatter.');
  else if (name.length > 80) errors.push('The skill name is longer than 80 characters.');
  if (!description) errors.push('SKILL.md needs a "description" in its frontmatter: it tells the agent when to use the skill.');
  return { name, description, errors };
}

export function skillTemplate(template: 'blank' | 'checklist' | 'workflow' | 'reference', name: string, description: string): string {
  const title = name.replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  const head = `---\nname: ${name}\ndescription: ${description.replace(/\n+/g, ' ')}\n---\n\n# ${title}\n\n`;
  switch (template) {
    case 'checklist':
      return `${head}Work through every item. Do not skip one because it looks fine at a glance.\n\n## Before you start\n\n- [ ] Read the files the task names.\n- [ ] State what "done" means in one sentence.\n\n## Checklist\n\n- [ ] First check\n- [ ] Second check\n- [ ] Third check\n\n## Report\n\nList each item with pass or fail and one line of evidence.\n`;
    case 'workflow':
      return `${head}Follow the steps in order. Stop and ask when a step cannot be done as written.\n\n## 1. Understand\n\nWhat to read and what to find out before changing anything.\n\n## 2. Plan\n\nWrite the plan as a task list with \`todo_write\`.\n\n## 3. Do\n\nThe commands to run and the files to change.\n\n## 4. Verify\n\nHow to prove it works (tests, a command, a screenshot).\n\n## 5. Report\n\nWhat changed, what was verified, what is left.\n`;
    case 'reference':
      return `${head}Reference material. Read the section you need; do not load everything.\n\n## Conventions\n\n- Naming:\n- Layout:\n\n## Commands\n\n| Task | Command |\n| --- | --- |\n| Build | \`...\` |\n| Test | \`...\` |\n\n## Files in this skill\n\nList extra files here and say when to read each one.\n`;
    default:
      return `${head}Write the instructions here. Be specific: say what to read, which commands to run, and how to check the result.\n`;
  }
}
