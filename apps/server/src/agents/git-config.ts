/**
 * What a project archive may carry of a git repository (SEC-36). Agents can write `.git/` inside their project, so a
 * downloaded archive could arrive with hooks or a config that runs a program the moment its receiver runs `git status`
 * (`core.fsmonitor`, `core.hooksPath`, filters, aliases, ...). The archive leaves out every `hooks/` directory of a
 * `.git` and passes the config files through `sanitizeGitConfig`.
 */

/** `.git/hooks` (also of a submodule under `.git/modules/`), at any depth of the project. */
export function isGitHookPath(rel: string): boolean {
  return /(^|\/)\.git\/(modules\/(.+\/)?)?hooks(\/|$)/.test(rel);
}

/** A git config file inside a `.git` directory: `.git/config`, `.git/modules/<name>/config`. */
export function isGitConfigPath(rel: string): boolean {
  return /(^|\/)\.git\/(modules\/(.+\/)?)?config$/.test(rel);
}

/** Whole sections that name programs to run or pull in other config. */
const DROP_SECTIONS = new Set(['filter', 'alias', 'include', 'includeif', 'credential', 'pager', 'gpg']);
/** Keys (`section.key`, or `section.*.key` for any subsection) that name a program to run. */
const DROP_KEYS = new Set([
  'core.fsmonitor', 'core.hookspath', 'core.sshcommand', 'core.pager', 'core.editor', 'core.askpass', 'core.gitproxy',
  'diff.*.textconv', 'diff.*.command', 'merge.*.driver', 'sequence.editor', 'uploadpack.packobjectshook',
]);

function droppedKey(section: string, subsection: string | null, key: string): boolean {
  return DROP_KEYS.has(`${section}.${key}`) || (subsection !== null && DROP_KEYS.has(`${section}.*.${key}`));
}

/** The config text without the sections and keys above (comments and everything else are kept as written). */
export function sanitizeGitConfig(text: string): string {
  const out: string[] = [];
  let section = '';
  let subsection: string | null = null;
  let skipping = false; // inside a dropped section
  let continued = false; // the previous line was a dropped key ending with a backslash
  for (const raw of text.split('\n')) {
    if (continued) {
      continued = /\\\r?$/.test(raw);
      continue;
    }
    let line = raw;
    const header = /^\s*\[([^\]]*)\](.*)$/.exec(raw);
    if (header) {
      const inside = (header[1] as string).trim();
      const quoted = /^([A-Za-z0-9.-]+)\s+"((?:[^"\\]|\\.)*)"$/.exec(inside);
      if (quoted) {
        section = (quoted[1] as string).toLowerCase();
        subsection = quoted[2] as string;
      } else {
        const dot = inside.indexOf('.');
        section = (dot < 0 ? inside : inside.slice(0, dot)).toLowerCase();
        subsection = dot < 0 ? null : inside.slice(dot + 1);
      }
      skipping = DROP_SECTIONS.has(section);
      if (!skipping) out.push(`[${inside}]`);
      line = header[2] as string;
      if (!line.trim()) continue;
    }
    if (skipping) {
      continued = /\\\r?$/.test(line);
      continue;
    }
    const key = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(=|$|[;#])/.exec(line)?.[1]?.toLowerCase();
    if (key && droppedKey(section, subsection, key)) {
      continued = /\\\r?$/.test(line);
      continue;
    }
    out.push(header ? line.trim() : line);
  }
  return out.join('\n');
}
